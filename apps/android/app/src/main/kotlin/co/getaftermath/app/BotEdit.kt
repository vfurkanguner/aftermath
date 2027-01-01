package co.getaftermath.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import co.getaftermath.core.Agent
import co.getaftermath.core.Bot
import co.getaftermath.core.BotCalls
import co.getaftermath.core.BotFigures
import co.getaftermath.core.BotKey
import co.getaftermath.core.BotLook
import co.getaftermath.core.BotPerson
import co.getaftermath.core.BotStep
import co.getaftermath.core.BotUsage
import co.getaftermath.core.StartOptions
import co.getaftermath.core.firstName
import co.getaftermath.core.levelOf
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private enum class Page(val words: String) { MAIN(""), LOOK("Look"), PEOPLE("People"), STARTS("Starts"), ASKS("Asks first"), USES("Can use"), MEMORY("Remembers"), USAGE("This month") }

@Composable
private fun Toggle(on: Boolean, words: String, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    val c = colors
    Switch(on, onChange, Modifier.semantics { contentDescription = words }, enabled = enabled, colors = SwitchDefaults.colors(checkedTrackColor = c.tint, checkedThumbColor = c.onTint, uncheckedTrackColor = c.active, uncheckedThumbColor = c.text3, uncheckedBorderColor = Color.Transparent))
}

@Composable
private fun Hint(text: String) = Text(text, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), style = Type.small, color = colors.text3)

