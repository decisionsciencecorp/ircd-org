package chat.ircd.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PushPayloadTest {
    private fun parse(json: String) = PushPayload.parse(json.toByteArray(Charsets.UTF_8))

    @Test
    fun directMessage() {
        val p = parse("""{"v":1,"kind":"dm","conv":"@bob","from":"bob","msgid":"dsc-0f3a","ts":"2026-12-28T15:04:09.870Z"}""")!!
        assertEquals("@bob", p.conv)
        assertEquals("bob", p.title)
        assertEquals("Sent you a message", p.text)
        assertEquals("conv:@bob", p.tag)
        assertEquals("dsc-0f3a", p.msgid)
    }

    @Test
    fun channelMention() {
        val p = parse("""{"v":1,"kind":"mention","conv":"#general","from":"alice"}""")!!
        assertEquals("alice in #general", p.title)
        assertEquals("Mentioned you", p.text)
        assertEquals("conv:#general", p.tag)
    }

    @Test
    fun groupDmHidesItsChannelName() {
        val p = parse("""{"v":1,"kind":"mention","conv":"#gdm-abc123","from":"alice"}""")!!
        assertEquals("alice in a group message", p.title)
        assertEquals("#gdm-abc123", p.conv)
    }

    @Test
    fun previewBodyWhenTheOperatorAllowsIt() {
        val p = parse("""{"kind":"mention","conv":"#general","from":"alice","body":"hi\u0007 there"}""")!!
        assertEquals("hi there", p.text)
    }

    @Test
    fun badConversationLabelStillNotifiesButOpensHome() {
        val p = parse("""{"kind":"mention","conv":"general","from":"alice"}""")!!
        assertNull(p.conv)
        assertEquals("alice", p.title)
        assertEquals("chat", p.tag)
    }

    @Test
    fun missingFields() {
        val p = parse("{}")!!
        assertEquals("Someone", p.title)
        assertEquals("Mentioned you", p.text)
        assertNull(p.conv)
    }

    @Test
    fun notAnObject() {
        assertNull(PushPayload.parse(ByteArray(0)))
        assertNull(parse("not json"))
        assertNull(parse("[1]"))
        assertNull(PushPayload.parse(ByteArray(5000) { 'x'.code.toByte() }))
    }
}
