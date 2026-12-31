package co.getaftermath.app

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import co.getaftermath.core.Author
import co.getaftermath.core.Bot
import co.getaftermath.core.BotCalls
import co.getaftermath.core.BotCause
import co.getaftermath.core.BotFigures
import co.getaftermath.core.BotItem
import co.getaftermath.core.BotLook
import co.getaftermath.core.BotPlace
import co.getaftermath.core.BotQuestion
import co.getaftermath.core.BotStep
import co.getaftermath.core.BotWish
import co.getaftermath.core.KeyWish
import co.getaftermath.core.Part
import co.getaftermath.core.Steer
import co.getaftermath.core.ThreadSummary
import co.getaftermath.core.Turn
import co.getaftermath.core.TurnState
import co.getaftermath.core.WorkState
import co.getaftermath.core.botItems
import co.getaftermath.core.botNames
import co.getaftermath.core.firstName
import co.getaftermath.core.handed
import co.getaftermath.core.issueTitle
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** A bot's figure in its rounded square. Beside its name it says nothing of its own. */
@Composable
fun BotAvatar(look: BotLook, size: Dp, grey: Boolean = false, modifier: Modifier = Modifier) {
    val tones = BotFigures.hue(look, grey)
    val pieces = remember(look.shape) { BotFigures.pieces(look).map { it.tone to PathParser().parsePathString(it.path).toPath() } }
    Canvas(modifier.size(size)) {
        scale(this.size.width / 100f, pivot = Offset.Zero) {
            val round = CornerRadius(BotFigures.CORNER)
            drawRoundRect(Color(tones.dark), Offset.Zero, Size(100f, 100f), round)
            for ((tone, path) in pieces) drawPath(path as Path, Color(if (tone == 'l') tones.light else if (tone == 'm') tones.mid else tones.dark))
            drawRoundRect(Color.White.copy(alpha = 0.09f), Offset(1f, 1f), Size(98f, 98f), CornerRadius(BotFigures.CORNER - 1), Stroke(2f))
        }
    }
}

/** Someone, by their first letters in a colour of their own. */
@Composable
fun Face(name: String, seed: String, size: Dp) {
    val hue = BotFigures.hues[(seed.hashCode() and 0x7fffffff) % BotFigures.hues.size]
    val letters = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.let { (it.take(1) + it.drop(1).takeLast(1)).joinToString("") { w -> w.take(1).uppercase() } }
    Box(Modifier.size(size).background(Color(hue.dark), CircleShape), Alignment.Center) { Text(letters, style = Type.small.copy(fontSize = (size.value * 0.36f).sp, lineHeight = (size.value * 0.5f).sp, fontWeight = FontWeight.SemiBold), color = Color(hue.light)) }
}

@Composable
fun BotRow(bot: Bot, thread: ThreadSummary?, now: Instant, onOpen: () -> Unit) {
    val c = colors
    val line = bot.line(thread)
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onOpen).defaultMinSize(minHeight = 68.dp).padding(horizontal = 20.dp, vertical = 8.dp), Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
        BotAvatar(bot.look, 44.dp, bot.grey)
        Column(Modifier.weight(1f)) {
            Text(bot.title, style = Type.row, color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (line.text.isNotEmpty()) Text(line.text, style = Type.small, color = if (line.state == WorkState.NEEDS_YOU) c.needsYou else c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        when (line.state) {
            WorkState.NEEDS_YOU -> StateShape(Shape.NEEDS_YOU, 18.dp)
            WorkState.WORKING -> StateShape(Shape.WORKING, 18.dp)
            else -> Text(ago(bot.lastAt, now), style = Type.small, color = c.muted)
        }
    }
}

/** A round answer in the conversation. */
@Composable
fun Chip(text: String, icon: ImageVector? = null, solid: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val c = colors
    Row(Modifier.clip(CircleShape).background(if (solid) c.tint else c.fill).clickable(enabled = enabled, role = Role.Button, onClick = onClick).defaultMinSize(minHeight = 48.dp).padding(horizontal = 18.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        val ink = if (!enabled) c.muted else if (solid) c.onTint else c.text
        if (icon != null) Glyph(icon, 18.dp, ink)
        Text(text, style = Type.row.copy(fontWeight = FontWeight.SemiBold), color = ink)
    }
}

/** One answer at a time. */
@Composable
fun rememberAsk(model: AppModel, key: Any?): Pair<Boolean, (suspend () -> Unit) -> Unit> {
    var busy by remember(key) { mutableStateOf(false) }
    return busy to { run ->
        if (!busy) {
            busy = true
            model.act { try { run() } finally { busy = false } }
        }
    }
}

/** A card of rows with thin lines between. */
@Composable
fun Rows(vararg rows: @Composable () -> Unit) = Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).background(colors.card)) {
    rows.forEachIndexed { i, row ->
        if (i > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(colors.line))
        row()
    }
}

