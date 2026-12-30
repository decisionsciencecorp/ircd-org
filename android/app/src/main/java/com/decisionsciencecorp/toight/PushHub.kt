package com.decisionsciencecorp.toight

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.unifiedpush.android.connector.UnifiedPush

/**
 * Hands UnifiedPush endpoint events from [ChatPushService] to whatever
 * asked for them: a pending `pushManager.subscribe()` from the page, or the
 * open page itself when the distributor replaced the endpoint on its own.
 * Everything runs on the main thread.
 *
 * Events carry the UnifiedPush instance they belong to. Only the current
 * delivery mode's instance ([PushMode.instance]) is listened to, so a late
 * answer for the mode the user switched away from (the embedded FCM
 * distributor answers UNREGISTER asynchronously) changes nothing.
 */
object PushHub {
    /** How long a subscribe waits for the distributor's endpoint. */
    const val SUBSCRIBE_TIMEOUT_MS = 30_000L

    fun interface Page {
        /** Tell the page to register again (the service worker's push-resubscribe). */
        fun resubscribe()
    }

    private val main = Handler(Looper.getMainLooper())
    private val waiting = mutableListOf<(Result<PushStore.Endpoint>) -> Unit>()
    private var timeout: Runnable? = null

    /** The open page, while there is one. */
    var page: Page? = null

    /** The last registration failure for the current mode, for the page's delivery setting. */
    var lastError: String? = null

    /** Call [done] with the next endpoint (or failure), at most [SUBSCRIBE_TIMEOUT_MS] from now. */
    fun awaitEndpoint(done: (Result<PushStore.Endpoint>) -> Unit) {
        waiting += done
        if (timeout == null) {
            val r = Runnable { finish(Result.failure(IllegalStateException("timeout"))) }
            timeout = r
            main.postDelayed(r, SUBSCRIBE_TIMEOUT_MS)
        }
    }

    /**
     * The current mode, read from the store each time (the service may run
     * without the activity). The first time, an install from before the
     * choice existed is settled and the answer stored: an endpoint from a
     * UnifiedPush app keeps Private, anything else starts on Standard.
     */
    fun mode(context: Context, store: PushStore = PushStore(context)): PushMode {
        PushMode.parse(store.mode)?.let { return it }
        val ack = try {
            UnifiedPush.getAckDistributor(context)
        } catch (e: Exception) {
            null
        }
        val legacy = store.endpoint() != null && store.endpointMode == null
        val mode = PushChoice.current(null, legacy, ack != null && ack != context.packageName)
        store.mode = mode.wire
        // A kept UnifiedPush endpoint stays valid for Private.
        if (legacy && mode == PushMode.PRIVATE) store.endpointMode = mode.wire
        // An old -Ptoight.fcm=true build registered the embedded distributor
        // under the default instance, which is Private's now: let it go.
        if (ack == context.packageName && mode == PushMode.STANDARD) {
            try {
                UnifiedPush.unregister(context, PushMode.PRIVATE.instance)
            } catch (e: Exception) {
                // Nothing registered.
            }
        }
        return mode
    }

    fun onNewEndpoint(context: Context, instance: String, url: String, p256dh: String, auth: String) = main.post {
        val store = PushStore(context)
        val mode = mode(context, store)
        if (!PushChoice.accepts(mode, instance)) return@post
        val changed = store.saveEndpoint(url, p256dh, auth, mode.wire)
        val ep = store.endpoint()
        lastError = null
        when {
            waiting.isNotEmpty() && ep != null -> finish(Result.success(ep))
            waiting.isNotEmpty() -> finish(Result.failure(IllegalStateException("no key")))
            changed -> page?.resubscribe()
        }
    }

    fun onFailed(context: Context, instance: String?, reason: String) = main.post {
        if (instance != null && !PushChoice.accepts(mode(context), instance)) return@post
        lastError = reason
        finish(Result.failure(IllegalStateException(reason)))
    }

    fun onUnregistered(context: Context, instance: String) = main.post {
        val store = PushStore(context)
        if (!PushChoice.accepts(mode(context, store), instance)) return@post
        store.clear()
        finish(Result.failure(IllegalStateException("unregistered")))
    }

    private fun finish(result: Result<PushStore.Endpoint>) {
        timeout?.let { main.removeCallbacks(it) }
        timeout = null
        val all = waiting.toList()
        waiting.clear()
        for (cb in all) cb(result)
    }
}
