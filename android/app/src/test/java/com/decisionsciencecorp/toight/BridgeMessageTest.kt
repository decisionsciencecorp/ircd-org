package com.decisionsciencecorp.toight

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

    @Test
    fun parsesDeliveryOps() {
        assertEquals(BridgeMessage.Request(7, "delivery", null), BridgeMessage.parse("""{"id":7,"op":"delivery"}"""))
        assertEquals(
            BridgeMessage.Request(8, "set-delivery", null, PushMode.PRIVATE),
            BridgeMessage.parse("""{"id":8,"op":"set-delivery","mode":"private"}"""),
        )
        assertEquals(
            PushMode.STANDARD,
            BridgeMessage.parse("""{"id":9,"op":"set-delivery","mode":"standard"}""")?.mode,
        )
        // Only set-delivery carries a mode.
        assertNull(BridgeMessage.parse("""{"id":9,"op":"delivery","mode":"private"}""")?.mode)
        for (m in listOf(
            """{"id":1,"op":"set-delivery"}""",
            """{"id":1,"op":"set-delivery","mode":"google"}""",
            """{"id":1,"op":"set-delivery","mode":"Private"}""",
            """{"id":1,"op":"set-delivery","mode":1}""",
            """{"id":1,"op":"set-delivery","mode":null}""",
            """{"id":1,"op":"set_delivery","mode":"private"}""",
        )) {
            assertNull(m, BridgeMessage.parse(m))
        }
    }

    @Test
    fun deliveryState() {
        val on = BridgeMessage.delivery(PushChoice.State(PushMode.STANDARD, canStandard = true, canPrivate = false, error = null))
        assertEquals("standard", on.getString("mode"))
        assertTrue(on.getBoolean("standard"))
        assertEquals(false, on.getBoolean("private"))
        assertTrue(on.isNull("error"))

        val off = BridgeMessage.delivery(PushChoice.State(PushMode.PRIVATE, false, true, "no-distributor"))
        assertEquals("private", off.getString("mode"))
        assertEquals("no-distributor", off.getString("error"))
        val wrapped = JSONObject(BridgeMessage.ok(10, off)).getJSONObject("result")
        assertEquals("private", wrapped.getString("mode"))
    }
}
