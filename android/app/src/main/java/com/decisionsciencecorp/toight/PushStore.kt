package com.decisionsciencecorp.toight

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

    /**
     * The delivery choice the user made ([PushMode.wire]), or null before
     * they made one (see [PushChoice.current]). Survives [clear].
     */
    var mode: String?
        get() = prefs.getString(KEY_MODE, null)
        set(v) = prefs.edit().putString(KEY_MODE, v).apply()

    /** The mode the stored endpoint was registered for ([PushMode.wire]). */
    var endpointMode: String?
        get() = prefs.getString(KEY_ENDPOINT_MODE, null)
        set(v) = prefs.edit().putString(KEY_ENDPOINT_MODE, v).apply()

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
    fun saveEndpoint(url: String, p256dh: String, auth: String, mode: String? = null): Boolean {
        val changed = prefs.getString(KEY_URL, null) != url ||
            prefs.getString(KEY_P256DH, null) != p256dh ||
            prefs.getString(KEY_AUTH, null) != auth
        prefs.edit()
            .putString(KEY_URL, url)
            .putString(KEY_P256DH, p256dh)
            .putString(KEY_AUTH, auth)
            .putString(KEY_ENDPOINT_MODE, mode)
            .apply()
        return changed
    }

    /** Forget the endpoint and keys; the delivery choice stays. */
    fun clear() {
        val keep = mode
        val edit = prefs.edit().clear()
        if (keep != null) edit.putString(KEY_MODE, keep)
        edit.apply()
    }

    private companion object {
        const val KEY_URL = "endpoint"
        const val KEY_P256DH = "p256dh"
        const val KEY_AUTH = "auth"
        const val KEY_VAPID = "vapid"
        const val KEY_MODE = "mode"
        const val KEY_ENDPOINT_MODE = "endpoint_mode"
    }
}
