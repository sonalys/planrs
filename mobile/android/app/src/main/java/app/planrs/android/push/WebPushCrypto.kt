package app.planrs.android.push

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.PublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

object WebPushCrypto {
    private const val SALT_LEN = 16
    private const val UNCOMPRESSED_P256_LEN = 65
    private const val AUTH_SECRET_LEN = 16
    private const val GCM_TAG_BITS = 128

    fun generateP256KeyPair(): KeyPair {
        val generator = KeyPairGenerator.getInstance("EC")
        generator.initialize(ECGenParameterSpec("secp256r1"))
        return generator.generateKeyPair()
    }

    fun uncompressedPublicKeyBytes(publicKey: PublicKey): ByteArray {
        val ecKey = publicKey as java.security.interfaces.ECPublicKey
        val point = ecKey.w
        val x = toFixed32(point.affineX)
        val y = toFixed32(point.affineY)
        val out = ByteArray(UNCOMPRESSED_P256_LEN)
        out[0] = 0x04
        System.arraycopy(x, 0, out, 1, 32)
        System.arraycopy(y, 0, out, 33, 32)
        return out
    }

    fun decodeUncompressedPublicKey(raw: ByteArray): PublicKey {
        require(raw.size == UNCOMPRESSED_P256_LEN && raw[0] == 0x04.toByte()) {
            "Invalid P-256 uncompressed public key"
        }
        val x = BigInteger(1, raw.copyOfRange(1, 33))
        val y = BigInteger(1, raw.copyOfRange(33, 65))
        val params = AlgorithmParameters.getInstance("EC")
        params.init(ECGenParameterSpec("secp256r1"))
        val ecSpec = params.getParameterSpec(ECParameterSpec::class.java)
        val spec = ECPublicKeySpec(ECPoint(x, y), ecSpec)
        return KeyFactory.getInstance("EC").generatePublic(spec)
    }

    fun decryptAes128Gcm(
        uaPrivateKey: PrivateKey,
        uaPublicBytes: ByteArray,
        authSecret: ByteArray,
        body: ByteArray
    ): ByteArray {
        require(uaPublicBytes.size == UNCOMPRESSED_P256_LEN && uaPublicBytes[0] == 0x04.toByte()) {
            "Invalid receiver public key"
        }
        require(authSecret.size == AUTH_SECRET_LEN) {
            "Invalid auth secret length"
        }
        require(body.size > SALT_LEN + 4 + 1) {
            "Encrypted WebPush body too short"
        }

        val salt = body.copyOfRange(0, SALT_LEN)
        val recordSize = ByteBuffer.wrap(body, SALT_LEN, 4).order(ByteOrder.BIG_ENDIAN).int
        require(recordSize >= 18) { "Invalid record size" }
        val keyIdLen = body[SALT_LEN + 4].toInt() and 0xFF
        require(keyIdLen == UNCOMPRESSED_P256_LEN) { "Unexpected key id length: $keyIdLen" }

        val headerLen = SALT_LEN + 5 + keyIdLen
        require(body.size > headerLen + 16) { "Encrypted WebPush record truncated" }

        val asPublicBytes = body.copyOfRange(SALT_LEN + 5, headerLen)
        val ciphertext = body.copyOfRange(headerLen, body.size)

        val asPublicKey = decodeUncompressedPublicKey(asPublicBytes)
        val agreement = KeyAgreement.getInstance("ECDH")
        agreement.init(uaPrivateKey)
        agreement.doPhase(asPublicKey, true)
        val ecdhSecret = agreement.generateSecret()

        val keyInfo = ByteArray(14 + UNCOMPRESSED_P256_LEN * 2)
        val label = "WebPush: info\u0000".toByteArray(Charsets.US_ASCII)
        System.arraycopy(label, 0, keyInfo, 0, label.size)
        System.arraycopy(uaPublicBytes, 0, keyInfo, label.size, UNCOMPRESSED_P256_LEN)
        System.arraycopy(asPublicBytes, 0, keyInfo, label.size + UNCOMPRESSED_P256_LEN, UNCOMPRESSED_P256_LEN)

        val prkKey = hkdfExtract(authSecret, ecdhSecret)
        val ikm = hkdfExpand(prkKey, keyInfo, 32)
        val prk = hkdfExtract(salt, ikm)
        val cek = hkdfExpand(prk, "Content-Encoding: aes128gcm\u0000".toByteArray(Charsets.US_ASCII), 16)
        val nonce = hkdfExpand(prk, "Content-Encoding: nonce\u0000".toByteArray(Charsets.US_ASCII), 12)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(cek, "AES"), GCMParameterSpec(GCM_TAG_BITS, nonce))
        val padded = cipher.doFinal(ciphertext)

        var end = padded.size - 1
        while (end >= 0 && padded[end] == 0.toByte()) {
            end -= 1
        }
        require(end >= 0 && padded[end] == 0x02.toByte()) {
            "Missing RFC 8291 padding delimiter"
        }
        return padded.copyOfRange(0, end)
    }

    private fun hkdfExtract(salt: ByteArray, ikm: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(salt, "HmacSHA256"))
        return mac.doFinal(ikm)
    }

    private fun hkdfExpand(prk: ByteArray, info: ByteArray, length: Int): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(prk, "HmacSHA256"))
        mac.update(info)
        mac.update(0x01.toByte())
        val block = mac.doFinal()
        return block.copyOf(length)
    }

    private fun toFixed32(value: BigInteger): ByteArray {
        val raw = value.toByteArray()
        val out = ByteArray(32)
        if (raw.size == 32) {
            System.arraycopy(raw, 0, out, 0, 32)
        } else if (raw.size > 32) {
            System.arraycopy(raw, raw.size - 32, out, 0, 32)
        } else {
            System.arraycopy(raw, 0, out, 32 - raw.size, raw.size)
        }
        return out
    }
}
