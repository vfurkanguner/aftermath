package co.getaftermath.core

import org.bouncycastle.crypto.agreement.X25519Agreement
import org.bouncycastle.crypto.digests.Blake2sDigest
import org.bouncycastle.crypto.macs.HMac
import org.bouncycastle.crypto.modes.ChaCha20Poly1305
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.params.KeyParameter
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.params.X25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.nio.ByteBuffer
import java.nio.ByteOrder

/*
 * `Noise_IK_25519_ChaChaPoly_BLAKE2s` (Noise rev. 34), the phone's side of the host's
 * `packages/server/src/remote/noise.ts`, as the iPhone's `Noise.swift`. The phone always initiates.
 *
 *   IK:  <- s  ...  -> e, es, s, ss   <- e, ee, se
 */

class NoiseException(why: String) : Exception(why)

/** An X25519 key pair: the phone's Noise static for one host, or a handshake's ephemeral. */
class X25519Key(val raw: ByteArray = randomBytes(32)) {
    private val key = X25519PrivateKeyParameters(raw, 0)
    val pub: ByteArray = key.generatePublicKey().encoded

    fun dh(peer: ByteArray): ByteArray {
        if (peer.size != 32) throw NoiseException("bad key")
        val out = ByteArray(32)
        // Throws on a low-order point (an all-zero result), as the host's OpenSSL does.
        try {
            X25519Agreement().apply { init(key) }.calculateAgreement(X25519PublicKeyParameters(peer, 0), out, 0)
        } catch (e: IllegalStateException) {
            throw NoiseException("bad key")
        }
        return out
    }
}

fun verifyEd25519(pub: ByteArray, data: ByteArray, sig: ByteArray): Boolean = runCatching {
    Ed25519Signer().run {
        init(false, Ed25519PublicKeyParameters(pub, 0))
        update(data, 0, data.size)
        verifySignature(sig)
    }
}.getOrDefault(false)

internal fun blake2s(vararg parts: ByteArray): ByteArray {
    val d = Blake2sDigest(256)
    for (p in parts) d.update(p, 0, p.size)
    return ByteArray(32).also { d.doFinal(it, 0) }
}

private fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray {
    val m = HMac(Blake2sDigest(256))
    m.init(KeyParameter(key))
    for (p in parts) m.update(p, 0, p.size)
    return ByteArray(32).also { m.doFinal(it, 0) }
}

private fun hkdf2(ck: ByteArray, ikm: ByteArray): Pair<ByteArray, ByteArray> {
    val temp = hmac(ck, ikm)
    val one = hmac(temp, byteArrayOf(1))
    return one to hmac(temp, one, byteArrayOf(2))
}

/** Noise `CipherState`: ChaChaPoly, nonce `0⁴ ‖ LE64(n)`. Without a key it passes through (the handshake's start). */
class CipherState internal constructor(private var key: ByteArray?) {
    private var n = 0L

    private fun run(seal: Boolean, nonce: Long, ad: ByteArray, input: ByteArray): ByteArray {
        val iv = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN).putInt(0).putLong(nonce).array()
        val c = ChaCha20Poly1305()
        c.init(seal, AEADParameters(KeyParameter(key), TAG * 8, iv, ad))
        val out = ByteArray(c.getOutputSize(input.size))
        val at = c.processBytes(input, 0, input.size, out, 0)
        c.doFinal(out, at)
        return out
    }

    fun encrypt(ad: ByteArray, plain: ByteArray): ByteArray {
        if (key == null) return plain
        if (n == -1L) throw NoiseException("nonce exhausted")
        return run(true, n, ad, plain).also { n++ }
    }

    fun decrypt(ad: ByteArray, sealed: ByteArray): ByteArray {
        if (key == null) return sealed
        if (sealed.size < TAG || n == -1L) throw NoiseException("short message")
        // The nonce only advances on success.
        return try {
            run(false, n, ad, sealed).also { n++ }
        } catch (e: Exception) {
            throw NoiseException("does not decrypt")
        }
    }

    /** `k = ENCRYPT(k, maxnonce, zerolen, zeros)[0:32]`; the nonce is kept. */
    fun rekey() {
        key = run(true, -1L, ByteArray(0), ByteArray(32)).copyOf(32)
    }

    companion object {
        const val TAG = 16
    }
}

internal class SymmetricState {
    private var ck: ByteArray
    var h: ByteArray
        private set
    private var cs = CipherState(null)

    init {
        val name = "Noise_IK_25519_ChaChaPoly_BLAKE2s".toByteArray()
        h = if (name.size <= 32) name.copyOf(32) else blake2s(name)
        ck = h
    }

    fun mixKey(ikm: ByteArray) {
        val (next, temp) = hkdf2(ck, ikm)
        ck = next
        cs = CipherState(temp)
    }

    fun mixHash(data: ByteArray) {
        h = blake2s(h, data)
    }

    fun encrypt(plain: ByteArray): ByteArray = cs.encrypt(h, plain).also(::mixHash)
    fun decrypt(sealed: ByteArray): ByteArray = cs.decrypt(h, sealed).also { mixHash(sealed) }
    fun split(): Pair<CipherState, CipherState> = hkdf2(ck, ByteArray(0)).let { (a, b) -> CipherState(a) to CipherState(b) }
}

class NoiseSession(val send: CipherState, val recv: CipherState, val hash: ByteArray)

/** The IK initiator: `message1`, then `message2`. `e` is fixed by the test vectors only. */
class NoiseInitiator(prologue: ByteArray, private val s: X25519Key, private val rs: ByteArray, private val e: X25519Key = X25519Key()) {
    private val ss = SymmetricState()

    init {
        if (rs.size != 32) throw NoiseException("bad key")
        ss.mixHash(prologue)
        ss.mixHash(rs)
    }

    fun message1(payload: ByteArray): ByteArray {
        ss.mixHash(e.pub)
        ss.mixKey(e.dh(rs))
        val sealed = ss.encrypt(s.pub)
        ss.mixKey(s.dh(rs))
        val out = e.pub + sealed + ss.encrypt(payload)
        if (out.size > MAX_MESSAGE) throw NoiseException("message too large")
        return out
    }

    fun message2(message: ByteArray): Pair<ByteArray, NoiseSession> {
        if (message.size < 32 + CipherState.TAG) throw NoiseException("short message")
        val re = message.copyOf(32)
        ss.mixHash(re)
        ss.mixKey(e.dh(re))
        ss.mixKey(s.dh(re))
        val payload = ss.decrypt(message.copyOfRange(32, message.size))
        val hash = ss.h
        val (send, recv) = ss.split()
        return payload to NoiseSession(send, recv, hash)
    }

    companion object {
        const val MAX_MESSAGE = 65535
    }
}
