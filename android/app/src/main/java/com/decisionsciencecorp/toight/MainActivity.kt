package com.decisionsciencecorp.toight

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.util.Log
import android.view.View
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.io.IOException

/**
 * The chat: one WebView on the operator's origin (from the runtime config),
 * or a setup screen when there is no valid config.
 *
 * - Only the configured origin loads in the WebView; other http(s) links
 *   open in the browser, and other schemes are refused unless an app
 *   handles them (mailto:, tel:).
 * - The web client keeps its session in page memory, so the activity is not
 *   recreated on rotation or other config changes (manifest), and a
 *   notification tap on an open page is delivered to it instead of a reload.
 * - File inputs open the system picker, with the camera as an extra choice;
 *   the page uploads the picked files as it does in a browser.
 * - Calls (1:1 audio): the page may capture the microphone, and nothing
 *   else, after Android's own RECORD_AUDIO prompt ([MicPolicy]). Calls work
 *   while the app is in front; Android silences the microphone of apps in
 *   the background.
 */
class MainActivity : ComponentActivity() {
    private var webView: WebView? = null
    private var config: ChatConfig? = null
    private var bridge: PushBridge? = null
    /** The shim, when the WebView cannot add document-start scripts: injected on page start. */
    private var shimFallback: String? = null

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraUri: Uri? = null
    private var permissionDone: (() -> Unit)? = null
    /** A page microphone request waiting for Android's RECORD_AUDIO prompt. */
    private var pendingMic: PermissionRequest? = null

