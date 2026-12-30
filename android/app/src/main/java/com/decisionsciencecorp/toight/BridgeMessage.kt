package com.decisionsciencecorp.toight

import org.json.JSONException
import org.json.JSONObject

/**
 * Messages between assets/webpush-shim.js and [PushBridge].
 *
 * Page to app: `{"id": 3, "op": "subscribe", "vapid": "<base64url>"}`, with
 * op one of [OPS]; `{"id": 4, "op": "set-delivery", "mode": "private"}`
 * with mode one of [PushMode.wire]. App to page: `{"id": 3, "ok": true, "result": ...}`,
 * `{"id": 3, "ok": false, "error": "denied"}`, or an event:
 * `{"event": "state", "permission": "granted"}`, `{"event": "resubscribe"}`.
 * The `delivery` and `set-delivery` result is [delivery]:
 * `{"mode": "standard", "standard": true, "private": false, "error": null}`.
 */
object BridgeMessage {
    const val OP_HELLO = "hello"
    const val OP_PERMISSION = "permission"
    const val OP_SUBSCRIBE = "subscribe"
    const val OP_GET = "get"
    const val OP_UNSUBSCRIBE = "unsubscribe"
    const val OP_DELIVERY = "delivery"
    const val OP_SET_DELIVERY = "set-delivery"
    val OPS = setOf(OP_HELLO, OP_PERMISSION, OP_SUBSCRIBE, OP_GET, OP_UNSUBSCRIBE, OP_DELIVERY, OP_SET_DELIVERY)

    /** Longest message accepted from the page. */
    const val MAX_CHARS = 1024

    /** A 65-byte uncompressed P-256 point, unpadded base64url. */
    private val VAPID_RE = Regex("^[A-Za-z0-9_-]{87}$")

    data class Request(val id: Int, val op: String, val vapid: String?, val mode: PushMode? = null)

    /** Parse a page message; null for anything malformed. */
    fun parse(text: String?): Request? {
        if (text == null || text.length > MAX_CHARS) return null
        val obj = try {
            JSONObject(text)
        } catch (e: JSONException) {
            return null
        }
        val id = obj.opt("id") as? Int ?: return null
        if (id < 0) return null
        val op = obj.opt("op") as? String ?: return null
        if (op !in OPS) return null
        val vapid = if (op == OP_SUBSCRIBE) {
            val v = (obj.opt("vapid") as? String)?.trimEnd('=') ?: return null
            if (!VAPID_RE.matches(v)) return null
            v
        } else {
            null
        }
        val mode = if (op == OP_SET_DELIVERY) {
            PushMode.parse(obj.opt("mode") as? String) ?: return null
        } else {
            null
        }
        return Request(id, op, vapid, mode)
    }

    fun ok(id: Int, result: Any?): String =
        JSONObject().put("id", id).put("ok", true).put("result", result ?: JSONObject.NULL).toString()

    fun error(id: Int, error: String): String =
        JSONObject().put("id", id).put("ok", false).put("error", error).toString()

    fun subscription(e: PushStore.Endpoint): JSONObject =
        JSONObject().put("endpoint", e.url).put("p256dh", e.p256dh).put("auth", e.auth).put("vapid", e.vapid)

    fun state(permission: String): String =
        JSONObject().put("event", "state").put("permission", permission).toString()

    fun delivery(s: PushChoice.State): JSONObject =
        JSONObject()
            .put("mode", s.mode.wire)
            .put("standard", s.canStandard)
            .put("private", s.canPrivate)
            .put("error", s.error ?: JSONObject.NULL)

    fun resubscribe(): String = JSONObject().put("event", "resubscribe").toString()
}
