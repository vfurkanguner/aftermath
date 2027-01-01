package co.getaftermath.app

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import co.getaftermath.core.Block
import co.getaftermath.core.Bot
import co.getaftermath.core.BotCalls
import co.getaftermath.core.BotPlace
import co.getaftermath.core.BotStep
import co.getaftermath.core.botPlace
import co.getaftermath.core.botQuestion
import co.getaftermath.core.firstName
import co.getaftermath.core.keysUsed
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import co.getaftermath.core.Link
import co.getaftermath.core.Md
import co.getaftermath.core.Part
import co.getaftermath.core.Picked
import co.getaftermath.core.Question
import co.getaftermath.core.Span
import co.getaftermath.core.Steer
import co.getaftermath.core.ThreadView
import co.getaftermath.core.Turn
import co.getaftermath.core.TurnState
import co.getaftermath.core.WorkState
import co.getaftermath.core.answer
import co.getaftermath.core.Task
import co.getaftermath.core.WorkKind
import co.getaftermath.core.WorkRow
import co.getaftermath.core.blocks
import co.getaftermath.core.end
import co.getaftermath.core.label
import co.getaftermath.core.now
import co.getaftermath.core.place
import co.getaftermath.core.plain
import co.getaftermath.core.rows
import co.getaftermath.core.tasks
import co.getaftermath.core.words
import co.getaftermath.core.isPlan
import co.getaftermath.core.isQuestion
import co.getaftermath.core.markdown
import co.getaftermath.core.pick
import co.getaftermath.core.questions
import co.getaftermath.core.shortDuration
import co.getaftermath.core.str
import co.getaftermath.core.write
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant

/** What was typed and not sent, by thread, until the app ends. */
val drafts = mutableStateMapOf<String, String>()

