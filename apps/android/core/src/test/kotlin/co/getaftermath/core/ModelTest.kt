package co.getaftermath.core

import java.time.Duration
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

private var seq = 0L
private fun event(turn: String, body: String, at: String = "2026-01-01T10:00:00.000Z") = json("""{"seq":${++seq},"turnId":"$turn","at":"$at","body":$body}""")!!
private fun words(id: String, text: String, type: String = "text-delta") = event("t1", """{"type":"$type","partId":"$id","text":"$text"}""")
private fun bash(id: String, command: String) = event("t1", """{"type":"tool-call","toolCallId":"$id","name":"Bash","input":{"command":"$command"}}""")
private fun result(id: String) = event("t1", """{"type":"tool-result","toolCallId":"$id","output":"ok","isError":false}""")

class TurnsTest {
    private val start = listOf(event("t1", """{"type":"user-message","text":"Fix it","attachments":[{"name":"a.png"}]}"""), event("t1", """{"type":"turn-started"}"""))

    @Test fun `running work is one line, and finished work folds over the answer`() {
        var v = ThreadView().fold(start + listOf(words("p", "Look"), words("p", "ing."), bash("1", "ls"), result("1"), bash("2", "npm test")))
        val turn = v.turns.single()
        assertEquals("Fix it", turn.said)
        assertEquals(listOf("a.png"), turn.attachments)
        val live = turn.blocks()
        assertEquals("Looking.", assertIs<Block.Words>(live[0]).text)
        assertEquals(listOf("Looked through the files", "Running the checks"), assertIs<Block.Work>(live[1]).steps.rows(true).map { it.label })
        assertEquals("Running the checks", turn.now())
        v = v.fold(listOf(result("2"), words("q", "Done."), event("t1", """{"type":"usage","durationMs":72000}"""), event("t1", """{"type":"turn-completed"}""")))
        val done = v.turns.single().blocks()
        assertEquals(2, done.size)
        assertEquals(listOf("Said one more thing", "Looked through the files", "Ran the checks"), assertIs<Block.Work>(done[0]).steps.rows(false).map { it.label })
        assertEquals("Done.", assertIs<Block.Words>(done[1]).text)
        assertEquals("1m 12s", shortDuration(v.turns.single().worked!!))
    }

    @Test fun `an approval waits, then joins the work`() {
        var v = ThreadView().fold(start + bash("1", "rm x") + event("t1", """{"type":"approval-request","requestId":"r","toolName":"Bash","input":{"command":"rm x"},"reason":"","allowAlways":true}"""))
        val ask = assertIs<Block.Ask>(v.turns.single().blocks().first()).approval
        assertEquals("always", ask.remember)
        assertEquals(1, v.turns.single().pending.size)
        assertEquals("Waiting for you", v.turns.single().now())
        v = v.fold(listOf(event("t1", """{"type":"approval-resolved","requestId":"r","decision":"deny"}""")))
        assertEquals("You didn't allow" to "rm x", assertIs<Block.Work>(v.turns.single().blocks().single()).steps.last().words())
        assertTrue(v.turns.single().pending.isEmpty())
    }

    @Test fun `each kind of work is one row, and the newest checks count`() {
        fun call(id: String, name: String, input: String) = event("t1", """{"type":"tool-call","toolCallId":"$id","name":"$name","input":$input}""")
        fun out(id: String, output: String, bad: Boolean = false) = event("t1", """{"type":"tool-result","toolCallId":"$id","output":"$output","isError":$bad}""")
        var v = ThreadView().fold(
            start + listOf(
                call("1", "Read", """{"file_path":"/a/x.ts"}"""), out("1", "x"), bash("2", "./go.sh"), out("2", "ok"), call("3", "Read", """{"file_path":"/a/y.ts"}"""), out("3", "y"),
                call("4", "Edit", """{"file_path":"/a/x.ts","old_string":"a\nb","new_string":"a\nc\nd"}"""), out("4", "ok"), bash("5", "cd /a && pnpm test"), out("5", "Tests 2 failed | 46 passed", true),
            ),
        )
        fun rows() = v.turns.single().let { t -> (t.blocks().first { it is Block.Work } as Block.Work).steps.rows(t.state == TurnState.RUNNING) }
        assertEquals(listOf("Read 2 files", "Ran a command", "Edited x.ts", "Ran the checks"), rows().map { it.label })
        assertEquals(listOf(null, null, RowEnd("−1", added = 2), RowEnd("2 did not pass", bad = true)), rows().map { it.end(false) })
        assertEquals("Fixing what the checks found", v.turns.single().now())
        v = v.fold(listOf(bash("6", "pnpm test"), out("6", "Tests 48 passed"), call("7", "TodoWrite", """{"todos":[{"content":"Fix it","activeForm":"Fixing it","status":"in_progress"},{"content":"Ship it","status":"pending"}]}""")))
        assertEquals("Fixing it" to "1 of 2", v.turns.single().let { it.now() to it.tasks().place() })
        v = v.fold(listOf(words("z", "Done."), event("t1", """{"type":"turn-completed"}""")))
        assertEquals(RowEnd("48 passed"), rows().last().end(true))
    }

