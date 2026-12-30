package com.decisionsciencecorp.toight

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
import org.unifiedpush.android.connector.UnifiedPush

/**
 * Answers assets/webpush-shim.js (see [BridgeMessage]). Only the main frame
 * of the configured origin is answered; the listener is also registered for
 * that origin only.
 *
 * Registers with the distributor for the delivery mode the user chose
 * (the choice itself is [PushChoice]): Standard is the embedded
 * FCM distributor, Private a UnifiedPush app. Each mode has its own
 * UnifiedPush instance.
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
                unregister(mode().instance)
                store.clear()
                replyProxy.postMessage(BridgeMessage.ok(req.id, true))
            }
            BridgeMessage.OP_DELIVERY ->
                replyProxy.postMessage(BridgeMessage.ok(req.id, BridgeMessage.delivery(deliveryState())))
            BridgeMessage.OP_SET_DELIVERY ->
                replyProxy.postMessage(BridgeMessage.ok(req.id, BridgeMessage.delivery(setDelivery(req.mode!!))))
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

    /** The delivery mode now (settled once for installs from before the choice). */
    private fun mode(): PushMode = PushHub.mode(activity, store)

    /** What Android reports, for [PushChoice]. */
    private fun env(): PushChoice.Env {
        val all = try {
            UnifiedPush.getDistributors(activity)
        } catch (e: Exception) {
            Log.w(TAG, "distributor list failed", e)
            emptyList()
        }
        return PushChoice.Env(
            fcmBuilt = BuildConfig.FCM,
            playServices = playServices(),
            ownPackage = activity.packageName,
            distributors = all,
            saved = UnifiedPush.getSavedDistributor(activity),
            configured = config.distributor,
        )
    }

    /** Google Play services is installed and enabled (visible through the manifest's `<queries>`). */
    private fun playServices(): Boolean = try {
        activity.packageManager.getApplicationInfo(PushChoice.GMS_PACKAGE, 0).enabled
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    private fun deliveryState(): PushChoice.State {
        val mode = mode()
        val env = env()
        // Say why the chosen mode cannot work even before the page subscribes.
        val error = when (val pick = PushChoice.distributorFor(mode, env)) {
            is PushChoice.Pick.Unavailable -> pick.reason
            else -> PushHub.lastError
        }
        return PushChoice.state(mode, env, error)
    }

    /**
     * Switch delivery to [to]. The page has already removed its endpoint at
     * the sidecar (`DELETE /v1/push/subscribe/{id}`); here the old mode's
     * registration goes and the choice is stored. The page then subscribes
     * again, which registers with the new mode's distributor.
     */
    private fun setDelivery(to: PushMode): PushChoice.State {
        val from = mode()
        val change = PushChoice.switch(from, to)
        for (instance in change.unregister) unregister(instance)
        if (change.clearEndpoint) store.clear()
        store.mode = to.wire
        PushHub.lastError = null
        explainedNoDistributor = false
        return deliveryState()
    }

    private fun unregister(instance: String) {
        try {
            UnifiedPush.unregister(activity, instance)
        } catch (e: Exception) {
            Log.w(TAG, "unregister failed", e)
        }
    }

    /** The stored endpoint, if it was made for the current mode and its distributor still backs it. */
    private fun current(): PushStore.Endpoint? {
        val ep = store.endpoint() ?: return null
        val ack = UnifiedPush.getAckDistributor(activity)
        if (!PushChoice.endpointUsable(mode(), PushMode.parse(store.endpointMode), ack, activity.packageName)) {
            store.clear() // the distributor was uninstalled or changed, or the mode changed
            return null
        }
        return ep
    }

    private fun subscribe(vapid: String, done: (Result<PushStore.Endpoint>) -> Unit) {
        if (permissionState() != "granted") return done(Result.failure(IllegalStateException("denied")))
        current()?.let { if (it.vapid == vapid) return done(Result.success(it)) }
        val mode = mode()
        ensureDistributor(mode) { error ->
            if (error != null) {
                PushHub.lastError = error
                return@ensureDistributor done(Result.failure(IllegalStateException(error)))
            }
            // A new server key means a new endpoint: never pair the old one with it.
            if (store.vapid != vapid) store.clear()
            store.vapid = vapid
            PushHub.awaitEndpoint(done)
            try {
                UnifiedPush.register(activity, mode.instance, activity.getString(R.string.app_name), vapid)
            } catch (e: Exception) {
                Log.w(TAG, "register failed", e)
                PushHub.onFailed(activity, mode.instance, "register")
            }
        }
    }

    /**
     * Save the distributor for [mode]; [done] gets null when one is saved,
     * or the reason none is. Standard is only ever the embedded FCM
     * distributor and Private only ever a UnifiedPush app: when the chosen
     * one is missing the user is told, never moved to the other.
     */
    private fun ensureDistributor(mode: PushMode, done: (String?) -> Unit) {
        val env = env()
        val use = { pkg: String ->
            if (UnifiedPush.getSavedDistributor(activity) != pkg) UnifiedPush.saveDistributor(activity, pkg)
            done(null)
        }
        when (val pick = PushChoice.distributorFor(mode, env)) {
            is PushChoice.Pick.Use -> use(pick.distributor)
            is PushChoice.Pick.Unavailable -> {
                if (pick.reason == PushChoice.ERR_NO_DISTRIBUTOR) explainNoDistributor()
                done(pick.reason)
            }
            is PushChoice.Pick.Ask -> pickDistributor(pick.choices) { picked ->
                if (picked != null && PushChoice.acceptsPicked(mode, picked, env)) use(picked) else done("cancelled")
            }
        }
    }

    private fun pickDistributor(all: List<String>, done: (String?) -> Unit) {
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
                done(all[which])
            }
            .setOnDismissListener { if (!answered) done(null) }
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
        const val TAG = "ToightPush"
        const val KEY_ASKED = "notification_permission_asked"
    }
}
