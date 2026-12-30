package co.getaftermath.core

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The iPhone's own vectors, which the server's tests check too: one file, three sides. */
private val resources = File("../../ios/AftermathKit/Tests/AftermathKitTests/Resources")
private fun vectors(name: String) = json(File(resources, name).readText()).obj()!!
private fun hex(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

class WireTest {
    private val all = vectors("vectors-v1.json")
    private val inp = all["inputs"].obj()!!
    private val out = all["expected"].obj()!!

    private fun deviceKey(): JcaDeviceKey {
        val params = (JcaDeviceKey.generate().public as ECPublicKey).params
        val pub = B64.decode(out.str("devicePub")!!)!!
        val f = KeyFactory.getInstance("EC")
        val point = ECPoint(BigInteger(1, pub.copyOfRange(1, 33)), BigInteger(1, pub.copyOfRange(33, 65)))
        return JcaDeviceKey(KeyPair(f.generatePublic(ECPublicKeySpec(point, params)), f.generatePrivate(ECPrivateKeySpec(BigInteger(1, B64.decode(inp.str("deviceD")!!)!!), params))))
    }

    @Test fun `the pairing link reads as the host wrote it`() {
        val link = PairLink.parse(inp.str("pairUrl")!!)!!
        assertEquals("Studio · Mac", link.hostName)
        assertEquals(listOf("192.168.1.20:52345", "100.101.102.103:52345"), link.routes)
        assertEquals(inp.str("hostId"), link.hostId)
        assertEquals(out.str("hostPub"), link.hostPub)
        for (bad in listOf("", "https://example.com", "aftermath://pair?v=1", inp.str("pairUrl")!!.replace("v=2", "v=3"), inp.str("pairUrl")!!.replace("&k=", "&k=x"))) assertNull(PairLink.parse(bad))
    }

    @Test fun `the six digits and the QR proof match`() {
        assertEquals(out.str("sas"), PairingCrypto.code(out.str("hostPub")!!, out.str("devicePub")!!, out.str("phoneKexPub")!!, out.str("hostKexPub")!!, inp.str("hostNonce")!!, inp.str("clientNonce")!!))
        assertEquals(out.str("qrMac"), PairingCrypto.qrMac(inp.str("qrToken")!!, inp.str("hostId")!!, out.str("devicePub")!!, out.str("phoneKexPub")!!))
    }

    @Test fun `a request is signed over the canonical string`() {
        val r = inp["request"].obj()!!
        val key = deviceKey()
        assertEquals(out.str("devicePub"), key.publicText)
        val headers = signedHeaders(key, r.str("hostId")!!, "d", r.str("method")!!, r.str("pathAndQuery")!!, 0, B64.decode(r.str("nonce")!!)!!, r.str("ts")!!.toLong())
        assertEquals(r.str("ts"), headers["Aftermath-Ts"])
        val canonical = B64.decode(out.str("canonical")!!)!!
        for (sig in listOf(headers["Aftermath-Sig"]!!, out.str("requestSig")!!)) {
            assertTrue(verifies(key.publicPoint, canonical, B64.decode(sig)!!))
        }
    }

    /** Raw signatures of every length of r and s. */
    @Test fun `raw signatures are always 64 bytes`() {
        val key = JcaDeviceKey(JcaDeviceKey.generate())
        repeat(400) { i ->
            val data = "m$i".toByteArray()
            val sig = key.sign(data)
            assertEquals(64, sig.size)
            assertTrue(verifies(key.publicPoint, data, sig))
        }
    }

    private fun verifies(point: ByteArray, data: ByteArray, raw: ByteArray): Boolean {
        fun der(b: ByteArray) = BigInteger(1, b).toByteArray().let { byteArrayOf(2, it.size.toByte()) + it }
        val body = der(raw.copyOf(32)) + der(raw.copyOfRange(32, 64))
        val params = (KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair().public as ECPublicKey).params
        val pub = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, 65))), params))
        return Signature.getInstance("SHA256withECDSA").run {
            initVerify(pub)
            update(data)
            verify(byteArrayOf(0x30, body.size.toByte()) + body)
        }
    }

    @Test fun `the host's proof holds only for its own words`() {
        val pub = B64.decode(out.str("hostPub")!!)!!
        assertContentEquals(pub, Ed25519PrivateKeyParameters(B64.decode(inp.str("hostSeed")!!)!!, 0).generatePublicKey().encoded)
        val sig = B64.decode(out.str("hostProofSig")!!)!!
        assertTrue(verifyEd25519(pub, Wire.join(Wire.HOST_PROOF, inp.str("hostId")!!, inp.str("challenge")!!), sig))
        assertTrue(!verifyEd25519(pub, Wire.join(Wire.HOST_PROOF, inp.str("hostId")!!, "other"), sig))
    }
}

class NoiseTest {
    private val v = vectors("noise-vectors.json")