    @Test fun `seen events are skipped and a rewind drops its turns`() {
        val v = ThreadView().fold(start)
        assertEquals(v.turns, v.fold(start).turns)
        val later = v.fold(listOf(event("t2", """{"type":"user-message","text":"Two"}"""), event("t3", """{"type":"turns-rewound","fromTurnId":"t1"}"""), event("t1", """{"type":"turn-completed"}"""), event("t3", """{"type":"some-new-kind"}""")))
        assertEquals(listOf("t3"), later.turns.map { it.id })
        assertEquals(seq, later.lastSeq)
    }

    @Test fun `questions take one choice, several, or the person's words`() {
        val v = ThreadView().fold(start + event("t1", """{"type":"approval-request","requestId":"q","toolName":"AskUserQuestion","input":{"questions":[{"question":"How?","options":[{"label":"A","description":"a"},{"label":"B"}]},{"question":"Which?","multiSelect":true,"options":[{"label":"X"},{"label":"Y"}]},{"question":" "}]}}"""))
        val (one, many) = v.turns.single().pending.single().also { assertTrue(it.isQuestion) }.questions
        assertNull(one.answer(Picked()))
        assertEquals("B", one.answer(one.pick(one.pick(Picked(), "A"), "B")))
        assertEquals("mine", one.answer(one.write(Picked(setOf("A")), " mine ")))
        assertEquals("X, Y, z", many.answer(many.write(many.pick(many.pick(Picked(), "Y"), "X"), "z")))
        assertNull(many.answer(many.pick(many.pick(Picked(), "Y"), "Y")))
    }

    @Test fun `durations are short`() {
        assertEquals(listOf("0s", "8s", "1m", "1m 12s", "1h", "1h 4m"), listOf(0L, 8, 60, 72, 3600, 3860).map { shortDuration(Duration.ofSeconds(it)) })
    }
}

class ThreadsTest {
    private fun thread(id: String, at: Int, more: String = "") = """{"id":"$id","projectId":"p","title":"T $id","updatedAt":"2026-01-01T10:0$at:00Z","createdAt":"2026-01-01T09:0$at:00Z"$more}"""
    private val w = Workspace.of(
        json(
            """{"projects":[{"project":{"id":"p","name":"atlas-web","kind":"repo"},"threads":[${thread("a", 1)},${thread("b", 5)},${thread("c", 2, ""","status":"running","parentThreadId":"a"""")},${thread("d", 3, ""","pinnedAt":"x","position":2""")},${thread("h", 9, ""","hidden":true""")},${thread("x", 4, ""","parentThreadId":"y"""")},${thread("y", 4, ""","parentThreadId":"x"""")},${thread("o", 1, ""","parentThreadId":"gone","status":"awaiting-approval"""")}]}]}""",
        )!!,
    )

    @Test fun `what needs you comes first, then what works, then the newest`() {
        val s = w.sections()
        assertEquals(listOf("Pinned", "Threads"), s.map { it.title })
        assertEquals(listOf("o", "a", "b", "x"), s[1].nodes.map { it.thread.id })
        assertEquals(WorkState.WORKING, w.find("a")!!.state)
        assertEquals("c", w.find("a")!!.children.single().thread.id)
        assertEquals(1, w.waiting)
        assertNull(w.find("h"))
    }

    @Test fun `two projects of one name are two sections`() {
        val two = Workspace.of(json("""{"projects":[{"project":{"id":"p","name":"api"},"threads":[${thread("a", 1)}]},{"project":{"id":"q","name":"api"},"threads":[${thread("b", 2).replace("\"p\"", "\"q\"")}]}]}""")!!)
        assertEquals(setOf("p", "q"), two.sections(byProject = true).map { it.id }.toSet())
    }

    @Test fun `search reaches the threads under others`() {
        assertEquals(listOf("c"), w.sections("t C").single().nodes.map { it.thread.id })
        assertTrue(w.sections("nothing").isEmpty())
        assertEquals(listOf("atlas-web"), w.sections(byProject = true).map { it.title })
    }
}

