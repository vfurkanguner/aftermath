package co.getaftermath.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.time.Instant
import java.util.TimeZone

// Bots (`packages/contracts/src/bots.ts`): what one is, and what its rows and cards say, by the desktop's `bot-words.ts`.

data class BotStart(val id: String, /** Null: at a time. */ val event: String?, val words: String, val nextRunAt: Instant?, val blind: Boolean)
data class BotMemory(val id: String, val text: String, val who: String, val at: Instant, val proposed: Boolean, val replaces: List<String>)
/** `can`: `ask` or `work`; null: it is not shared with them. */
data class BotPerson(val accountId: String, val name: String, val can: String?)
data class BotKey(val id: String, val name: String, val host: String)
/** `keyId`: the owner has one for that address, which only has to be switched on. */
data class KeyWish(val name: String, val host: String, val why: String, val keyId: String?)
/** What starts it, as it is sent back; `words` as the person reads it. */
data class BotWish(val kind: String, val on: String? = null) {
    val short get() = if (kind == "issue") "New issues" else words
    val words get() = if (kind == "time") on.orEmpty() else if (kind == "issue") "A new issue comes in" else WHEN[on] ?: "A pull request changes"
    fun toJson() = buildJsonObject {
        put("kind", kind)
        if (kind == "pull-request") put("when", on)
        if (kind == "time") put("text", on)
    }

    companion object {
        private val WHEN = mapOf("check-fails" to "A check fails", "opened" to "A pull request opens", "changes-requested" to "Changes are asked for")
        /** What can be ticked; a time is written. */
        val CHOICES = listOf(BotWish("issue"), BotWish("pull-request", "opened"), BotWish("pull-request", "check-fails"))
    }
}

data class BotAsks(val code: Boolean, val issues: Boolean, val people: Boolean, val keys: Boolean) {
    /** "Before it changes code". */
    fun words(hasKeys: Boolean): String {
        val what = listOfNotNull("changes code".takeIf { code }, "closes issues".takeIf { issues }, "writes to people".takeIf { people }, "changes things with a key".takeIf { keys && hasKeys })
        return if (what.isEmpty()) "Never" else "Before it " + what.joined("or")
    }
    /** The same for a row with little room: "Code". */
    fun short(hasKeys: Boolean): String = listOfNotNull("Code".takeIf { code }, "Issues".takeIf { issues }, "People".takeIf { people }, "Keys".takeIf { keys && hasKeys }).joinToString(", ").ifEmpty { "Never" }

    fun toJson() = buildJsonObject {
        put("code", code)
        put("issues", issues)
        put("people", people)
        put("keys", keys)
    }
}

private fun List<String>.joined(last: String) = if (size < 2) joinToString("") else "${dropLast(1).joinToString(", ")} $last ${last()}"

/** What it still asks before it is on. `job`: what to do; `reading`: it answers that; `done`: nothing. */
enum class BotStep { NAME, LOOK, JOB, READING, CONNECT, TRYING, TRIED, HELLO, DONE }

data class BotLine(val text: String, val state: WorkState)

