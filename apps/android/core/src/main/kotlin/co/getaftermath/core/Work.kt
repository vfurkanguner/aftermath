package co.getaftermath.core

import kotlinx.serialization.json.JsonObject
import java.time.Duration
import java.time.Instant

// All the work of a turn as its one line and the box under it, by the rules of the web's `work.ts`.

enum class WorkKind { READ, EDIT, SEARCH, COMMAND, CHECKS, WEB, MCP, OTHER, THOUGHT, SAID, DECIDED }

/** One kind of work, however often the agent went back to it. */
data class WorkRow(val key: String, val kind: WorkKind, val steps: List<Part>, val live: Boolean) {
    val calls get() = steps.filterIsInstance<Part.Tool>()
}

data class Task(val id: String?, val text: String, val now: String, val status: String) {
    val done get() = status == "completed"
    val running get() = status == "in_progress"
}

private val TASK_CALLS = setOf("TodoWrite", "TaskCreate", "TaskUpdate", "TaskGet", "TaskList")
private val CREATED = Regex("""Task #([\w-]+)""")

/** The agent's own task list in this turn; empty while it wrote none. */
fun Turn.tasks(): List<Task> {
    var list = listOf<Task>()
    var made = 0
    for (p in parts) if (p is Part.Tool && p.parent == null && !p.isError) when (p.name) {
        "TodoWrite" -> if ("todos" in p.input) list = p.input.items("todos").mapNotNull { t ->
            val text = t.str("content")?.ifBlank { null } ?: return@mapNotNull null
            Task(null, text, t.str("activeForm")?.ifBlank { null } ?: text, t.str("status") ?: "pending")
        }
        "TaskCreate" -> p.input.str("subject")?.ifBlank { null }?.let { text ->
            made++
            list = list + Task(p.output?.let { CREATED.find(it)?.groupValues?.get(1) } ?: "$made", text, p.input.str("activeForm")?.ifBlank { null } ?: text, "pending")
        }
        "TaskUpdate" -> {
            val id = p.input.str("taskId") ?: p.input["taskId"]?.toString()
            val status = p.input.str("status")
            list = if (status == "deleted") list.filterNot { it.id == id } else list.map { t ->
                if (t.id == null || t.id != id) t else {
                    val text = p.input.str("subject")?.ifBlank { null } ?: t.text
                    t.copy(text = text, now = p.input.str("activeForm")?.ifBlank { null } ?: if (t.now == t.text) text else t.now, status = status ?: t.status)
                }
            }
        }
    }
    return list
}

/** "3 of 4": the task it is on, else how many are done. */
fun List<Task>.place() = "${count { it.done } + if (any { it.running }) 1 else 0} of $size"

/** A row for each kind of work, in the order each first came; what runs now is last. */
fun List<Part>.rows(running: Boolean): List<WorkRow> {
    val done = LinkedHashMap<String, WorkRow>()
    val live = LinkedHashMap<String, WorkRow>()
    for (p in this) {
        if (p is Part.Tool && p.name in TASK_CALLS) continue
        val now = running && p is Part.Tool && p.output == null
        val (kind, group) = when (p) {
            is Part.Text -> (if (p.thought) WorkKind.THOUGHT else WorkKind.SAID).let { it to it.name }
            is Part.Tool -> p.kind().let { it to when (it) { WorkKind.OTHER -> p.id; WorkKind.MCP -> "mcp:${p.server}"; else -> it.name } }
            is Part.Approval -> WorkKind.DECIDED to p.requestId
            is Part.Notice -> continue
        }
        val to = if (now) live else done
        val key = if (now) "live:$group" else group
        to[key] = WorkRow(key, kind, to[key]?.steps.orEmpty() + p, now)
    }
    return done.values + live.values
}

private fun Part.Tool.kind(): WorkKind = when (name) {
    "Bash" -> if (isCheck(input.str("command").orEmpty())) WorkKind.CHECKS else WorkKind.COMMAND
    "Read", "NotebookRead" -> WorkKind.READ
    "Edit", "MultiEdit", "NotebookEdit", "Write" -> WorkKind.EDIT
    "Grep", "Glob" -> WorkKind.SEARCH
    "WebSearch", "WebFetch" -> WorkKind.WEB
    else -> if (name.startsWith("mcp__") && botTool == null) WorkKind.MCP else WorkKind.OTHER
}

