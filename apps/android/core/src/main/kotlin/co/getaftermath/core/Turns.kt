package co.getaftermath.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.time.Duration
import java.time.Instant
import kotlin.math.roundToLong

// A thread's events folded into turns, by the rules of the web's `foldEvents` and the iPhone's `ThreadFold`.

enum class TurnState { RUNNING, COMPLETED, FAILED, INTERRUPTED }

sealed interface Part {
    data class Text(val id: String, val text: String, val parent: String?, val thought: Boolean) : Part
    data class Tool(val id: String, val name: String, val input: JsonObject, val output: String?, val isError: Boolean, val parent: String?, val startedAt: Instant? = null, val endedAt: Instant? = null) : Part
    data class Approval(
        val requestId: String,
        val toolName: String,
        val input: JsonObject,
        val reason: String,
        /** `always`, `folder`, or null: what the computer offers to remember. */
        val remember: String?,
        val folder: String?,
        /** An app's own question, which outlives its turn. */
        val app: Boolean,
        val decision: String? = null,
    ) : Part {
        /** It reaches outside the thread's folder: never remembered as a rule for the tool. */
        val outside get() = reason == "outside-cwd"
    }
    data class Notice(val text: String) : Part
}

data class Author(val accountId: String, val name: String)

data class Turn(
    val id: String,
    val said: String = "",
    val attachments: List<String> = emptyList(),
    val state: TurnState = TurnState.RUNNING,
    val error: String? = null,
    val parts: List<Part> = emptyList(),
    val startedAt: Instant? = null,
    val endedAt: Instant? = null,
    val workedMs: Long? = null,
    /** What started it, when no one wrote: a bot's own start. */
    val cause: BotCause? = null,
    /** Who wrote it, when that is not the computer's owner. */
    val by: Author? = null,
) {
    val worked: Duration? get() = workedMs?.let(Duration::ofMillis) ?: endedAt?.let { end -> startedAt?.let { Duration.between(it, end) } }
    fun waits(a: Part.Approval) = a.decision == null && (state == TurnState.RUNNING || a.app)
    val pending: List<Part.Approval> get() = parts.filterIsInstance<Part.Approval>().filter(::waits)
}

/** What a turn did, in reading order: words, and between them the work, folded into one line. */
sealed interface Block {
    data class Words(val text: String) : Block
    data class Work(val steps: List<Part>) : Block
    data class Ask(val approval: Part.Approval) : Block
    data class Note(val text: String) : Block
}

/** While it runs, all its work is one line under its words; once it ended, that line is over the last of them. */
fun Turn.blocks(): List<Block> {
    val calls = parts.filterIsInstance<Part.Tool>().mapTo(HashSet()) { it.id }
    val running = state == TurnState.RUNNING
    val out = ArrayList<Block>()
    val live = ArrayList<Part>()
    fun work(p: Part) {
        val last = out.lastOrNull()
        when {
            running -> live += p
            last is Block.Work -> out[out.size - 1] = Block.Work(last.steps + p)
            else -> out += Block.Work(listOf(p))
        }
    }
    for (p in parts) when (p) {
        is Part.Text -> if (p.text.isNotBlank()) if (p.thought || p.parent in calls) work(p) else out += Block.Words(p.text.trim())
        // The call that waits is what the question is about, not yet a step.
        // Its list is shown as one, and its last word is for the bots' list.
        is Part.Tool -> if (p.botTool in listOf("show_items", "say_done") && !p.isError) Unit else if (p.output != null || pending.isEmpty()) work(p)
        is Part.Approval -> if (waits(p)) out += Block.Ask(p) else work(p)
        is Part.Notice -> out += Block.Note(p.text)
    }
    if (running) return out + Block.Work(live)
    if (out.none { it is Block.Work }) return out
    val last = out.indexOfLast { it is Block.Words }
    if (last < 0) return out
    var answer = last
    while (answer > 0 && out[answer - 1] is Block.Words) answer--
    val steps = ArrayList<Part>()
    val kept = ArrayList<Block>()
    out.forEachIndexed { i, b ->
        when {
            b is Block.Work -> steps += b.steps
            b is Block.Words && i < answer -> steps += Part.Text("", b.text, null, false)
            else -> kept += b
        }
    }
    return listOf(Block.Work(steps)) + kept
}

class ThreadView private constructor(val lastSeq: Long, val turns: List<Turn>, private val rewound: Set<String>) {
    constructor() : this(0, emptyList(), emptySet())