data class Bot(
    val id: String,
    val projectId: String,
    val threadId: String,
    /** Empty until it has one. */
    val name: String,
    val role: String,
    val look: BotLook,
    val job: String,
    val asks: BotAsks,
    val on: Boolean,
    val github: Boolean,
    val keys: List<BotKey>,
    val keyWish: KeyWish?,
    val step: BotStep,
    val wishes: List<BotWish>,
    /** Open issues from before it started. */
    val backlog: Long,
    val problem: String?,
    val starts: List<BotStart>,
    val memory: List<BotMemory>,
    val last: String,
    val lastAt: Instant,
    val people: List<BotPerson>,
    /** Whose it is, for someone it is shared with; null: this person's own. */
    val owner: String?,
) {
    val title get() = name.ifEmpty { "New bot" }
    val isSetUp get() = step == BotStep.HELLO || step == BotStep.DONE
    val grey get() = name.isEmpty() || (isSetUp && !on)
    val shared get() = owner != null || people.isNotEmpty()
    val kept get() = memory.filter { !it.proposed }
    val proposed get() = memory.firstOrNull { it.proposed }
    val ownerFirst get() = owner?.let(::firstName)?.ifEmpty { null } ?: "the owner"
    /** "GitHub, 1 key". */
    val uses get() = listOfNotNull("GitHub".takeIf { github }, keys.size.takeIf { it > 0 }?.let { if (it == 1) "1 key" else "$it keys" }).joinToString(", ").ifEmpty { "Only the project" }
    val startsShort get() = starts.joinToString(", ") { it.event?.let(SHORT::get) ?: it.words }.ifEmpty { "Nothing yet" }
    /** Under its name: who has it, or what it does. */
    val under get() = when {
        !isSetUp -> line(null).text
        owner != null -> if (owner.isEmpty()) "Shared with you" else "$ownerFirst's bot"
        people.isNotEmpty() -> (listOf("You") + people.map { firstName(it.name) }).joined("and")
        else -> role
    }

    /** Its second line in the list: what it needs, what it does, or what it did last. */
    fun line(thread: ThreadSummary?): BotLine {
        val state = thread?.state
        fun needs(text: String) = BotLine(text, WorkState.NEEDS_YOU)
        fun quiet(text: String) = BotLine(text, WorkState.QUIET)
        fun works(text: String) = BotLine(text, WorkState.WORKING)
        val waiting = thread?.waiting
        return when {
            state == WorkState.NEEDS_YOU && owner != null -> quiet("Waiting for $ownerFirst")
            state == WorkState.NEEDS_YOU -> needs(if (waiting?.by == null) "Needs your answer" else "${firstName(waiting.by)} ${waiting.text.replaceFirstChar { if (it == 'W') 'w' else it }}")
            step == BotStep.CONNECT -> needs("Needs GitHub")
            problem != null && !isSetUp -> needs("Could not go on")
            step == BotStep.READING -> works("Thinking")
            step == BotStep.TRYING -> works("Trying it out")
            step == BotStep.NAME -> quiet("Needs a name")
            step == BotStep.LOOK -> quiet("Choosing a look")
            step == BotStep.JOB -> quiet("Needs a job")
            step == BotStep.TRIED -> quiet("Waiting for your yes")
            state == WorkState.WORKING -> works("Working")
            !on -> quiet("Off")
            starts.any { it.blind } -> needs("Cannot see what starts it")
            keyWish != null -> needs(if (keyWish.keyId == null) "Needs a ${keyWish.name} key" else "Asks for your ${keyWish.name} key")
            proposed != null -> needs("Wants to remember something")
            last.isNotEmpty() -> quiet(last)
            owner != null -> quiet(role)
            else -> quiet(starts.firstOrNull { it.event != null }?.event?.let(WAITS::get) ?: starts.firstOrNull()?.words ?: "Waiting for you")
        }
    }

    companion object {
        private val SHORT = mapOf("issue" to "New issues", "pull-request" to "Pull requests", "slack" to "Slack", "webhook" to "Another app")
        private val WAITS = mapOf("issue" to "Waiting for new issues", "pull-request" to "Waiting for pull requests", "slack" to "Waiting for a message", "webhook" to "Waiting for a call")
        private fun at(o: JsonObject, field: String) = Instant.ofEpochMilli(o.int(field) ?: 0)

        /** Null for one this app cannot read: a newer computer's. */
        fun of(value: JsonElement): Bot? {
            val o = value.obj() ?: return null
            val setup = o["setup"].obj() ?: return null
            val asks = o["asks"].obj()
            val look = o["look"].obj()
            return Bot(
                id = o.str("id") ?: return null,
                projectId = o.str("projectId") ?: return null,
                threadId = o.str("threadId") ?: return null,
                name = o.str("name").orEmpty(),
                role = o.str("role").orEmpty(),
                look = BotLook(look?.str("shape") ?: "bowls", look?.int("hue")?.toInt() ?: 162),
                job = o.str("job").orEmpty(),
                asks = BotAsks(asks?.bool("code") ?: true, asks?.bool("issues") ?: true, asks?.bool("people") ?: true, asks?.bool("keys") ?: true),
                on = o.bool("on") ?: true,
                github = o.bool("github") ?: false,
                keys = o.items("keys").mapNotNull { BotKey(it.str("id") ?: return@mapNotNull null, it.str("name").orEmpty(), it.str("host").orEmpty()) },
                keyWish = o["keyWish"].obj()?.let { KeyWish(it.str("name").orEmpty(), it.str("host") ?: return@let null, it.str("why").orEmpty(), it.str("keyId")) },
                step = BotStep.entries.firstOrNull { it.name.lowercase() == setup.str("step") } ?: return null,
                wishes = setup.items("wishes").mapNotNull { w -> w.str("kind")?.let { BotWish(it, w.str("when") ?: w.str("text")) } },
                backlog = setup.int("backlog") ?: 0,
                problem = setup.str("problem"),
                starts = o.items("starts").mapNotNull { s -> BotStart(s.str("id") ?: return@mapNotNull null, s["event"].obj()?.str("kind"), s.str("words").orEmpty(), s.int("nextRunAt")?.let(Instant::ofEpochMilli), s.str("problem") != null) },
                memory = o.items("memory").mapNotNull { m ->
                    BotMemory(m.str("id") ?: return@mapNotNull null, m.str("text").orEmpty(), m.str("who").orEmpty(), at(m, "at"), m.bool("proposed") ?: false, m["replaces"].arr()?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty())
                },
                last = o.str("last").orEmpty(),
                lastAt = at(o, "lastAt"),
                people = o.items("people").mapNotNull(::person),
                owner = o["owner"].obj()?.let { it.str("name").orEmpty() },
            )
        }

        private fun person(o: JsonObject) = o.str("accountId")?.let { BotPerson(it, o.str("name").orEmpty(), o.str("can")) }
        fun people(value: JsonElement?): List<BotPerson> = value.arr()?.mapNotNull { it.obj()?.let(::person) }.orEmpty()
        fun keys(value: JsonElement?): List<BotKey> = value.arr()?.mapNotNull { k -> k.obj()?.let { o -> o.str("id")?.let { BotKey(it, o.str("name").orEmpty(), o.str("host").orEmpty()) } } }.orEmpty()
    }
}

