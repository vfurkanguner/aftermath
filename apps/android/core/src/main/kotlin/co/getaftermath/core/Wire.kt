package co.getaftermath.core

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * Wire strings shared with `packages/contracts/src/remote.ts` and the iPhone's `Wire.swift`, byte for byte.
 */
object Wire {
    const val HOST_PROOF = "aftermath-host-v1"
    const val REQUEST_SIG = "aftermath-req-v1"
    const val PAIR = "aftermath-pair-v2"
    const val PAIR_QR = "aftermath-pair-v2-qr"
    const val NOISE_KEY = "aftermath-noise-key-v1"
    const val NOISE_PROLOGUE = "aftermath-noise-v1"
    const val HEADER_REFUSAL = "Aftermath-Refusal"
    const val REFUSAL_UNPAIRED = "unpaired"
    const val PAIR_VERSION = 2
    const val NONCE_BYTES = 32
    /** The contract major this build speaks: a host on another one is not used. */
    const val CONTRACT_MAJOR = 1

    fun join(vararg fields: String): ByteArray = fields.joinToString("\n").toByteArray()
}

object B64 {
    private val shape = Regex("[A-Za-z0-9_-]+")
    fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    /** Canonical, unpadded base64url only (as the host checks); null otherwise. */
    fun decode(text: String): ByteArray? {
        if (!shape.matches(text)) return null
        val bytes = runCatching { Base64.getUrlDecoder().decode(text) }.getOrNull() ?: return null
        return bytes.takeIf { encode(it) == text }
    }
}

private val random = SecureRandom()
fun randomBytes(count: Int): ByteArray = ByteArray(count).also(random::nextBytes)
fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)
