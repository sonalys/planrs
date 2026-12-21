package app.planrs.android

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.file.Files
import java.util.Base64

class IncomingShareStoreTest {
    @Test
    fun resolvesMimeTypesAndDisplayNamesWithSafeExtensions() {
        assertEquals("image/jpeg", IncomingShareStore.resolveMimeType("image/jpeg; charset=binary", "photo", "image/*"))
        assertEquals("application/pdf", IncomingShareStore.resolveMimeType("application/octet-stream", "invoice.PDF", "*/*"))
        assertEquals("text/markdown", IncomingShareStore.resolveMimeType(null, "notes.md", "text/*"))
        assertEquals("image/png", IncomingShareStore.resolveMimeType(null, "unnamed", "image/png"))
        assertEquals("application/octet-stream", IncomingShareStore.resolveMimeType("*/*", "blob", "*/*"))

        assertEquals("vacation.jpg", IncomingShareStore.resolveDisplayName("vacation.jpg", null, "image/jpeg", 0))
        assertEquals("1000012345.jpg", IncomingShareStore.resolveDisplayName("1000012345", null, "image/jpeg", 0))
        assertEquals("shared-image.png", IncomingShareStore.resolveDisplayName(null, null, "image/png", 0))
        assertEquals("shared-file-2.pdf", IncomingShareStore.resolveDisplayName("   ", null, "application/pdf", 1))
        assertEquals("name.txt", IncomingShareStore.resolveDisplayName("../safe/name.txt", null, "text/plain", 0))
        assertEquals("my_file.txt", IncomingShareStore.resolveDisplayName("my:file.txt", null, "text/plain", 0))
    }

    @Test
    fun copyStreamBoundedEnforcesMaxByteLimit() {
        val dir = Files.createTempDirectory("planrs-share-copy-test").toFile()
        try {
            val okTarget = File(dir, "ok.bin")
            val payload = ByteArray(1024) { (it % 251).toByte() }
            val written = IncomingShareStore.copyStreamBounded(ByteArrayInputStream(payload), okTarget, 1024)
            assertEquals(1024L, written)
            assertArrayEquals(payload, okTarget.readBytes())

            val bigTarget = File(dir, "big.bin")
            val oversized = ByteArray(1025) { 7 }
            val rejected = IncomingShareStore.copyStreamBounded(ByteArrayInputStream(oversized), bigTarget, 1024)
            assertEquals(-1L, rejected)
            assertFalse(bigTarget.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun roundTripsBatchManifestStreamsChunksAndRejectsTraversal() {
        val root = Files.createTempDirectory("planrs-share-store-test").toFile()
        try {
            val shareId = "share-batch-1"
            val batchDir = File(root, shareId).apply { mkdirs() }
            val rawBytes = ByteArray(10_000) { ((it * 31) % 256).toByte() }
            File(batchDir, "item_0.bin").writeBytes(rawBytes)

            val batch = IncomingShareBatch(
                id = shareId,
                createdAtMs = 1_700_000_000_000L,
                items = listOf(
                    IncomingShareItem(
                        id = "item_0",
                        name = "receipt.pdf",
                        mimeType = "application/pdf",
                        size = rawBytes.size.toLong(),
                        isImage = false,
                        diskName = "item_0.bin",
                        error = null
                    ),
                    IncomingShareItem(
                        id = "item_1",
                        name = "huge.mov",
                        mimeType = "video/quicktime",
                        size = IncomingShareStore.MAX_FILE_BYTES + 10L,
                        isImage = false,
                        diskName = null,
                        error = IncomingShareStore.TOO_LARGE_ERROR
                    )
                ),
                skippedCount = 2,
                error = null
            )

            IncomingShareStore.saveBatchToDir(root, batch)
            val loaded = IncomingShareStore.getPendingFromDir(root, nowMs = 1_700_000_100_000L)
            assertEquals(batch, loaded)

            val reassembled = ByteArrayOutputStream()
            var offset = 0L
            var chunkCalls = 0
            while (true) {
                val chunk = IncomingShareStore.readChunkFromDir(root, shareId, "item_0", offset, 3000)
                assertNotNull(chunk)
                chunk!!
                chunkCalls += 1
                assertEquals(rawBytes.size.toLong(), chunk.totalSize)
                val decoded = Base64.getDecoder().decode(chunk.base64Data)
                assertEquals(chunk.bytesRead, decoded.size)
                reassembled.write(decoded)
                offset += chunk.bytesRead
                if (chunk.eof) break
            }
            assertEquals(4, chunkCalls)
            assertArrayEquals(rawBytes, reassembled.toByteArray())

            val atEnd = IncomingShareStore.readChunkFromDir(root, shareId, "item_0", rawBytes.size.toLong(), 1024)
            assertNotNull(atEnd)
            assertTrue(atEnd!!.eof)
            assertEquals(0, atEnd.bytesRead)

            assertNull(IncomingShareStore.readChunkFromDir(root, "../evil", "item_0", 0, 1024))
            assertNull(IncomingShareStore.readChunkFromDir(root, shareId, "../item_0", 0, 1024))
            assertNull(IncomingShareStore.readChunkFromDir(root, shareId, "item_1", 0, 1024))
            assertNull(IncomingShareStore.readChunkFromDir(root, shareId, "item_0", -1, 1024))

            IncomingShareStore.clearShareFromDir(root, shareId)
            assertNull(IncomingShareStore.getPendingFromDir(root, nowMs = 1_700_000_100_000L))
            assertFalse(batchDir.exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun cleansUpExpiredAndSupersededBatchesAndComputesSampleSize() {
        val root = Files.createTempDirectory("planrs-share-cleanup-test").toFile()
        try {
            val first = IncomingShareBatch(
                id = "batch-old",
                createdAtMs = 1_000_000L,
                items = emptyList(),
                error = IncomingShareStore.TEXT_ONLY_ERROR
            )
            val second = IncomingShareBatch(
                id = "batch-new",
                createdAtMs = 2_000_000L,
                items = emptyList(),
                error = IncomingShareStore.TEXT_ONLY_ERROR
            )
            IncomingShareStore.saveBatchToDir(root, first)
            assertTrue(File(root, "batch-old").exists())

            IncomingShareStore.saveBatchToDir(root, second)
            assertFalse(File(root, "batch-old").exists())
            assertTrue(File(root, "batch-new").exists())

            val stillFresh = IncomingShareStore.getPendingFromDir(root, nowMs = 2_000_000L + 60_000L)
            assertNotNull(stillFresh)
            assertEquals("batch-new", stillFresh!!.id)

            IncomingShareStore.cleanupStaleInDir(root, nowMs = 2_000_000L + IncomingShareStore.STALE_TTL_MS + 1L)
            assertFalse(File(root, "batch-new").exists())
            assertNull(IncomingShareStore.getPendingFromDir(root, nowMs = 2_000_000L + IncomingShareStore.STALE_TTL_MS + 1L))
        } finally {
            root.deleteRecursively()
        }

        assertEquals(1, IncomingShareStore.computeInSampleSize(240, 240, 240))
        assertEquals(4, IncomingShareStore.computeInSampleSize(1000, 800, 240))
        assertEquals(16, IncomingShareStore.computeInSampleSize(4000, 3000, 240))
    }
}