/** "Ada Lin" → "Ada". */
fun firstName(name: String) = name.trim().split(Regex("\\s+")).first()

private val NAMES = listOf(
    "Otto", "Milo", "Pip", "Iris", "Juno", "Luna", "Echo", "Remy", "Nico", "Wren", "Hugo", "Cleo",
    "Finn", "Maya", "Theo", "Ruby", "Arlo", "Nova", "Bruno", "Lila", "Ozzy", "Tess", "Rio", "Vera",
)
/** Three names, none of them taken. */
fun botNames(taken: List<String>): List<String> = NAMES.filter { n -> taken.none { it.equals(n, ignoreCase = true) } }.ifEmpty { NAMES }.take(3)

/** What started a turn of a bot, in place of a message. */
data class BotCause(val kind: String, val title: String, val number: Long?, val more: Long?, val threadId: String?, val botId: String?) {
    companion object {
        fun of(o: JsonObject?): BotCause? = o?.str("kind")?.let { BotCause(it, o.str("title").orEmpty(), o.int("number"), o.int("more"), o.str("threadId"), o.str("botId")) }
    }
}

/** One row of what it shows: an issue it sorted, a package it updated. */
data class BotItem(val title: String, val kind: String, val number: Long?, val note: String?, val level: String?) {
    val bad get() = kind == "bug" || kind == "problem"
    /** What stands at its end; "Bug" is said once. */
    val end get() = listOfNotNull(level, note ?: "Bug".takeIf { kind == "bug" }).joinToString(" · ")
}

private const val BOT = "mcp__aftermath-bot__"
val Part.Tool.botTool: String? get() = if (name.startsWith(BOT)) name.removePrefix(BOT) else null
val Part.Approval.botTool: String? get() = if (toolName.startsWith(BOT)) toolName.removePrefix(BOT) else null

/** A number may come as text: the agent writes it. */
private fun JsonObject.number(field: String): Long? = (this[field] as? JsonPrimitive)?.contentOrNull?.toLongOrNull()?.takeIf { it > 0 }
private fun JsonObject.said(field: String): String? = str(field)?.replace(Regex("\\s+"), " ")?.trim()?.ifEmpty { null }

private fun Turn.did(tool: String) = parts.filterIsInstance<Part.Tool>().filter { it.botTool == tool && it.output != null && !it.isError }

