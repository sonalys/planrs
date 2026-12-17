package app.planrs.android

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

object ApkConfigReader {
    const val PLANRS_APK_BLOCK_ID: Int = 0x504C4E52
    private val APK_SIG_BLOCK_MAGIC = "APK Sig Block 42".toByteArray(StandardCharsets.US_ASCII)
    private const val EOCD_MAGIC: Int = 0x06054B50
    private const val EOCD_MIN_LEN: Int = 22
    private const val MAX_EOCD_SCAN: Long = 22L + 65535L
    private const val MAX_SIGNING_BLOCK_BYTES: Long = 16L * 1024L * 1024L

    fun readPreconfiguredOrigin(context: Context): String? {
        val sourceDir = context.applicationInfo?.sourceDir ?: return null
        return readOriginFromFile(File(sourceDir))
    }

    fun readOriginFromFile(file: File): String? {
        if (!file.isFile || !file.canRead()) return null
        return try {
            RandomAccessFile(file, "r").use { raf ->
                val fileLen = raf.length()
                if (fileLen < EOCD_MIN_LEN) return null

                val tailLen = minOf(fileLen, MAX_EOCD_SCAN).toInt()
                val tailStart = fileLen - tailLen
                val tail = ByteArray(tailLen)
                raf.seek(tailStart)
                raf.readFully(tail)

                val eocdRel = findEocd(tail) ?: return null
                val cdOffset = readLeInt(tail, eocdRel + 16).toLong() and 0xFFFFFFFFL
                if (cdOffset < 32L || cdOffset > fileLen) return null

                val footer = ByteArray(24)
                raf.seek(cdOffset - 24L)
                raf.readFully(footer)
                for (i in 0 until 16) {
                    if (footer[8 + i] != APK_SIG_BLOCK_MAGIC[i]) return null
                }
                val blockSize = readLeLong(footer, 0)
                if (blockSize < 24L || blockSize > MAX_SIGNING_BLOCK_BYTES) return null

                val blockStart = cdOffset - (blockSize + 8L)
                if (blockStart < 0L) return null

                val header = ByteArray(8)
                raf.seek(blockStart)
                raf.readFully(header)
                if (readLeLong(header, 0) != blockSize) return null

                val pairsLen = (blockSize - 24L).toInt()
                if (pairsLen <= 0) return null
                val pairs = ByteArray(pairsLen)
                raf.readFully(pairs)
                extractOriginFromPairs(pairs)
            }
        } catch (_: Exception) {
            null
        }
    }

    fun extractOriginFromBytes(apkBytes: ByteArray): String? {
        if (apkBytes.size < EOCD_MIN_LEN) return null
        val eocdRel = findEocd(apkBytes) ?: return null
        val cdOffset = (readLeInt(apkBytes, eocdRel + 16).toLong() and 0xFFFFFFFFL).toInt()
        if (cdOffset < 32 || cdOffset > apkBytes.size) return null
        for (i in 0 until 16) {
            if (apkBytes[cdOffset - 16 + i] != APK_SIG_BLOCK_MAGIC[i]) return null
        }
        val blockSize = readLeLong(apkBytes, cdOffset - 24)
        if (blockSize < 24L || blockSize > MAX_SIGNING_BLOCK_BYTES) return null
        val blockStart = cdOffset - (blockSize + 8L).toInt()
        if (blockStart < 0 || readLeLong(apkBytes, blockStart) != blockSize) return null
        val pairs = apkBytes.copyOfRange(blockStart + 8, cdOffset - 24)
        return extractOriginFromPairs(pairs)
    }

    private fun extractOriginFromPairs(pairs: ByteArray): String? {
        var cursor = 0
        while (cursor + 12 <= pairs.size) {
            val pairLenLong = readLeLong(pairs, cursor)
            if (pairLenLong < 4L || pairLenLong > pairs.size - cursor - 8) return null
            val pairLen = pairLenLong.toInt()
            val id = readLeInt(pairs, cursor + 8)
            val valueStart = cursor + 12
            val valueEnd = cursor + 8 + pairLen
            if (id == PLANRS_APK_BLOCK_ID) {
                val raw = String(pairs, valueStart, valueEnd - valueStart, StandardCharsets.UTF_8).trim()
                val parsed = JSONObject(raw)
                val origin = parsed.optString("origin", "").trim()
                return ServerOriginStore.normalizeHttpsOrigin(origin)
            }
            cursor = valueEnd
        }
        return null
    }

    private fun findEocd(tail: ByteArray): Int? {
        if (tail.size < EOCD_MIN_LEN) return null
        val maxStart = tail.size - EOCD_MIN_LEN
        for (pos in maxStart downTo 0) {
            if (readLeInt(tail, pos) != EOCD_MAGIC) continue
            val commentLen = ((tail[pos + 20].toInt() and 0xFF) or ((tail[pos + 21].toInt() and 0xFF) shl 8))
            if (pos + EOCD_MIN_LEN + commentLen == tail.size) {
                return pos
            }
        }
        return null
    }

    private fun readLeInt(buf: ByteArray, offset: Int): Int {
        return ByteBuffer.wrap(buf, offset, 4).order(ByteOrder.LITTLE_ENDIAN).int
    }

    private fun readLeLong(buf: ByteArray, offset: Int): Long {
        return ByteBuffer.wrap(buf, offset, 8).order(ByteOrder.LITTLE_ENDIAN).long
    }
}
