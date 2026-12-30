package co.getaftermath.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.TimeUnit

/** An ordered, reliable byte stream. `send` queues in call order; a failure shows on the next `receive`. */
interface ByteStream {
    fun send(data: ByteArray)
    /** The next bytes; empty once the peer ended the stream. */
    suspend fun receive(): ByteArray
    fun close()
}

class StreamClosed(why: String = "closed") : Exception(why)

internal val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)

class TcpStream private constructor(private val socket: Socket) : ByteStream {
    private val out = Channel<ByteArray>(Channel.UNLIMITED)
    private val buffer = ByteArray(64 * 1024)

    init {
        io.launch {
            try {
                for (data in out) socket.getOutputStream().write(data)
            } catch (_: Exception) {
            }
            // What was queued before `close` has gone out.
            runCatching { socket.close() }
        }
    }

    override fun send(data: ByteArray) {
        out.trySend(data)
    }

    override suspend fun receive(): ByteArray = closing(socket) {
        val n = socket.getInputStream().read(buffer)
        if (n <= 0) ByteArray(0) else buffer.copyOf(n)
    }

    override fun close() {
        out.close()
        // A read that waits does not hear the writer's end.
        runCatching { socket.shutdownInput() }
    }

    companion object {
        /** Socket calls do not hear a cancellation: they end with their socket, and nobody waits for them. */
        private suspend fun <T> closing(socket: Socket, run: () -> T): T = suspendCancellableCoroutine { c ->
            c.invokeOnCancellation { io.launch { runCatching { socket.close() } } }
            io.launch { c.resumeWith(runCatching(run)) }
        }

        suspend fun connect(host: String, port: Int, timeoutMs: Long): TcpStream {
            val socket = Socket()
            try {
                closing(socket) {
                    socket.tcpNoDelay = true
                    socket.connect(InetSocketAddress(host, port), timeoutMs.toInt())
                }
                return TcpStream(socket)
            } catch (e: Throwable) {
                runCatching { socket.close() }
                throw e
            }
        }
    }
}

/** The host dropped the handshake: it does not know this phone's key, or it is another host. */
class NoiseRefused(why: String) : Exception(why)

/**
 * A Noise transport over a [ByteStream]: every message is `uint16 BE length ‖ bytes`, and a transport
 * message's plaintext is `type(1) ‖ data` (0 data, 1 rekey). Anything else ends the stream.
 */
class NoiseStream private constructor(private val inner: ByteStream, private val session: NoiseSession, private val frames: Frames) : ByteStream {
    private var sent = 0
    private var keyAt = System.nanoTime()

    /** Whole frames out of a stream's bytes. */
    private class Frames(private val inner: ByteStream) {
        private var buf = ByteArray(0)
        private var at = 0

        /** Null at a clean end; a torn frame throws. */
        suspend fun next(): ByteArray? {
            while (true) {
                val have = buf.size - at
                if (have >= 2) {
                    val len = (buf[at].toInt() and 0xff shl 8) or (buf[at + 1].toInt() and 0xff)
                    if (have >= 2 + len) return buf.copyOfRange(at + 2, at + 2 + len).also { at += 2 + len }
                }
                val more = inner.receive()
                if (more.isEmpty()) {
                    if (have > 0) throw StreamClosed("torn frame")
                    return null
                }
                buf = buf.copyOfRange(at, buf.size) + more
                at = 0
            }
        }
    }

    override fun send(data: ByteArray) {
        if (data.isEmpty()) return
        // Sealed and queued under one lock: the wire's order is the nonces'.
        synchronized(this) {
            val out = ByteArrayOutputStream(data.size + 64)
            var from = 0
            while (from < data.size) {
                if (sent >= REKEY_MESSAGES || System.nanoTime() - keyAt >= REKEY_NS) {
                    out.write(frame(session.send.encrypt(NONE, byteArrayOf(REKEY))))
                    session.send.rekey()
                    sent = 0
                    keyAt = System.nanoTime()
                }
                val to = minOf(data.size, from + MAX_DATA)
                out.write(frame(session.send.encrypt(NONE, byteArrayOf(DATA) + data.copyOfRange(from, to))))
                sent++
                from = to
            }
            inner.send(out.toByteArray())
        }
    }

    override suspend fun receive(): ByteArray {
        while (true) {
            val frame = frames.next() ?: return ByteArray(0)
            val plain = try {
                session.recv.decrypt(NONE, frame)
            } catch (e: NoiseException) {
                inner.close()
                throw StreamClosed("bad frame")
            }
            when {
                plain.size == 1 && plain[0] == REKEY -> session.recv.rekey()
                plain.isEmpty() || plain[0] != DATA -> {
                    inner.close()
                    throw StreamClosed("unknown frame")
                }
                plain.size > 1 -> return plain.copyOfRange(1, plain.size)
            }
        }
    }

