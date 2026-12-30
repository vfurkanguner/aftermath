package co.getaftermath.core

import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.Base64

/** HTTP/1.1 over a [ByteStream]: what the host's few plain and Noise requests need. */
class HttpHead(val status: Int, private val headers: Map<String, String>) {
    operator fun get(name: String): String? = headers[name.lowercase()]
}

class HttpAnswer(val head: HttpHead, val body: ByteArray) {
    val status get() = head.status
}

/** Reads a stream by lines and by counts. */
internal class StreamReader(val stream: ByteStream) {
    private var buf = ByteArray(0)
    private var at = 0
    /** When bytes last came: a long message over a slow network is not silence. */
    @Volatile var lastBytes = System.nanoTime()
        private set

    private suspend fun more(): Boolean {
        val next = stream.receive()
        if (next.isEmpty()) return false
        lastBytes = System.nanoTime()
        buf = if (at == buf.size) next else buf.copyOfRange(at, buf.size) + next
        at = 0
        return true
    }

    suspend fun line(): String {
        var from = at
        while (true) {
            for (i in from until buf.size) if (buf[i] == '\n'.code.toByte()) {
                val end = if (i > at && buf[i - 1] == '\r'.code.toByte()) i - 1 else i
                return String(buf, at, end - at, Charsets.UTF_8).also { at = i + 1 }
            }
            if (buf.size - at > MAX_HEAD) throw StreamClosed("head too large")
            val seen = buf.size - at
            if (!more()) throw StreamClosed()
            from = at + seen
        }
    }

    suspend fun bytes(count: Int): ByteArray {
        val out = ByteArray(count)
        var have = 0
        while (have < count) {
            if (at == buf.size && !more()) throw StreamClosed()
            val n = minOf(count - have, buf.size - at)
            buf.copyInto(out, have, at, at + n)
            at += n
            have += n
        }
        return out
    }

    suspend fun rest(limit: Int): ByteArray {
        val out = ByteArrayOutputStream()
        do {
            out.write(buf, at, buf.size - at)
            at = buf.size
            if (out.size() > limit) throw StreamClosed("answer too large")
        } while (more())
        return out.toByteArray()
    }

    suspend fun head(): HttpHead {
        val status = line().split(' ').getOrNull(1)?.toIntOrNull() ?: throw StreamClosed("not an HTTP answer")
        val headers = HashMap<String, String>()
        while (true) {
            val l = line()
            if (l.isEmpty()) return HttpHead(status, headers)
            val colon = l.indexOf(':')
            if (colon > 0) headers[l.take(colon).trim().lowercase()] = l.drop(colon + 1).trim()
        }
    }

    companion object {
        private const val MAX_HEAD = 64 * 1024
    }
}

internal object Http {
    private const val MAX_BODY = 64 * 1024 * 1024

    fun request(method: String, path: String, authority: String, headers: Map<String, String>, body: ByteArray?): ByteArray {
        val text = StringBuilder("$method $path HTTP/1.1\r\nHost: $authority\r\n")
        for ((name, value) in headers) text.append("$name: $value\r\n")
        if (body != null) text.append("Content-Length: ${body.size}\r\n")
        if ("Upgrade" !in headers) text.append("Connection: close\r\n")
        return text.append("\r\n").toString().toByteArray() + (body ?: ByteArray(0))
    }

    /** One request, then the stream is done. */
    suspend fun exchange(stream: ByteStream, method: String, path: String, authority: String, headers: Map<String, String> = emptyMap(), body: ByteArray? = null): HttpAnswer {
        try {
            stream.send(request(method, path, authority, headers, body))
            val r = StreamReader(stream)
            val head = r.head()
            val length = head["content-length"]?.toIntOrNull()
            val answer = when {
                head.status == 204 || head.status == 304 -> ByteArray(0)
                head["transfer-encoding"]?.lowercase() == "chunked" -> {
                    val out = ByteArrayOutputStream()
                    while (true) {
                        val size = r.line().substringBefore(';').trim().toIntOrNull(16)?.takeIf { it >= 0 } ?: throw StreamClosed("bad chunk")
                        if (size == 0) break
                        if (out.size() + size > MAX_BODY) throw StreamClosed("answer too large")
                        out.write(r.bytes(size))
                        r.line()
                    }
                    out.toByteArray()
                }
                length != null -> if (length in 0..MAX_BODY) r.bytes(length) else throw StreamClosed("answer too large")
                else -> r.rest(MAX_BODY)
            }
            return HttpAnswer(head, answer)
        } finally {
            stream.close()
        }
    }
}