/** The list a turn shows: its last. */
fun Turn.botItems(): List<BotItem> {
    val raw = did("show_items").lastOrNull()?.input?.get("items") ?: return emptyList()
    val rows = if (raw is JsonPrimitive) json(raw.contentOrNull.orEmpty()).arr() else raw.arr()
    return rows.orEmpty().take(20).mapNotNull { r ->
        val o = r.obj() ?: return@mapNotNull null
        BotItem(o.said("title")?.take(200) ?: return@mapNotNull null, o.str("kind") ?: "other", o.number("number"), o.said("note")?.take(60), o.said("level")?.take(20))
    }
}

/** The keys a turn has used, by name, each once. */
fun Turn.keysUsed(): List<String> = did("use_key").mapNotNull { it.input.said("key") }.distinct()
/** What it gave to other bots: to whom, and what. */
fun Turn.handed(): List<Pair<String, String>> = did("hand_over").map { (it.input.said("to") ?: "another bot") to it.input.said("title").orEmpty() }

/** It worked out the job: its first turn, and any that made a new plan. */
private fun Turn.settles() = parts.any { it is Part.Tool && it.botTool == "plan_job" && it.output != null && !it.isError }

/** Where a turn stands in the bot's set-up, for what follows it. */
data class BotPlace(
    /** The owner and the bot talk its job over. */
    val talk: Boolean,
    /** The job was settled here, last. */
    val settled: Boolean,
    /** The last thing before the owner's yes: the job settled, or tried out. */
    val ready: Boolean,
    val last: Boolean,
)

fun List<Turn>.botPlace(at: Int, setUp: Boolean, stands: Boolean = false): BotPlace {
    // The message that settled it was taken back: a job that waits for the owner is shown at the end.
    val plan = indexOfLast { it.settles() }.let { if (it < 0 && stands) lastIndex else it }
    val ready = if (plan < 0) -1 else maxOf(plan, indexOfLast { it.cause?.kind == "try" })
    return BotPlace(this[at].cause == null && (at <= plan || !setUp), at == plan, at == ready, at == lastIndex)
}

/** What a bot asks before one of its own tools runs. */
data class BotQuestion(
    val title: String,
    val line: String?,
    val yes: String,
    /** With a key: its name, and the request as it is. The bot's own words are never all there is to go by. */
    val key: String? = null,
    val request: String? = null,
    val body: String? = null,
    val number: Long? = null,
    /** For someone who waits for the owner: "Closing an issue". */
    val needs: String,
) {
    /** "Mina wants to close #483". */
    fun by(person: String) = "${firstName(person)} wants to ${title.removeSuffix("?").replaceFirstChar { it.lowercase() }}"
}

fun Part.Approval.botQuestion(): BotQuestion? {
    val n = input.number("number")
    val issue = n?.let { "#$it" } ?: "an issue"
    val about = input.said("title") ?: "this"
    return when (botTool) {
        "label_issue" -> BotQuestion("Label $issue?", input.said("labels"), "Label it", number = n, needs = "Labelling an issue")
        "close_issue" -> BotQuestion("Close $issue?", input.number("repeat_of")?.let { "Repeat of #$it" }, "Close it", number = n, needs = "Closing an issue")
        "comment_on_issue" -> BotQuestion("Write on $issue?", input.str("text"), "Send it", number = n, needs = "Writing on an issue")
        "answer_in_slack" -> BotQuestion("Send this answer in Slack?", input.str("text"), "Send it", needs = "Answering in Slack")
        "start_work" -> BotQuestion("Start on “$about”?", "In its own copy of the project. You merge it.", "Start it", needs = "Starting work")
        "hand_over" -> BotQuestion("Give “$about” to ${input.said("to") ?: "another bot"}?", null, "Hand it over", needs = "Giving work to another bot")
        "use_key" -> {
            val key = input.said("key") ?: "a key"
            // What cannot be read counts as a change.
            val method = input.str("method")?.takeIf { it in listOf("GET", "POST", "PUT", "PATCH", "DELETE") }
            val reads = method == "GET"
            val said = input.said("what")?.trimEnd('?', ' ')?.take(200)?.ifEmpty { null }
            BotQuestion(
                said?.let { "$it?" } ?: if (reads) "Look something up with your $key key?" else "Change something with your $key key?",
                null,
                if (reads) "Allow" else input.said("yes")?.take(20) ?: "Allow",
                key, "${method ?: "?"} ${input.str("path").orEmpty()}",
                listOfNotNull(input.str("body"), input.str("headers"), input.str("auth")).joinToString("\n\n").ifEmpty { null },
                needs = if (reads) "Looking there" else "Changing something there",
            )
        }
        else -> null
    }
}

