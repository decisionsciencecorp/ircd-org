package chat.ircd.android

import android.content.Context
import android.os.Handler
import android.os.Looper

/**
 * Hands UnifiedPush endpoint events from [ChatPushService] to whatever
 * asked for them: a pending `pushManager.subscribe()` from the page, or the
 * open page itself when the distributor replaced the endpoint on its own.
 * Everything runs on the main thread.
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

    /** Call [done] with the next endpoint (or failure), at most [SUBSCRIBE_TIMEOUT_MS] from now. */
    fun awaitEndpoint(done: (Result<PushStore.Endpoint>) -> Unit) {
        waiting += done
        if (timeout == null) {
            val r = Runnable { finish(Result.failure(IllegalStateException("timeout"))) }
            timeout = r
            main.postDelayed(r, SUBSCRIBE_TIMEOUT_MS)
        }
    }

    fun onNewEndpoint(context: Context, url: String, p256dh: String, auth: String) = main.post {
        val store = PushStore(context)
        val changed = store.saveEndpoint(url, p256dh, auth)
        val ep = store.endpoint()
        when {
            waiting.isNotEmpty() && ep != null -> finish(Result.success(ep))
            waiting.isNotEmpty() -> finish(Result.failure(IllegalStateException("no key")))
            changed -> page?.resubscribe()
        }
    }

    fun onFailed(reason: String) = main.post {
        finish(Result.failure(IllegalStateException(reason)))
    }

    fun onUnregistered(context: Context) = main.post {
        PushStore(context).clear()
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
