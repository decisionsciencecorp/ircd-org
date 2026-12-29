package chat.ircd.android

/**
 * Notification taps and the intents that carry them.
 *
 * A tap on a push notification starts [MainActivity] with
 * [ACTION_OPEN_CONVERSATION] and the conversation label in [EXTRA_CONV]
 * (`#channel` or `@peer`, as the sidecar's push payload names it). The app
 * then either
 *
 * - loads `<origin>/?conv=<label>` when no page is open yet (the same URL the
 *   web client's service worker opens, which app.js reads at start), or
 * - hands the label to the open page as the service worker's `push-open`
 *   message, so the in-memory session survives (a reload would sign out).
 *
 * The web client has no permalink routes yet; when it gets them this is the
 * one place that builds the URL.
 *
 * Pure JVM: callers pass the intent's fields, not the Intent.
 */
object DeepLink {
    const val ACTION_OPEN_CONVERSATION = "chat.ircd.android.action.OPEN_CONVERSATION"
    const val EXTRA_CONV = "conv"

    /** Longest conversation label accepted (IRC channel names and nicks are far shorter). */
    const val MAX_LABEL_CHARS = 200

    sealed class Target {
        /** Open the chat at its start page (launcher, or nothing to open). */
        data object Home : Target()

        /** Open this conversation. */
        data class Conversation(val label: String) : Target()
    }

    /**
     * What an intent asks for. Anything other than a well-formed
     * [ACTION_OPEN_CONVERSATION] intent opens [Target.Home]: the activity is
     * exported for the launcher, so other apps can send it anything.
     */
    fun parse(action: String?, conv: String?): Target {
        if (action != ACTION_OPEN_CONVERSATION) return Target.Home
        val label = validLabel(conv) ?: return Target.Home
        return Target.Conversation(label)
    }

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
        is Target.Conversation -> "$origin/?conv=${encodeUriComponent(target.label)}"
    }

    /**
     * JavaScript that gives an open page the label exactly as the web
     * client's service worker does (`{type: "push-open", conv}` on
     * navigator.serviceWorker). Evaluates to true when it was delivered.
     */
    fun openScript(label: String): String =
        "(function(c){try{var sw=navigator.serviceWorker;" +
            "if(sw&&typeof MessageEvent==='function'){" +
            "sw.dispatchEvent(new MessageEvent('message',{data:{type:'push-open',conv:c}}));return true}" +
            "}catch(e){}return false})(${jsString(label)})"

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