class NoticesTest {
    private fun w(vararg states: Pair<String, String>) = Workspace.of(json("""{"projects":[{"project":{"id":"p","name":"a"},"threads":[${states.joinToString(",") { (id, s) -> """{"id":"$id","projectId":"p","title":"$id"$s}""" }}]}]}""")!!)
    private val running = ""","status":"running""""
    private val waiting = ""","status":"awaiting-approval""""
    private val failed = ""","lastTurnErrored":true"""

    @Test fun `only what changed is told`() {
        val before = w("a" to running, "b" to running, "c" to running, "d" to "", "e" to waiting)
        val told = notices(before, w("a" to "", "b" to failed, "c" to waiting, "d" to running, "e" to waiting, "new" to ""))
        assertEquals(setOf("a" to WorkState.QUIET, "b" to WorkState.FAILED, "c" to WorkState.NEEDS_YOU), told.map { it.thread.id to it.state }.toSet())
        assertEquals(listOf("x"), notices(null, w("x" to waiting, "y" to "", "z" to failed)).map { it.thread.id })
    }
}

class StartTest {
    @Test fun `the computer's defaults hold only while it offers them`() {
        val o = StartOptions.of(json("""{"agents":[{"id":"claude","label":"Claude","models":[{"id":"m1","label":"One"},{"id":"m2"}]},{"id":"codex","models":[]}],"accounts":[{"id":"x","kind":"claude","status":"ok"},{"id":"y","kind":"claude","isDefault":true,"status":"needs-login"}],"defaults":{"agent":"claude","model":"gone","permissionMode":"odd"}}""").obj()!!)
        assertEquals(listOf("claude", "m1", "auto"), listOf(o.agent, o.model, o.mode))
        assertEquals("y" to true, o.agents[0].let { it.accountId to it.needsLogin })
        assertEquals("New thread", Start.title(" \n "))
        assertEquals("a b", Start.title("\n a \t b \nmore"))
        assertEquals(59, Start.title("a".repeat(59) + "😀x").length)
    }
}

class MarkdownTest {
    @Test fun `an answer's parts`() {
        val md = markdown("# Done **now**\nOne\ntwo `x*y*`\n\n- a\n  - b\n1. c\n\n> q\n\n---\n```kt\nval a = 1\n\n")
        assertEquals(Md.Heading(1, listOf(Span("Done "), Span("now", bold = true))), md[0])
        assertEquals(Md.Paragraph(listOf(Span("One\ntwo "), Span("x*y*", code = true))), md[1])
        assertEquals(listOf(0 to "•", 1 to "•", 0 to "1."), md.filterIsInstance<Md.Item>().map { it.depth to it.mark })
        assertEquals(Md.Code("kt", "val a = 1\n\n"), md.last())
    }

    @Test fun `only web links open`() {
        assertEquals(listOf(Span("a", link = "https://x.dev/a_b_c")), spans("[a](https://x.dev/a_b_c)"))
        assertEquals(listOf(Span("a")), spans("[a](intent://evil)"))
        assertEquals(listOf(Span("see "), Span("https://x.dev/a", link = "https://x.dev/a"), Span(".")), spans("see https://x.dev/a."))
        assertEquals(listOf(Span("snake_case_name 2 * 3 * 4")), spans("snake_case_name 2 * 3 * 4"))
    }
}

class BotsTest {
    private fun bot(more: String = "", step: String = "done") = Bot.of(json("""{"id":"b","projectId":"p","threadId":"t","name":"Otto","role":"Bug triage","look":{"shape":"arcs","hue":52},"job":"Sort","asks":{"code":true,"issues":false,"people":true,"keys":true},"on":true,"github":true,"keys":[],"keyWish":null,"setup":{"step":"$step","wishes":[{"kind":"issue"}],"tried":null,"backlog":2,"problem":null},"starts":[{"id":"s","event":{"kind":"issue"},"words":"A new issue comes in","nextRunAt":null,"problem":null}],"memory":[],"last":"","lastAt":0,"createdAt":0,"people":[]$more}""")!!)!!
    private fun thread(status: String, more: String = "") = ThreadSummary.of(json("""{"id":"t","projectId":"p","status":"$status","bot":"b"$more}""").obj()!!)
    private fun call(name: String, input: String) = Part.Tool("c", "mcp__aftermath-bot__$name", json(input).obj()!!, "ok", false, null)
    @Test fun `an answer in Slack is read before it goes`() {
        val q = ask("answer_in_slack", """{"text":"On Monday."}""")
        assertEquals(listOf("Send this answer in Slack?", "On Monday.", "Send it"), listOf(q.title, q.line, q.yes))
    }