    /** Folds a batch. An event already seen is skipped, one of an unknown kind only moves on. */
    fun fold(events: List<JsonElement>): ThreadView {
        var seq = lastSeq
        val turns = this.turns.toMutableList()
        val gone = rewound.toMutableSet()
        for (raw in events) {
            val e = raw.obj() ?: continue
            val at = e.int("seq") ?: continue
            if (at <= seq) continue
            seq = at
            val body = e["body"].obj() ?: continue
            val type = body.str("type") ?: continue
            val turnId = e.str("turnId").orEmpty()
            if (type !in KNOWN || turnId in gone) continue
            var i = turns.indexOfLast { it.id == turnId }
            if (i < 0) {
                turns += Turn(turnId)
                i = turns.size - 1
            }
            if (type == "turns-rewound") {
                val from = turns.indexOfFirst { it.id == body.str("fromTurnId") }
                if (from in 0..<i) {
                    turns.subList(from, i).mapTo(gone) { it.id }
                    turns.subList(from, i).clear()
                }
            } else turns[i] = turns[i].with(type, body, instant(e.str("at"))).let { t -> if (type != "user-message") t else t.copy(by = e["actor"].obj()?.let { a -> a.str("accountId")?.let { Author(it, a.str("name").orEmpty()) } }) }
        }
        return ThreadView(seq, turns, gone)
    }

    private fun Turn.with(type: String, b: JsonObject, at: Instant?): Turn = when (type) {
        "user-message" -> copy(said = b.str("text").orEmpty(), attachments = b.items("attachments").mapNotNull { it.str("name") }, startedAt = startedAt ?: at, cause = BotCause.of(b["cause"].obj()))
        "turn-started" -> copy(startedAt = at ?: startedAt)
        "text-delta", "reasoning-delta" -> {
            val thought = type == "reasoning-delta"
            val id = b.str("partId").orEmpty()
            val more = b.str("text").orEmpty()
            val i = parts.indexOfLast { it is Part.Text && it.id == id && it.thought == thought }
            if (i < 0) copy(parts = parts + Part.Text(id, more, b.str("parentToolCallId"), thought))
            else replace(i, (parts[i] as Part.Text).let { it.copy(text = it.text + more) })
        }
        "tool-call" -> copy(parts = parts + Part.Tool(b.str("toolCallId").orEmpty(), b.str("name").orEmpty(), b["input"].obj() ?: JsonObject(emptyMap()), null, false, b.str("parentToolCallId"), startedAt = at))
        "tool-result" -> {
            val i = parts.indexOfLast { it is Part.Tool && it.id == b.str("toolCallId") }
            if (i < 0) this else replace(i, (parts[i] as Part.Tool).copy(output = b.str("output") ?: b["output"]?.toString().orEmpty(), isError = b.bool("isError") ?: false, endedAt = at))
        }
        "approval-request" -> copy(
            parts = parts + Part.Approval(
                b.str("requestId").orEmpty(), b.str("toolName").orEmpty(), b["input"].obj() ?: JsonObject(emptyMap()), b.str("reason").orEmpty(),
                remember = if (b.bool("allowAlways") == true) "always" else b.str("allowAlways"), b.str("folder"), b.bool("app") ?: false,
            ),
        )
        "approval-resolved" -> {
            val i = parts.indexOfLast { it is Part.Approval && it.requestId == b.str("requestId") }
            if (i < 0) this else replace(i, (parts[i] as Part.Approval).copy(decision = b.str("decision") ?: "cancelled"))
        }
        // A retry adds to the turn's time.
        "usage" -> b.int("durationMs")?.let { copy(workedMs = (workedMs ?: 0) + it) } ?: this
        "turn-completed" -> copy(state = TurnState.COMPLETED, endedAt = at)
        "turn-failed" -> copy(state = TurnState.FAILED, endedAt = at, error = b.str("message").orEmpty())
        "turn-interrupted" -> copy(state = TurnState.INTERRUPTED, endedAt = at)
        "notice" -> copy(parts = parts + Part.Notice(b.str("text").orEmpty()))
        else -> this
    }

    private fun Turn.replace(i: Int, part: Part) = copy(parts = parts.toMutableList().also { it[i] = part })

    private companion object {
        val KNOWN = setOf(
            "user-message", "turn-started", "text-delta", "reasoning-delta", "tool-call", "tool-result", "approval-request", "approval-resolved",
            "usage", "turn-completed", "turn-failed", "turn-interrupted", "notice", "turns-rewound",
        )
    }
}

/** "8s", "1m 12s", "1h 4m". */
fun shortDuration(d: Duration): String {
    val s = (d.toMillis() / 1000.0).roundToLong().coerceAtLeast(0)
    return when {
        s < 60 -> "${s}s"
        s < 3600 -> if (s % 60 == 0L) "${s / 60}m" else "${s / 60}m ${s % 60}s"
        else -> if (s % 3600 < 60) "${s / 3600}h" else "${s / 3600}h ${s % 3600 / 60}m"
    }
}