/** What its owner changes of a bot. Each change is kept at once. */
@Composable
fun BotEdit(model: AppModel, computer: Computer, bot: Bot, onGone: () -> Unit, onClose: () -> Unit) {
    val c = colors
    val calls = remember(computer, bot.id) { BotCalls(computer.connection, bot.id) }
    val (busy, ask) = rememberAsk(model, bot.id)
    var page by rememberSaveable { mutableStateOf(Page.MAIN) }
    var writing by remember { mutableStateOf<String?>(null) }
    var deleting by remember { mutableStateOf(false) }
    var usage by remember { mutableStateOf<BotUsage?>(null) }
    LaunchedEffect(bot.id, bot.lastAt) { quietly { usage = calls.usage() } }
    val back = { if (page == Page.MAIN) onClose() else page = Page.MAIN }
    BackHandler(onBack = back)
    Column(Modifier.fillMaxSize().background(c.bg).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.padding(horizontal = 14.dp, vertical = 4.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            RoundButton(Icons.CaretLeft, "Back", onClick = back)
            Text(page.words, style = Type.row.copy(fontWeight = FontWeight.SemiBold), color = c.text)
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 24.dp), Arrangement.spacedBy(16.dp)) {
            when (page) {
                // Its name, look and job are still talked over: here it can only go.
                Page.MAIN -> if (!bot.isSetUp) {
                    Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp), Arrangement.spacedBy(16.dp), Alignment.CenterHorizontally) {
                        BotAvatar(bot.look, 96.dp, bot.grey)
                        Text(bot.title, style = Type.head.copy(fontWeight = FontWeight.Bold), color = c.text)
                    }
                    Rows({ CardRow("Delete", icon = Icons.Trash, danger = true, onClick = { deleting = true }) })
                } else {
                    Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 8.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Box(Modifier.clip(RoundedCornerShape(24.dp)).clickable(role = Role.Button, onClickLabel = "Change its look") { page = Page.LOOK }.semantics { contentDescription = "Its look" }) { BotAvatar(bot.look, 96.dp, bot.grey) }
                        Text(bot.name, Modifier.padding(top = 8.dp).clip(CircleShape).clickable(role = Role.Button, onClickLabel = "Change its name") { writing = "name" }.padding(horizontal = 16.dp, vertical = 8.dp), style = Type.head.copy(fontWeight = FontWeight.Bold), color = c.text)
                        Text(bot.job, Modifier.clip(RoundedCornerShape(14.dp)).clickable(role = Role.Button, onClickLabel = "Change its job") { writing = "job" }.padding(12.dp), style = Type.label, color = c.text3, textAlign = TextAlign.Center, maxLines = 4, overflow = TextOverflow.Ellipsis)
                    }
                    Rows(
                        { ValueRow(Icons.UsersThree, "People", bot.people.joinToString(" and ") { firstName(it.name) }.ifEmpty { "Only you" }) { page = Page.PEOPLE } },
                        { ValueRow(Icons.Lightning, "Starts", bot.startsShort) { page = Page.STARTS } },
                        { ValueRow(Icons.HandPalm, "Asks first", bot.asks.short(bot.keys.isNotEmpty())) { page = Page.ASKS } },
                        { ValueRow(Icons.Plugs, "Can use", bot.uses) { page = Page.USES } },
                        { ValueRow(Icons.Brain, "Remembers", bot.kept.size.let { if (it == 0) "Nothing yet" else if (it == 1) "1 thing" else "$it things" }) { page = Page.MEMORY } },
                        { ValueRow(Icons.ChartBar, "This month", usage?.let { if (it.runs == 1L) "1 run" else "${it.runs} runs" }.orEmpty()) { page = Page.USAGE } },
                    )
                    Rows({
                        Row(Modifier.fillMaxWidth().defaultMinSize(minHeight = 60.dp).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(if (bot.on) "On" else "Off", Modifier.weight(1f), style = Type.label, color = c.text)
                            Toggle(bot.on, "On", !busy) { on -> ask { calls.on(on) } }
                        }
                    })
                    Rows({ CardRow("Delete", icon = Icons.Trash, danger = true, onClick = { deleting = true }) })
                }
                Page.LOOK -> Look(model, bot, calls)
                Page.PEOPLE -> People(model, bot, calls)
                Page.STARTS -> Starts(model, computer, bot, calls)
                Page.ASKS -> Column { AsksRows(model, bot, calls) }
                Page.USES -> Uses(model, computer, bot, calls)
                Page.MEMORY -> Memory(model, bot, calls)
                Page.USAGE -> usage?.let { Usage(bot, it) }
            }
        }
    }
    if (deleting) Sheet({ deleting = false }) {
        Text(if (bot.name.isEmpty()) "Delete this new bot?" else "Delete ${bot.name}?", Modifier.padding(horizontal = 8.dp), style = Type.head.copy(fontWeight = FontWeight.Bold), color = c.text)
        Text(if (bot.isSetUp) "Its conversation and what it remembers go too." else "Its conversation goes too.", Modifier.padding(horizontal = 8.dp, vertical = 8.dp), style = Type.label, color = c.text3)
        BigButton("Delete it", Modifier.fillMaxWidth().padding(top = 12.dp), Kind.DANGER, !busy) {
            ask {
                calls.delete()
                onGone()
            }
        }
        BigButton("Cancel", Modifier.fillMaxWidth().padding(top = 8.dp), Kind.PLAIN, !busy) { deleting = false }
    }
    writing?.let { what ->
        var text by rememberSaveable { mutableStateOf(if (what == "name") bot.name else bot.job) }
        Sheet({ writing = null }) {
            Field(text, { text = it.take(if (what == "name") 24 else 4_000) }, if (what == "name") "Its name" else "What should it do?", Modifier.fillMaxWidth().padding(8.dp).defaultMinSize(minHeight = if (what == "name") 32.dp else 120.dp), lines = if (what == "name") 1 else 12)
            BigButton("Save", Modifier.fillMaxWidth().padding(top = 12.dp), enabled = !busy && text.isNotBlank()) {
                ask {
                    if (what == "name") calls.rename(text) else calls.job(text)
                    writing = null
                }
            }
        }
    }
}

@Composable
private fun Look(model: AppModel, bot: Bot, calls: BotCalls) {
    val (_, ask) = rememberAsk(model, bot.look)
    Column(Modifier.fillMaxWidth().padding(top = 12.dp), Arrangement.spacedBy(28.dp), Alignment.CenterHorizontally) {
        BotAvatar(bot.look, 128.dp)
        LookPicker(bot.look) { ask { calls.look(it, keep = false) } }
    }
}

@Composable
private fun People(model: AppModel, bot: Bot, calls: BotCalls) {
    var all by remember { mutableStateOf<List<BotPerson>?>(null) }
    LaunchedEffect(bot.people) { quietly { all = calls.people() } }
    val people = all ?: return
    if (people.isEmpty()) return Hint("No one else has this project yet. Let someone in from the computer.")
    Rows(*people.map { p -> @Composable { Person(model, p, calls) } }.toTypedArray())
    Hint("Whatever they ask it to change waits for your yes.")
}

private val CAN = listOf(null to "Not shared", "ask" to "Can ask", "work" to "Works with it")