@Composable
fun ValueRow(icon: ImageVector, label: String, value: String, onClick: (() -> Unit)?) {
    val c = colors
    Row(Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier).defaultMinSize(minHeight = 56.dp).padding(horizontal = 16.dp, vertical = 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Glyph(icon, 20.dp, c.text3)
        Text(label, style = Type.label, color = c.text)
        Text(value, Modifier.weight(1f), style = Type.small, color = c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis, textAlign = androidx.compose.ui.text.style.TextAlign.End)
        if (onClick != null) Glyph(Icons.CaretRight, 14.dp, c.muted)
    }
}

/** The twelve figures and eight colours. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun LookPicker(look: BotLook, onLook: (BotLook) -> Unit) {
    val c = colors
    @Composable
    fun choice(on: Boolean, words: String, round: androidx.compose.ui.graphics.Shape, pick: () -> Unit, draw: @Composable () -> Unit) =
        Box(Modifier.size(48.dp).clip(round).clickable(role = Role.RadioButton, onClick = pick).semantics { selected = on; contentDescription = words }, Alignment.Center) {
            Box(Modifier.then(if (on) Modifier.border(2.dp, c.text, round) else Modifier).padding(4.dp)) { draw() }
        }
    Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterHorizontally) {
        for (row in BotFigures.shapes.keys.chunked(6)) Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
            for (s in row) choice(s == look.shape, s, RoundedCornerShape(12.dp), { onLook(look.copy(shape = s)) }) { BotAvatar(look.copy(shape = s), 34.dp) }
        }
        Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
            for (h in BotFigures.hues) Box(Modifier.size(36.dp, 48.dp).clickable(role = Role.RadioButton) { onLook(look.copy(hue = h.hue)) }.semantics { selected = h.hue == look.hue; contentDescription = h.name }, Alignment.Center) {
                Box(Modifier.then(if (h.hue == look.hue) Modifier.border(2.dp, c.text, CircleShape) else Modifier).padding(4.dp).size(24.dp).background(Color(h.dot), CircleShape))
            }
        }
    }
}

private val TIME: DateTimeFormatter = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)
private fun iconOf(kind: String) = when (kind) {
    "issue" -> Icons.GithubLogo
    "pull-request" -> Icons.GitPullRequest
    "slack" -> Icons.SlackLogo
    "webhook" -> Icons.WebhooksLogo
    "work" -> Icons.Check
    "bot" -> Icons.Robot
    "key" -> Icons.Key
    "backlog" -> Icons.Tray
    "try" -> Icons.Flask
    else -> Icons.Clock
}
fun startIcon(event: String?) = iconOf(event ?: "time")

/** What set a turn off: an issue, the time, another bot, its own finished work. */
@Composable
fun CauseLine(cause: BotCause, at: Instant?, bots: List<Bot>, onOpen: (String) -> Unit) {
    val c = colors
    val from = bots.firstOrNull { it.id == cause.botId }
    val goes = from?.threadId ?: cause.threadId
    Row(Modifier.clip(RoundedCornerShape(10.dp)).then(if (goes != null) Modifier.clickable(role = Role.Button) { onOpen(goes) } else Modifier).defaultMinSize(minHeight = if (goes != null) 48.dp else 28.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        if (from == null) Glyph(iconOf(cause.kind), 16.dp, c.text3) else BotAvatar(from.look, 20.dp)
        val before = if (cause.kind == "bot") "From ${from?.title ?: "another bot"}: " else if (cause.kind == "work") "Finished: " else ""
        Text(before + (cause.number?.let { "#$it " } ?: "") + cause.title + (cause.more?.let { " and $it more" } ?: ""), Modifier.weight(1f, fill = false), style = Type.label, color = c.text2, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (at != null) Text(TIME.format(at.atZone(ZoneId.systemDefault())), style = Type.small, color = c.muted)
    }
}

@Composable
private fun Items(items: List<BotItem>) {
    val c = colors
    Rows(*items.map { x ->
        @Composable {
            Row(Modifier.fillMaxWidth().defaultMinSize(minHeight = 54.dp).padding(horizontal = 16.dp, vertical = 10.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                val icon = when (x.kind) { "bug" -> Icons.Bug; "idea" -> Icons.Lightbulb; "repeat" -> Icons.Copy; "question" -> Icons.Question; "change" -> Icons.PencilSimple; "ok" -> Icons.Check; "problem" -> Icons.Warning; else -> Icons.Note }
                Glyph(icon, 20.dp, if (x.bad) c.danger else c.text3)
                Column(Modifier.weight(1f)) {
                    Text((x.number?.let { "#$it " } ?: "") + x.title, style = Type.label, color = if (x.kind == "repeat") c.text3 else c.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    if (x.end.isNotEmpty()) Text(x.end, style = Type.small, color = if (x.bad) c.danger else c.text3)
                }
            }
        }
    }.toTypedArray())
}

/** After what it said: its list, what it gave to another bot, and a way to have a bug fixed. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BotShown(model: AppModel, bot: Bot, calls: BotCalls, turn: Turn, last: Boolean, bots: List<Bot>, onOpen: (String) -> Unit) {
    val items = remember(turn) { turn.botItems() }
    if (items.isNotEmpty()) Items(items)
    for ((to, title) in turn.handed()) {
        val other = bots.firstOrNull { it.name == to && it.projectId == bot.projectId }
        Row(Modifier.then(if (other != null) Modifier.clickable(role = Role.Button) { onOpen(other.threadId) } else Modifier).defaultMinSize(minHeight = if (other != null) 48.dp else 28.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            if (other == null) Glyph(Icons.Robot, 16.dp, colors.text3) else BotAvatar(other.look, 20.dp)
            Text("Handed to $to: $title", style = Type.label, color = colors.text2, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
    val bugs = items.filter { it.kind == "bug" && it.number != null }.take(3)
    if (bugs.isEmpty() || !last || bot.owner != null || turn.state == TurnState.RUNNING || turn.cause?.kind == "try") return
    var asked by rememberSaveable(turn.id) { mutableStateOf(emptyList<Long>()) }
    val (busy, ask) = rememberAsk(model, turn.id)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (b in bugs) if (b.number !in asked) Chip(if (bugs.size == 1) "Fix the bug" else "Fix #${b.number}", Icons.Bug, solid = true, enabled = !busy) {
            ask {
                calls.fix(b.number!!)
                asked = asked + b.number!!
            }
        }
    }
    if (asked.isNotEmpty()) Text("It opened a thread for ${asked.joinToString(" and ") { "#$it" }}.", style = Type.small, color = colors.text3)
}

@Composable
private fun Told(text: String) = Text(text, style = Type.body, color = colors.text)
@Composable
private fun Asked(text: String) = Text(text, Modifier.padding(top = 4.dp), style = Type.head, color = colors.text)
@Composable
fun Bubble(text: String) = Box(Modifier.fillMaxWidth(), Alignment.CenterEnd) {
    Text(text, Modifier.padding(start = 48.dp).widthIn(max = 480.dp).background(colors.fill, RoundedCornerShape(22.dp, 22.dp, 6.dp, 22.dp)).padding(horizontal = 16.dp, vertical = 11.dp), style = Type.body, color = colors.text)
}

@Composable
private fun Busy(bot: Bot, text: String) = Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
    BotAvatar(bot.look, 32.dp, bot.name.isEmpty())
    Text(text, style = Type.body, color = colors.text)
    StateShape(Shape.WORKING, 16.dp)
}

/** In place of a turn in which it still thinks about its job. */
@Composable
fun BotThinks(bot: Bot) = Busy(bot, "Thinking")

private val EXAMPLES = listOf(
    "Bug triage" to "Sort new issues. Label them, close the ones we already have, and tell me what matters.",
    "Release notes" to "Every Friday at 16:00, write what changed this week in words our users understand.",
    "Dependencies" to "Every Monday at 9:00, look for outdated packages. Update the safe ones, run the tests, and tell me about the rest.",
    "Night checks" to "Every day at 3:00, run all the tests. Tell me only when something fails, and why.",
)

/** How its conversation begins, over the first message. `quiet`: nothing was said yet. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BotBeginning(model: AppModel, computer: Computer, bot: Bot, calls: BotCalls, quiet: Boolean, onName: () -> Unit) = Column(Modifier.fillMaxWidth(), Arrangement.spacedBy(14.dp)) {
    val step = bot.step
    val (busy, ask) = rememberAsk(model, bot.id)
    BotAvatar(bot.look, 48.dp, bot.name.isEmpty())
    Told("Hi! I am your new bot. What will you call me?")
    if (step == BotStep.NAME) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (n in remember(bot.id) { botNames(computer.bots.value.orEmpty().map { it.name }) }) Chip(n, enabled = !busy) { ask { calls.name(n) } }
            Chip("Custom", Icons.PencilSimple, enabled = !busy, onClick = onName)
        }
        return@Column
    }
    Bubble(bot.name)
    if (step == BotStep.LOOK) {
        Told("${bot.name} it is. This is how I look. Want to change it?")
        var look by remember(bot.id) { mutableStateOf(bot.look) }
        Column(Modifier.fillMaxWidth().background(colors.card, RoundedCornerShape(22.dp)).padding(16.dp), Arrangement.spacedBy(20.dp), Alignment.CenterHorizontally) {
            BotAvatar(look, 112.dp)
            LookPicker(look) { look = it }
        }
        Chip("Looks good", enabled = !busy) { ask { calls.look(look, keep = true) } }
        return@Column
    }
    Told("${bot.name} it is.")
    Bubble("Looks good")
    Told("What should I do for you? Tell me in your own words, and we work out the rest together.")
    if (step == BotStep.JOB && quiet) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((role, job) in EXAMPLES) Chip(role, enabled = !busy) { ask { calls.tell(job) } }
    }
}

/** What follows a turn while the bot is set up, and stays of it afterwards. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BotAfterTurn(model: AppModel, computer: Computer, bot: Bot, calls: BotCalls, turn: Turn, place: BotPlace, project: String) {
    val step = bot.step
    val (busy, ask) = rememberAsk(model, bot.id)
    if (turn.state == TurnState.RUNNING) return
    if (place.settled && turn.state == TurnState.COMPLETED) Plan(model, bot, calls, project, open = step == BotStep.CONNECT || step == BotStep.TRIED)
    if (place.last) when {
        step == BotStep.CONNECT -> {
            Told("One thing before I start. I cannot see what I need until ${computer.name} is signed in to GitHub.")
            Text("Open this bot there to connect it.", style = Type.label, color = colors.text3)
            Chip("Look again", Icons.ArrowsClockwise, enabled = !busy) { ask { calls.checkGithub() } }
        }
        bot.problem != null && (step == BotStep.READING || step == BotStep.TRYING) -> {
            Told("I could not go on")
            Text(bot.problem!!, style = Type.label, color = colors.text3)
            Chip("Try again", Icons.ArrowsClockwise, enabled = !busy) { ask { calls.tell("") } }
        }
        step == BotStep.TRYING && turn.cause?.kind != "try" -> Busy(bot, "Trying it out")
        step == BotStep.TRIED -> {
            Asked("Is this right?")
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Chip("Start working", Icons.Play, solid = true, enabled = !busy) { ask { calls.start() } }
                if (turn.cause?.kind != "try" && bot.wishes.isNotEmpty()) Chip("Try it first", Icons.Flask, enabled = !busy) { ask { calls.tryOut() } }
            }
        }
    }
    if (place.ready && bot.isSetUp) {
        Bubble("Start working")
        Told(if (bot.wishes.isEmpty()) "I am on. Write to me here whenever you need me." else "I am on. I will tell you here when ${if (bot.wishes.any { it.kind == "issue" }) "an issue" else "something"} matters.")
        if (step == BotStep.HELLO) {
            val n = bot.backlog
            Told(if (n == 1L) "There is 1 open issue already. Should I sort it too?" else "There are $n open issues already. Should I sort them too?")
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Chip(if (n == 1L) "Sort it" else "Sort the $n issues", Icons.Play, solid = true, enabled = !busy) { ask { calls.backlog(true) } }
                Chip("Only new ones", enabled = !busy) { ask { calls.backlog(false) } }
            }
        }
    }
}

/** How it will work; touched while it is still asked about, a way to change it. */
@Composable
private fun Plan(model: AppModel, bot: Bot, calls: BotCalls, project: String, open: Boolean) {
    var changing by remember { mutableStateOf<String?>(null) }
    Rows(
        {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), Arrangement.spacedBy(2.dp)) {
                Text("Job", style = Type.small, color = colors.text3)
                Text(bot.job, style = Type.label, color = colors.text)
            }
        },
        { ValueRow(startIcon(bot.wishes.firstOrNull()?.kind), "Starts", bot.wishes.joinToString(", ") { it.short }.ifEmpty { "When you write" }, if (open) ({ changing = "starts" }) else null) },
        { ValueRow(Icons.Folder, "Works in", project, null) },
        { ValueRow(Icons.HandPalm, "Asks first", bot.asks.short(false), if (open) ({ changing = "asks" }) else null) },
    )
    when (changing) {
        "starts" -> Sheet({ changing = null }) { Wishes(model, bot, calls) }
        "asks" -> Sheet({ changing = null }) { AsksRows(model, bot, calls) }
    }
}

@Composable
private fun Wishes(model: AppModel, bot: Bot, calls: BotCalls) {
    val (busy, ask) = rememberAsk(model, bot.id)
    val time = bot.wishes.firstOrNull { it.kind == "time" }?.on.orEmpty()
    var text by remember(time) { mutableStateOf(time) }
    val others = bot.wishes.filter { it.kind != "time" }
    for (w in BotWish.CHOICES) {
        val on = w in bot.wishes
        CardRow(w.words, icon = startIcon(w.kind), onClick = if (busy) null else ({ ask { calls.wishes(if (on) bot.wishes - w else bot.wishes + w) } })) { if (on) Glyph(Icons.Check, 18.dp) }
    }
    LineField(text, { text = it }, "Every weekday at 9:00", if (busy || text.trim() == time) null else ({ ask { calls.wishes(if (text.isBlank()) others else others + BotWish("time", text.trim())) } }))
}

/** One line to write, and its button once there is something to keep. */
@Composable
fun LineField(value: String, onValue: (String) -> Unit, hint: String, onKeep: (() -> Unit)?) {
    Row(Modifier.fillMaxWidth().padding(top = 8.dp).background(colors.fill, RoundedCornerShape(22.dp)).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Field(value, onValue, hint, Modifier.weight(1f).padding(vertical = 16.dp))
        if (onKeep != null) RoundButton(Icons.Check, "Save", size = 36.dp, solid = true, onClick = onKeep)
    }
}

private val ASKS = listOf(Triple(Icons.Code, "Change code", 0), Triple(Icons.Tag, "Label and close issues", 1), Triple(Icons.ChatCircle, "Write to people", 2), Triple(Icons.Key, "Change things with a key", 3))
/** What it does by itself, and what it asks about first. */
@Composable
fun AsksRows(model: AppModel, bot: Bot, calls: BotCalls) {
    val (busy, ask) = rememberAsk(model, bot.id)
    val a = bot.asks
    val now = listOf(a.code, a.issues, a.people, a.keys)
    Rows(*ASKS.map { (icon, label, i) ->
        @Composable {
            ValueRow(icon, label, if (now[i]) "Asks" else "Just does it", if (busy) null else ({
                ask { calls.asks(when (i) { 0 -> a.copy(code = !a.code); 1 -> a.copy(issues = !a.issues); 2 -> a.copy(people = !a.people); else -> a.copy(keys = !a.keys) }) }
            }))
        }
    }.toTypedArray())
    Row(Modifier.padding(16.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Glyph(Icons.GitMerge, 18.dp, colors.text3)
        Text("Merging is always yours.", style = Type.small, color = colors.text3)
    }
}

/** What it waits for, under the conversation: a face, the question, and two answers. */
@Composable
private fun AskPanel(face: @Composable () -> Unit, title: String, more: @Composable () -> Unit, no: String, yes: String, enabled: Boolean, onNo: () -> Unit, onYes: () -> Unit) = Column(Modifier.fillMaxWidth().heightIn(max = 460.dp).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp), Arrangement.spacedBy(14.dp)) {
    Row(Modifier.padding(horizontal = 4.dp), Arrangement.spacedBy(14.dp)) {
        face()
        Column(Modifier.weight(1f).align(Alignment.CenterVertically), Arrangement.spacedBy(4.dp)) {
            Text(title, style = Type.head, color = colors.text)
            more()
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        BigButton(no, kind = Kind.PLAIN, enabled = enabled, icon = Icons.X, onClick = onNo)
        BigButton(yes, Modifier.weight(1f), enabled = enabled, icon = Icons.Check, onClick = onYes)
    }
}

/** The owner's yes or no to one of its own calls, whoever wanted it. */
@Composable
fun BotPermission(model: AppModel, computer: Computer, bot: Bot, ask: Part.Approval, q: BotQuestion, turns: List<Turn>) {
    val c = colors
    val (busy, once) = rememberAsk(model, ask.requestId)
    val by = turns.lastOrNull { it.state == TurnState.RUNNING }?.by?.takeIf { a -> bot.people.any { it.accountId == a.accountId } }
    val about = q.number?.let(turns::issueTitle)
    fun decide(d: String) = once { Steer.decide(computer.connection, bot.threadId, ask.requestId, d) }
    AskPanel(
        { if (by != null) Face(by.name, by.accountId, 48.dp) else BotAvatar(bot.look, 48.dp) },
        by?.let { q.by(it.name) } ?: q.title,
        {
            if (about != null) Text(about, style = Type.label, color = c.text3)
            q.line?.let { Text(it, style = Type.label, color = c.text2) }
            q.key?.let { key ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Glyph(Icons.Key, 16.dp, c.text3)
                    Text(key, style = Type.small, color = c.text3)
                    Text(q.request.orEmpty(), Modifier.weight(1f), style = Type.small.copy(fontFamily = FontFamily.Monospace, fontSize = 13.sp), color = c.text3)
                }
                q.body?.let { body ->
                    var open by remember(ask.requestId) { mutableStateOf(false) }
                    Row(Modifier.clickable(role = Role.Button) { open = !open }.defaultMinSize(minHeight = 40.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                        Text("What is sent", style = Type.small, color = c.text2)
                        Glyph(if (open) Icons.CaretDown else Icons.CaretRight, 12.dp, c.muted)
                    }
                    if (open) Text(body, Modifier.fillMaxWidth().background(c.card, RoundedCornerShape(14.dp)).heightIn(max = 200.dp).verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()).padding(12.dp), style = Type.small.copy(fontFamily = FontFamily.Monospace, fontSize = 13.sp), color = c.text2)
                }
            }
        },
        "No", q.yes, !busy, { decide("deny") }, { decide("approve") },
    )
}

/** For someone it is shared with: it waits for its owner. What they asked themselves can be taken back. */
@Composable
fun BotWaits(model: AppModel, computer: Computer, bot: Bot, needs: String, by: Author?) {
    val (busy, once) = rememberAsk(model, bot.id)
    val owner = bot.owner.orEmpty().ifEmpty { "Owner" }
    Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp), Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
        Face(owner, owner, 44.dp)
        Column(Modifier.weight(1f)) {
            Text("Waiting for ${bot.ownerFirst}", style = Type.row, color = colors.text)
            Text("$needs needs a yes from the owner.", style = Type.small, color = colors.text3)
        }
        if (by != null && by.accountId == bot.people.firstOrNull()?.accountId) Chip("Take back", enabled = !busy) { once { Steer.stop(computer.connection, bot.threadId) } }
    }
}