    override fun close() = inner.close()

    companion object {
        private const val DATA: Byte = 0
        private const val REKEY: Byte = 1
        private const val MAX_DATA = NoiseInitiator.MAX_MESSAGE - CipherState.TAG - 1
        private const val REKEY_MESSAGES = 1 shl 20
        private const val REKEY_NS = 3_600_000_000_000L
        private val NONE = ByteArray(0)

        private fun frame(body: ByteArray) = byteArrayOf((body.size shr 8).toByte(), body.size.toByte()) + body

        /**
         * The handshake over a freshly connected `inner`, with `payload` in message 1 (an account's
         * admission); returns message 2's payload too. Any failure closes `inner`.
         */
        suspend fun open(inner: ByteStream, hostId: String, s: X25519Key, rs: ByteArray, payload: ByteArray = NONE, timeoutMs: Long = 8_000): Pair<NoiseStream, ByteArray> {
            // A read that ignores cancellation ends with its stream.
            val deadline = io.launch {
                delay(timeoutMs)
                inner.close()
            }
            try {
                val hs = NoiseInitiator("${Wire.NOISE_PROLOGUE}\n$hostId".toByteArray(), s, rs)
                inner.send(frame(hs.message1(payload)))
                val frames = Frames(inner)
                val (reply, session) = hs.message2(frames.next() ?: throw NoiseRefused("closed during the handshake"))
                return NoiseStream(inner, session, frames) to reply
            } catch (e: Exception) {
                inner.close()
                throw if (e is CancellationException || e is NoiseRefused) e else NoiseRefused(e.message ?: "refused")
            } finally {
                deadline.cancel()
            }
        }
    }
}

/** The route shown for, and dialed as, the host's room on the relay (`packages/relay`). */
const val RELAY_ROUTE = "relay.aftermath.invalid:443"

/** A one-minute ticket for a host's room, and the relay it is for. */
class RelayTicket(val ticket: String, val url: String)

/**
 * A session through the relay: a socket in the host's room, open once the room says `ready`. The relay
 * only passes bytes on; Noise runs over them as over TCP. Small writes go out together: it bills by message.
 */
class RelayStream private constructor(private val socket: WebSocket, private val inbox: Channel<ByteArray>) : ByteStream {
    private val pending = ByteArrayOutputStream()
    private var scheduled = false

    override fun send(data: ByteArray) = synchronized(this) {
        pending.write(data)
        if (pending.size() >= MAX_BATCH) flush()
        else if (!scheduled) {
            scheduled = true
            io.launch {
                delay(BATCH_MS)
                synchronized(this@RelayStream) {
                    scheduled = false
                    flush()
                }
            }
        }
    }

    private fun flush() {
        val all = pending.toByteArray()
        pending.reset()
        for (from in all.indices step MAX_BATCH) socket.send(all.toByteString(from, minOf(MAX_BATCH, all.size - from)))
    }

    override suspend fun receive(): ByteArray = inbox.receiveCatching().getOrNull() ?: ByteArray(0)

    override fun close() {
        synchronized(this) { flush() }
        socket.close(1000, null)
    }

    companion object {
        private const val MAX_BATCH = 64 * 1024
        private const val BATCH_MS = 40L
        /** `RpcClient` asks whether the other side is there, as often as the app needs. */
        private val client = OkHttpClient.Builder().readTimeout(0, TimeUnit.SECONDS).build()

        suspend fun connect(hostId: String, ticket: RelayTicket, timeoutMs: Long): RelayStream {
            val base = ticket.url.toHttpUrlOrNull() ?: throw StreamClosed("bad relay address")
            val url = base.newBuilder().addPathSegment("relay").addPathSegment(hostId).addQueryParameter("ticket", ticket.ticket).build()
            val inbox = Channel<ByteArray>(Channel.UNLIMITED)
            val ready = CompletableDeferred<Unit>()
            val socket = client.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (runCatching { Json.parseToJsonElement(text).jsonObject.str("t") }.getOrNull() == "ready") ready.complete(Unit)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    if (bytes.size > 0) inbox.trySend(bytes.toByteArray())
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    ended("the relay closed the room")
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = ended(t.message ?: "the relay is not reachable")

                private fun ended(why: String) {
                    ready.completeExceptionally(StreamClosed(why))
                    inbox.close()
                }
            })
            try {
                withTimeout(timeoutMs) { ready.await() }
            } catch (e: Exception) {
                socket.cancel()
                throw e
            }
            return RelayStream(socket, inbox)
        }
    }
}