@Composable
fun ThreadScreen(model: AppModel, computer: Computer, id: String, onBack: () -> Unit, onOpen: (String) -> Unit) {
    val c = colors
    val workspace by computer.workspace.collectAsState()
    val link by computer.link.collectAsState()
    val node = workspace?.find(id)
    var view by remember(id) { mutableStateOf<ThreadView?>(null) }
    var gone by remember(id) { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    val bots = computer.bots.collectAsState().value.orEmpty()
    val bot = bots.firstOrNull { it.threadId == id }
    val calls = remember(computer, bot?.id) { bot?.let { BotCalls(computer.connection, it.id) } }
    var editing by rememberSaveable(id) { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    var sent by remember(id) { mutableIntStateOf(0) }
    if (editing && bot != null && bot.owner == null) return BotEdit(model, computer, bot, onGone = onBack) { editing = false }
    LaunchedEffect(computer, id) {
        try {
            computer.thread(id).collect { view = it }
        } catch (e: co.getaftermath.core.RpcFailure) {
            gone = e.message
        }
    }
    DisposableEffect(id) {
        model.reading = id
        onDispose { if (model.reading == id) model.reading = null }
    }
    val turns = view?.turns.orEmpty()
    val ask = turns.flatMap { it.pending }.firstOrNull()

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.padding(horizontal = 14.dp, vertical = 4.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            RoundButton(Icons.CaretLeft, "Back", onClick = onBack)
            if (bot != null) Row(Modifier.weight(1f), Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) {
                BotAvatar(bot.look, 34.dp, bot.grey)
                Column(Modifier.weight(1f, fill = false)) {
                    Text(bot.title, style = Type.row.copy(fontWeight = FontWeight.SemiBold), color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (bot.under.isNotEmpty()) Text(bot.under, style = Type.small, color = c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else Column(Modifier.weight(1f)) {
                Text(node?.thread?.title?.ifEmpty { null } ?: "Thread", style = Type.row.copy(fontWeight = FontWeight.SemiBold), color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (node != null) Text(listOfNotNull(node.project.label, node.thread.branch).joinToString(" · "), style = Type.small, color = c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (bot == null) RoundButton(Icons.DotsThree, "More", enabled = node != null) { menu = true }
            else if (bot.owner == null) RoundButton(Icons.DotsThree, "Edit ${bot.title}") { editing = true }
            // The name stays in the middle.
            else Box(Modifier.size(48.dp))
        }
        LinkLine(link, computer)
        gone?.let { Text(it, Modifier.padding(20.dp), style = Type.label, color = c.text3) }
        Conversation(turns, sent, Modifier.weight(1f), if (bot == null || calls == null || bot.owner != null) null else ({ BotBeginning(model, computer, bot, calls, quiet = turns.isEmpty() && node?.thread?.empty == true) { focus.requestFocus() } })) { turn, at ->
            if (bot == null || calls == null) return@Conversation TurnView(turn)
            val place = remember(turns, at, bot.step) { turns.botPlace(at, bot.isSetUp, bot.step in setOf(BotStep.CONNECT, BotStep.TRIED, BotStep.HELLO)) }
            Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
                // The try stands by itself: nobody asked for it, and nothing outside did.
                turn.cause?.takeIf { it.kind != "try" }?.let { CauseLine(it, turn.startedAt, bots, onOpen) }
                val by = turn.by
                if (bot.shared && turn.cause == null && turn.said.isNotBlank()) Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp, Alignment.End), Alignment.CenterVertically) {
                    val name = by?.name ?: bot.owner?.ifEmpty { "Owner" } ?: "You"
                    Text(firstName(name), style = Type.small, color = c.text3)
                    Face(name, by?.accountId ?: name, 22.dp)
                }
                TurnView(turn, bot, place)
                if (!place.talk) BotShown(model, bot, calls, turn, place.last, bots, onOpen)
                if (bot.owner == null) BotAfterTurn(model, computer, bot, calls, turn, place, node?.project?.label.orEmpty())
            }
        }
        if (gone == null) when {
            ask != null && bot?.owner != null -> BotWaits(model, computer, bot, ask.botQuestion()?.needs ?: "This", turns.lastOrNull { it.state == TurnState.RUNNING }?.by)
            ask == null -> Composer(model, computer, id, bot, calls, focus, { sent++ }, node?.thread?.state == WorkState.WORKING || turns.lastOrNull()?.state == TurnState.RUNNING, node?.thread?.queued.orEmpty(), link is Link.Connected)
            ask.isQuestion && ask.questions.isNotEmpty() -> Questions(model, computer, id, ask)
            ask.isPlan -> Plan(model, computer, id, ask)
            bot != null && ask.botQuestion() != null -> BotPermission(model, computer, bot, ask, ask.botQuestion()!!, turns)
            else -> Permission(model, computer, id, ask)
        }
    }
    if (menu && node != null) Sheet({ menu = false }) {
        for (k in node.children) CardRow(k.thread.title, "Started from this thread", Icons.ChatCircle, onClick = { menu = false; onOpen(k.thread.id) })
        CardRow(if (node.thread.pinned) "Unpin" else "Pin", icon = Icons.PushPin, onClick = {
            menu = false
            model.act { Steer.pin(computer.connection, id, !node.thread.pinned) }
        })
        CardRow("Archive", "It stays on ${computer.name}", Icons.Archive, onClick = {
            menu = false
            model.act {
                Steer.archive(computer.connection, id)
                onBack()
            }
        })
    }
}

@Composable
private fun Conversation(turns: List<Turn>, sent: Int, modifier: Modifier, head: (@Composable () -> Unit)?, turn: @Composable (Turn, Int) -> Unit) {
    val list = rememberLazyListState()
    // At the end, it stays at the end as words come; scrolled up, it is left alone.
    val atEnd by remember { derivedStateOf { !list.canScrollForward } }
    var follow by remember { mutableStateOf(true) }
    LaunchedEffect(list) {
        androidx.compose.runtime.snapshotFlow { list.isScrollInProgress to atEnd }.collect { (moving, end) -> if (moving) follow = end }
    }
    val end = turns.size + if (head == null) 0 else 1
    LaunchedEffect(turns) { if (follow && turns.isNotEmpty()) list.scrollToItem(end) }
    // A card opened below it, or its last turn grew without a new word.
    LaunchedEffect(list) {
        androidx.compose.runtime.snapshotFlow { follow && !atEnd && !list.isScrollInProgress }.collect { if (it) list.scrollToItem(list.layoutInfo.totalItemsCount - 1) }
    }
    // One's own message is always seen.
    LaunchedEffect(sent) {
        if (sent > 0) {
            follow = true
            list.scrollToItem(end)
        }
    }
    LazyColumn(modifier.fillMaxWidth(), list, contentPadding = PaddingValues(horizontal = 20.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
        if (head != null) item(key = "head") { head() }
        itemsIndexed(turns, key = { _, t -> t.id }) { i, t -> turn(t, i) }
        item(key = "end") { Box(Modifier.size(1.dp)) }
    }
}

@Composable
private fun TurnView(turn: Turn, bot: Bot? = null, place: BotPlace? = null) {
    val c = colors
    val blocks = remember(turn) { turn.blocks() }
    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
        if (turn.cause == null) if (turn.said.isNotBlank() || turn.attachments.isNotEmpty()) Box(Modifier.fillMaxWidth(), Alignment.CenterEnd) {
            SelectionContainer {
                Text((listOf(turn.said.trim()).filter { it.isNotEmpty() } + turn.attachments).joinToString("\n"), Modifier.padding(start = 48.dp).widthIn(max = 480.dp).background(c.fill, RoundedCornerShape(22.dp, 22.dp, 6.dp, 22.dp)).padding(horizontal = 16.dp, vertical = 11.dp), style = Type.body, color = c.text)
            }
        }
        if (bot != null && place?.talk == true) {
            // Only what it says; how it came to that is of no use here.
            if (turn.state == TurnState.RUNNING) BotThinks(bot) else for (b in blocks) if (b is Block.Words) Words(b.text)
        } else for (b in blocks) when (b) {
            is Block.Words -> Words(b.text)
            is Block.Work -> Work(b.steps, turn)
            // The panel below asks it.
            is Block.Ask -> Unit
            is Block.Note -> Text(b.text, style = Type.small, color = c.text3)
        }
        when (turn.state) {
            TurnState.FAILED -> Line(Shape.FAILED, turn.error?.ifBlank { null } ?: "It stopped with an error.")
            TurnState.INTERRUPTED -> Text("Stopped", style = Type.label, color = c.text3)
            TurnState.RUNNING, TurnState.COMPLETED -> Unit
        }
    }
}

@Composable
private fun Line(shape: Shape, text: String) = Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    StateShape(shape, modifier = Modifier.padding(top = 2.dp))
    Text(text, style = Type.label, color = colors.text2)
}

/** All the work of a turn, as one line; touched, a row for each kind of it. */
@Composable
private fun Work(steps: List<Part>, turn: Turn) {
    val c = colors
    var open by rememberSaveable(turn.id) { mutableStateOf(false) }
    val live = turn.state == TurnState.RUNNING
    val tasks = remember(turn) { turn.tasks() }
    val rows = remember(steps, live) { steps.rows(live) }
    val opens = rows.isNotEmpty() || tasks.isNotEmpty()
    if (!live && !opens) return
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.clip(RoundedCornerShape(12.dp)).then(if (opens) Modifier.clickable(role = Role.Button, onClickLabel = if (open) "Hide the steps" else "Show the steps") { open = !open } else Modifier).padding(vertical = 6.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            val waits = turn.pending.isNotEmpty()
            if (live) StateShape(if (waits) Shape.NEEDS_YOU else Shape.WORKING)
            val text = if (live) turn.now() else turn.worked?.let { "Worked for ${shortDuration(it)}" } ?: "Worked"
            Text(text, Modifier.weight(1f, fill = false), style = Type.label, color = if (live) c.text else c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (live && !waits && tasks.isNotEmpty()) Text("${tasks.place()} ·", style = Type.small, color = c.muted)
            if (live) turn.startedAt?.let { Clock(it) }
            if (opens) Glyph(if (open) Icons.CaretDown else Icons.CaretRight, 14.dp, c.text3)
            val keys = turn.keysUsed()
            if (!live && keys.isNotEmpty()) Row(Modifier.padding(start = 8.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                Glyph(Icons.Key, 14.dp, c.text3)
                Text("Used ${keys.joinToString(", ")}", style = Type.small, color = c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (open && opens) Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).border(1.dp, c.line, RoundedCornerShape(18.dp))) {
            tasks.forEachIndexed { i, t ->
                if (i > 0) Divider()
                TaskRow(t, live)
            }
            rows.forEachIndexed { i, r ->
                if (i > 0 || tasks.isNotEmpty()) Divider()
                key(r.key) { Kind(r, over = !live) }
            }
        }
    }
}

@Composable
private fun Divider() = Box(Modifier.fillMaxWidth().height(1.dp).background(colors.line))

@Composable
private fun TaskRow(task: Task, live: Boolean) {
    val c = colors
    Row(Modifier.fillMaxWidth().defaultMinSize(minHeight = 46.dp).padding(horizontal = 16.dp, vertical = 9.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        StateShape(if (task.done) Shape.DONE else if (task.running && live) Shape.WORKING else Shape.QUEUED, 14.dp)
        Text(if (task.running && live) task.now else task.text, style = Type.small, color = if (task.running && live) c.text else c.text3)
    }
}

/** One kind of work; touched, what it was. */
@Composable
private fun Kind(row: WorkRow, over: Boolean) {
    val c = colors
    var open by rememberSaveable(row.key) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = if (open) "Hide" else "Show") { open = !open }.defaultMinSize(minHeight = 46.dp).padding(horizontal = 16.dp, vertical = 9.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
            Row(Modifier.weight(1f), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                Text(row.label, Modifier.weight(1f, fill = false), style = Type.small, color = if (open || row.live) c.text else c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Glyph(if (open) Icons.CaretDown else Icons.CaretRight, 12.dp, c.muted)
            }
            row.end(over)?.let { end ->
                Text(buildAnnotatedString {
                    if (end.added > 0) withStyle(SpanStyle(c.done)) { append("+${end.added} ") }
                    append(end.text)
                }, style = Type.small, color = if (end.bad) c.danger else c.muted)
            }
        }
        if (open) Column(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp), Arrangement.spacedBy(8.dp)) {
            if (row.kind == WorkKind.COMMAND || row.kind == WorkKind.CHECKS) Commands(row.calls)
            else for (s in row.steps) when (s) {
                is Part.Tool -> {
                    if (row.steps.size > 1) Text(s.plain(), style = Type.small, color = c.text2)
                    s.output?.trim()?.ifEmpty { null }?.let { Mono(it.take(if (row.steps.size > 1) 800 else 8_000)) }
                }
                else -> Text(s.words().second, style = Type.small, color = c.text3)
            }
        }
    }
}

/** Commands and what they printed, as in a terminal. */
@Composable
private fun Commands(calls: List<Part.Tool>) {
    val c = colors
    Mono(buildAnnotatedString {
        calls.forEachIndexed { i, call ->
            if (i > 0) append("\n")
            withStyle(SpanStyle(c.text)) { append((call.input["command"] as? JsonPrimitive)?.contentOrNull.orEmpty().trim()) }
            val lines = call.output.orEmpty().trimEnd().lines().filter { it.isNotBlank() }
            // Of several, how each ended.
            val said = (if (calls.size > 1) lines.takeLast(2) else lines).joinToString("\n").takeLast(8_000)
            if (said.isNotEmpty()) withStyle(SpanStyle(c.text3)) { append("\n$said") }
        }
    })
}

@Composable
private fun Clock(since: Instant) {
    var s by remember(since) { mutableLongStateOf(0) }
    LaunchedEffect(since) {
        while (true) {
            s = Duration.between(since, Instant.now()).seconds
            delay(1_000)
        }
    }
    if (s > 0) Text(shortDuration(Duration.ofSeconds(s)), style = Type.small, color = colors.muted)
}

@Composable
private fun Mono(text: String) = Mono(AnnotatedString(text))

@Composable
private fun Mono(text: AnnotatedString) = SelectionContainer {
    Text(text, Modifier.fillMaxWidth().background(colors.card, RoundedCornerShape(14.dp)).heightIn(max = 320.dp).verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()).padding(12.dp), style = Type.small.copy(fontFamily = FontFamily.Monospace, fontSize = 13.sp), color = colors.text2)
}

@Composable
private fun Words(text: String) {
    val c = colors
    val parts = remember(text) { markdown(text) }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        for (p in parts) when (p) {
            is Md.Heading -> Said(p.text, if (p.level < 3) Type.head else Type.row.copy(fontWeight = FontWeight.SemiBold))
            is Md.Paragraph -> Said(p.text)
            is Md.Item -> Row(Modifier.padding(start = (12 * p.depth).dp), Arrangement.spacedBy(10.dp)) {
                Text(p.mark, style = Type.body, color = c.text3)
                Said(p.text)
            }
            is Md.Code -> Mono(p.text.trimEnd())
            is Md.Quote -> Said(p.text, color = c.text3)
            Md.Rule -> Box(Modifier.fillMaxWidth().background(c.line).padding(top = 1.dp))
        }
    }
}

@Composable
private fun Said(spans: List<Span>, style: androidx.compose.ui.text.TextStyle = Type.body, color: androidx.compose.ui.graphics.Color = colors.text) {
    val c = colors
    val text: AnnotatedString = remember(spans, c) {
        buildAnnotatedString {
            for (s in spans) {
                val look = SpanStyle(
                    fontWeight = if (s.bold) FontWeight.SemiBold else null, fontStyle = if (s.italic) FontStyle.Italic else null,
                    fontFamily = if (s.code) FontFamily.Monospace else null, fontSize = if (s.code) 0.88.em() else androidx.compose.ui.unit.TextUnit.Unspecified,
                    textDecoration = if (s.strike) TextDecoration.LineThrough else null,
                )
                val link = s.link
                if (link == null) withStyle(look) { append(s.text) }
                else withLink(LinkAnnotation.Url(link, TextLinkStyles(look.copy(color = c.link)))) { append(s.text) }
            }
        }
    }
    SelectionContainer { Text(text, style = style, color = color) }
}

private fun Double.em() = androidx.compose.ui.unit.TextUnit(toFloat(), androidx.compose.ui.unit.TextUnitType.Em)

@Composable
private fun Composer(model: AppModel, computer: Computer, id: String, bot: Bot?, calls: BotCalls?, focus: FocusRequester, onSent: () -> Unit, running: Boolean, queued: List<co.getaftermath.core.Queued>, connected: Boolean) {
    val c = colors
    val text = drafts[id].orEmpty()
    var sending by remember(id) { mutableStateOf(false) }
    if (bot != null && calls != null && bot.owner == null) bot.keyWish.let { wish -> if (wish != null) BotNeedsKey(model, bot, wish, calls) else BotRemember(model, bot, calls) }
    // While a bot is set up the words are its name, or about its job.
    val step = bot?.step?.takeIf { bot.owner == null && !bot.isSetUp }
    val hint = when {
        step == BotStep.NAME -> "Or type a name"
        step == BotStep.LOOK || step == BotStep.JOB -> "Tell ${bot.name} what to do"
        step == BotStep.CONNECT || step == BotStep.TRIED -> "Or tell me what to change"
        step != null -> "Message ${bot.title}"
        running -> "Send for later"
        else -> bot?.let { "Message ${it.title}" } ?: "Message"
    }
    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), Arrangement.spacedBy(8.dp)) {
        for (q in queued) Row(Modifier.fillMaxWidth().background(c.card, RoundedCornerShape(18.dp)).padding(start = 16.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
            StateShape(Shape.QUEUED)
            Text(q.text, Modifier.weight(1f), style = Type.small, color = c.text2, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Box(Modifier.clip(CircleShape).clickable(role = Role.Button) { model.act { Steer.removeQueued(computer.connection, id, q.id) } }.padding(14.dp)) { Glyph(Icons.X, 16.dp, c.text3, "Don't send") }
        }
        Row(Modifier.fillMaxWidth().background(c.fill, RoundedCornerShape(28.dp)).padding(start = 18.dp, end = 4.dp), Arrangement.spacedBy(4.dp), Alignment.CenterVertically) {
            Field(text, { drafts[id] = it }, hint, Modifier.weight(1f).focusRequester(focus).padding(vertical = 16.dp), lines = 8)
            if (running && text.isBlank()) RoundButton(Icons.StopFill, "Stop", size = 40.dp, solid = true, enabled = connected) { model.act { Steer.stop(computer.connection, id) } }
            else RoundButton(Icons.ArrowUp, "Send", size = 40.dp, solid = true, enabled = connected && text.isNotBlank() && !sending) {
                sending = true
                model.act {
                    try {
                        if (step == BotStep.NAME) calls!!.name(text) else if (step != null) calls!!.tell(text) else Steer.send(computer.connection, id, text, running)
                        onSent()
                        // What was typed while it went stays.
                        if (drafts[id] == text) drafts.remove(id)
                    } finally {
                        sending = false
                    }
                }
            }
        }
    }
}

/** Answers once: a second touch while the first is on its way does nothing. */
@Composable
private fun rememberOnce(model: AppModel, key: Any): Pair<Boolean, (suspend () -> Unit) -> Unit> {
    var busy by remember(key) { mutableStateOf(false) }
    return busy to { run ->
        if (!busy) {
            busy = true
            model.act { try { run() } finally { busy = false } }
        }
    }
}

@Composable
private fun Panel(content: @Composable () -> Unit) = Column(Modifier.fillMaxWidth().heightIn(max = 520.dp).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp), Arrangement.spacedBy(8.dp)) { content() }

@Composable
private fun Permission(model: AppModel, computer: Computer, id: String, ask: Part.Approval) {
    val c = colors
    val (busy, once) = rememberOnce(model, ask.requestId)
    fun decide(d: String) = once { Steer.decide(computer.connection, id, ask.requestId, d) }
    Panel {
        Row(Modifier.padding(horizontal = 4.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            StateShape(Shape.NEEDS_YOU, 22.dp)
            Text(if (ask.toolName == "Bash") "Allow this command?" else "Allow this?", style = Type.head, color = c.text)
        }
        val command = ask.input.str("command")
        if (command != null) Mono(command) else Text(ask.summary(), Modifier.padding(horizontal = 4.dp), style = Type.label, color = c.text2)
        if (ask.outside) Text("It is outside the project's folder.", Modifier.padding(horizontal = 4.dp), style = Type.small, color = c.text3)
        when (ask.remember) {
            "always" -> if (!ask.outside) CardRow("Always allow this", icon = Icons.Check, onClick = if (busy) null else ({ decide("approve-always") }))
            "folder" -> CardRow("Always allow in ${ask.folder?.trimEnd('/')?.substringAfterLast('/') ?: "this folder"}", icon = Icons.Folder, onClick = if (busy) null else ({ decide("approve-folder") }))
        }
        Row(Modifier.padding(top = 6.dp), Arrangement.spacedBy(10.dp)) {
            BigButton("Don't allow", Modifier.weight(1f), Kind.PLAIN, !busy) { decide("deny") }
            BigButton("Allow", Modifier.weight(1f), enabled = !busy) { decide("approve") }
        }
    }
}

@Composable
private fun Plan(model: AppModel, computer: Computer, id: String, ask: Part.Approval) {
    val (busy, once) = rememberOnce(model, ask.requestId)
    var change by rememberSaveable(ask.requestId) { mutableStateOf("") }
    Panel {
        Text("The plan", Modifier.padding(horizontal = 4.dp), style = Type.head, color = colors.text)
        Box(Modifier.padding(horizontal = 4.dp)) { Words(ask.input.str("plan").orEmpty()) }
        Box(Modifier.fillMaxWidth().background(colors.card, RoundedCornerShape(22.dp)).padding(16.dp)) { Field(change, { change = it }, "What should change?", Modifier.fillMaxWidth(), lines = 5) }
        Row(Modifier.padding(top = 6.dp), Arrangement.spacedBy(10.dp)) {
            BigButton("Ask for changes", Modifier.weight(1f), Kind.PLAIN, !busy && change.isNotBlank()) { once { Steer.revisePlan(computer.connection, id, ask.requestId, change) } }
            BigButton("Start", Modifier.weight(1f), enabled = !busy && change.isBlank()) { once { Steer.acceptPlan(computer.connection, id, ask.requestId, "auto") } }
        }
    }
}

@Composable
private fun Questions(model: AppModel, computer: Computer, id: String, ask: Part.Approval) {
    val questions = remember(ask) { ask.questions }
    val picked = remember(ask.requestId) { mutableStateListOf(*Array(questions.size) { Picked() }) }
    var at by remember(ask.requestId) { mutableIntStateOf(0) }
    val (busy, once) = rememberOnce(model, ask.requestId)
    fun next(skip: Boolean) {
        if (skip) picked[at] = Picked()
        if (at < questions.lastIndex) at++
        else once {
            val answers = questions.withIndex().mapNotNull { (i, q) -> q.answer(picked[i])?.let { q.text to it } }.toMap()
            if (answers.isEmpty()) Steer.decide(computer.connection, id, ask.requestId, "deny") else Steer.answer(computer.connection, id, ask.requestId, answers)
        }
    }
    if (at > 0) androidx.activity.compose.BackHandler { at-- }
    val q = questions[at]
    QuestionPanel(q, picked[at], if (questions.size > 1) "${at + 1} of ${questions.size}" else null, last = at == questions.lastIndex, busy, onPick = { picked[at] = it }) { next(it) }
}

@Composable
fun QuestionPanel(q: Question, picked: Picked, place: String?, last: Boolean, busy: Boolean, onPick: (Picked) -> Unit, onNext: (skip: Boolean) -> Unit) {
    val c = colors
    Panel {
        Row(Modifier.padding(start = 4.dp, end = 4.dp, bottom = 6.dp), Arrangement.spacedBy(12.dp), Alignment.Bottom) {
            Text(q.text, Modifier.weight(1f), style = Type.head, color = c.text)
            if (place != null) Text(place, style = Type.small, color = c.text3)
        }
        for (o in q.choices) {
            val on = o.label in picked.labels
            Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(if (on) c.active else c.card).clickable(role = if (q.multi) Role.Checkbox else Role.RadioButton) { onPick(q.pick(picked, o.label)) }.semantics { selected = on }.defaultMinSize(minHeight = 62.dp).padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(o.label, style = Type.row, color = c.text)
                    if (o.description.isNotEmpty()) Text(o.description, style = Type.small, color = c.text3)
                }
                if (on) Box(Modifier.size(24.dp).background(c.tint, CircleShape), Alignment.Center) { Glyph(Icons.Check, 14.dp, c.onTint) }
            }
        }
        Box(Modifier.fillMaxWidth().background(c.card, RoundedCornerShape(22.dp)).padding(horizontal = 16.dp, vertical = 14.dp)) { Field(picked.other, { onPick(q.write(picked, it)) }, "Something else", Modifier.fillMaxWidth(), lines = 4) }
        Row(Modifier.padding(top = 10.dp), Arrangement.spacedBy(10.dp)) {
            BigButton("Skip", kind = Kind.PLAIN, enabled = !busy) { onNext(true) }
            BigButton(if (last) "Send" else "Next", Modifier.weight(1f), enabled = !busy && q.answer(picked) != null) { onNext(false) }
        }
    }
}