/** The host refused the upgrade. */
class SocketRefused(val status: Int, val refusal: String?) : Exception("refused ($status)")

/** A text WebSocket (RFC 6455, the client's side) over a [ByteStream]. */
class StreamSocket private constructor(private val reader: StreamReader) {
    val lastBytes get() = reader.lastBytes

    fun send(text: String) = write(TEXT, text.toByteArray())

    private fun write(op: Int, payload: ByteArray) {
        val n = payload.size
        val mask = randomBytes(4)
        val head = ByteArrayOutputStream(14)
        head.write(0x80 or op)
        when {
            n < 126 -> head.write(0x80 or n)
            n <= 0xffff -> {
                head.write(0x80 or 126)
                head.write(n shr 8)
                head.write(n)
            }
            else -> {
                head.write(0x80 or 127)
                for (shift in 56 downTo 0 step 8) head.write((n.toLong() shr shift).toInt())
            }
        }
        head.write(mask)
        val body = ByteArray(n) { (payload[it].toInt() xor mask[it and 3].toInt()).toByte() }
        reader.stream.send(head.toByteArray() + body)
    }

    /** The next message's text; throws [StreamClosed] at the end. */
    suspend fun receive(): String {
        val message = ByteArrayOutputStream()
        while (true) {
            val (first, second) = reader.bytes(2).let { it[0].toInt() to it[1].toInt() }
            var size = (second and 0x7f).toLong()
            if (size == 126L) size = number(reader.bytes(2)) else if (size == 127L) size = number(reader.bytes(8))
            if (second and 0x80 != 0 || size < 0 || message.size() + size > MAX_MESSAGE) {
                close()
                throw StreamClosed("bad frame")
            }
            val payload = reader.bytes(size.toInt())
            when (first and 0x0f) {
                CONTINUATION, TEXT, BINARY -> {
                    message.write(payload)
                    if (first and 0x80 != 0) return message.toString("UTF-8")
                }
                CLOSE -> {
                    close()
                    throw StreamClosed()
                }
                PING -> write(PONG, payload)
            }
        }
    }

    fun close() {
        runCatching { write(CLOSE, byteArrayOf(0x03, 0xe8.toByte())) }
        reader.stream.close()
    }

    companion object {
        private const val CONTINUATION = 0
        private const val TEXT = 1
        private const val BINARY = 2
        private const val CLOSE = 8
        private const val PING = 9
        private const val PONG = 10
        private const val MAX_MESSAGE = 16 * 1024 * 1024
        private fun number(bytes: ByteArray) = bytes.fold(0L) { n, b -> (n shl 8) or (b.toLong() and 0xff) }

        suspend fun open(stream: ByteStream, path: String, authority: String, headers: Map<String, String>): StreamSocket {
            try {
                val key = Base64.getEncoder().encodeToString(randomBytes(16))
                val all = headers + mapOf("Upgrade" to "websocket", "Connection" to "Upgrade", "Sec-WebSocket-Key" to key, "Sec-WebSocket-Version" to "13")
                stream.send(Http.request("GET", path, authority, all, null))
                val reader = StreamReader(stream)
                val head = reader.head()
                if (head.status != 101) throw SocketRefused(head.status, head[Wire.HEADER_REFUSAL])
                val expected = MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray())
                if (head["sec-websocket-accept"] != Base64.getEncoder().encodeToString(expected)) throw StreamClosed("not a WebSocket")
                return StreamSocket(reader)
            } catch (e: Throwable) {
                stream.close()
                throw e
            }
        }
    }
}