private fun sentence(s: String) = s.replace(Regex("[_-]+"), " ").trim().replaceFirstChar(Char::uppercase)
private val Part.Tool.server get() = sentence(name.split("__").getOrElse(1) { "" }.removePrefix("aftermath-"))
private val Part.Tool.file get() = (input.str("file_path") ?: input.str("notebook_path") ?: input.str("path"))?.trimEnd('/')?.substringAfterLast('/')?.ifBlank { null }

private const val RUNNER = """(?:(?:pnpm|npm|yarn|bun|npx|vp|deno|uv|poetry|make|just|cargo|go|swift|dotnet|mix|gradle|\./gradlew|mvn|bundle exec)\s+)"""
private const val ARGS = """(?:(?:run|exec|dlx|-\S+)\s+)*"""
private val CHECKS = Regex("""^(?:$RUNNER$ARGS(?:test|tests|check|lint|typecheck|vitest|jest|tsc|eslint|clippy|vet|pytest|rspec)\b|(?:vitest|jest|pytest|tsc|eslint|rspec|ruff|mypy|playwright test)\b|(?:npx|pnpm|bunx)\s+playwright\s+test\b)""")
private val INSTALL = Regex("""^(?:pnpm|npm|yarn|bun|pip3?|brew|cargo|vp)\s+(?:install|add|i|ci)\b""")
private val BUILD = Regex("""^$RUNNER${ARGS}build\b""")
private val LOOKING = Regex("""^(?:ls|cat|head|tail|find|grep|rg|sed -n|wc|tree|pwd|stat|file|du|which)\b""")
private val WRAPPED = Regex("""^(?:/\S+/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$""")
private val BEFORE = Regex("""^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*|(?:export\s+)?[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)\s*(?:&&|;)?\s*)""")

/** The command itself, without a shell around it, a `cd` or variables before it. */
internal fun plainCommand(command: String): String {
    var text = command.trim()
    WRAPPED.find(text)?.let { text = it.groupValues[2].trim() }
    while (true) text = BEFORE.replaceFirst(text, "").also { if (it == text) return text }
}
internal fun isCheck(command: String) = plainCommand(command).split(Regex("""\s*(?:&&|;|\n)\s*""")).any { CHECKS.containsMatchIn(it.trim()) }

/** What an agent's description opens with, as it goes on and once it is over. */
private val VERBS = """
    add Adding Added|apply Applying Applied|build Building Built|check Checking Checked|clean Cleaning Cleaned|commit Committing Committed|compare Comparing Compared
    |copy Copying Copied|count Counting Counted|create Creating Created|delete Deleting Deleted|download Downloading Downloaded|fetch Fetching Fetched|find Finding Found
    |fix Fixing Fixed|format Formatting Formatted|generate Generating Generated|get Getting Got|inspect Inspecting Inspected|install Installing Installed|kill Stopping Stopped
    |launch Launching Launched|list Listing Listed|look Looking Looked|move Moving Moved|open Opening Opened|print Printing Printed|push Pushing Pushed|read Reading Read
    |remove Removing Removed|rename Renaming Renamed|restart Restarting Restarted|run Running Ran|search Searching Searched|show Showing Showed|start Starting Started
    |stop Stopping Stopped|test Testing Tested|typecheck Typechecking Typechecked|update Updating Updated|view Viewing Viewed|wait Waiting Waited|write Writing Wrote
""".split('|').associate { it.trim().split(' ').let { (verb, now, done) -> verb to (now to done) } }

