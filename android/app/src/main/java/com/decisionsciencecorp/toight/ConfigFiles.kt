package com.decisionsciencecorp.toight

import android.content.Context
import android.net.Uri
import java.io.File
import java.io.IOException

/**
 * Where the runtime config lives on the device (README.md, "Runtime config"):
 *
 * 1. `<external files>/toight.properties`, i.e.
 *    `/sdcard/Android/data/<applicationId>/files/toight.properties`, which
 *    the operator writes with `adb push` or an MDM. Wins when present.
 * 2. `<internal files>/toight.properties`, a copy the app makes when the
 *    user picks a file on the setup screen.
 */
class ConfigFiles(private val context: Context) {
    sealed class Loaded {
        data class Ok(val config: ChatConfig, val path: String) : Loaded()
        data class Missing(val externalPath: String) : Loaded()
        data class Invalid(val path: String, val reason: String) : Loaded()
    }

    val external: File? get() = context.getExternalFilesDir(null)?.let { File(it, ChatConfig.FILE_NAME) }
    val internal: File get() = File(context.filesDir, ChatConfig.FILE_NAME)

    fun load(): Loaded {
        val ext = external
        val file = listOfNotNull(ext, internal).firstOrNull { it.isFile }
            ?: return Loaded.Missing(ext?.absolutePath ?: "Android/data/${context.packageName}/files/${ChatConfig.FILE_NAME}")
        val text = try {
            if (file.length() > ChatConfig.MAX_BYTES) {
                return Loaded.Invalid(file.absolutePath, "the file is larger than ${ChatConfig.MAX_BYTES} bytes")
            }
            file.readText(Charsets.UTF_8)
        } catch (e: IOException) {
            return Loaded.Invalid(file.absolutePath, "the file could not be read")
        } catch (e: SecurityException) {
            return Loaded.Invalid(file.absolutePath, "the file could not be read")
        }
        return when (val r = ChatConfig.parse(text)) {
            is ChatConfig.Result.Ok -> Loaded.Ok(r.config, file.absolutePath)
            is ChatConfig.Result.Invalid -> Loaded.Invalid(file.absolutePath, r.reason)
        }
    }

    /** Copy a picked file to internal storage if it parses; null on success, else the reason. */
    fun import(uri: Uri): String? {
        val bytes = try {
            context.contentResolver.openInputStream(uri)?.use { input ->
                val buf = ByteArray(ChatConfig.MAX_BYTES + 1)
                var n = 0
                while (n < buf.size) {
                    val r = input.read(buf, n, buf.size - n)
                    if (r < 0) break
                    n += r
                }
                buf.copyOf(n)
            } ?: return "the file could not be opened"
        } catch (e: IOException) {
            return "the file could not be read"
        } catch (e: SecurityException) {
            return "the file could not be read"
        }
        if (bytes.size > ChatConfig.MAX_BYTES) return "the file is larger than ${ChatConfig.MAX_BYTES} bytes"
        val text = String(bytes, Charsets.UTF_8)
        (ChatConfig.parse(text) as? ChatConfig.Result.Invalid)?.let { return it.reason }
        return try {
            val tmp = File(context.filesDir, "${ChatConfig.FILE_NAME}.tmp")
            tmp.writeText(text, Charsets.UTF_8)
            if (!tmp.renameTo(internal)) "the file could not be saved" else null
        } catch (e: IOException) {
            "the file could not be saved"
        }
    }
}
