package com.decisionsciencecorp.toight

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

    @Test
    fun followedThreadReply() {
        val p = parse("""{"v":1,"kind":"reply","conv":"#general","from":"alice","msgid":"dsc-2","root":"dsc-1"}""")!!
        assertEquals("alice in #general", p.title)
        assertEquals("Replied in a thread", p.text)
        assertEquals("dsc-1", p.root)
        assertEquals("dsc-2", p.msgid)
    }

    @Test
    fun replyInADmIsTitledByTheSender() {
        val p = parse("""{"v":1,"kind":"reply","conv":"@bob","from":"bob","msgid":"m2","root":"m1"}""")!!
        assertEquals("bob", p.title)
        assertEquals("Replied in a thread", p.text)
    }

    @Test
    fun everyMessageLevel() {
        val p = parse("""{"v":1,"kind":"message","conv":"#gdm-ab12","from":"carol","msgid":"m3"}""")!!
        assertEquals("carol in a group message", p.title)
        assertEquals("New message", p.text)
        assertEquals(null, p.root)
    }

    @Test
    fun reminderWithAMessage() {
        val p = parse("""{"v":1,"kind":"reminder","reminder":7,"conv":"#lab","from":"","msgid":"dsc-9","root":"dsc-1","ts":"2026-12-29T15:00:00.412Z"}""")!!
        assertEquals(true, p.isReminder)
        assertEquals("Reminder", p.title)
        assertEquals("About a message in #lab", p.text)
        assertEquals("each reminder is its own notification", "reminder:7", p.tag)
        assertEquals(7L, p.reminder)
        assertEquals("#lab", p.conv)
        assertEquals("dsc-9", p.msgid)
        assertEquals("dsc-1", p.root)
        val g = parse("""{"v":1,"kind":"reminder","reminder":8,"conv":"#gdm-ab12","from":"","msgid":"m1"}""")!!
        assertEquals("About a message in a group message", g.text)
    }

    @Test
    fun standaloneReminder() {
        val p = parse("""{"v":1,"kind":"reminder","reminder":3,"conv":"","from":"","msgid":"","body":"water the plants"}""")!!
        assertEquals("Reminder", p.title)
        assertEquals("water the plants", p.text)
        assertEquals(null, p.conv)
        assertEquals(null, p.msgid)
        assertEquals("reminder:3", p.tag)
        val bare = parse("""{"v":1,"kind":"reminder","conv":"","from":""}""")!!
        assertEquals("You asked to be reminded", bare.text)
        assertEquals("reminder", bare.tag)
        assertEquals(null, bare.reminder)
    }

    @Test
    fun badRootIsDropped() {
        val p = parse("""{"v":1,"kind":"reply","conv":"#general","from":"alice","msgid":"m2","root":"a/b"}""")!!
        assertEquals(null, p.root)
        // An unknown kind reads as a mention.
        assertEquals("Mentioned you", parse("""{"kind":"zap","conv":"#x","from":"a"}""")!!.text)
    }

    @Test
    fun incomingCall() {
        val id = "c".repeat(32)
        val p = parse("""{"v":1,"kind":"call","conv":"@alice","from":"alice","call":"$id","ts":"2026-12-30T12:00:00Z"}""")!!
        assertEquals(true, p.isCall)
        assertEquals("alice is calling", p.title)
        assertEquals("Open Toight to answer", p.text)
        assertEquals("one notification per call", "call:$id", p.tag)
        assertEquals("@alice", p.conv)
        assertEquals(id, p.call)
        // Only a DM can ring, and only a well-formed call id is kept.
        val odd = parse("""{"v":1,"kind":"call","conv":"#lab","from":"x","call":"../x"}""")!!
        assertNull(odd.conv)
        assertNull(odd.call)
        assertEquals("call", odd.tag)
    }
}
