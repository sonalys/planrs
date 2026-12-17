package app.planrs.android

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import java.io.File

object FileDownloadHelper {
    private const val MAX_DECODED_BYTES = 50 * 1024 * 1024

    fun sanitizeFilename(raw: String?): String {
        val clean = (raw ?: "download")
            .replace(Regex("[\\p{Cc}\\p{Cf}/\\\\:*?\"<>|]"), "_")
            .trim()
            .trim('.')
        return if (clean.isEmpty()) "download" else clean.take(180)
    }

    fun saveBase64ToDownloads(
        context: Context,
        filename: String,
        mimeType: String,
        base64Data: String
    ): Boolean {
        val safeName = sanitizeFilename(filename)
        val decoded = Base64.decode(base64Data, Base64.DEFAULT)
        if (decoded.size > MAX_DECODED_BYTES) {
            throw IllegalArgumentException("File exceeds maximum download size.")
        }
        val safeMime = mimeType.trim().ifEmpty { "application/octet-stream" }

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                put(MediaStore.Downloads.MIME_TYPE, safeMime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = context.contentResolver
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: return false
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(decoded)
                } ?: return false
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                true
            } catch (_: Exception) {
                resolver.delete(uri, null, null)
                false
            }
        } else {
            val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                ?: context.filesDir
            if (!dir.exists()) dir.mkdirs()
            val target = File(dir, safeName)
            target.writeBytes(decoded)
            true
        }
    }
}
