package com.decisionsciencecorp.toight

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatConfigTest {
    private fun ok(text: String): ChatConfig.Result.Ok {
        val r = ChatConfig.parse(text)
        assertTrue("expected Ok, got $r", r is ChatConfig.Result.Ok)
        return r as ChatConfig.Result.Ok
    }

    private fun invalid(text: String): String {
        val r = ChatConfig.parse(text)
        assertTrue("expected Invalid for <$text>, got $r", r is ChatConfig.Result.Invalid)
        return (r as ChatConfig.Result.Invalid).reason
    }

    @Test
    fun minimalConfig() {
        val r = ok("origin=https://chat.example.com\n")
        assertEquals(ChatConfig("https://chat.example.com", null), r.config)
        assertEquals(emptyList<String>(), r.ignored)
    }

    @Test
    fun exampleFileParses() {
        val text = """
            # Toight, Android app config.
            origin = https://chat.example.com
            ! unifiedpush_distributor = io.heckel.ntfy
        """.trimIndent()
        assertEquals("https://chat.example.com", ok(text).config.origin)
    }

    @Test
    fun originIsNormalized() {
        assertEquals("https://chat.example.com", ok("origin=https://Chat.Example.COM:443/").config.origin)
        assertEquals("https://chat.example.com:8443", ok("origin=HTTPS://chat.example.com:8443").config.origin)
        assertEquals("https://chat.example.com", ok("origin=https\\://chat.example.com").config.origin)
    }

    @Test
    fun originMustBeABareHttpsOrigin() {
        for (o in listOf(
            "http://chat.example.com",
            "ws://chat.example.com",
            "chat.example.com",
            "https://",
            "https:///",
            "https://chat.example.com/chat",
            "https://chat.example.com/?x=1",
            "https://chat.example.com/#x",
            "https://user@chat.example.com",
            "https://user:pw@chat.example.com",
            "https://chat.example.com:0",
            "https://chat.example.com:99999",
            "https://.example.com",
            "https://chat.example.com.",
            "https://chat example.com",
            "javascript:alert(1)",
            "file:///sdcard/x.html",
        )) {
            assertTrue(invalid("origin=$o").contains("origin"))
            assertNull(o, ChatConfig.normalizeOrigin(o))
        }
    }

    @Test
    fun missingOrEmptyOrigin() {
        assertTrue(invalid("").contains("missing"))
        assertTrue(invalid("origin=\n").contains("missing"))
        assertTrue(invalid("unifiedpush_distributor=io.heckel.ntfy").contains("missing"))
    }

    @Test
    fun distributorIsAPackageName() {
        assertEquals("io.heckel.ntfy", ok("origin=https://c.example.com\nunifiedpush_distributor=io.heckel.ntfy").config.distributor)
        assertNull(ok("origin=https://c.example.com\nunifiedpush_distributor=").config.distributor)
        for (d in listOf("ntfy", "io..ntfy", "1io.ntfy", "io.ntfy;rm", "io.ntfy/x")) {
            assertTrue(invalid("origin=https://c.example.com\nunifiedpush_distributor=$d").contains("unifiedpush_distributor"))
        }
    }

    @Test
    fun unknownKeysAreReportedNotFatal() {
        val r = ok("origin=https://c.example.com\npassword=hunter2\napi_key=x\n")
        assertEquals(listOf("api_key", "password"), r.ignored)
    }

    @Test
    fun malformedOrHugeFilesAreRefused() {
        assertTrue(invalid("origin=\\uZZZZ").contains("properties"))
        assertTrue(invalid("origin=https://c.example.com\n#" + "x".repeat(ChatConfig.MAX_BYTES)).contains("larger"))
    }

    @Test
    fun sameOrigin() {
        val o = "https://chat.example.com"
        assertTrue(ChatConfig.sameOrigin(o, "https://chat.example.com/"))
        assertTrue(ChatConfig.sameOrigin(o, "https://chat.example.com/?conv=%23general"))
        assertTrue(ChatConfig.sameOrigin(o, "https://CHAT.example.com:443/x#y"))
        assertTrue(ChatConfig.sameOrigin(o, "https://chat.example.com"))
        assertTrue(ChatConfig.sameOrigin("https://chat.example.com:8443", "https://chat.example.com:8443/"))

        assertFalse(ChatConfig.sameOrigin(o, null))
        assertFalse(ChatConfig.sameOrigin(o, ""))
        assertFalse(ChatConfig.sameOrigin(o, "http://chat.example.com/"))
        assertFalse(ChatConfig.sameOrigin(o, "https://chat.example.com:8443/"))
        assertFalse(ChatConfig.sameOrigin("https://chat.example.com:8443", "https://chat.example.com/"))
        assertFalse(ChatConfig.sameOrigin(o, "https://chat.example.com.evil.test/"))
        assertFalse(ChatConfig.sameOrigin(o, "https://evil.test/?u=https://chat.example.com"))
        assertFalse(ChatConfig.sameOrigin(o, "https://user@chat.example.com/"))
        assertFalse(ChatConfig.sameOrigin(o, "blob:https://chat.example.com/1234"))
        assertFalse(ChatConfig.sameOrigin(o, "data:text/html,hi"))
        assertFalse(ChatConfig.sameOrigin(o, "not a url"))
    }
}
