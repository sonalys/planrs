package app.planrs.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

class ApkConfigReaderTest {
    private fun leInt(v: Int): ByteArray =
        ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array()

    private fun leLong(v: Long): ByteArray =
        ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array()

    private fun buildSyntheticApkWithOrigin(originJson: String?): ByteArray {
        val out = ByteArrayOutputStream()
        out.write("PK\u0003\u0004dummy-entry".toByteArray(StandardCharsets.ISO_8859_1))

        val pairs = ByteArrayOutputStream()
        val fakeSig = "v2-sig".toByteArray(StandardCharsets.US_ASCII)
        pairs.write(leLong(4L + fakeSig.size))
        pairs.write(leInt(0x7109871A))
        pairs.write(fakeSig)

        if (originJson != null) {
            val payload = originJson.toByteArray(StandardCharsets.UTF_8)
            val padded = ByteArray(4084) { ' '.code.toByte() }
            System.arraycopy(payload, 0, padded, 0, payload.size)
            pairs.write(leLong(4L + padded.size))
            pairs.write(leInt(ApkConfigReader.PLANRS_APK_BLOCK_ID))
            pairs.write(padded)
        }

        val pairBytes = pairs.toByteArray()
        val blockSize = pairBytes.size.toLong() + 24L
        out.write(leLong(blockSize))
        out.write(pairBytes)
        out.write(leLong(blockSize))
        out.write("APK Sig Block 42".toByteArray(StandardCharsets.US_ASCII))

        val cdOffset = out.size()
        val cd = "PK\u0001\u0002central-directory".toByteArray(StandardCharsets.ISO_8859_1)
        out.write(cd)

        val eocd = ByteArray(22)
        System.arraycopy(leInt(0x06054B50), 0, eocd, 0, 4)
        System.arraycopy(leInt(cd.size), 0, eocd, 12, 4)
        System.arraycopy(leInt(cdOffset), 0, eocd, 16, 4)
        out.write(eocd)
        return out.toByteArray()
    }

    @Test
    fun extractsInjectedHttpsOriginFromSigningBlock() {
        val apk = buildSyntheticApkWithOrigin("""{"origin":"https://notes.example.com:8443"}""")
        assertEquals("https://notes.example.com:8443", ApkConfigReader.extractOriginFromBytes(apk))
    }

    @Test
    fun returnsNullWhenOriginPairIsAbsentOrInsecureHttp() {
        assertNull(ApkConfigReader.extractOriginFromBytes(buildSyntheticApkWithOrigin(null)))
        val insecure = buildSyntheticApkWithOrigin("""{"origin":"http://notes.example.com"}""")
        assertNull(ApkConfigReader.extractOriginFromBytes(insecure))
    }
}
