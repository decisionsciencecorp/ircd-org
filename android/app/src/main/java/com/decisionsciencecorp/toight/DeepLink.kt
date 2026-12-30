package com.decisionsciencecorp.toight

/**
 * Notification taps and the intents that carry them.
 *
 * A tap on a push notification starts [MainActivity] with
 * [ACTION_OPEN_CONVERSATION] and the conversation label in [EXTRA_CONV]
 * (`#channel` or `@peer`, as the sidecar's push payload names it) and the
 * message id in [EXTRA_MSGID]. The app then either
 *
 * - loads `<origin>/?conv=<label>#/c/<label>/m/<msgid>` when no page is open
 *   yet (the same URL the web client's service worker opens: the message
 *   permalink of web/public/js/core/permalink.js, with `?conv=` as the
 *   fallback), or
 * - hands both to the open page as the service worker's `push-open`
 *   message, so nothing reloads.
 *
 * A thread reply's tap also carries the thread root in [EXTRA_ROOT] and
 * opens the thread (`#/c/<label>/t/<root>/m/<msgid>`).
 *
 * Without a usable message id the tap opens the conversation alone.
 *
 * Pure JVM: callers pass the intent's fields, not the Intent.
 */
object DeepLink {
    const val ACTION_OPEN_CONVERSATION = "com.decisionsciencecorp.toight.action.OPEN_CONVERSATION"
    const val EXTRA_CONV = "conv"
    const val EXTRA_MSGID = "msgid"
    const val EXTRA_ROOT = "root"

    /** The msgid shape web/public/js/core/permalink.js accepts. */
    private val MSGID = Regex("[A-Za-z0-9._~:+=@-]{1,128}")

    /** Longest conversation label accepted (IRC channel names and nicks are far shorter). */
    const val MAX_LABEL_CHARS = 200

    sealed class Target {
        /** Open the chat at its start page (launcher, or nothing to open). */
        data object Home : Target()

        /** Open this conversation, at message [msgid] when there is one, in thread [root] when there is one. */
        data class Conversation(val label: String, val msgid: String? = null, val root: String? = null) : Target()
    }

    /**
     * What an intent asks for. Anything other than a well-formed
     * [ACTION_OPEN_CONVERSATION] intent opens [Target.Home]: the activity is
     * exported for the launcher, so other apps can send it anything.
     */
    fun parse(action: String?, conv: String?, msgid: String? = null, root: String? = null): Target {
        if (action != ACTION_OPEN_CONVERSATION) return Target.Home
        val label = validLabel(conv) ?: return Target.Home
        return Target.Conversation(label, validMsgid(msgid), validMsgid(root))
    }

    fun validMsgid(raw: String?): String? = raw?.takeIf { MSGID.matches(it) }

    /**
     * The label if it names a conversation the web client can open
     * (`#channel` or `@peer`), else null. Rejects control characters,
     * spaces, commas (never valid in IRC names), and overlong input.
     */
    fun validLabel(raw: String?): String? {
        if (raw == null) return null
        if (raw.length < 2 || raw.length > MAX_LABEL_CHARS) return null
        if (raw[0] != '#' && raw[0] != '@') return null
        if (raw.any { Character.isISOControl(it) || it == ',' || it.isWhitespace() }) return null
        if (!raw.hasValidSurrogates()) return null
        // A nick never holds '@'; "@a@b" is not a DM label.
        if (raw[0] == '@' && raw.indexOf('@', 1) >= 0) return null
        return raw
    }

    private fun String.hasValidSurrogates(): Boolean {
        var i = 0
        while (i < length) {
            val c = this[i]
            if (Character.isHighSurrogate(c)) {
                if (i + 1 >= length || !Character.isLowSurrogate(this[i + 1])) return false
                i += 2
            } else if (Character.isLowSurrogate(c)) {
                return false
            } else {
                i++
            }
        }
        return true
    }

    /** The page to load for a target on a cold start. */
    fun startUrl(origin: String, target: Target): String = when (target) {
        is Target.Home -> "$origin/"
        is Target.Conversation -> {
            val c = encodeUriComponent(target.label)
            val id = validMsgid(target.msgid)
            val root = validMsgid(target.root)
            when {
                root != null && id != null && id != root ->
                    "$origin/?conv=$c#/c/$c/t/${encodeUriComponent(root)}/m/${encodeUriComponent(id)}"
                root != null -> "$origin/?conv=$c#/c/$c/t/${encodeUriComponent(root)}"
                id != null -> "$origin/?conv=$c#/c/$c/m/${encodeUriComponent(id)}"
                else -> "$origin/?conv=$c"
            }
        }
    }

    /**
     * JavaScript that gives an open page the label exactly as the web
     * client's service worker does (`{type: "push-open", conv, msgid, root}`
     * on navigator.serviceWorker). Evaluates to true when it was delivered.
     */
    fun openScript(label: String, msgid: String? = null, root: String? = null): String {
        val id = validMsgid(msgid)
        val r = validMsgid(root)
        val params = StringBuilder("c")
        val data = StringBuilder("conv:c")
        val args = StringBuilder(jsString(label))
        if (id != null) {
            params.append(",m")
            data.append(",msgid:m")
            args.append(',').append(jsString(id))
        }
        if (r != null) {
            params.append(",r")
            data.append(",root:r")
            args.append(',').append(jsString(r))
        }
        return "(function($params){try{var sw=navigator.serviceWorker;" +
            "if(sw&&typeof MessageEvent==='function'){" +
            "sw.dispatchEvent(new MessageEvent('message',{data:{type:'push-open',$data}}));return true}" +
            "}catch(e){}return false})($args)"
    }

    /** JavaScript's encodeURIComponent, over UTF-8. */
    fun encodeUriComponent(s: String): String {
        val out = StringBuilder(s.length * 3)
        for (b in s.toByteArray(Charsets.UTF_8)) {
            val c = b.toInt() and 0xff
            val ch = c.toChar()
            if (c < 0x80 && (ch.isLetterOrDigit() || ch in "-_.!~*'()")) {
                out.append(ch)
            } else {
                out.append('%').append(HEX[c shr 4]).append(HEX[c and 0x0f])
            }
        }
        return out.toString()
    }

    /**
     * A double-quoted JavaScript string literal. Everything outside
     * `[A-Za-z0-9]` is a `\uXXXX` escape, so nothing in the label can end
     * the literal, the script, or an enclosing HTML context.
     */
    fun jsString(s: String): String {
        val out = StringBuilder(s.length * 6 + 2).append('"')
        for (ch in s) {
            if (ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9') {
                out.append(ch)
            } else {
                val c = ch.code
                out.append("\\u")
                    .append(HEX[(c shr 12) and 0xf]).append(HEX[(c shr 8) and 0xf])
                    .append(HEX[(c shr 4) and 0xf]).append(HEX[c and 0xf])
            }
        }
        return out.append('"').toString()
    }

    private val HEX = "0123456789ABCDEF".toCharArray()
}
