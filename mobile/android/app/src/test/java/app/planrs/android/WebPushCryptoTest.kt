package app.planrs.android.push

import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class WebPushCryptoTest {
    private fun hkdfExtract(salt: ByteArray, ikm: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(salt, "HmacSHA256"))
        return mac.doFinal(ikm)
    }

    private fun hkdfExpand(prk: ByteArray, info: ByteArray, len: Int): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        mac.update(info)
        mac.update(0x01.toByte())
        return mac.doFinal().copyOf(len)
    }

    private fun encryptAes128GcmForTest(
        uaPublicBytes: ByteArray,
        authSecret: ByteArray,
        plaintext: ByteArray
    ): ByteArray {
        val rng = SecureRandom()
        val salt = ByteArray(16).also { rng.nextBytes(it) }
        val asPair = WebPushCrypto.generateP256KeyPair()
        val asPublicBytes = WebPushCrypto.uncompressedPublicKeyBytes(asPair.public)
        val uaPublic = WebPushCrypto.decodeUncompressedPublicKey(uaPublicBytes)

        val agreement = KeyAgreement.getInstance("ECDH")
        agreement.init(asPair.private)
        agreement.doPhase(uaPublic, true)
        val ecdhSecret = agreement.generateSecret()

        val keyInfo = "WebPush: info\u0000".toByteArray(Charsets.US_ASCII) + uaPublicBytes + asPublicBytes
        val prkKey = hkdfExtract(authSecret, ecdhSecret)
        val ikm = hkdfExpand(prkKey, keyInfo, 32)
        val prk = hkdfExtract(salt, ikm)
        val cek = hkdfExpand(prk, "Content-Encoding: aes128gcm\u0000".toByteArray(Charsets.US_ASCII), 16)
        val nonce = hkdfExpand(prk, "Content-Encoding: nonce\u0000".toByteArray(Charsets.US_ASCII), 12)

        val padded = plaintext + byteArrayOf(0x02)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(cek, "AES"), GCMParameterSpec(128, nonce))
        val sealed = cipher.doFinal(padded)

        val rs = ByteBuffer.allocate(4).order(ByteOrder.BIG_ENDIAN).putInt(4096).array()
        return salt + rs + byteArrayOf(65) + asPublicBytes + sealed
    }

    @Test
    fun decryptsRfc8291Aes128GcmPayload() {
        val uaPair = WebPushCrypto.generateP256KeyPair()
        val uaPublicBytes = WebPushCrypto.uncompressedPublicKeyBytes(uaPair.public)
        val authSecret = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val message = """{"title":"planrs","body":"Mention in Roadmap","tag":"notif:1","url":"/#/p/abc"}"""

        val encrypted = encryptAes128GcmForTest(uaPublicBytes, authSecret, message.toByteArray(Charsets.UTF_8))
        val decrypted = WebPushCrypto.decryptAes128Gcm(uaPair.private, uaPublicBytes, authSecret, encrypted)
        assertEquals(message, String(decrypted, Charsets.UTF_8))
    }
}
