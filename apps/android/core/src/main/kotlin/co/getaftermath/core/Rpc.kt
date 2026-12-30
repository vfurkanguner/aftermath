package co.getaftermath.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

// Tolerant reading, as the iPhone's: a missing or odd field is null, never a crash.
fun JsonElement?.obj(): JsonObject? = this as? JsonObject
fun JsonElement?.arr(): JsonArray? = this as? JsonArray
fun JsonObject.str(name: String): String? = (this[name] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
fun JsonObject.int(name: String): Long? = (this[name] as? JsonPrimitive)?.takeIf { !it.isString }?.let { it.longOrNull ?: it.doubleOrNull?.toLong() }
fun JsonObject.bool(name: String): Boolean? = (this[name] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
fun JsonObject.items(name: String): List<JsonObject> = this[name].arr()?.mapNotNull { it.obj() } ?: emptyList()
fun json(text: String): JsonElement? = runCatching { Json.parseToJsonElement(text) }.getOrNull()

/** Why a call failed. `tag`: the server's own error (`NotFound`, `ThreadBusy`, …). */
class RpcFailure(val tag: String, message: String) : Exception(message) {
    companion object {
        const val DISCONNECTED = "Disconnected"
        fun disconnected() = RpcFailure(DISCONNECTED, "Disconnected.")

        /** The words the app shows for an error it knows; the server's own for others. */
        internal fun of(error: JsonObject?): RpcFailure {
            val tag = error?.str("_tag") ?: "Unknown"
            val words = when (tag) {
                "NotFound" -> "Not found on the computer."
                "AccessRemoved" -> "Your access to this project was removed."
                "DbError" -> "The computer couldn't read its database."
                "ThreadBusy" -> "A turn is already running."
                "ApprovalNotPending" -> "That request was already answered."
                "ApprovalOwnerOnly" -> "Only the computer's owner can answer this."
                else -> error?.str("message")?.ifEmpty { null } ?: "The computer refused: $tag"
            }
            return RpcFailure(tag, words)
        }
    }
}

/**
 * An Effect RPC client over one socket: unary calls answer once; a stream's chunks are acknowledged one by
 * one, as the server waits for that. When the socket ends every open call fails with `Disconnected`.
 */
class RpcClient(private val socket: StreamSocket, private val quiet: () -> Boolean = { false }) {
    private companion object {
        const val PING_MS = 5_000L
        /** In the background: often enough for a network to keep the connection, seldom enough for the battery. */
        const val QUIET_PING_MS = 4 * 60_000L
        const val ANSWER_MS = 20_000L
    }

    private sealed interface Pending
    private class Unary(val answer: CompletableDeferred<JsonElement?>) : Pending
    private class Stream(val chunks: Channel<JsonArray>) : Pending

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pending = ConcurrentHashMap<String, Pending>()
    private val ids = AtomicLong(1)
    private val ended = CompletableDeferred<Unit>()

    val isOpen get() = !ended.isCompleted
    suspend fun awaitClosed() = ended.await()

    fun start() {
        scope.launch {
            try {
                while (true) {
                    val message = json(socket.receive())
                    if (message is JsonArray) message.forEach { it.obj()?.let(::handle) } else message.obj()?.let(::handle)
                }
            } catch (_: Exception) {
            }
            close()
        }
        scope.launch {
            while (true) {
                val slept = System.nanoTime()
                val pingMs = if (quiet()) QUIET_PING_MS else PING_MS
                delay(pingMs)
                // Android held the app: that time was not the host's silence.
                val held = System.nanoTime() - slept > pingMs * 2_000_000
                if (!held && System.nanoTime() - socket.lastBytes > pingMs * 5_000_000) return@launch close()
                val asked = System.nanoTime()
                socket.send("""{"_tag":"Ping"}""")
                if (pingMs == PING_MS) continue
                // So seldom, each ping waits for its answer.
                delay(ANSWER_MS)
                if (System.nanoTime() - asked < ANSWER_MS * 2_000_000 && socket.lastBytes - asked < 0) return@launch close()
            }
        }
    }

    private fun request(id: String, tag: String, payload: JsonObject) = socket.send(
        buildJsonObject {
            put("_tag", "Request")
            put("id", id)
            put("tag", tag)
            put("payload", payload)
            put("headers", JsonArray(emptyList()))
        }.toString(),
    )

    private fun about(kind: String, id: String) = socket.send("""{"_tag":"$kind","requestId":"$id"}""")

    /** A call's success value; throws [RpcFailure]. */
    suspend fun call(tag: String, payload: JsonObject = JsonObject(emptyMap())): JsonElement? {
        val id = ids.getAndIncrement().toString()
        val answer = CompletableDeferred<JsonElement?>()
        pending[id] = Unary(answer)
        if (!isOpen) pending.remove(id).also { throw RpcFailure.disconnected() }
        request(id, tag, payload)
        try {
            return answer.await()
        } finally {
            pending.remove(id)
        }
    }

    /** A streaming call: each chunk's values. Ends with the stream, or with its failure. */
    fun stream(tag: String, payload: JsonObject = JsonObject(emptyMap())): Flow<List<JsonElement>> = flow {
        val id = ids.getAndIncrement().toString()
        val chunks = Channel<JsonArray>(Channel.UNLIMITED)
        pending[id] = Stream(chunks)
        if (!isOpen) pending.remove(id).also { throw RpcFailure.disconnected() }
        request(id, tag, payload)
        try {
            for (values in chunks) {
                if (values.isNotEmpty()) emit(values)
                about("Ack", id)
            }
        } finally {
            if (pending.remove(id) != null && isOpen) about("Interrupt", id)
        }
    }

    private fun handle(m: JsonObject) {
        val id = m.str("requestId") ?: m.int("requestId")?.toString()
        when (m.str("_tag")) {
            "Chunk" -> (pending[id ?: return] as? Stream)?.chunks?.trySend(m["values"].arr() ?: JsonArray(emptyList()))
            "Exit" -> {
                val exit = m["exit"].obj()
                val ok = exit?.str("_tag") == "Success"
                settle(id ?: return, if (ok) exit?.get("value").takeIf { it !is JsonNull } else null, if (ok) null else failure(exit))
            }
            "Defect" -> for (open in pending.keys) settle(open, null, RpcFailure("Defect", "The computer couldn't understand this app."))
        }
    }

    private fun failure(exit: JsonObject?): RpcFailure {
        val cause = exit?.get("cause")
        val reasons = cause.arr()?.mapNotNull { it.obj() } ?: listOfNotNull(cause.obj())
        val fail = reasons.firstOrNull { it.str("_tag") == "Fail" }
        return when {
            fail != null -> RpcFailure.of(fail["error"].obj())
            reasons.any { it.str("_tag") == "Die" } -> RpcFailure("Die", "The computer hit an error.")
            else -> RpcFailure("Interrupted", "Stopped by the computer.")
        }
    }

    private fun settle(id: String, value: JsonElement?, failure: RpcFailure?) {
        when (val p = pending.remove(id)) {
            is Unary -> if (failure == null) p.answer.complete(value) else p.answer.completeExceptionally(failure)
            is Stream -> p.chunks.close(failure)
            null -> Unit
        }
    }

    fun close() {
        if (!ended.complete(Unit)) return
        for (id in pending.keys) settle(id, null, RpcFailure.disconnected())
        socket.close()
        scope.cancel()
    }
}