    @Test fun `the handshake and the messages after it match cacophony's`() {
        val m = v.items("messages").map { hex(it.str("payload")!!) to hex(it.str("ciphertext")!!) }
        val hs = NoiseInitiator(hex(v.str("init_prologue")!!), X25519Key(hex(v.str("init_static")!!)), hex(v.str("init_remote_static")!!), X25519Key(hex(v.str("init_ephemeral")!!)))
        assertContentEquals(m[0].second, hs.message1(m[0].first))
        val (payload, session) = hs.message2(m[1].second)
        assertContentEquals(m[1].first, payload)
        assertContentEquals(hex(v.str("handshake_hash")!!), session.hash)
        val none = ByteArray(0)
        assertContentEquals(m[2].second, session.send.encrypt(none, m[2].first))
        assertContentEquals(m[3].first, session.recv.decrypt(none, m[3].second))
        assertContentEquals(m[4].second, session.send.encrypt(none, m[4].first))
        // A forged message does not move the nonce on.
        assertFailsWith<NoiseException> { session.recv.decrypt(none, m[5].second.copyOf().also { it[0] = (it[0] + 1).toByte() }) }
        assertContentEquals(m[5].first, session.recv.decrypt(none, m[5].second))
    }

    @Test fun `a low-order key is refused`() {
        assertFailsWith<NoiseException> { X25519Key().dh(ByteArray(32)) }
    }

    @Test fun `a peer that says nothing is given up`() = runBlocking {
        val closed = kotlinx.coroutines.CompletableDeferred<Unit>()
        val silent = object : ByteStream {
            override fun send(data: ByteArray) = Unit
            override suspend fun receive(): ByteArray = ByteArray(0).also { closed.await() }
            override fun close() { closed.complete(Unit) }
        }
        withTimeout(3_000) { assertFailsWith<NoiseRefused> { NoiseStream.open(silent, "h", X25519Key(), X25519Key().pub, timeoutMs = 200) } }
        Unit
    }
}

class HttpTest {
    /** Bytes in pieces of any size. */
    private class Pieces(text: ByteArray, size: Int) : ByteStream {
        private val left = ArrayDeque(text.toList().chunked(size).map { it.toByteArray() })
        val sent = java.io.ByteArrayOutputStream()
        override fun send(data: ByteArray) = sent.write(data)
        override suspend fun receive() = left.removeFirstOrNull() ?: ByteArray(0)
        override fun close() = Unit
    }

    @Test fun `answers read alike whatever their pieces`() = runBlocking {
        val bodies = listOf("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nhe\r\n3;x=1\r\nllo\r\n0\r\n\r\n", "HTTP/1.1 200 OK\r\n\r\nhello")
        for (b in bodies) for (size in listOf(1, 2, 7, 1000)) assertEquals("hello", Http.exchange(Pieces(b.toByteArray(), size), "GET", "/", "h").body.decodeToString())
        assertFailsWith<StreamClosed> { Http.exchange(Pieces("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nhello".toByteArray(), 3), "GET", "/", "h") }
        Unit
    }
}

class StoreTest {
    private fun host(id: String, device: String) = PairedHost(id, "k", "Studio", device, listOf("1.2.3.4:5"))

    @Test fun `computers are kept, and a new pairing forgets the old key`() {
        val store = MemoryStore()
        val hosts = HostStore(store)
        hosts.save(host("a", "1"))
        val first = hosts.noiseStatic("a").pub
        assertContentEquals(first, HostStore(store).noiseStatic("a").pub)
        hosts.save(host("a", "2").copy(noisePub = "x"))
        assertNull(hosts.existingStatic("a"))
        assertEquals(listOf(host("a", "2").copy(noisePub = "x")), HostStore(store).hosts.value)
        hosts.remove("a")
        // A connection that ends late does not bring it back.
        hosts.update(host("a", "2"))
        assertTrue(HostStore(store).hosts.value.isEmpty())
    }

    @Test fun `one static, however many ask at once`() = runBlocking {
        val hosts = HostStore(MemoryStore())
        assertEquals(1, (1..50).map { async(kotlinx.coroutines.Dispatchers.Default) { B64.encode(hosts.noiseStatic("a").pub) } }.awaitAll().toSet().size)
    }
}

class ConnectionTest {
    @Test fun `a cancelled read does not wait for the other side`() = runBlocking {
        java.net.ServerSocket(0, 1, java.net.InetAddress.getLoopbackAddress()).use { server ->
            val stream = TcpStream.connect("127.0.0.1", server.localPort, 2_000)
            val from = System.nanoTime()
            assertNull(withTimeoutOrNull(100) { stream.receive() })
            assertTrue(System.nanoTime() - from < 2_000_000_000)
            // Its socket went with it.
            server.accept().use { assertEquals(-1, it.apply { soTimeout = 2_000 }.getInputStream().read()) }
        }
    }

    @Test fun `paused, it dials nobody until it is wanted`() = runBlocking {
        val dials = MutableStateFlow(0)
        val key = JcaDeviceKey(JcaDeviceKey.generate())
        val never = Dialer { _, _ ->
            dials.value++
            try {
                awaitCancellation()
            } finally {
                dials.value = 0
            }
        }
        val c = HostConnection(PairedHost("id", "k", "Studio", "d", listOf("1.2.3.4:5")), key, HostStore(MemoryStore()), tickets = null, dialer = never)
        c.pace(Pace.PAUSED)
        c.start()
        delay(100)
        assertEquals(0, dials.value)
        c.pace(Pace.ACTIVE)
        withTimeout(2_000) { dials.first { it == 1 } }
        c.pace(Pace.PAUSED)
        withTimeout(2_000) { dials.first { it == 0 } }
        c.stop()
    }
}
