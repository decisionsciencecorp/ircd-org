package com.decisionsciencecorp.toight

import org.json.JSONException
import org.json.JSONObject

/**
 * A decrypted push from the sidecar (sidecar docs/API.md, "Web Push"):
 *
 * ```json
 * {"v": 1, "kind": "dm", "conv": "@bob", "from": "bob", "msgid": "dsc-0f3a",
 *  "ts": "2026-12-28T15:04:09.870Z", "body": "only with push_preview"}
 * ```
 *
 * `kind` is `mention`, `reply` (in a thread the user follows), `dm`, or
 * `message` (a conversation set to all new messages). A thread reply also
 * names its `root`, and a tap opens the thread.
 *
 * `reminder` is one of the user's own reminders coming due: titled
 * "Reminder", with its own notification per reminder (`reminder:<id>`).
 * `conv` / `msgid` name the linked message, or are empty when there is none
 * (or it was deleted); then a tap opens the app.
 *
 * `call` is a 1:1 audio call ringing (`"call": "<32 hex>"`, `conv` is
 * `@caller`): titled "<from> is calling", one notification per call
 * (`call:<id>`); a tap opens the DM, where the ringing banner shows. The
 * call itself only works while the app is in front.
 *
 * Title and text follow the web client's service worker (web/public/sw.js,
 * notificationFor), so a push reads the same in a browser and in the app.
 */
data class PushPayload(
    val kind: String,
    /** A valid conversation label, or null when the payload has none. */
    val conv: String?,
    val from: String,
    val body: String?,
    val msgid: String?,
    /** The thread root of a reply, when the payload names a valid one. */
    val root: String? = null,
    /** The reminder id of a `reminder` push. */
    val reminder: Long? = null,
    /** The call id of a `call` push (32 lowercase hex characters). */
    val call: String? = null,
) {
    val isDm: Boolean get() = kind == "dm"
    val isReminder: Boolean get() = kind == "reminder"
    val isCall: Boolean get() = kind == "call"

    // Group DMs (`#gdm-...`) are named by the page; the raw channel name never shows.
    // A 1:1 DM (`@peer`) is titled by the sender alone, whatever the kind.
    val title: String get() = when {
        isReminder -> "Reminder"
        isCall -> "$from is calling"
        isDm || conv == null || conv.startsWith("@") -> from
        conv.startsWith("#gdm-", ignoreCase = true) -> "$from in a group message"
        else -> "$from in $conv"
    }

    val text: String get() = body ?: when {
        isReminder && conv != null ->
            "About a message in ${if (conv.startsWith("#gdm-", ignoreCase = true)) "a group message" else conv}"
        else -> KIND_TEXT[kind] ?: KIND_TEXT.getValue("mention")
    }

    /**
     * Notifications for one conversation replace each other (sw.js: tag
     * `conv:<label>`); each reminder has its own (`reminder:<id>`).
     */
    val tag: String get() = when {
        isReminder -> if (reminder != null) "reminder:$reminder" else "reminder"
        isCall -> if (call != null) "call:$call" else "call"
        conv != null -> "conv:$conv"
        else -> "chat"
    }

    companion object {
        /** Longest field kept from a payload; the sidecar sends far less. */
        const val MAX_FIELD_CHARS = 300

        /** Text when the operator keeps message previews off (sw.js KIND_TEXT). */
        val KIND_TEXT = mapOf(
            "dm" to "Sent you a message",
            "mention" to "Mentioned you",
            "reply" to "Replied in a thread",
            "message" to "New message",
            "reminder" to "You asked to be reminded",
            "call" to "Open Toight to answer",
        )

        private val CALL_ID = Regex("^[0-9a-f]{32}$")

        /** Parse UTF-8 payload bytes; null for anything that is not a JSON object. */
        fun parse(bytes: ByteArray): PushPayload? {
            if (bytes.isEmpty() || bytes.size > 4096) return null
            val obj = try {
                JSONObject(String(bytes, Charsets.UTF_8))
            } catch (e: JSONException) {
                return null
            }
            fun str(key: String): String? {
                val v = obj.opt(key) as? String ?: return null
                val clean = v.filterNot { Character.isISOControl(it) }.take(MAX_FIELD_CHARS)
                return clean.ifEmpty { null }
            }
            val kind = str("kind") ?: "mention"
            val conv = DeepLink.validLabel(str("conv"))
            return PushPayload(
                kind = kind,
                // Only a 1:1 DM can ring.
                conv = if (kind == "call" && conv?.startsWith("@") != true) null else conv,
                from = str("from") ?: "Someone",
                body = str("body"),
                msgid = str("msgid"),
                root = DeepLink.validMsgid(str("root")),
                reminder = (obj.opt("reminder") as? Number)?.toLong()?.takeIf { it > 0 },
                call = str("call")?.takeIf { CALL_ID.matches(it) },
            )
        }
    }
}