/** An issue's title, from what the conversation has shown or read of it. */
fun List<Turn>.issueTitle(number: Long): String? {
    val listed = Regex("^#$number (.+)$", RegexOption.MULTILINE)
    return asReversed().firstNotNullOfOrNull { t ->
        t.cause?.takeIf { it.number == number }?.title ?: t.botItems().firstOrNull { it.number == number }?.title
            ?: t.parts.firstNotNullOfOrNull { p -> (p as? Part.Tool)?.takeIf { it.botTool != null }?.output?.let { listed.find(it) }?.groupValues?.get(1)?.replace(Regex(" \\([^)]*, by [^)]*\\)$"), "") }
    }
}

/** One of its own calls in plain words; null for any other tool. */
internal fun Part.Tool.botWords(): String? {
    val now = output == null
    fun say(running: String, done: String, failed: String) = if (now) running else if (isError) failed else done
    val issue = input.number("number")?.let { "#$it" } ?: "an issue"
    return when (botTool) {
        null -> null
        "plan_job" -> say("Working out the job", "Worked out the job", "Could not work out the job")
        "show_items" -> say("Making a list", "Made a list", "Could not make a list")
        "remember" -> say("Asking to remember", "Asked to remember", "Could not ask to remember")
        "say_done" -> if (now) "Finishing" else "Finished"
        "list_issues" -> say("Reading the open issues", "Read the open issues", "Could not read the issues")
        "list_pull_requests" -> say("Reading the pull requests", "Read the pull requests", "Could not read the pull requests")
        "read_issue", "read_pull_request" -> say("Reading $issue", "Read $issue", "Could not read $issue")
        "label_issue" -> say("Labelling $issue", "Labelled $issue", "Did not label $issue")
        "close_issue" -> say("Closing $issue", "Closed $issue", "Did not close $issue")
        "comment_on_issue" -> say("Writing on $issue", "Wrote on $issue", "Did not write on $issue")
        "answer_in_slack" -> say("Answering in Slack", "Answered in Slack", "Did not answer in Slack")
        "start_work" -> say("Opening a thread", "Opened a thread", "Did not open a thread")
        "hand_over" -> say("Handing over", "Handed over", "Could not hand over")
        "need_key" -> say("Asking for a key", "Asked for a key", "Could not ask for a key")
        "use_key" -> (input.said("key") ?: "a key").let { k -> if (input.str("method") == "GET") say("Looking in $k", "Looked in $k", "Could not look in $k") else say("Changing something in $k", "Changed something in $k", "Changed nothing in $k") }
        else -> "Used one of its own tools"
    }
}

data class BotUsage(val runs: Long, val tokens: Long, /** This month's days so far: runs of each. */ val days: List<Long>, val length: Int, /** Empty places before the 1st, Monday first. */ val before: Int, val month: String) {
    companion object {
        fun of(value: JsonElement?): BotUsage {
            val all = value.arr()?.mapNotNull { it.obj() }.orEmpty()
            val today = all.lastOrNull()?.str("day")?.let { runCatching { java.time.LocalDate.parse(it) }.getOrNull() } ?: java.time.LocalDate.now()
            val byDay = all.associateBy { it.str("day") }
            val mine = (1..today.dayOfMonth).map { byDay[today.withDayOfMonth(it).toString()] }
            return BotUsage(mine.sumOf { it?.int("runs") ?: 0 }, mine.sumOf { it?.int("tokens") ?: 0 }, mine.map { it?.int("runs") ?: 0 }, today.lengthOfMonth(), today.withDayOfMonth(1).dayOfWeek.value - 1, today.month.getDisplayName(java.time.format.TextStyle.FULL, java.util.Locale.ENGLISH))
        }
    }
}
/** 0 for none, else 1 to 4 against the busiest day. */
fun levelOf(runs: Long, most: Long): Int = if (runs == 0L || most == 0L) 0 else ((runs * 4 + most - 1) / most).toInt()