    private val pickConfig = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri == null) return@registerForActivityResult
        val err = ConfigFiles(this).import(uri)
        if (err != null) {
            Toast.makeText(this, getString(R.string.config_import_failed, err), Toast.LENGTH_LONG).show()
        } else {
            start(intent)
        }
    }

    private val chooseFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        deliverFiles(res.resultCode, res.data)
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        permissionDone?.invoke()
        permissionDone = null
    }

    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val request = pendingMic ?: return@registerForActivityResult
        pendingMic = null
        if (granted) request.grant(arrayOf(MicPolicy.AUDIO_CAPTURE)) else request.deny()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        Notifier.ensureChannel(this)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val web = webView
                if (web != null && web.canGoBack()) {
                    web.goBack()
                } else {
                    // Keep the task (and the signed-in page) alive, as Home would.
                    moveTaskToBack(true)
                }
            }
        })
        start(intent)
    }

    private fun targetOf(intent: Intent?): DeepLink.Target = DeepLink.parse(
        intent?.action,
        intent?.getStringExtra(DeepLink.EXTRA_CONV),
        intent?.getStringExtra(DeepLink.EXTRA_MSGID),
        intent?.getStringExtra(DeepLink.EXTRA_ROOT),
    )

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val target = targetOf(intent)
        val web = webView
        val cfg = config
        if (web == null || cfg == null) {
            start(intent)
            return
        }
        if (target !is DeepLink.Target.Conversation) return
        if (!ChatConfig.sameOrigin(cfg.origin, web.url)) {
            web.loadUrl(DeepLink.startUrl(cfg.origin, target))
            return
        }
        web.evaluateJavascript(DeepLink.openScript(target.label, target.msgid, target.root)) { delivered ->
            if (delivered != "true") web.loadUrl(DeepLink.startUrl(cfg.origin, target))
        }
    }

    override fun onResume() {
        super.onResume()
        bridge?.let {
            PushHub.page = it.page
            it.refreshState()
        }
    }

    override fun onDestroy() {
        if (PushHub.page === bridge?.page) PushHub.page = null
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        pendingMic?.deny()
        pendingMic = null
        webView?.destroy()
        webView = null
        super.onDestroy()
    }

    // ------------------------------------------------------------ setup

    private fun start(intent: Intent?) {
        when (val loaded = ConfigFiles(this).load()) {
            is ConfigFiles.Loaded.Ok -> if (webView == null) startChat(loaded.config, intent)
            is ConfigFiles.Loaded.Missing -> showSetup(getString(R.string.setup_missing, loaded.externalPath))
            is ConfigFiles.Loaded.Invalid -> showSetup(getString(R.string.setup_invalid, loaded.path, loaded.reason))
        }
    }

    private fun showSetup(message: String) {
        setContentView(R.layout.activity_setup)
        applyInsets(findViewById(R.id.setup_root))
        findViewById<TextView>(R.id.setup_message).text = message
        findViewById<Button>(R.id.setup_pick).setOnClickListener {
            try {
                pickConfig.launch(arrayOf("text/plain", "application/octet-stream", "*/*"))
            } catch (e: ActivityNotFoundException) {
                Toast.makeText(this, R.string.no_file_picker, Toast.LENGTH_LONG).show()
            }
        }
        findViewById<Button>(R.id.setup_retry).setOnClickListener { start(intent) }
    }

    // ------------------------------------------------------------ chat

    @SuppressLint("SetJavaScriptEnabled")
    private fun startChat(cfg: ChatConfig, intent: Intent?) {
        config = cfg
        val web = WebView(this)
        webView = web
        setContentView(web)
        applyInsets(web)

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false)
            userAgentString = "$userAgentString ToightAndroid/${BuildConfig.VERSION_NAME}"
        }
        web.webViewClient = ChatClient(cfg)
        web.webChromeClient = ChromeClient()
        web.setDownloadListener { url, _, _, _, _ ->
            if (url.startsWith("blob:")) {
                Toast.makeText(this, R.string.downloads_unsupported, Toast.LENGTH_LONG).show()
            } else {
                openExternal(Uri.parse(url))
            }
        }

        installPushShim(web, cfg)

        val target = targetOf(intent)
        web.loadUrl(DeepLink.startUrl(cfg.origin, target))
    }

    private fun installPushShim(web: WebView, cfg: ChatConfig) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Log.w(TAG, "WebView too old for push (no WEB_MESSAGE_LISTENER)")
            return
        }
        val b = PushBridge(this, cfg) { done ->
            if (Build.VERSION.SDK_INT >= 33) {
                permissionDone = done
                notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                done()
            }
        }
        bridge = b
        PushHub.page = b.page
        val origins = setOf(cfg.origin)
        WebViewCompat.addWebMessageListener(web, "chatNative", origins, b)
        val shim = try {
            assets.open("webpush-shim.js").use { it.readBytes().toString(Charsets.UTF_8) }
        } catch (e: IOException) {
            Log.w(TAG, "push shim missing", e)
            return
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, shim, origins)
        } else {
            shimFallback = shim
        }
    }

    private fun applyInsets(view: View) {
        ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
    }

    private fun openExternal(uri: Uri): Boolean {
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
            true
        } catch (e: ActivityNotFoundException) {
            false
        }
    }

    private inner class ChatClient(private val cfg: ChatConfig) : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if (ChatConfig.sameOrigin(cfg.origin, url.toString())) return false
            when (url.scheme?.lowercase()) {
                "https", "http", "mailto", "tel" -> openExternal(url)
                else -> Log.i(TAG, "blocked navigation to a ${url.scheme} URL")
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            val shim = shimFallback
            if (shim != null && ChatConfig.sameOrigin(cfg.origin, url)) view.evaluateJavascript(shim, null)
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            // The page (and its session) is gone either way: start over.
            if (webView === view) {
                webView = null
                view.destroy()
                recreate()
            }
            return true
        }
    }

    // ------------------------------------------------------------ file inputs

    private inner class ChromeClient : WebChromeClient() {
        /** The microphone for calls: the configured origin only, audio only. */
        override fun onPermissionRequest(request: PermissionRequest) {
            val cfg = config
            val grant = if (cfg == null) {
                emptyArray()
            } else {
                MicPolicy.grantable(cfg.origin, request.origin?.toString(), request.resources)
            }
            if (grant.isEmpty()) {
                request.deny()
                return
            }
            if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
            ) {
                request.grant(grant)
                return
            }
            pendingMic?.deny()
            pendingMic = request
            micPermission.launch(Manifest.permission.RECORD_AUDIO)
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            if (pendingMic === request) pendingMic = null
        }

        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: WebChromeClient.FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            cameraUri = null
            val pick = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                val mimes = params.acceptTypes.orEmpty().map { it.trim() }.filter { '/' in it }
                if (mimes.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            val chooser = Intent.createChooser(pick, params.title ?: getString(R.string.choose_files))
            cameraIntent()?.let { chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(it)) }
            return try {
                chooseFiles.launch(chooser)
                true
            } catch (e: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }
    }

    /** A camera capture into a cache file the page can upload, or null without a camera app. */
    private fun cameraIntent(): Intent? {
        val capture = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
        if (capture.resolveActivity(packageManager) == null) return null
        return try {
            val dir = File(cacheDir, "camera").apply { mkdirs() }
            // Photos older than an hour were uploaded or abandoned.
            val old = System.currentTimeMillis() - 3_600_000L
            dir.listFiles()?.filter { it.lastModified() < old }?.forEach { it.delete() }
            val file = File(dir, "photo-${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
            cameraUri = uri
            capture.putExtra(MediaStore.EXTRA_OUTPUT, uri)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: IllegalArgumentException) {
            null
        }
    }

    private fun deliverFiles(resultCode: Int, data: Intent?) {
        val cb = fileCallback ?: return
        fileCallback = null
        if (resultCode != Activity.RESULT_OK) {
            cb.onReceiveValue(null)
            return
        }
        val picked = mutableListOf<Uri>()
        data?.clipData?.let { clip -> for (i in 0 until clip.itemCount) picked += clip.getItemAt(i).uri }
        if (picked.isEmpty()) data?.data?.let { picked += it }
        if (picked.isEmpty()) cameraUri?.let { if (cameraFileHasBytes(it)) picked += it }
        cb.onReceiveValue(if (picked.isEmpty()) null else picked.toTypedArray())
    }

    private fun cameraFileHasBytes(uri: Uri): Boolean = try {
        contentResolver.openFileDescriptor(uri, "r")?.use { it.statSize > 0 } ?: false
    } catch (e: Exception) {
        false
    }

    private companion object {
        const val TAG = "Toight"
    }
}
