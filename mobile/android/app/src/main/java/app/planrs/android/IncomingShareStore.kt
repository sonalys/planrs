package app.planrs.android

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.Base64
import java.util.UUID
import kotlin.math.abs
import kotlin.math.round

data class IncomingShareCoordinates(
    val lat: Double,
    val lng: Double
)

data class IncomingShareItem(
    val id: String,
    val name: String,
    val mimeType: String,
    val size: Long,
    val isImage: Boolean,
    val diskName: String? = null,
    val error: String? = null,
    val coordinates: IncomingShareCoordinates? = null
)

data class IncomingShareBatch(
    val id: String,
    val createdAtMs: Long,
    val items: List<IncomingShareItem>,
    val skippedCount: Int = 0,
    val error: String? = null
)

data class IncomingShareChunk(
    val base64Data: String,
    val bytesRead: Int,
    val totalSize: Long,
    val eof: Boolean
)

data class IncomingSharePreview(
    val dataUrl: String,
    val width: Int,
    val height: Int
)

object IncomingShareStore {
    const val MAX_FILE_BYTES = 50L * 1024L * 1024L
    const val MAX_SHARE_ITEMS = 50
    const val MAX_CHUNK_BYTES = 1024 * 1024
    const val DEFAULT_CHUNK_BYTES = 512 * 1024
    const val STALE_TTL_MS = 24L * 60L * 60L * 1000L
    const val TEXT_ONLY_ERROR = "Only images and files can be shared to planrs."
    const val TOO_LARGE_ERROR = "Exceeds the 50 MiB file limit."
    const val UNREADABLE_ERROR = "Could not read this file from the source app."

    private const val STORE_DIR_NAME = "incoming_shares"
    private const val ACTIVE_FILE_NAME = "active.txt"
    private const val MANIFEST_FILE_NAME = "manifest.json"
    private const val COPY_BUFFER_BYTES = 64 * 1024
    private val SAFE_ID_PATTERN = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val SAFE_DISK_NAME_PATTERN = Regex("^item_[0-9]{1,4}\\.bin$")
    private val storeLock = Any()
    private val activeStagingIds = HashSet<String>()

    private val EXTENSION_MIME_FALLBACK = mapOf(
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "gif" to "image/gif",
        "webp" to "image/webp",
        "avif" to "image/avif",
        "svg" to "image/svg+xml",
        "bmp" to "image/bmp",
        "heic" to "image/heic",
        "heif" to "image/heif",
        "pdf" to "application/pdf",
        "txt" to "text/plain",
        "md" to "text/markdown",
        "csv" to "text/csv",
        "json" to "application/json",
        "xml" to "application/xml",
        "zip" to "application/zip",
        "gz" to "application/gzip",
        "tar" to "application/x-tar",
        "7z" to "application/x-7z-compressed",
        "mp4" to "video/mp4",
        "webm" to "video/webm",
        "mov" to "video/quicktime",
        "mp3" to "audio/mpeg",
        "wav" to "audio/wav",
        "ogg" to "audio/ogg",
        "m4a" to "audio/mp4",
        "doc" to "application/msword",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" to "application/vnd.ms-excel",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" to "application/vnd.ms-powerpoint",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    )

    private val MIME_EXTENSION_FALLBACK = mapOf(
        "image/jpeg" to "jpg",
        "image/png" to "png",
        "image/gif" to "gif",
        "image/webp" to "webp",
        "image/avif" to "avif",
        "image/svg+xml" to "svg",
        "image/bmp" to "bmp",
        "image/heic" to "heic",
        "image/heif" to "heif",
        "application/pdf" to "pdf",
        "text/plain" to "txt",
        "text/markdown" to "md",
        "text/csv" to "csv",
        "application/json" to "json",
        "application/zip" to "zip",
        "video/mp4" to "mp4",
        "video/webm" to "webm",
        "audio/mpeg" to "mp3",
        "audio/wav" to "wav",
        "audio/ogg" to "ogg",
        "audio/mp4" to "m4a"
    )

