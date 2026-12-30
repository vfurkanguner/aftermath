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
        assertEquals(listOf("Ran" to "ls", "Running" to "npm test"), assertIs<Block.Work>(live[1]).steps.map { it.words() })
        v = v.fold(listOf(result("2"), words("q", "Done."), event("t1", """{"type":"usage","durationMs":72000}"""), event("t1", """{"type":"turn-completed"}""")))
        val done = v.turns.single().blocks()
        assertEquals(2, done.size)
        assertEquals(listOf("Said", "Ran", "Ran"), assertIs<Block.Work>(done[0]).steps.map { it.words().first })
        assertEquals("Done.", assertIs<Block.Words>(done[1]).text)
        assertEquals("1m 12s", shortDuration(v.turns.single().worked!!))
    }

    @Test fun `an approval waits, then joins the work`() {
        var v = ThreadView().fold(start + bash("1", "rm x") + event("t1", """{"type":"approval-request","requestId":"r","toolName":"Bash","input":{"command":"rm x"},"reason":"","allowAlways":true}"""))
        val ask = assertIs<Block.Ask>(v.turns.single().blocks().single()).approval
        assertEquals("always", ask.remember)
        assertEquals(1, v.turns.single().pending.size)
        v = v.fold(listOf(event("t1", """{"type":"approval-resolved","requestId":"r","decision":"deny"}""")))
        assertEquals("You didn't allow" to "rm x", assertIs<Block.Work>(v.turns.single().blocks().single()).steps.last().words())
        assertTrue(v.turns.single().pending.isEmpty())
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
