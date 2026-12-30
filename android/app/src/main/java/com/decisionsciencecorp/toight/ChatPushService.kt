package com.decisionsciencecorp.toight

import android.util.Log
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * UnifiedPush events. Runs when the app is in the background or not running:
 * the distributor (the embedded FCM one for Standard delivery, or ntfy or
 * another UnifiedPush app for Private) starts it for each push. Endpoint
 * events name their instance; [PushHub] ignores the other mode's.
 *
 * The sidecar encrypts every push with the keys the connector generated
 * (RFC 8291), and the connector decrypts it before [onMessage]. Payloads
 * that arrive undecrypted are dropped. Endpoints are never logged.
 */
class ChatPushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        if (keys == null) {
            Log.w(TAG, "endpoint without Web Push keys; ignoring")
            PushHub.onFailed(applicationContext, instance, "no-keys")
            return
        }
        PushHub.onNewEndpoint(applicationContext, instance, endpoint.url, keys.pubKey, keys.auth)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) {
            Log.w(TAG, "undecrypted push dropped")
            return
        }
        val payload = PushPayload.parse(message.content) ?: run {
            Log.w(TAG, "unreadable push payload dropped")
            return
        }
        Notifier.show(applicationContext, payload)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        Log.w(TAG, "registration failed: $reason")
        PushHub.onFailed(applicationContext, instance, reason.name)
    }

    override fun onUnregistered(instance: String) {
        PushHub.onUnregistered(applicationContext, instance)
    }

    private companion object {
        const val TAG = "ToightPush"
    }
}
