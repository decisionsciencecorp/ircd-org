package chat.ircd.android

import android.content.Context

/**
 * This device's UnifiedPush endpoint and Web Push keys, as the page sees
 * them through [PushBridge]. The private key stays in the UnifiedPush
 * connector's own store; only the public half is kept here. No bearer
 * token is ever stored: the page registers the endpoint with the sidecar.
 */
class PushStore(context: Context) {
    data class Endpoint(val url: String, val p256dh: String, val auth: String, val vapid: String)

    private val prefs = context.applicationContext.getSharedPreferences("push", Context.MODE_PRIVATE)

    /** The VAPID key of the last registration request, kept until its endpoint arrives. */
    var vapid: String?
        get() = prefs.getString(KEY_VAPID, null)
        set(v) = prefs.edit().putString(KEY_VAPID, v).apply()

    fun endpoint(): Endpoint? {
        val url = prefs.getString(KEY_URL, null) ?: return null
        val p256dh = prefs.getString(KEY_P256DH, null) ?: return null
        val auth = prefs.getString(KEY_AUTH, null) ?: return null
        val vapid = vapid ?: return null
        return Endpoint(url, p256dh, auth, vapid)
    }

    /** Save a new endpoint; true when it differs from the stored one. */
    fun saveEndpoint(url: String, p256dh: String, auth: String): Boolean {
        val changed = prefs.getString(KEY_URL, null) != url ||
            prefs.getString(KEY_P256DH, null) != p256dh ||
            prefs.getString(KEY_AUTH, null) != auth
        prefs.edit().putString(KEY_URL, url).putString(KEY_P256DH, p256dh).putString(KEY_AUTH, auth).apply()
        return changed
    }

    fun clear() {
        prefs.edit().clear().apply()
    }

    private companion object {
        const val KEY_URL = "endpoint"
        const val KEY_P256DH = "p256dh"
        const val KEY_AUTH = "auth"
        const val KEY_VAPID = "vapid"
    }
}
