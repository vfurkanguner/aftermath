package co.getaftermath.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.math.BigInteger
import java.net.URI
import java.net.URLDecoder
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** The phone's P-256 signing key. In the app it is made in, and never leaves, the Android Keystore. */
interface DeviceKey {
    /** `04 ‖ X ‖ Y`. */
    val publicPoint: ByteArray
    /** Raw `r ‖ s` over SHA-256 of `data`. */
    fun sign(data: ByteArray): ByteArray
}

val DeviceKey.publicText: String get() = B64.encode(publicPoint)

/** A device key over any JCA P-256 key pair, the Keystore's too. */
class JcaDeviceKey(private val pair: KeyPair) : DeviceKey {
    override val publicPoint: ByteArray = point(pair.public as ECPublicKey)
    override fun sign(data: ByteArray): ByteArray = rawSignature(
        Signature.getInstance("SHA256withECDSA").run {
            initSign(pair.private)
            update(data)
            sign()
        },
    )

    companion object {
        fun generate(): KeyPair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

        private fun fixed(n: BigInteger): ByteArray {
            val b = n.toByteArray()
            return if (b.size >= 32) b.copyOfRange(b.size - 32, b.size) else ByteArray(32 - b.size) + b
        }

        fun point(key: ECPublicKey): ByteArray = byteArrayOf(4) + fixed(key.w.affineX) + fixed(key.w.affineY)

        /** DER `SEQUENCE { INTEGER r, INTEGER s }` as `r ‖ s`; a P-256 signature's lengths fit in one byte. */
        internal fun rawSignature(der: ByteArray): ByteArray {
            val rSize = der[3].toInt()
            val sSize = der[5 + rSize].toInt()
            return fixed(BigInteger(der.copyOfRange(4, 4 + rSize))) + fixed(BigInteger(der.copyOfRange(6 + rSize, 6 + rSize + sSize)))
        }
    }
}

/** The link the "Pair a phone" QR code shows: `aftermath://pair?v=2&h=…&k=…&n=…&a=…&t=…`. */
data class PairLink(val hostId: String, val hostPub: String, val hostName: String, val routes: List<String>, val token: String) {
    companion object {
        fun parse(text: String): PairLink? {
            val uri = runCatching { URI(text.trim()) }.getOrNull() ?: return null
            if (uri.scheme != "aftermath" || uri.host != "pair") return null
            val q = uri.rawQuery?.split('&')?.associate { it.substringBefore('=') to runCatching { URLDecoder.decode(it.substringAfter('=', ""), "UTF-8") }.getOrDefault("") } ?: return null
            val host = q["h"].orEmpty()
            val pub = q["k"].orEmpty()
            val token = q["t"].orEmpty()
            if (q["v"] != Wire.PAIR_VERSION.toString() || host.isEmpty() || B64.decode(pub)?.size != 32 || B64.decode(token)?.size != 16) return null
            return PairLink(host, pub, q["n"]?.ifEmpty { null } ?: "Computer", q["a"].orEmpty().split(',').filter { it.isNotEmpty() }, token)
        }
    }
}

object PairingCrypto {
    fun commit(clientNonce: String): String = B64.encode(sha256(clientNonce.toByteArray()))

    /** The six digits both sides show. */
    fun code(hostPub: String, devicePub: String, pushKexPub: String, hostPushKexPub: String, hostNonce: String, clientNonce: String): String {
        val digest = sha256(Wire.join(Wire.PAIR, "p256", hostPub, devicePub, pushKexPub, hostPushKexPub, hostNonce, clientNonce))
        return BigInteger(1, digest).mod(BigInteger.valueOf(1_000_000)).toString().padStart(6, '0')
    }

    fun qrMac(token: String, hostId: String, devicePub: String, pushKexPub: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(B64.decode(token) ?: throw HostError.BadAnswer(), "HmacSHA256"))
        return B64.encode(mac.doFinal(Wire.join(Wire.PAIR_QR, hostId, "p256", devicePub, pushKexPub)))
    }
}