    fun storeRoot(context: Context): File = File(context.cacheDir, STORE_DIR_NAME)

    fun isShareIntent(intent: Intent?): Boolean {
        val action = intent?.action ?: return false
        return action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE
    }

    fun isValidId(value: String?): Boolean {
        return value != null && SAFE_ID_PATTERN.matches(value)
    }

    fun normalizeMimeType(raw: String?): String {
        val bare = raw?.substringBefore(';')?.trim()?.lowercase().orEmpty()
        if (bare.isEmpty() || !bare.contains('/') || bare.contains('*')) return ""
        return bare
    }

    fun extensionOf(filename: String?): String {
        val clean = filename?.trim().orEmpty()
        val lastSlash = maxOf(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
        val base = if (lastSlash >= 0) clean.substring(lastSlash + 1) else clean
        val dot = base.lastIndexOf('.')
        if (dot <= 0 || dot >= base.length - 1) return ""
        val ext = base.substring(dot + 1).lowercase()
        return if (ext.length in 1..10 && ext.all { it.isLetterOrDigit() }) ext else ""
    }

    fun mimeFromExtension(ext: String): String {
        val lower = ext.lowercase()
        if (lower.isEmpty()) return ""
        EXTENSION_MIME_FALLBACK[lower]?.let { return it }
        return try {
            normalizeMimeType(MimeTypeMap.getSingleton().getMimeTypeFromExtension(lower))
        } catch (_: Exception) {
            ""
        }
    }

    fun extensionFromMime(mimeType: String): String {
        val normalized = normalizeMimeType(mimeType)
        if (normalized.isEmpty()) return ""
        MIME_EXTENSION_FALLBACK[normalized]?.let { return it }
        return try {
            MimeTypeMap.getSingleton().getExtensionFromMimeType(normalized).orEmpty().lowercase()
        } catch (_: Exception) {
            ""
        }
    }

    fun resolveMimeType(contentType: String?, displayName: String?, intentType: String?): String {
        val resolvedContent = normalizeMimeType(contentType)
        val fromExt = mimeFromExtension(extensionOf(displayName))
        if (resolvedContent.isNotEmpty() && resolvedContent != "application/octet-stream") {
            return resolvedContent
        }
        if (fromExt.isNotEmpty()) {
            return fromExt
        }
        if (resolvedContent.isNotEmpty()) {
            return resolvedContent
        }
        val resolvedIntent = normalizeMimeType(intentType)
        if (resolvedIntent.isNotEmpty()) {
            return resolvedIntent
        }
        return "application/octet-stream"
    }

    fun resolveDisplayName(
        rawName: String?,
        uriLastSegment: String?,
        mimeType: String,
        index: Int
    ): String {
        val candidate = rawName?.trim()?.takeIf { it.isNotEmpty() }
            ?: uriLastSegment?.trim()?.takeIf { it.isNotEmpty() }
        val leaf = candidate
            ?.substringAfterLast('/')
            ?.substringAfterLast('\\')
            ?.trim()
            ?.takeIf { it.isNotEmpty() }
        val base = if (leaf != null) {
            FileDownloadHelper.sanitizeFilename(leaf)
        } else {
            val prefix = if (isImageMime(mimeType)) "shared-image" else "shared-file"
            if (index == 0) prefix else "$prefix-${index + 1}"
        }
        if (extensionOf(base).isNotEmpty()) {
            return base
        }
        val inferredExt = extensionFromMime(mimeType)
        return if (inferredExt.isNotEmpty()) {
            "$base.$inferredExt"
        } else {
            base
        }
    }

    fun isImageMime(mimeType: String): Boolean {
        return normalizeMimeType(mimeType).startsWith("image/")
    }

    fun extractContentUris(intent: Intent): List<Uri> {
        val result = LinkedHashSet<Uri>()
        val action = intent.action
        if (action == Intent.ACTION_SEND) {
            val single = getStreamExtra(intent)
            if (single != null && isAllowedUri(single)) {
                result.add(single)
            }
        } else if (action == Intent.ACTION_SEND_MULTIPLE) {
            for (uri in getStreamListExtra(intent)) {
                if (isAllowedUri(uri)) {
                    result.add(uri)
                }
            }
        }
        val clip = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                val uri = clip.getItemAt(i)?.uri
                if (uri != null && isAllowedUri(uri)) {
                    result.add(uri)
                }
            }
        }
        return result.toList()
    }

    private fun isAllowedUri(uri: Uri): Boolean {
        return "content".equals(uri.scheme, ignoreCase = true)
    }

    @Suppress("DEPRECATION")
    private fun getStreamExtra(intent: Intent): Uri? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
    }

    @Suppress("DEPRECATION")
    private fun getStreamListExtra(intent: Intent): List<Uri> {
        val list = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
        }
        return list?.filterNotNull().orEmpty()
    }

    fun copyStreamBounded(input: InputStream, target: File, maxBytes: Long = MAX_FILE_BYTES): Long {
        var total = 0L
        val buffer = ByteArray(COPY_BUFFER_BYTES)
        var exceeded = false
        try {
            FileOutputStream(target).use { out ->
                while (true) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    total += read
                    if (total > maxBytes) {
                        exceeded = true
                        break
                    }
                    out.write(buffer, 0, read)
                }
                out.flush()
            }
        } catch (error: Exception) {
            target.delete()
            throw error
        }
        if (exceeded) {
            target.delete()
            return -1L
        }
        return total
    }

    fun serializeBatch(batch: IncomingShareBatch): String {
        val root = JSONObject().apply {
            put("id", batch.id)
            put("createdAtMs", batch.createdAtMs)
            put("skippedCount", batch.skippedCount)
            if (!batch.error.isNullOrBlank()) put("error", batch.error)
            val arr = JSONArray()
            for (item in batch.items) {
                arr.put(
                    JSONObject().apply {
                        put("id", item.id)
                        put("name", item.name)
                        put("mimeType", item.mimeType)
                        put("size", item.size)
                        put("isImage", item.isImage)
                        if (!item.diskName.isNullOrBlank()) put("diskName", item.diskName)
                        if (!item.error.isNullOrBlank()) put("error", item.error)
                        if (item.coordinates != null) {
                            put(
                                "coordinates",
                                JSONObject().apply {
                                    put("lat", item.coordinates.lat)
                                    put("lng", item.coordinates.lng)
                                }
                            )
                        }
                    }
                )
            }
            put("items", arr)
        }
        return root.toString()
    }

    fun parseBatch(raw: String): IncomingShareBatch? {
        return try {
            val obj = JSONObject(raw)
            val id = obj.optString("id", "").trim()
            if (!isValidId(id)) return null
            val createdAtMs = obj.optLong("createdAtMs", 0L)
            if (createdAtMs <= 0L) return null
            val skippedCount = obj.optInt("skippedCount", 0).coerceAtLeast(0)
            val error = obj.optString("error", "").takeIf { it.isNotBlank() }
            val itemsArray = obj.optJSONArray("items") ?: JSONArray()
            val items = ArrayList<IncomingShareItem>(itemsArray.length())
            for (i in 0 until itemsArray.length()) {
                val entry = itemsArray.optJSONObject(i) ?: continue
                val itemId = entry.optString("id", "").trim()
                if (!isValidId(itemId)) continue
                val name = entry.optString("name", "").trim().ifEmpty { "shared-file" }
                val mimeType = entry.optString("mimeType", "").trim().ifEmpty { "application/octet-stream" }
                val size = entry.optLong("size", 0L).coerceAtLeast(0L)
                val isImage = entry.optBoolean("isImage", isImageMime(mimeType))
                val diskName = entry.optString("diskName", "")
                    .trim()
                    .takeIf { it.isNotEmpty() && SAFE_DISK_NAME_PATTERN.matches(it) }
                val itemError = entry.optString("error", "").takeIf { it.isNotBlank() }
                val coordsObj = entry.optJSONObject("coordinates")
                val coordinates = if (coordsObj != null && coordsObj.has("lat") && coordsObj.has("lng")) {
                    normalizeGpsCoordinates(
                        coordsObj.optDouble("lat", Double.NaN),
                        coordsObj.optDouble("lng", Double.NaN)
                    )
                } else {
                    null
                }
                items.add(
                    IncomingShareItem(
                        id = itemId,
                        name = name,
                        mimeType = mimeType,
                        size = size,
                        isImage = isImage,
                        diskName = diskName,
                        error = itemError,
                        coordinates = coordinates
                    )
                )
            }
            IncomingShareBatch(
                id = id,
                createdAtMs = createdAtMs,
                items = items,
                skippedCount = skippedCount,
                error = error
            )
        } catch (_: Exception) {
            null
        }
    }

    fun saveBatchToDir(rootDir: File, batch: IncomingShareBatch) {
        synchronized(storeLock) {
            if (!rootDir.exists()) rootDir.mkdirs()
            val batchDir = File(rootDir, batch.id)
            if (!batchDir.exists()) batchDir.mkdirs()
            val manifestFile = File(batchDir, MANIFEST_FILE_NAME)
            val tmpFile = File(batchDir, "$MANIFEST_FILE_NAME.tmp")
            tmpFile.writeText(serializeBatch(batch), Charsets.UTF_8)
            if (!tmpFile.renameTo(manifestFile)) {
                manifestFile.writeText(tmpFile.readText(Charsets.UTF_8), Charsets.UTF_8)
                tmpFile.delete()
            }
            val activeFile = File(rootDir, ACTIVE_FILE_NAME)
            val activeTmp = File(rootDir, "$ACTIVE_FILE_NAME.tmp")
            activeTmp.writeText(batch.id, Charsets.UTF_8)
            if (!activeTmp.renameTo(activeFile)) {
                activeFile.writeText(batch.id, Charsets.UTF_8)
                activeTmp.delete()
            }
            rootDir.listFiles()?.forEach { child ->
                if (child.isDirectory && child.name != batch.id) {
                    child.deleteRecursively()
                }
            }
        }
    }

    fun stageIntent(context: Context, intent: Intent): IncomingShareBatch? {
        if (!isShareIntent(intent)) return null
        val uris = extractContentUris(intent)
        val nowMs = System.currentTimeMillis()
        val shareId = UUID.randomUUID().toString()
        val rootDir = storeRoot(context)

        if (uris.isEmpty()) {
            val hasText = !intent.getCharSequenceExtra(Intent.EXTRA_TEXT).isNullOrBlank() ||
                (intent.clipData?.itemCount ?: 0) > 0
            if (!hasText) return null
            val batch = IncomingShareBatch(
                id = shareId,
                createdAtMs = nowMs,
                items = emptyList(),
                skippedCount = 0,
                error = TEXT_ONLY_ERROR
            )
            saveBatchToDir(rootDir, batch)
            return batch
        }

        val cappedUris = uris.take(MAX_SHARE_ITEMS)
        val skippedCount = (uris.size - cappedUris.size).coerceAtLeast(0)
        val batchDir = File(rootDir, shareId)
        synchronized(storeLock) {
            activeStagingIds.add(shareId)
        }
        try {
            if (!batchDir.exists()) batchDir.mkdirs()

            val resolver = context.contentResolver
            val items = ArrayList<IncomingShareItem>(cappedUris.size)
            for ((index, uri) in cappedUris.withIndex()) {
                val itemId = "item_$index"
                var queriedName: String? = null
                var queriedSize: Long = -1L
                try {
                    resolver.query(
                        uri,
                        arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                        null,
                        null,
                        null
                    )?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                                queriedName = cursor.getString(nameIdx)
                            }
                            val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                            if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                                queriedSize = cursor.getLong(sizeIdx)
                            }
                        }
                    }
                } catch (_: Exception) {
                }

                val contentType = try {
                    resolver.getType(uri)
                } catch (_: Exception) {
                    null
                }
                val mimeType = resolveMimeType(contentType, queriedName, intent.type)
                val displayName = resolveDisplayName(queriedName, uri.lastPathSegment, mimeType, index)
                val isImage = isImageMime(mimeType)

                if (queriedSize > MAX_FILE_BYTES) {
                    items.add(
                        IncomingShareItem(
                            id = itemId,
                            name = displayName,
                            mimeType = mimeType,
                            size = queriedSize,
                            isImage = isImage,
                            diskName = null,
                            error = TOO_LARGE_ERROR
                        )
                    )
                    continue
                }

                val diskName = "item_$index.bin"
                val targetFile = File(batchDir, diskName)
                try {
                    val stream = resolver.openInputStream(uri)
                    if (stream == null) {
                        items.add(
                            IncomingShareItem(
                                id = itemId,
                                name = displayName,
                                mimeType = mimeType,
                                size = queriedSize.coerceAtLeast(0L),
                                isImage = isImage,
                                diskName = null,
                                error = UNREADABLE_ERROR
                            )
                        )
                        continue
                    }
                    val copiedBytes = stream.use { copyStreamBounded(it, targetFile, MAX_FILE_BYTES) }
                    if (copiedBytes < 0L) {
                        items.add(
                            IncomingShareItem(
                                id = itemId,
                                name = displayName,
                                mimeType = mimeType,
                                size = maxOf(queriedSize, MAX_FILE_BYTES + 1L),
                                isImage = isImage,
                                diskName = null,
                                error = TOO_LARGE_ERROR
                            )
                        )
                    } else {
                        val coordinates = if (isImage && !mimeType.equals("image/svg+xml", ignoreCase = true)) {
                            readExifCoordinates(targetFile)
                        } else {
                            null
                        }
                        items.add(
                            IncomingShareItem(
                                id = itemId,
                                name = displayName,
                                mimeType = mimeType,
                                size = copiedBytes,
                                isImage = isImage,
                                diskName = diskName,
                                error = null,
                                coordinates = coordinates
                            )
                        )
                    }
                } catch (_: Exception) {
                    targetFile.delete()
                    items.add(
                        IncomingShareItem(
                            id = itemId,
                            name = displayName,
                            mimeType = mimeType,
                            size = queriedSize.coerceAtLeast(0L),
                            isImage = isImage,
                            diskName = null,
                            error = UNREADABLE_ERROR
                        )
                    )
                }
            }

            val batch = IncomingShareBatch(
                id = shareId,
                createdAtMs = nowMs,
                items = items,
                skippedCount = skippedCount,
                error = null
            )
            saveBatchToDir(rootDir, batch)
            return batch
        } finally {
            synchronized(storeLock) {
                activeStagingIds.remove(shareId)
            }
        }
    }

    fun getPending(context: Context): IncomingShareBatch? {
        return getPendingFromDir(storeRoot(context))
    }

    fun getPendingFromDir(rootDir: File, nowMs: Long = System.currentTimeMillis()): IncomingShareBatch? {
        synchronized(storeLock) {
            if (!rootDir.exists() || !rootDir.isDirectory) return null
            val activeFile = File(rootDir, ACTIVE_FILE_NAME)
            val activeId = if (activeFile.exists()) {
                try {
                    activeFile.readText(Charsets.UTF_8).trim()
                } catch (_: Exception) {
                    ""
                }
            } else {
                ""
            }
            if (!isValidId(activeId)) return null
            val batchDir = File(rootDir, activeId)
            val manifestFile = File(batchDir, MANIFEST_FILE_NAME)
            if (!manifestFile.exists()) return null
            val batch = try {
                parseBatch(manifestFile.readText(Charsets.UTF_8))
            } catch (_: Exception) {
                null
            } ?: return null
            if (nowMs - batch.createdAtMs > STALE_TTL_MS) {
                batchDir.deleteRecursively()
                activeFile.delete()
                return null
            }
            return batch
        }
    }

    fun readChunk(
        context: Context,
        shareId: String,
        itemId: String,
        offset: Long,
        length: Int
    ): IncomingShareChunk? {
        return readChunkFromDir(storeRoot(context), shareId, itemId, offset, length)
    }

    fun readChunkFromDir(
        rootDir: File,
        shareId: String,
        itemId: String,
        offset: Long,
        length: Int
    ): IncomingShareChunk? {
        if (!isValidId(shareId) || !isValidId(itemId) || offset < 0L) return null
        val file = resolveItemFile(rootDir, shareId, itemId) ?: return null
        val totalSize = file.length()
        if (offset >= totalSize) {
            return IncomingShareChunk(
                base64Data = "",
                bytesRead = 0,
                totalSize = totalSize,
                eof = true
            )
        }
        val clampedLength = length.coerceIn(1, MAX_CHUNK_BYTES)
        val toRead = minOf(clampedLength.toLong(), totalSize - offset).toInt()
        val buffer = ByteArray(toRead)
        var filled = 0
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            while (filled < toRead) {
                val n = raf.read(buffer, filled, toRead - filled)
                if (n <= 0) break
                filled += n
            }
        }
        val slice = if (filled == buffer.size) buffer else buffer.copyOf(filled)
        val encoded = Base64.getEncoder().encodeToString(slice)
        val eof = offset + filled >= totalSize
        return IncomingShareChunk(
            base64Data = encoded,
            bytesRead = filled,
            totalSize = totalSize,
            eof = eof
        )
    }

    fun readPreview(
        context: Context,
        shareId: String,
        itemId: String,
        maxDimension: Int = 240
    ): IncomingSharePreview? {
        if (!isValidId(shareId) || !isValidId(itemId)) return null
        val rootDir = storeRoot(context)
        val item = resolveItem(rootDir, shareId, itemId) ?: return null
        if (!item.isImage || item.mimeType.equals("image/svg+xml", ignoreCase = true)) {
            return null
        }
        val file = resolveItemFile(rootDir, shareId, itemId) ?: return null
        val clampedMax = maxDimension.coerceIn(64, 512)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        val rawWidth = bounds.outWidth
        val rawHeight = bounds.outHeight
        if (rawWidth <= 0 || rawHeight <= 0) return null

        val sampleSize = computeInSampleSize(rawWidth, rawHeight, clampedMax)
        val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
        val decoded = BitmapFactory.decodeFile(file.absolutePath, decodeOpts) ?: return null
        var current: Bitmap = decoded
        try {
            val orientation = readExifOrientation(file)
            val rotated = applyExifOrientation(current, orientation)
            if (rotated !== current) {
                current.recycle()
                current = rotated
            }
            val longest = maxOf(current.width, current.height)
            if (longest > clampedMax && longest > 0) {
                val scale = clampedMax.toFloat() / longest.toFloat()
                val targetW = maxOf(1, (current.width * scale).toInt())
                val targetH = maxOf(1, (current.height * scale).toInt())
                val scaled = Bitmap.createScaledBitmap(current, targetW, targetH, true)
                if (scaled !== current) {
                    current.recycle()
                    current = scaled
                }
            }
            val output = ByteArrayOutputStream()
            val usePng = current.hasAlpha()
            val format = if (usePng) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
            val quality = if (usePng) 100 else 80
            if (!current.compress(format, quality, output)) return null
            val mime = if (usePng) "image/png" else "image/jpeg"
            val encoded = Base64.getEncoder().encodeToString(output.toByteArray())
            val swapped = orientation == ExifInterface.ORIENTATION_ROTATE_90 ||
                orientation == ExifInterface.ORIENTATION_ROTATE_270 ||
                orientation == ExifInterface.ORIENTATION_TRANSPOSE ||
                orientation == ExifInterface.ORIENTATION_TRANSVERSE
            return IncomingSharePreview(
                dataUrl = "data:$mime;base64,$encoded",
                width = if (swapped) rawHeight else rawWidth,
                height = if (swapped) rawWidth else rawHeight
            )
        } finally {
            if (!current.isRecycled) current.recycle()
        }
    }

    fun computeInSampleSize(width: Int, height: Int, targetMax: Int): Int {
        var sample = 1
        var halfW = width / 2
        var halfH = height / 2
        while (halfW >= targetMax || halfH >= targetMax) {
            sample *= 2
            halfW /= 2
            halfH /= 2
        }
        return sample
    }

    private fun roundCoordinate(value: Double): Double {
        val rounded = round(value * 1_000_000.0) / 1_000_000.0
        return if (rounded == 0.0) 0.0 else rounded
    }

    fun normalizeGpsCoordinates(lat: Double, lng: Double): IncomingShareCoordinates? {
        if (!lat.isFinite() || !lng.isFinite()) return null
        if (lat < -90.0 || lat > 90.0 || lng < -180.0 || lng > 180.0) return null
        if (abs(lat) < 1e-6 && abs(lng) < 1e-6) return null
        val roundedLat = roundCoordinate(lat)
        val roundedLng = roundCoordinate(lng)
        if (abs(roundedLat) < 1e-6 && abs(roundedLng) < 1e-6) return null
        return IncomingShareCoordinates(lat = roundedLat, lng = roundedLng)
    }

    private fun parseExifRational(token: String): Double? {
        val clean = token.trim { it <= ' ' || it == '\u0000' }
        if (clean.isEmpty()) return null
        val slash = clean.indexOf('/')
        if (slash < 0) {
            val parsed = clean.toDoubleOrNull() ?: return null
            return if (parsed.isFinite() && parsed >= 0.0) parsed else null
        }
        if (clean.indexOf('/', slash + 1) >= 0) return null
        val numerator = clean.substring(0, slash).trim().toDoubleOrNull() ?: return null
        val denominator = clean.substring(slash + 1).trim().toDoubleOrNull() ?: return null
        if (!numerator.isFinite() || !denominator.isFinite() || numerator < 0.0 || denominator <= 0.0) {
            return null
        }
        val value = numerator / denominator
        return if (value.isFinite() && value >= 0.0) value else null
    }

    private fun parseExifDms(raw: String?): Double? {
        val clean = raw?.trim { it <= ' ' || it == '\u0000' }.orEmpty()
        if (clean.isEmpty()) return null
        val parts = clean.split(',')
        if (parts.isEmpty() || parts.size > 3) return null
        val values = DoubleArray(parts.size)
        for (i in parts.indices) {
            val parsed = parseExifRational(parts[i]) ?: return null
            values[i] = parsed
        }
        val degrees = values[0]
        val minutes = if (values.size > 1) values[1] else 0.0
        val seconds = if (values.size > 2) values[2] else 0.0
        if (minutes > 60.0 || seconds > 60.0) return null
        return degrees + (minutes / 60.0) + (seconds / 3600.0)
    }

    fun parseExifGpsCoordinates(
        latRaw: String?,
        latRef: String?,
        lngRaw: String?,
        lngRef: String?
    ): IncomingShareCoordinates? {
        val cleanLatRef = latRef?.trim { it <= ' ' || it == '\u0000' }?.uppercase().orEmpty()
        val cleanLngRef = lngRef?.trim { it <= ' ' || it == '\u0000' }?.uppercase().orEmpty()
        if (cleanLatRef != "N" && cleanLatRef != "S") return null
        if (cleanLngRef != "E" && cleanLngRef != "W") return null
        val latMag = parseExifDms(latRaw) ?: return null
        val lngMag = parseExifDms(lngRaw) ?: return null
        val lat = if (cleanLatRef == "S") -latMag else latMag
        val lng = if (cleanLngRef == "W") -lngMag else lngMag
        return normalizeGpsCoordinates(lat, lng)
    }

    fun readExifCoordinates(file: File): IncomingShareCoordinates? {
        return try {
            val exif = ExifInterface(file.absolutePath)
            val fromTags = parseExifGpsCoordinates(
                exif.getAttribute(ExifInterface.TAG_GPS_LATITUDE),
                exif.getAttribute(ExifInterface.TAG_GPS_LATITUDE_REF),
                exif.getAttribute(ExifInterface.TAG_GPS_LONGITUDE),
                exif.getAttribute(ExifInterface.TAG_GPS_LONGITUDE_REF)
            )
            if (fromTags != null) return fromTags
            readExifLatLongFallback(exif)
        } catch (_: Exception) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun readExifLatLongFallback(exif: ExifInterface): IncomingShareCoordinates? {
        val latLong = FloatArray(2)
        if (!exif.getLatLong(latLong)) return null
        return normalizeGpsCoordinates(latLong[0].toDouble(), latLong[1].toDouble())
    }

    private fun readExifOrientation(file: File): Int {
        return try {
            ExifInterface(file.absolutePath).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            )
        } catch (_: Exception) {
            ExifInterface.ORIENTATION_NORMAL
        }
    }

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> {
                matrix.setRotate(180f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.setRotate(90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.setRotate(-90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(-90f)
            else -> return bitmap
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    }

    private fun resolveItem(rootDir: File, shareId: String, itemId: String): IncomingShareItem? {
        val batchDir = File(rootDir, shareId)
        val manifestFile = File(batchDir, MANIFEST_FILE_NAME)
        if (!manifestFile.exists()) return null
        val batch = try {
            parseBatch(manifestFile.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            null
        } ?: return null
        return batch.items.firstOrNull { it.id == itemId }
    }

    private fun resolveItemFile(rootDir: File, shareId: String, itemId: String): File? {
        val item = resolveItem(rootDir, shareId, itemId) ?: return null
        val diskName = item.diskName ?: return null
        if (!SAFE_DISK_NAME_PATTERN.matches(diskName)) return null
        val file = File(File(rootDir, shareId), diskName)
        return if (file.exists() && file.isFile) file else null
    }

    fun clearShare(context: Context, shareId: String? = null) {
        clearShareFromDir(storeRoot(context), shareId)
    }

    fun clearAll(context: Context) {
        clearShareFromDir(storeRoot(context), null)
    }

    fun clearShareFromDir(rootDir: File, shareId: String? = null) {
        synchronized(storeLock) {
            if (!rootDir.exists()) return
            if (shareId == null) {
                rootDir.deleteRecursively()
                return
            }
            if (!isValidId(shareId)) return
            val batchDir = File(rootDir, shareId)
            batchDir.deleteRecursively()
            val activeFile = File(rootDir, ACTIVE_FILE_NAME)
            if (activeFile.exists()) {
                val activeId = try {
                    activeFile.readText(Charsets.UTF_8).trim()
                } catch (_: Exception) {
                    ""
                }
                if (activeId == shareId) {
                    activeFile.delete()
                }
            }
        }
    }

    fun cleanupStale(context: Context) {
        cleanupStaleInDir(storeRoot(context))
    }

    fun cleanupStaleInDir(rootDir: File, nowMs: Long = System.currentTimeMillis()) {
        synchronized(storeLock) {
            if (!rootDir.exists() || !rootDir.isDirectory) return
            val activeFile = File(rootDir, ACTIVE_FILE_NAME)
            val activeId = if (activeFile.exists()) {
                try {
                    activeFile.readText(Charsets.UTF_8).trim()
                } catch (_: Exception) {
                    ""
                }
            } else {
                ""
            }
            var activeStillValid = false
            rootDir.listFiles()?.forEach { child ->
                if (!child.isDirectory) return@forEach
                if (activeStagingIds.contains(child.name)) return@forEach
                val manifest = File(child, MANIFEST_FILE_NAME)
                val batch = if (manifest.exists()) {
                    try {
                        parseBatch(manifest.readText(Charsets.UTF_8))
                    } catch (_: Exception) {
                        null
                    }
                } else {
                    null
                }
                val expired = if (batch != null) {
                    nowMs - batch.createdAtMs > STALE_TTL_MS
                } else {
                    !manifest.exists() && nowMs - child.lastModified() > STALE_TTL_MS || manifest.exists()
                }
                if (expired) {
                    child.deleteRecursively()
                } else if (child.name == activeId) {
                    activeStillValid = true
                }
            }
            if (!activeStillValid && activeFile.exists()) {
                activeFile.delete()
            }
        }
    }
}