/** What the bot would like to remember, one at a time. */
@Composable
fun BotRemember(model: AppModel, bot: Bot, calls: BotCalls) {
    val m = bot.proposed ?: return
    val (busy, once) = rememberAsk(model, m.id)
    val over = bot.memory.filter { it.id in m.replaces }
    AskPanel({ BotAvatar(bot.look, 48.dp) }, "Should I remember this?", {
        Text(m.text, style = Type.label, color = colors.text2)
        if (over.isNotEmpty()) Text("In place of: ${over.joinToString(" ") { it.text }}", style = Type.small, color = colors.text3)
    }, "No", "Remember", !busy, { once { calls.answerMemory(m.id, false) } }, { once { calls.answerMemory(m.id, true) } })
}

/** A key it does not have: pasted here, it is locked on the computer and the bot goes on. */
@Composable
fun BotNeedsKey(model: AppModel, bot: Bot, wish: KeyWish, calls: BotCalls) {
    val c = colors
    val (busy, once) = rememberAsk(model, wish)
    // Never saved with the screen.
    var secret by remember(wish) { mutableStateOf("") }
    var shown by remember(wish) { mutableStateOf(false) }
    val has = wish.keyId
    AskPanel({ BotAvatar(bot.look, 48.dp) }, if (has == null) "I need a ${wish.name} key" else "Can I use your ${wish.name} key?", {
        Text("${wish.why.trimEnd('.')}. Only for ${wish.host}.".removePrefix(". "), style = Type.label, color = c.text3)
        if (has == null) Row(Modifier.fillMaxWidth().padding(top = 8.dp).background(c.fill, RoundedCornerShape(18.dp)).padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            BasicTextField(secret, { secret = it }, Modifier.weight(1f).semantics { contentDescription = "${wish.name} key" }, textStyle = Type.label.copy(color = c.text), cursorBrush = SolidColor(c.action), singleLine = true, visualTransformation = if (shown) VisualTransformation.None else PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password)) { inner ->
                Box { if (secret.isEmpty()) Text("Paste the key", style = Type.label, color = c.text3); inner() }
            }
            RoundButton(if (shown) Icons.Eye else Icons.EyeSlash, if (shown) "Hide the key" else "Show the key", size = 36.dp) { shown = !shown }
        }
    }, "Not now", if (has == null) "Save" else "Allow", !busy, { once { calls.dropWish() } }) {
        if (has != null) once { calls.key(has, true) } else if (secret.isNotBlank()) once { calls.addKey(wish, secret) }
    }
}