    private fun ask(name: String, input: String) = Part.Approval("r", "mcp__aftermath-bot__$name", json(input).obj()!!, "", null, null, false).botQuestion()!!

    @Test fun `its line says what it needs first`() {
        assertEquals("Waiting for new issues", bot().line(null).text)
        assertEquals(BotLine("Working", WorkState.WORKING), bot().line(thread("running")))
        assertEquals("Mina wants to close #4", bot().line(thread("awaiting-approval", ""","waiting":{"text":"Wants to close #4","by":"Mina Koc"}""")).text)
        assertEquals(BotLine("Waiting for Deniz", WorkState.QUIET), bot(""","owner":{"name":"Deniz Ak"}""").line(thread("awaiting-approval")))
        assertEquals(listOf("Needs a name", "Needs a job"), listOf("name", "job").map { bot(step = it).line(null).text })
        assertEquals("You, Mina and Tom", bot().copy(people = listOf(BotPerson("1", "Mina K", "ask"), BotPerson("2", "Tom R", "work"))).under)
        assertEquals("Before it changes code or writes to people", bot().asks.words(false))
        assertNull(Bot.of(json("""{"id":"b"}""")!!))
    }

    @Test fun `its conversation is not among the threads, and only the owner is asked`() {
        val snapshot = json("""{"projects":[{"project":{"id":"p","name":"web"},"threads":[{"id":"t","projectId":"p","status":"awaiting-approval","bot":"b","title":"Otto"},{"id":"u","projectId":"p","status":"idle","title":"Mine"}]}]}""")!!
        val mine = Workspace.of(snapshot)
        assertEquals(listOf("u"), mine.sections().flatMap { it.nodes }.map { it.thread.id })
        assertEquals(listOf("u"), mine.sections("m").flatMap { it.nodes }.map { it.thread.id })
        assertEquals("Otto", mine.find("t")?.thread?.title)
        assertEquals(1 to 1, mine.waiting to notices(null, mine).size)
        assertEquals(0 to 0, Workspace.of(snapshot, owner = false).let { it.waiting to notices(null, it).size })
    }

    @Test fun `a key's request is always shown as it is`() {
        val q = ask("use_key", """{"key":"Stripe","method":"POST","path":"/v1/refunds","what":"Refund  $24.00 ?","yes":"Refund","body":"a=1"}""")
        assertEquals(listOf("Refund $24.00?", "Refund", "POST /v1/refunds", "a=1"), listOf(q.title, q.yes, q.request, q.body))
        assertEquals("Change something with your Stripe key?", ask("use_key", """{"key":"Stripe","method":"steal","path":"/"}""").title)
        assertEquals("Mina wants to close #483", ask("close_issue", """{"number":"483"}""").by("Mina Koc"))
    }

    @Test fun `what it shows, used and was started by`() {
        val turn = Turn("1", parts = listOf(call("show_items", """{"items":"[{\"title\":\"Crash\",\"kind\":\"bug\",\"number\":4,\"level\":\"High\"}]"}"""), call("use_key", """{"key":"Stripe","method":"GET"}"""), call("say_done", "{}"), Part.Text("x", "Done.", null, false)), state = TurnState.COMPLETED)
        assertEquals(listOf(BotItem("Crash", "bug", 4, null, "High")), turn.botItems())
        assertEquals("High · Bug", turn.botItems().single().end)
        assertEquals(listOf("Stripe"), turn.keysUsed())
        assertEquals(listOf("Looked in Stripe"), assertIs<Block.Work>(turn.blocks().first()).steps.rows(false).map { it.label })
        val v = ThreadView().fold(listOf(event("z", """{"type":"user-message","text":"Go","cause":{"kind":"issue","title":"Crash","number":4}}""")))
        assertEquals(BotCause("issue", "Crash", 4, null, null, null), v.turns.single().cause)
        val plan = turn.copy(id = "2", parts = listOf(call("plan_job", "{}")))
        val all = listOf(turn, plan, turn.copy(id = "3", cause = BotCause("try", "", null, null, null, null)), turn.copy(id = "4"))
        assertEquals(listOf(BotPlace(true, false, false, false), BotPlace(true, true, false, false), BotPlace(false, false, true, false), BotPlace(false, false, false, true)), all.indices.map { all.botPlace(it, true) })
        assertEquals(BotPlace(true, false, false, true), listOf(turn).botPlace(0, false))
        assertEquals(BotPlace(true, true, true, true), listOf(turn).botPlace(0, false, true))
        assertEquals("Crash", all.issueTitle(4))
        assertEquals(listOf(0, 1, 2, 4), listOf(0L, 1, 4, 8).map { levelOf(it, 8) })
    }
}
