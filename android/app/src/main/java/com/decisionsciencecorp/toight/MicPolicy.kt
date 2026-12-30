package com.decisionsciencecorp.toight

/**
 * Which WebView permission requests the app grants (calls, slice 1: 1:1
 * audio). Only microphone capture, only for the configured origin, and only
 * when nothing else is asked for in the same request: no camera (video
 * calls are later work), never protected media ids, MIDI, or anything a
 * future WebView adds. The Android runtime RECORD_AUDIO prompt still comes
 * first ([MainActivity]).
 */
object MicPolicy {
    /** `PermissionRequest.RESOURCE_AUDIO_CAPTURE`. */
    const val AUDIO_CAPTURE = "android.webkit.resource.AUDIO_CAPTURE"

    /** The resources to grant for a request from `requestOrigin`; empty means deny. */
    fun grantable(configuredOrigin: String, requestOrigin: String?, resources: Array<String>?): Array<String> {
        if (!ChatConfig.sameOrigin(configuredOrigin, requestOrigin)) return emptyArray()
        val asked = resources.orEmpty().toSet()
        return if (asked == setOf(AUDIO_CAPTURE)) arrayOf(AUDIO_CAPTURE) else emptyArray()
    }
}
