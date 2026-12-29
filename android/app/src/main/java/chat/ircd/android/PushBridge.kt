package chat.ircd.android

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.util.Log
import android.webkit.WebView
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import org.unifiedpush.android.connector.INSTANCE_DEFAULT
import org.unifiedpush.android.connector.UnifiedPush

/**
 * Answers assets/webpush-shim.js (see [BridgeMessage]). Only the main frame
 * of the configured origin is answered; the listener is also registered for
 * that origin only.
 *
 * @param requestNotificationPermission asks for POST_NOTIFICATIONS (API 33+)
 *   and calls back when the user answered.
 */
class PushBridge(
    private val activity: Activity,
    private val config: ChatConfig,
    private val requestNotificationPermission: (done: () -> Unit) -> Unit,
) : WebViewCompat.WebMessageListener {
    private val store = PushStore(activity)
    private val prefs = activity.getSharedPreferences("ui", Context.MODE_PRIVATE)
    private var reply: JavaScriptReplyProxy? = null
    private var explainedNoDistributor = false

    /** The page, for [PushHub] while this bridge is attached. */
    val page = PushHub.Page { reply?.postMessage(BridgeMessage.resubscribe()) }

    override fun onPostMessage(
        view: WebView,
        message: WebMessageCompat,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (!isMainFrame || !ChatConfig.sameOrigin(config.origin, sourceOrigin.toString())) return
        val req = BridgeMessage.parse(message.data) ?: return
        reply = replyProxy
        when (req.op) {
            BridgeMessage.OP_HELLO -> replyProxy.postMessage(BridgeMessage.state(permissionState()))
            BridgeMessage.OP_PERMISSION -> askPermission { replyProxy.postMessage(BridgeMessage.ok(req.id, it)) }
            BridgeMessage.OP_GET -> replyProxy.postMessage(BridgeMessage.ok(req.id, current()?.let(BridgeMessage::subscription)))
            BridgeMessage.OP_SUBSCRIBE -> subscribe(req.vapid!!) { result ->
                result.fold(
                    { replyProxy.postMessage(BridgeMessage.ok(req.id, BridgeMessage.subscription(it))) },
                    { replyProxy.postMessage(BridgeMessage.error(req.id, it.message ?: "failed")) },
                )
            }
            BridgeMessage.OP_UNSUBSCRIBE -> {
                try {
                    UnifiedPush.unregister(activity, INSTANCE_DEFAULT)
                } catch (e: Exception) {
                    Log.w(TAG, "unregister failed", e)
                }
                store.clear()
                replyProxy.postMessage(BridgeMessage.ok(req.id, true))
            }
        }
    }

    /** Send the permission state again (after the user changed it in settings). */
    fun refreshState() {
        reply?.postMessage(BridgeMessage.state(permissionState()))
    }

    /** "granted", "denied", or "default" (can still be asked), as Notification.permission. */
    fun permissionState(): String {
        if (NotificationManagerCompat.from(activity).areNotificationsEnabled()) return "granted"
        if (Build.VERSION.SDK_INT < 33) return "denied"
        val granted = ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        // Granted but the user turned notifications off in settings: only settings can undo that.
        if (granted) return "denied"
        if (!prefs.getBoolean(KEY_ASKED, false)) return "default"
        return if (activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) "default" else "denied"
    }

    private fun askPermission(done: (String) -> Unit) {
        val now = permissionState()
        if (now != "default" || Build.VERSION.SDK_INT < 33) return done(now)
        requestNotificationPermission {
            prefs.edit().putBoolean(KEY_ASKED, true).apply()
            done(permissionState())
        }
    }

    /** The stored endpoint, if a distributor still backs it. */
    private fun current(): PushStore.Endpoint? {
        val ep = store.endpoint() ?: return null
        if (UnifiedPush.getAckDistributor(activity) == null) {
            store.clear() // the distributor was uninstalled or changed
            return null
        }
        return ep
    }

    private fun subscribe(vapid: String, done: (Result<PushStore.Endpoint>) -> Unit) {
        if (permissionState() != "granted") return done(Result.failure(IllegalStateException("denied")))
        current()?.let { if (it.vapid == vapid) return done(Result.success(it)) }
        ensureDistributor { ok ->
            if (!ok) return@ensureDistributor done(Result.failure(IllegalStateException("no-distributor")))
            // A new server key means a new endpoint: never pair the old one with it.
            if (store.vapid != vapid) store.clear()
            store.vapid = vapid
            PushHub.awaitEndpoint(done)
            try {
                UnifiedPush.register(activity, INSTANCE_DEFAULT, activity.getString(R.string.app_name), vapid)
            } catch (e: Exception) {
                Log.w(TAG, "register failed", e)
                PushHub.onFailed("register")
            }
        }
    }

    /** Make sure a distributor is saved; [done] says whether one is. */
    private fun ensureDistributor(done: (Boolean) -> Unit) {
        if (UnifiedPush.getAckDistributor(activity) != null || UnifiedPush.getSavedDistributor(activity) != null) {
            return done(true)
        }
        val all = UnifiedPush.getDistributors(activity)
        config.distributor?.let {
            if (it in all) {
                UnifiedPush.saveDistributor(activity, it)
                return done(true)
            }
        }
        val external = all.filter { it != activity.packageName }
        when {
            external.size == 1 -> {
                UnifiedPush.saveDistributor(activity, external[0])
                done(true)
            }
            external.isEmpty() && activity.packageName in all -> {
                // Only the embedded FCM distributor (-PorgChat.fcm=true).
                UnifiedPush.saveDistributor(activity, activity.packageName)
                done(true)
            }
            external.isEmpty() -> {
                explainNoDistributor()
                done(false)
            }
            else -> UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { ok ->
                activity.runOnUiThread { if (ok) done(true) else pickDistributor(all, done) }
            }
        }
    }

    private fun pickDistributor(all: List<String>, done: (Boolean) -> Unit) {
        val pm = activity.packageManager
        val labels = all.map { pkg ->
            try {
                pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
            } catch (e: PackageManager.NameNotFoundException) {
                pkg
            }
        }
        var answered = false
        AlertDialog.Builder(activity)
            .setTitle(R.string.pick_distributor)
            .setItems(labels.toTypedArray()) { _, which ->
                answered = true
                UnifiedPush.saveDistributor(activity, all[which])
                done(true)
            }
            .setOnDismissListener { if (!answered) done(false) }
            .show()
    }

    private fun explainNoDistributor() {
        if (explainedNoDistributor) return
        explainedNoDistributor = true
        AlertDialog.Builder(activity)
            .setTitle(R.string.no_distributor_title)
            .setMessage(R.string.no_distributor_message)
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    private companion object {
        const val TAG = "ChatPush"
        const val KEY_ASKED = "notification_permission_asked"
    }
}