/** One call in plain words: never a raw command or a tool's own name. */
fun Part.Tool.plain(): String {
    botWords()?.let { return it }
    val now = output == null
    fun say(running: String, done: String, failed: String) = if (now) running else if (isError) failed else done
    fun about(running: String, done: String, verb: String, what: String) = say("$running $what", "$done $what", "Could not $verb $what")
    return when (name) {
        "Bash" -> {
            val command = input.str("command").orEmpty()
            val said = input.str("description")?.trim()?.removeSuffix(".")?.ifEmpty { null }?.takeIf { plainCommand(it) != plainCommand(command) }
            val text = plainCommand(command)
            when {
                said != null -> VERBS[said.substringBefore(' ').lowercase()]?.let { (going, done) -> (if (now) going else done) + said.dropWhile { it != ' ' } } ?: said
                isCheck(command) -> if (now) "Running the checks" else "Ran the checks"
                "git commit" in text -> if (now) "Committing" else "Committed the changes"
                text.startsWith("git push") -> if (now) "Pushing" else "Pushed the branch"
                INSTALL.containsMatchIn(text) -> if (now) "Installing packages" else "Installed packages"
                BUILD.containsMatchIn(text) -> if (now) "Building" else "Built the project"
                LOOKING.containsMatchIn(text) -> if (now) "Looking through the files" else "Looked through the files"
                else -> if (now) "Running a command" else "Ran a command"
            }
        }
        "Read", "NotebookRead" -> about("Reading", "Read", "read", file ?: "a file")
        "Edit", "MultiEdit", "NotebookEdit" -> about("Editing", "Edited", "edit", file ?: "a file")
        "Write" -> about("Writing", "Wrote", "write", file ?: "a file")
        "Grep", "Glob" -> if (now) "Searching the files" else about("", "Searched for", "search for", input.str("pattern")?.let { "“${it.take(60)}”" } ?: "the files").trim()
        "WebSearch" -> say("Searching the web", "Searched the web", "Could not search the web")
        "WebFetch" -> about("Reading", "Read", "read", input.str("url")?.substringAfter("://")?.substringBefore('/')?.removePrefix("www.")?.ifBlank { null } ?: "a page")
        "Agent", "Task" -> input.str("description")?.ifBlank { null } ?: "A helper"
        "Skill" -> about("Using", "Used", "use", input.str("skill")?.let { "the $it skill" } ?: "a skill")
        else -> if (name.startsWith("mcp__")) "$server: ${name.split("__").drop(2).joinToString(" ").replace(Regex("[_-]+"), " ").trim()}" else about("Using", "Used", "use", sentence(name))
    }
}

/** What the turn does now, in plain words. */
fun Turn.now(): String {
    if (pending.isNotEmpty()) return "Waiting for you"
    tasks().lastOrNull { it.running }?.let { return it.now }
    if ((parts.lastOrNull() as? Part.Text)?.thought == false) return "Writing"
    val calls = parts.filterIsInstance<Part.Tool>()
    val at = calls.lastOrNull { it.output == null && it.name !in TASK_CALLS }
    if (at?.name == "Agent" || at?.name == "Task") return "Working with a helper"
    if (at != null && (at.name == "Bash" || at.kind() == WorkKind.OTHER || at.kind() == WorkKind.MCP)) return at.plain()
    // Its checks did not pass, and it has run nothing since.
    if (calls.lastOrNull { it.name == "Bash" }?.let { it.output != null && it.kind() == WorkKind.CHECKS && it.checks().bad } == true) return "Fixing what the checks found"
    return at?.plain() ?: "Thinking"
}

private data class Checked(val passed: Int?, val failed: Int?, val bad: Boolean)
private val PASSED = Regex("""\b(\d+) (?:passed|passing)\b""", RegexOption.IGNORE_CASE)
private val FAILED = Regex("""\b([1-9]\d*) (?:failed|failing|errors?)\b""", RegexOption.IGNORE_CASE)
private fun Part.Tool.checks(): Checked {
    // The last count is the total: a runner prints files first, then tests.
    fun last(r: Regex) = r.findAll(output.orEmpty()).lastOrNull()?.groupValues?.get(1)?.toIntOrNull()
    val failed = last(FAILED)
    return Checked(last(PASSED), failed, isError || failed != null)
}

private fun plural(n: Int, one: String, many: String) = "$n ${if (n == 1) one else many}"