/** The calls about a bot. Each answers with it as it is now; the list follows by itself. */
class BotCalls(private val host: HostConnection, private val botId: String) {
    private suspend fun ask(tag: String, more: JsonObjectBuilder.() -> Unit = {}) {
        try {
            host.call(tag, buildJsonObject { put("botId", botId); more() })
        } catch (e: RpcFailure) {
            throw plain(e)
        }
    }

    suspend fun wishes(all: List<BotWish>) = ask("SetBotWishes") { put("wishes", JsonArray(all.map { it.toJson() })) }
    suspend fun name(name: String) = ask("NameBot") { put("name", name.trim()) }
    suspend fun look(look: BotLook, keep: Boolean) = ask("SetBotLook") { putJsonObject("look") { put("shape", look.shape); put("hue", look.hue) }; put("keep", keep) }
    suspend fun checkGithub() = ask("CheckBotGithub")
    /** Empty: it only tries again. */
    suspend fun tell(text: String) = ask("TellBot") { put("text", text.trim()) }
    /** It shows what it would do, and changes nothing. */
    suspend fun tryOut() = ask("TryBot")
    suspend fun start() = ask("StartBot")
    suspend fun backlog(sort: Boolean) = ask("AnswerBotBacklog") { put("sort", sort) }
    suspend fun fix(number: Long) = ask("StartBotWork") { put("number", number) }
    suspend fun rename(name: String) = ask("UpdateBot") { put("name", name.trim()) }
    suspend fun job(job: String) = ask("UpdateBot") { put("job", job.trim()) }
    suspend fun asks(asks: BotAsks) = ask("UpdateBot") { put("asks", asks.toJson()) }
    suspend fun on(on: Boolean) = ask("UpdateBot") { put("on", on) }
    suspend fun delete() = ask("DeleteBot")
    suspend fun github(on: Boolean) = ask("UpdateBot") { put("github", on) }
    suspend fun addTime(text: String) = ask("AddBotStart") { put("timezone", zone()); putJsonObject("start") { put("text", text.trim()) } }
    suspend fun removeStart(id: String) = ask("RemoveBotStart") { put("startId", id) }
    suspend fun remember(text: String) = ask("AddBotMemory") { put("text", text.trim()) }
    suspend fun forget(id: String) = ask("RemoveBotMemory") { put("memoryId", id) }
    suspend fun answerMemory(id: String, keep: Boolean) = ask("AnswerBotMemory") { put("memoryId", id); put("keep", keep) }
    suspend fun person(accountId: String, can: String?) = ask("SetBotPerson") { put("accountId", accountId); put("can", can?.let(::JsonPrimitive) ?: JsonNull) }
    suspend fun key(id: String, on: Boolean) = ask("SetBotKey") { put("keyId", id); put("on", on) }
    suspend fun dropWish() = ask("DropBotKeyWish")
    /** The computer keeps it locked; it never comes back here. */
    suspend fun addKey(wish: KeyWish, secret: String) = ask("AddVaultKey") { put("name", wish.name); put("host", wish.host); put("secret", secret.trim()) }

    suspend fun people(): List<BotPerson> = Bot.people(host.call("ListBotPeople", buildJsonObject { put("botId", botId) }))
    suspend fun usage(): BotUsage = BotUsage.of(host.call("ReadBotUsage", buildJsonObject { put("botId", botId); put("timezone", zone()) }))

    companion object {
        private fun zone(): String = TimeZone.getDefault().id
        private fun plain(e: RpcFailure) = if (e.tag == "BotFailed" && e.message.orEmpty().startsWith("The computer refused")) RpcFailure(e.tag, "It did not work. Try again.") else e

        /** Makes one; its conversation, where it asks for its name and its job. */
        suspend fun create(host: HostConnection, projectId: String, agent: Agent, model: String): String {
            val made = try {
                host.call("CreateBot", buildJsonObject {
                    put("projectId", projectId)
                    put("agent", agent.id)
                    put("model", model)
                    agent.accountId?.let { put("accountId", it) }
                    put("timezone", zone())
                })
            } catch (e: RpcFailure) {
                throw plain(e)
            }
            return made.obj()?.str("threadId") ?: throw HostError.BadAnswer()
        }
    }
}