@Composable
private fun Person(model: AppModel, p: BotPerson, calls: BotCalls) {
    val c = colors
    var open by remember { mutableStateOf(false) }
    val (busy, ask) = rememberAsk(model, p)
    Row(Modifier.fillMaxWidth().clickable(enabled = !busy, role = Role.DropdownList) { open = true }.defaultMinSize(minHeight = 60.dp).padding(horizontal = 16.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Face(p.name, p.accountId, 34.dp)
        Text(p.name, Modifier.weight(1f), style = Type.label, color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Box {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(CAN.first { it.first == p.can }.second, style = Type.small, color = c.text3)
                Glyph(Icons.CaretDown, 12.dp, c.muted)
            }
            DropdownMenu(open, { open = false }, containerColor = c.active) { for ((can, words) in CAN) DropdownMenuItem(text = { Text(words, style = Type.label) }, trailingIcon = { if (can == p.can) Glyph(Icons.Check, 18.dp) }, onClick = { open = false; ask { calls.person(p.accountId, can) } }) }
        }
    }
}

/** A row with a cross at its end. */
@Composable
private fun Removable(title: String, detail: String, words: String, enabled: Boolean, warn: Boolean = false, before: @Composable () -> Unit = {}, onRemove: () -> Unit) {
    val c = colors
    Row(Modifier.fillMaxWidth().defaultMinSize(minHeight = 60.dp).padding(start = 16.dp, top = 6.dp, bottom = 6.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        before()
        Column(Modifier.weight(1f)) {
            Text(title, style = Type.label, color = c.text)
            if (detail.isNotEmpty()) Text(detail, style = Type.small, color = if (warn) c.needsYou else c.text3)
        }
        Box(Modifier.clip(CircleShape).clickable(enabled = enabled, role = Role.Button, onClick = onRemove).padding(16.dp)) { Glyph(Icons.X, 16.dp, c.text3, words) }
    }
}

private val NEXT: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE d MMM, HH:mm")
private val DAY: DateTimeFormatter = DateTimeFormatter.ofPattern("d MMM")

@Composable
private fun Starts(model: AppModel, computer: Computer, bot: Bot, calls: BotCalls) {
    val (busy, ask) = rememberAsk(model, bot.id)
    var text by rememberSaveable { mutableStateOf("") }
    if (bot.starts.isNotEmpty()) Rows(*bot.starts.map { s ->
        @Composable {
            Removable(s.words, if (s.blind) "Cannot see it right now" else s.nextRunAt?.let { "Next ${NEXT.format(it.atZone(ZoneId.systemDefault()))}" }.orEmpty(), "Remove: ${s.words}", !busy, s.blind, { Glyph(startIcon(s.event), 20.dp, colors.text3) }) { ask { calls.removeStart(s.id) } }
        }
    }.toTypedArray())
    LineField(text, { text = it }, "Every Monday at 9:00", if (busy || text.isBlank()) null else ({
        ask {
            calls.addTime(text)
            text = ""
        }
    }))
    Hint("Issues, pull requests and Slack are added on ${computer.name}.")
}

@Composable
private fun Uses(model: AppModel, computer: Computer, bot: Bot, calls: BotCalls) {
    val c = colors
    val (busy, ask) = rememberAsk(model, bot.id)
    var keys by remember { mutableStateOf(bot.keys) }
    LaunchedEffect(computer) { quietly { computer.connection.follow("WatchVaultKeys") { keys = Bot.keys(it.last()) } } }
    @Composable
    fun row(icon: androidx.compose.ui.graphics.vector.ImageVector, title: String, detail: String?, on: Boolean, change: suspend (Boolean) -> Unit) = Row(Modifier.fillMaxWidth().defaultMinSize(minHeight = 60.dp).padding(horizontal = 16.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Glyph(icon, 22.dp, c.text2)
        Column(Modifier.weight(1f)) {
            Text(title, style = Type.label, color = c.text)
            if (detail != null) Text(detail, style = Type.small, color = c.text3)
        }
        Toggle(on, title, !busy) { ask { change(it) } }
    }
    Rows({ row(Icons.GithubLogo, "GitHub", null, bot.github) { calls.github(it) } })
    if (keys.isNotEmpty()) Rows(*keys.map { k: BotKey -> @Composable { row(Icons.Key, k.name, k.host, bot.keys.any { it.id == k.id }) { calls.key(k.id, it) } } }.toTypedArray())
    Row(Modifier.padding(horizontal = 16.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Glyph(Icons.Lock, 18.dp, c.text3)
        Text("It can use a key but never see it.", style = Type.small, color = c.text3)
    }
}

@Composable
private fun Memory(model: AppModel, bot: Bot, calls: BotCalls) {
    val (busy, ask) = rememberAsk(model, bot.id)
    var text by rememberSaveable { mutableStateOf("") }
    if (bot.kept.isNotEmpty()) Rows(*bot.kept.map { m ->
        @Composable { Removable(m.text, "${m.who}, ${DAY.format(m.at.atZone(ZoneId.systemDefault()))}", "Forget: ${m.text}", !busy) { ask { calls.forget(m.id) } } }
    }.toTypedArray())
    LineField(text, { text = it.take(300) }, "Tell it something to remember", if (busy || text.isBlank()) null else ({
        ask {
            calls.remember(text)
            text = ""
        }
    }))
}

@Composable
private fun Usage(bot: Bot, u: BotUsage) {
    val c = colors
    val hue = BotFigures.hue(bot.look, false)
    val most = u.days.maxOrNull() ?: 0
    Column(Modifier.fillMaxWidth().background(c.card, RoundedCornerShape(22.dp)).padding(16.dp), Arrangement.spacedBy(16.dp)) {
        Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("${u.runs}", style = Type.title, color = c.text)
            Text("${if (u.runs == 1L) "run" else "runs"} in ${u.month}", Modifier.padding(bottom = 6.dp), style = Type.label, color = c.text3)
        }
        Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
            for (week in (0 until u.before + u.length).chunked(7)) Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                for (i in 0..6) {
                    val day = week.getOrNull(i)?.minus(u.before)
                    val runs = day?.let { u.days.getOrNull(it) }
                    val level = levelOf(runs ?: 0, most)
                    val back = if (day == null || day < 0) Color.Transparent else if (level == 0) c.fill else Color(if (level == 4) hue.light else hue.mid).copy(alpha = if (level == 1) 0.45f else if (level == 2) 0.7f else 1f)
                    Box(Modifier.weight(1f).aspectRatio(1.25f).background(if (runs == null) Color.Transparent else back, RoundedCornerShape(8.dp)), Alignment.Center) {
                        if (day != null && day >= 0) Text("${day + 1}", style = Type.small, color = if (runs == null) c.queued else if (level == 4) Color(hue.dark) else if (level == 0) c.text3 else Color.White)
                    }
                }
            }
        }
    }
}

/** A new bot on its way: this turns into its conversation, where it says hello and asks for the rest. */
@Composable
fun NewBot(model: AppModel, computer: Computer, onClose: () -> Unit, onMade: (String) -> Unit) {
    val c = colors
    val projects = computer.workspace.collectAsState().value?.projects.orEmpty().filter { !it.general }
    val bots = computer.bots.collectAsState().value.orEmpty()
    var options by remember { mutableStateOf<StartOptions?>(null) }
    val (busy, ask) = rememberAsk(model, computer)
    LaunchedEffect(computer) { runCatching { computer.startOptions() }.onSuccess { options = it }.onFailure { model.message.value = it.message } }
    val agent: Agent? = options?.let { o -> o.agents.firstOrNull { it.id == o.agent } }
    val can = agent?.needsLogin == false
    val make = { projectId: String ->
        ask {
            // One that has no name yet is still the new one.
            val waits = bots.firstOrNull { it.owner == null && it.step == BotStep.NAME && it.projectId == projectId }
            onMade(waits?.threadId ?: BotCalls.create(computer.connection, projectId, agent!!, options!!.model))
        }
    }
    val only = projects.singleOrNull()?.id
    LaunchedEffect(only, can) { if (only != null && can) make(only) }
    BackHandler(onBack = onClose)
    Column(Modifier.fillMaxSize().background(c.bg).statusBarsPadding().navigationBarsPadding()) {
        Box(Modifier.padding(horizontal = 14.dp, vertical = 4.dp)) { RoundButton(Icons.X, "Close", onClick = onClose) }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(20.dp), Arrangement.spacedBy(14.dp)) {
            BotAvatar(BotLook("bowls", 162), 48.dp, true)
            Text(if (projects.size > 1) "Hi! I am your new bot. Which project will I work in?" else "Hi! I am your new bot.", style = Type.body, color = c.text)
            if (projects.isEmpty()) Text("Add a project on ${computer.name} first.", style = Type.label, color = c.text3)
            if (projects.size > 1) for (p in projects) CardRow(p.label, icon = Icons.Folder, onClick = if (busy || !can) null else ({ make(p.id) }))
            else if (only != null && can && !busy) Chip("Try again", Icons.ArrowsClockwise) { make(only) }
            agent?.takeIf { it.needsLogin }?.let { Text("Sign in to ${it.label} on ${computer.name} first.", style = Type.small, color = c.danger) }
        }
    }
}