/** A step in plain words, and what it is about: "You allowed" · `npm test`. */
fun Part.words(): Pair<String, String> = when (this) {
    is Part.Text -> (if (thought) "Thought" else "Said") to text.trim()
    is Part.Notice -> "" to text
    is Part.Approval -> (if (decision?.startsWith("approve") == true) "You allowed" else "You didn't allow") to about(toolName, input)
    is Part.Tool -> plain() to ""
}

/** What a tool call is about: its command, file, search or address; else the tool's own name. */
fun about(toolName: String, input: JsonObject): String {
    for (field in listOf("command", "file_path", "notebook_path", "path", "pattern", "query", "url", "description")) input.str(field)?.ifBlank { null }?.let { return if (field.endsWith("path")) it.substringAfterLast('/') else it }
    // mcp__server__tool
    return toolName.removePrefix("mcp__").replace("__", " · ").replace('_', ' ')
}

// Questions and approvals.

data class Choice(val label: String, val description: String)
data class Question(val text: String, val multi: Boolean, val choices: List<Choice>)
data class Picked(val labels: Set<String> = emptySet(), val other: String = "")

val Part.Approval.isQuestion get() = toolName == "AskUserQuestion"
val Part.Approval.isPlan get() = toolName == "ExitPlanMode"
val Part.Approval.questions: List<Question>
    get() = input.items("questions").mapNotNull { q ->
        Question(
            q.str("question")?.trim()?.ifEmpty { null } ?: return@mapNotNull null,
            q.bool("multiSelect") ?: false,
            q.items("options").mapNotNull { o -> Choice(o.str("label")?.trim()?.ifEmpty { null } ?: return@mapNotNull null, o.str("description")?.trim().orEmpty()) },
        )
    }

/** A single choice takes the place of the last one and of the written answer; several add up. */
fun Question.pick(now: Picked, label: String): Picked = when {
    !multi -> Picked(setOf(label))
    label in now.labels -> now.copy(labels = now.labels - label)
    else -> now.copy(labels = now.labels + label)
}

fun Question.write(now: Picked, text: String): Picked = if (multi || text.isBlank()) now.copy(other = text) else Picked(emptySet(), text)

/** The answer in the question's own order, then the person's words; null while there is none. */
fun Question.answer(p: Picked): String? = (choices.map { it.label }.filter { it in p.labels } + listOf(p.other.trim())).filter { it.isNotEmpty() }.joinToString(", ").ifEmpty { null }

/** The calls that steer a thread, with their payloads (`packages/contracts/src/rpc.ts`). */
object Steer {
    private fun on(threadId: String, more: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit = {}) = buildJsonObject {
        put("threadId", threadId)
        more()
    }

    /** Sends, or queues while a turn runs; one that began in between queues too. True: it waits. */
    suspend fun send(host: HostConnection, threadId: String, text: String, busy: Boolean): Boolean {
        val payload = on(threadId) { put("text", text.trim()) }
        if (!busy) {
            try {
                host.call("SendMessage", payload)
                return false
            } catch (e: RpcFailure) {
                if (e.tag != "ThreadBusy") throw e
            }
        }
        host.call("QueueMessage", payload)
        return true
    }

    /** `approve`, `approve-always`, `approve-folder` or `deny`. */
    suspend fun decide(host: HostConnection, threadId: String, requestId: String, decision: String) = respond(host, threadId, requestId, decision) {}
    suspend fun answer(host: HostConnection, threadId: String, requestId: String, answers: Map<String, String>) =
        respond(host, threadId, requestId, "approve") { putJsonObject("answers") { answers.forEach { (q, a) -> put(q, JsonPrimitive(a)) } } }

    suspend fun acceptPlan(host: HostConnection, threadId: String, requestId: String, mode: String) = respond(host, threadId, requestId, "approve") { put("mode", mode) }
    suspend fun revisePlan(host: HostConnection, threadId: String, requestId: String, feedback: String) =
        respond(host, threadId, requestId, "deny") { feedback.trim().ifEmpty { null }?.let { put("feedback", it) } }

    private suspend fun respond(host: HostConnection, threadId: String, requestId: String, decision: String, more: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit) {
        host.call("RespondToApproval", on(threadId) {
            put("requestId", requestId)
            put("decision", decision)
            more()
        })
    }

    suspend fun stop(host: HostConnection, threadId: String) = host.call("InterruptTurn", on(threadId))
    suspend fun pin(host: HostConnection, threadId: String, pinned: Boolean) = host.call("SetThreadPinned", on(threadId) { put("pinned", pinned) })
    suspend fun archive(host: HostConnection, threadId: String) = host.call("SetThreadArchived", on(threadId) { put("archived", true) })
    suspend fun removeQueued(host: HostConnection, threadId: String, id: String) = host.call("RemoveQueuedMessage", on(threadId) { put("id", id) })
}
