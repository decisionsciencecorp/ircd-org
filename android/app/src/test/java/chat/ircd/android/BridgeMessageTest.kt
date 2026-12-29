package chat.ircd.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeMessageTest {
    // A 65-byte key in unpadded base64url is 87 characters.
    private val vapid = "B" + "A".repeat(86)

    @Test
    fun parsesEachOp() {
        assertEquals(BridgeMessage.Request(0, "hello", null), BridgeMessage.parse("""{"id":0,"op":"hello"}"""))
        assertEquals(BridgeMessage.Request(2, "get", null), BridgeMessage.parse("""{"id":2,"op":"get"}"""))
        assertEquals(BridgeMessage.Request(3, "permission", null), BridgeMessage.parse("""{"id":3,"op":"permission"}"""))
        assertEquals(BridgeMessage.Request(4, "unsubscribe", null), BridgeMessage.parse("""{"id":4,"op":"unsubscribe"}"""))
        assertEquals(
            BridgeMessage.Request(5, "subscribe", vapid),
            BridgeMessage.parse("""{"id":5,"op":"subscribe","vapid":"$vapid"}"""),
        )
        // Padding is tolerated, as the sidecar does.
        assertEquals(vapid, BridgeMessage.parse("""{"id":6,"op":"subscribe","vapid":"$vapid="}""")?.vapid)
    }

    @Test
    fun rejectsMalformedMessages() {
        for (m in listOf(
            null,
            "",
            "not json",
            "[1,2]",
            """{"op":"get"}""",
            """{"id":"1","op":"get"}""",
            """{"id":-1,"op":"get"}""",
            """{"id":1.5,"op":"get"}""",
            """{"id":1}""",
            """{"id":1,"op":"eval"}""",
            """{"id":1,"op":"subscribe"}""",
            """{"id":1,"op":"subscribe","vapid":"short"}""",
            """{"id":1,"op":"subscribe","vapid":"${vapid.dropLast(1)}"}""",
            """{"id":1,"op":"subscribe","vapid":"${vapid}A"}""",
            """{"id":1,"op":"subscribe","vapid":"+${vapid.drop(1)}"}""",
            """{"id":1,"op":"get","pad":"${"x".repeat(BridgeMessage.MAX_CHARS)}"}""",
        )) {
            assertNull(m, BridgeMessage.parse(m))
        }
    }

    @Test
    fun replies() {
        val ok = JSONObject(BridgeMessage.ok(3, null))
        assertEquals(3, ok.getInt("id"))
        assertTrue(ok.getBoolean("ok"))
        assertTrue(ok.isNull("result"))

        val err = JSONObject(BridgeMessage.error(4, "denied"))
        assertEquals(false, err.getBoolean("ok"))
        assertEquals("denied", err.getString("error"))

        val sub = BridgeMessage.subscription(PushStore.Endpoint("https://push.example.net/up/x", "pk", "au", vapid))
        val withSub = JSONObject(BridgeMessage.ok(5, sub)).getJSONObject("result")
        assertEquals("https://push.example.net/up/x", withSub.getString("endpoint"))
        assertEquals("pk", withSub.getString("p256dh"))
        assertEquals("au", withSub.getString("auth"))
        assertEquals(vapid, withSub.getString("vapid"))

        assertEquals("granted", JSONObject(BridgeMessage.state("granted")).getString("permission"))
        assertEquals("resubscribe", JSONObject(BridgeMessage.resubscribe()).getString("event"))
    }
}
