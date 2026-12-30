package com.decisionsciencecorp.toight

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class MicPolicyTest {
    private val origin = "https://chat.example.com"
    private val audio = arrayOf(MicPolicy.AUDIO_CAPTURE)
    private val none = emptyArray<String>()

    @Test
    fun audioFromTheConfiguredOriginOnly() {
        assertEquals("android.webkit.resource.AUDIO_CAPTURE", MicPolicy.AUDIO_CAPTURE)
        assertArrayEquals(audio, MicPolicy.grantable(origin, "https://chat.example.com/", audio))
        assertArrayEquals(audio, MicPolicy.grantable(origin, "https://CHAT.example.com:443/", audio))
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://evil.example.com/", audio))
        assertArrayEquals(none, MicPolicy.grantable(origin, "http://chat.example.com/", audio))
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://chat.example.com:8443/", audio))
        assertArrayEquals(none, MicPolicy.grantable(origin, null, audio))
    }

    @Test
    fun noCameraNoProtectedMediaNothingElse() {
        val video = "android.webkit.resource.VIDEO_CAPTURE"
        val drm = "android.webkit.resource.PROTECTED_MEDIA_ID"
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://chat.example.com/", arrayOf(video)))
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://chat.example.com/", arrayOf(MicPolicy.AUDIO_CAPTURE, video)))
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://chat.example.com/", arrayOf(drm)))
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://chat.example.com/", none))
        assertArrayEquals(none, MicPolicy.grantable(origin, "https://chat.example.com/", null))
    }
}
