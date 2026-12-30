package com.decisionsciencecorp.toight

import java.io.StringReader
import java.net.URI
import java.net.URISyntaxException
import java.util.Locale
import java.util.Properties

/**
 * Runtime config the operator writes on the device (README.md, "Runtime
 * config"). Java properties format:
 *
 * ```
 * origin=https://chat.example.com
 * unifiedpush_distributor=io.heckel.ntfy
 * ```
 *
 * Pure JVM: no android.* types, so it is unit tested.
 */
data class ChatConfig(
    /** `https://host[:port]`, no path, lower-case host. */
    val origin: String,
    /** Package name of the preferred UnifiedPush distributor, or null. */
    val distributor: String?,
) {
    companion object {
        /** File name, in the app's external and internal files directories. */
        const val FILE_NAME = "toight.properties"
        /** Larger files are refused unread. */
        const val MAX_BYTES = 16 * 1024

        const val KEY_ORIGIN = "origin"
        const val KEY_DISTRIBUTOR = "unifiedpush_distributor"
        val KNOWN_KEYS = setOf(KEY_ORIGIN, KEY_DISTRIBUTOR)

        private val PACKAGE_RE = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")

        /** Parse the file text. Unknown keys are ignored (see [Result.ignored]). */
        fun parse(text: String): Result {
            if (text.length > MAX_BYTES) return Result.Invalid("the config file is larger than $MAX_BYTES bytes")
            val props = Properties()
            try {
                props.load(StringReader(text))
            } catch (e: IllegalArgumentException) {
                return Result.Invalid("the config file is not a valid properties file")
            }
            val raw = props.getProperty(KEY_ORIGIN)?.trim().orEmpty()
            if (raw.isEmpty()) return Result.Invalid("'$KEY_ORIGIN' is missing")
            val origin = normalizeOrigin(raw) ?: return Result.Invalid(
                "'$KEY_ORIGIN' must be an https:// origin with no path, query, or user name, e.g. https://chat.example.com",
            )
            val dist = props.getProperty(KEY_DISTRIBUTOR)?.trim().orEmpty()
            if (dist.isNotEmpty() && !PACKAGE_RE.matches(dist)) {
                return Result.Invalid("'$KEY_DISTRIBUTOR' must be an Android package name")
            }
            val ignored = props.stringPropertyNames().filter { it !in KNOWN_KEYS }.sorted()
            return Result.Ok(ChatConfig(origin, dist.ifEmpty { null }), ignored)
        }

        /**
         * `https://Host:443/` to `https://host`, or null for anything that is
         * not a bare https origin. A trailing `/` is allowed; any other path,
         * a query, a fragment, or user info is not.
         */
        fun normalizeOrigin(raw: String): String? {
            if (raw.any { it.isWhitespace() || it.code < 0x20 }) return null
            val uri = try {
                URI(raw)
            } catch (e: URISyntaxException) {
                return null
            }
            if (!"https".equals(uri.scheme, ignoreCase = true)) return null
            if (uri.isOpaque || uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return null
            val path = uri.rawPath.orEmpty()
            if (path != "" && path != "/") return null
            val host = uri.host?.lowercase(Locale.ROOT) ?: return null
            if (host.isEmpty() || host.startsWith(".") || host.endsWith(".")) return null
            val port = uri.port
            if (port == 0 || port > 65535) return null
            return if (port == -1 || port == 443) "https://$host" else "https://$host:$port"
        }

        /** Whether `url` is on `origin` (scheme, host, and port all match). */
        fun sameOrigin(origin: String, url: String?): Boolean {
            if (url.isNullOrEmpty()) return false
            val uri = try {
                URI(url)
            } catch (e: URISyntaxException) {
                return false
            }
            if (!"https".equals(uri.scheme, ignoreCase = true) || uri.rawUserInfo != null) return false
            val host = uri.host?.lowercase(Locale.ROOT) ?: return false
            val port = if (uri.port == -1) 443 else uri.port
            val here = if (port == 443) "https://$host" else "https://$host:$port"
            return here == origin
        }
    }

    sealed class Result {
        data class Ok(val config: ChatConfig, val ignored: List<String>) : Result()
        data class Invalid(val reason: String) : Result()
    }
}