val WorkRow.label: String
    get() {
        val last = calls.lastOrNull()
        val n = steps.size
        return when (kind) {
            WorkKind.THOUGHT -> if (n == 1) "Thought about it" else "Thought about it $n times"
            WorkKind.SAID -> if (n == 1) "Said one more thing" else "Said $n more things"
            WorkKind.DECIDED -> steps.last().words().let { (verb, about) -> "$verb ${about.lineSequence().firstOrNull().orEmpty()}" }.trim()
            else -> {
                val files = calls.mapNotNull { it.input.str("file_path") ?: it.input.str("notebook_path") }.toSet()
                val pages = calls.filter { it.name == "WebFetch" }.mapNotNull { it.input.str("url") }.toSet().size
                when {
                    n == 1 || kind == WorkKind.CHECKS || kind == WorkKind.OTHER -> last!!.plain()
                    (kind == WorkKind.READ || kind == WorkKind.EDIT) && files.size == 1 -> last!!.copy(isError = false).plain()
                    kind == WorkKind.READ -> "${if (live) "Reading" else "Read"} ${files.size.coerceAtLeast(1)} files"
                    kind == WorkKind.EDIT -> "${if (live) "Editing" else "Edited"} ${files.size.coerceAtLeast(1)} files"
                    kind == WorkKind.SEARCH -> if (live) "Searching the files" else "Searched the files $n times"
                    kind == WorkKind.COMMAND -> "${if (live) "Running" else "Ran"} $n commands"
                    kind == WorkKind.MCP -> "${if (live) "Using" else "Used"} ${last!!.server} $n times"
                    calls.none { it.name == "WebSearch" } -> "${if (live) "Reading" else "Read"} ${plural(pages, "page", "pages")}"
                    else -> (if (live) "Searching the web" else "Searched the web") + if (pages == 0) "" else ", read ${plural(pages, "page", "pages")}"
                }
            }
        }
    }

/** What stands at a row's far end; `bad`: the checks did not pass. */
data class RowEnd(val text: String, val bad: Boolean = false, val added: Int = 0)

fun WorkRow.end(over: Boolean): RowEnd? {
    if (live || calls.isEmpty()) return null
    if (calls.any { it.output == null }) return RowEnd("Stopped")
    if (kind == WorkKind.CHECKS) {
        // The newest run counts: what failed before it was fixed.
        val c = calls.last().checks()
        if (c.bad) return RowEnd(c.failed?.let { "$it did not pass" } ?: "Did not pass", bad = true)
        c.passed?.let { return RowEnd("$it passed") }
    }
    val diffs = calls.mapNotNull { it.lines() }
    if (diffs.isNotEmpty()) return diffs.sumOf { it.second }.let { gone -> RowEnd(if (gone == 0) "" else "−$gone", added = diffs.sumOf { it.first }) }
    val failed = calls.count { it.isError }
    if (failed > 0 && (calls.size > 1 || kind == WorkKind.COMMAND)) return RowEnd(if (calls.size == 1) "Did not work" else "$failed did not work")
    if (!over) return null
    // Without what went on between them; calls that ran side by side count once.
    var spent = Duration.ZERO
    var until: Instant? = null
    for (call in calls) {
        val from = call.startedAt ?: continue
        val to = call.endedAt ?: continue
        val start = until?.let { maxOf(it, from) } ?: from
        if (to > start) spent += Duration.between(start, to)
        until = until?.let { maxOf(it, to) } ?: to
    }
    return if (spent.toMillis() < 1000) null else RowEnd(shortDuration(spent))
}

/** Lines an edit added and removed; null when the call does not carry them. */
private fun Part.Tool.lines(): Pair<Int, Int>? {
    if (isError) return null
    val edits: List<JsonObject> = when (name) {
        "Edit" -> listOf(input)
        "MultiEdit" -> input.items("edits")
        "Write" -> return input.str("content")?.let { it.removeSuffix("\n").lines().size to 0 }
        else -> return null
    }
    var found = false
    var added = 0
    var gone = 0
    for (e in edits) {
        val a = e.str("old_string")?.let { if (it.isEmpty()) emptyList() else it.lines() } ?: continue
        val b = e.str("new_string")?.let { if (it.isEmpty()) emptyList() else it.lines() } ?: continue
        found = true
        var from = 0
        while (from < a.size && from < b.size && a[from] == b[from]) from++
        var same = 0
        while (same < a.size - from && same < b.size - from && a[a.size - 1 - same] == b[b.size - 1 - same]) same++
        added += b.size - from - same
        gone += a.size - from - same
    }
    return if (found && added + gone > 0) added to gone else null
}