/** Why pairing ended. */
class PairingRefused(val reason: String) : Exception(
    when (reason) {
        "expired" -> "This code has expired. Show a new one on your computer."
        "rejected", "mismatch" -> "The computer didn't approve this phone."
        else -> "The computer ended the pairing."
    },
)

/**
 * Pairing with a computer whose QR was read: [reachCode] shows the six digits, then [confirm] waits for
 * the owner's Approve there. The link's key is pinned: another computer at that address ends it.
 */
class PairingSession(private val link: PairLink, private val key: DeviceKey, private val deviceName: String, private val appVersion: String, private val dialer: Dialer = TcpDialer) {
    private var socket: StreamSocket? = null
    private var route = ""

    suspend fun reachCode(): String {
        var last: Exception = HostError.Unreachable("The code has no address.")
        for (candidate in link.routes) {
            try {
                val hello = Hello.check(candidate, link.hostId, link.hostPub) { dialer.connect(candidate, it) }
                Contract.require(hello.contract, link.hostName)
                val s = StreamSocket.open(dialer.connect(candidate, 8_000), "/pair", candidate, emptyMap())
                socket = s
                route = candidate
                val clientNonce = B64.encode(randomBytes(Wire.NONCE_BYTES))
                // The key push notices would be sealed for. This app gets its notices over the connection
                // itself, so its private half is not kept.
                val pushKexPub = B64.encode(JcaDeviceKey(JcaDeviceKey.generate()).publicPoint)
                s.send(
                    buildJsonObject {
                        put("v", Wire.PAIR_VERSION)
                        put("deviceName", deviceName)
                        put("appVersion", appVersion)
                        put("deviceKind", "phone")
                        put("devicePubAlg", "p256")
                        put("devicePub", key.publicText)
                        put("pushKexPub", pushKexPub)
                        put("commit", PairingCrypto.commit(clientNonce))
                        put("qrMac", PairingCrypto.qrMac(link.token, link.hostId, key.publicText, pushKexPub))
                    }.toString(),
                )
                val m = receive()
                val hostNonce = m.str("hostNonce").orEmpty()
                val hostKex = m.str("hostPushKexPub").orEmpty()
                if (B64.decode(hostNonce)?.size != Wire.NONCE_BYTES || B64.decode(hostKex)?.size != 65) throw HostError.BadAnswer()
                if (m.str("hostId") != link.hostId || m.str("hostPub") != link.hostPub) throw HostError.NotThisHost()
                s.send(buildJsonObject { put("clientNonce", clientNonce) }.toString())
                return PairingCrypto.code(link.hostPub, key.publicText, pushKexPub, hostKex, hostNonce, clientNonce)
            } catch (e: PairingRefused) {
                throw e
            } catch (e: HostError.UpdateNeeded) {
                throw e
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                close()
                last = e as? HostError ?: HostError.Unreachable("Can't reach $candidate.")
            }
        }
        throw last
    }

    /** "Codes match": waits for the owner, then gives what to keep. */
    suspend fun confirm(): PairedHost {
        socket?.send("""{"confirm":"match"}""")
        val m = receive()
        val deviceId = m.str("deviceId")
        if (m.bool("paired") != true || deviceId == null) throw HostError.BadAnswer()
        close()
        return PairedHost(link.hostId, link.hostPub, link.hostName, deviceId, link.routes, lastGoodRoute = route, owner = m.str("pairedAs") == "owner")
    }

    fun reject() {
        socket?.send("""{"reject":"mismatch"}""")
        close()
    }

    fun close() {
        socket?.close()
        socket = null
    }

    private suspend fun receive(): JsonObject {
        val text = try {
            (socket ?: throw StreamClosed()).receive()
        } catch (e: StreamClosed) {
            throw PairingRefused("closed")
        }
        val m = json(text).obj() ?: throw HostError.BadAnswer()
        m.str("refused")?.let { throw PairingRefused(it) }
        return m
    }
}
