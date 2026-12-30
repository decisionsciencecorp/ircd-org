package com.decisionsciencecorp.toight

import com.decisionsciencecorp.toight.DeepLink.Target
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeepLinkTest {
    private val open = DeepLink.ACTION_OPEN_CONVERSATION
    private val origin = "https://chat.example.com"

    // ------------------------------------------------------------ parse

    @Test
    fun channelAndDmLabelsOpenTheirConversation() {
        assertEquals(Target.Conversation("#general"), DeepLink.parse(open, "#general"))
        assertEquals(Target.Conversation("@bob"), DeepLink.parse(open, "@bob"))
        assertEquals(Target.Conversation("#Lab-2"), DeepLink.parse(open, "#Lab-2"))
        assertEquals(Target.Conversation("##ops"), DeepLink.parse(open, "##ops"))
    }

    @Test
    fun nonAsciiLabelsAreKept() {
        assertEquals(Target.Conversation("#café"), DeepLink.parse(open, "#café"))
        assertEquals(Target.Conversation("#party\uD83C\uDF89"), DeepLink.parse(open, "#party\uD83C\uDF89"))
    }

    @Test
    fun launcherAndForeignIntentsOpenHome() {
        assertEquals(Target.Home, DeepLink.parse(null, null))
        assertEquals(Target.Home, DeepLink.parse("android.intent.action.MAIN", null))
        // The label only counts with our action.
        assertEquals(Target.Home, DeepLink.parse("android.intent.action.MAIN", "#general"))
        assertEquals(Target.Home, DeepLink.parse("android.intent.action.VIEW", "#general"))
        assertEquals(Target.Home, DeepLink.parse(null, "#general"))
        assertEquals(Target.Home, DeepLink.parse("", "#general"))
    }

    @Test
    fun missingLabelOpensHome() {
        assertEquals(Target.Home, DeepLink.parse(open, null))
        assertEquals(Target.Home, DeepLink.parse(open, ""))
    }

    @Test
    fun invalidLabelsOpenHome() {
        val bad = listOf(
            "#", // too short
            "@",
            "general", // no sigil
            "&local",
            "!abc",
            " #general",
            "#gen eral",
            "#a,b",
            "#bell\u0007",
            "#line\nbreak",
            "#tab\t",
            "#nul\u0000",
            "#del\u007f",
            "#c1\u0085",
            "#nbsp\u00a0",
            "@a@b",
            "#lone\uD800",
            "#lone\uDC00x",
            "#" + "x".repeat(DeepLink.MAX_LABEL_CHARS),
        )
        for (label in bad) {
            assertEquals("label ${label.map { it.code }}", Target.Home, DeepLink.parse(open, label))
            assertNull(DeepLink.validLabel(label))
        }
    }

    @Test
    fun labelLengthLimitIsInclusive() {
        val longest = "#" + "x".repeat(DeepLink.MAX_LABEL_CHARS - 1)
        assertEquals(Target.Conversation(longest), DeepLink.parse(open, longest))
    }

    // ------------------------------------------------------------ start URL

    @Test
    fun homeStartsAtTheOrigin() {
        assertEquals("https://chat.example.com/", DeepLink.startUrl(origin, Target.Home))
        assertEquals("https://chat.example.com:8443/", DeepLink.startUrl("https://chat.example.com:8443", Target.Home))
    }

    @Test
    fun conversationStartsAtTheServiceWorkerUrl() {
        // The same URL web/public/sw.js opens: /?conv=<encodeURIComponent(label)>
        assertEquals("https://chat.example.com/?conv=%23general", DeepLink.startUrl(origin, Target.Conversation("#general")))
        assertEquals("https://chat.example.com/?conv=%40bob", DeepLink.startUrl(origin, Target.Conversation("@bob")))
    }

    @Test
    fun encodeUriComponentMatchesJavaScript() {
        assertEquals("%23caf%C3%A9", DeepLink.encodeUriComponent("#café"))
        assertEquals("%23a%26b%3Dc%2Bd%3F%2F", DeepLink.encodeUriComponent("#a&b=c+d?/"))
        assertEquals("%23x-_.!~*'()", DeepLink.encodeUriComponent("#x-_.!~*'()"))
        assertEquals("%23party%F0%9F%8E%89", DeepLink.encodeUriComponent("#party\uD83C\uDF89"))
        assertEquals("%25%20", DeepLink.encodeUriComponent("% "))
        assertEquals("", DeepLink.encodeUriComponent(""))
    }

    // ------------------------------------------------------------ permalinks

    @Test
    fun messageIdRidesAlongWithTheConversation() {
        assertEquals(Target.Conversation("#general", "dsc-0f3a"), DeepLink.parse(open, "#general", "dsc-0f3a"))
        assertEquals(Target.Home, DeepLink.parse("android.intent.action.VIEW", "#general", "dsc-0f3a"))
        assertEquals(Target.Home, DeepLink.parse(open, "nope", "dsc-0f3a"))
        for (bad in listOf("", "a/b", "a b", "x\"", "id\n", "x".repeat(129))) {
            assertNull(DeepLink.validMsgid(bad))
            assertEquals(Target.Conversation("#general"), DeepLink.parse(open, "#general", bad))
        }
    }

    @Test
    fun messageStartsAtItsPermalink() {
        assertEquals(
            "https://chat.example.com/?conv=%23general#/c/%23general/m/dsc-0f3a",
            DeepLink.startUrl(origin, Target.Conversation("#general", "dsc-0f3a")),
        )
        assertEquals(
            "https://chat.example.com/?conv=%40bob#/c/%40bob/m/a%3Ab%3D1",
            DeepLink.startUrl(origin, Target.Conversation("@bob", "a:b=1")),
        )
        assertEquals(
            "https://chat.example.com/?conv=%40bob",
            DeepLink.startUrl(origin, Target.Conversation("@bob", "a/b")),
        )
    }

    @Test
    fun openScriptCarriesTheMessageId() {
        val js = DeepLink.openScript("#lab", "dsc-2")
        assertTrue(js.contains("type:'push-open',conv:c,msgid:m"))
        assertTrue(js.endsWith("(\"\\u0023lab\",\"dsc\\u002D2\")"))
        assertEquals(DeepLink.openScript("#lab"), DeepLink.openScript("#lab", "');alert(1)//"))
    }

    // ------------------------------------------------------------ open page

    @Test
    fun jsStringEscapesEverythingButAlphanumerics() {
        assertEquals("\"\\u0023general\"", DeepLink.jsString("#general"))
        assertEquals(
            "\"\\u0023a\\u0022\\u003C\\u002Fscript\\u003E\"",
            DeepLink.jsString("#a\"</script>"),
        )
        assertEquals("\"\\u0040x\\u0027\\u005C\\u2028\"", DeepLink.jsString("@x'\\\u2028"))
        assertEquals("\"\\uD83C\\uDF89\"", DeepLink.jsString("\uD83C\uDF89"))
    }

    @Test
    fun openScriptPostsThePushOpenMessage() {
        val js = DeepLink.openScript("#gen\"');alert(1)//")
        assertTrue(js.contains("type:'push-open',conv:c"))
        assertTrue(js.contains("navigator.serviceWorker"))
        assertTrue(js.endsWith("(\"\\u0023gen\\u0022\\u0027\\u0029\\u003Balert\\u00281\\u0029\\u002F\\u002F\")"))
        // Nothing from the label appears unescaped.
        assertFalse(js.contains("');alert"))
    }

    // ------------------------------------------------------------ threads

    @Test
    fun threadReplyOpensTheThread() {
        assertEquals(
            Target.Conversation("#general", "dsc-2", "dsc-1"),
            DeepLink.parse(open, "#general", "dsc-2", "dsc-1"),
        )
        // A bad root is dropped; the message still opens.
        assertEquals(Target.Conversation("#general", "dsc-2"), DeepLink.parse(open, "#general", "dsc-2", "a/b"))
        assertEquals(
            "https://chat.example.com/?conv=%23general#/c/%23general/t/dsc-1/m/dsc-2",
            DeepLink.startUrl(origin, Target.Conversation("#general", "dsc-2", "dsc-1")),
        )
        assertEquals(
            "https://chat.example.com/?conv=%23general#/c/%23general/t/dsc-1",
            DeepLink.startUrl(origin, Target.Conversation("#general", null, "dsc-1")),
        )
        // The root itself: just the thread.
        assertEquals(
            "https://chat.example.com/?conv=%23general#/c/%23general/t/dsc-1",
            DeepLink.startUrl(origin, Target.Conversation("#general", "dsc-1", "dsc-1")),
        )
    }

    @Test
    fun openScriptCarriesTheRoot() {
        val js = DeepLink.openScript("#lab", "dsc-2", "dsc-1")
        assertTrue(js.contains("type:'push-open',conv:c,msgid:m,root:r"))
        assertTrue(js.startsWith("(function(c,m,r)"))
        assertTrue(js.endsWith("(\"\\u0023lab\",\"dsc\\u002D2\",\"dsc\\u002D1\")"))
        assertTrue(DeepLink.openScript("#lab", null, "dsc-1").contains("conv:c,root:r"))
        assertEquals(DeepLink.openScript("#lab", "dsc-2"), DeepLink.openScript("#lab", "dsc-2", "');alert(1)//"))
    }
}
