package co.getaftermath.app

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import co.getaftermath.core.Agent
import co.getaftermath.core.Link
import co.getaftermath.core.Start
import co.getaftermath.core.StartOptions
import co.getaftermath.core.ThreadNode
import co.getaftermath.core.WorkState
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant

/** "now", "4m", "17h", "3d", "5w". */
fun ago(at: Instant, now: Instant): String {
    val s = Duration.between(at, now).seconds
    return when {
        at == Instant.EPOCH -> ""
        s < 60 -> "now"
        s < 3600 -> "${s / 60}m"
        s < 86400 -> "${s / 3600}h"
        s < 604800 -> "${s / 86400}d"
        else -> "${s / 604800}w"
    }
}

@Composable
fun Field(value: String, onValue: (String) -> Unit, hint: String, modifier: Modifier = Modifier, lines: Int = 1) {
    BasicTextField(value, onValue, modifier, textStyle = Type.row.copy(color = colors.text, fontWeight = FontWeight.Normal), cursorBrush = SolidColor(colors.action), maxLines = lines, singleLine = lines == 1) { inner ->
        Box(contentAlignment = Alignment.CenterStart) {
            if (value.isEmpty()) Text(hint, style = Type.row.copy(fontWeight = FontWeight.Normal), color = colors.text3)
            inner()
        }
    }
}

@Composable
fun ThreadsScreen(model: AppModel, computer: Computer, computers: List<Computer>, chose: Boolean, onChoose: (Boolean) -> Unit, onOpen: (String) -> Unit, onNewBot: () -> Unit) {
    val c = colors
    val workspace by computer.workspace.collectAsState()
    val link by computer.link.collectAsState()
    var query by rememberSaveable { mutableStateOf("") }
    var byProject by rememberSaveable { mutableStateOf(false) }
    var closed by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val bots by computer.bots.collectAsState()
    // Someone no bot is shared with has the threads only.
    val hasBots = bots?.let { it.isNotEmpty() || computer.owner } == true
    val onBots = chose && hasBots
    var starting by rememberSaveable { mutableStateOf(false) }
    val now by produceState(Instant.now()) { while (true) { delay(20_000); value = Instant.now() } }

    Column(Modifier.fillMaxSize().statusBarsPadding().imePadding()) {
        Row(Modifier.padding(start = 20.dp, end = 18.dp, top = 12.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
            if (!hasBots) Text("Threads", style = Type.title, color = c.text, maxLines = 1)
            else for ((words, on) in listOf("Threads" to !onBots, "Bots" to onBots)) Row(Modifier.clip(RoundedCornerShape(12.dp)).clickable(role = Role.Tab) { onChoose(words == "Bots") }.semantics { selected = on }.padding(end = 8.dp), Arrangement.spacedBy(5.dp)) {
                Text(words, style = Type.title.copy(fontSize = 30.sp), color = if (on) c.text else c.muted, maxLines = 1)
                // One of them needs a look, and this is not their list.
                if (words == "Bots" && !on && bots.orEmpty().any { it.line(workspace?.find(it.threadId)?.thread).state == WorkState.NEEDS_YOU }) StateShape(Shape.NEEDS_YOU, 10.dp, Modifier.padding(top = 6.dp))
            }
            Box(Modifier.weight(1f), Alignment.CenterEnd) {
                if (computers.size > 1) ComputerPill(computer, computers) { model.choose(it) } else Text(computer.name, style = Type.label, color = c.text3, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (!onBots || computer.owner) RoundButton(Icons.Plus, if (onBots) "New bot" else "New thread", size = 36.dp, solid = true, enabled = link is Link.Connected) { if (onBots) onNewBot() else starting = true }
        }
        if (onBots) {
            LinkLine(link, computer)
            LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(top = 8.dp, bottom = 120.dp)) {
                items(bots.orEmpty(), key = { it.id }) { b -> BotRow(b, workspace?.find(b.threadId)?.thread, now) { onOpen(b.threadId) } }
                if (bots.orEmpty().isEmpty()) item { Text("No bots yet. Give one a job.", Modifier.fillMaxWidth().padding(24.dp), style = Type.label, color = c.text3) }
            }
            return@Column
        }
        Row(Modifier.padding(horizontal = 20.dp, vertical = 8.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            Row(Modifier.weight(1f).height(44.dp).background(c.fill, CircleShape).padding(horizontal = 14.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
                Glyph(Icons.MagnifyingGlass, 20.dp, c.text3)
                Field(query, { query = it }, "Search", Modifier.weight(1f))
                if (query.isNotEmpty()) Box(Modifier.clip(CircleShape).clickable(role = Role.Button) { query = "" }.padding(4.dp)) { Glyph(Icons.X, 16.dp, c.text3, "Clear") }
            }
            RoundButton(Icons.Folder, if (byProject) "Show by time" else "Show by project", solid = byProject) { byProject = !byProject }
        }
        LinkLine(link, computer)
        val w = workspace
        val sections = remember(w, query, byProject) { w?.sections(query, byProject).orEmpty() }
        if (w != null && sections.isEmpty()) Text(if (query.isBlank()) "No threads yet." else "Nothing found.", Modifier.fillMaxWidth().padding(24.dp), style = Type.label, color = c.text3)
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(bottom = 120.dp)) {
            for (s in sections) {
                item(key = "section ${s.id}") {
                    Row(Modifier.padding(start = 24.dp, end = 20.dp, top = 14.dp, bottom = 6.dp), Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
                        Glyph(if (s.pinned) Icons.PushPin else if (byProject) Icons.Folder else Icons.ChatCircle, 18.dp, c.muted)
                        Text(s.title, style = Type.label, color = c.text3)
                    }
                }
                for (n in s.nodes) rows(n, 0, closed) { node, depth, open ->
                    // A thread the search found is a row of its own, with none under it.
                    if (query.isBlank() || depth == 0) item(key = "${s.id} ${node.thread.id}") {
                        ThreadRow(node, depth, open && query.isBlank(), query.isBlank(), now, onToggle = { closed = if (open) closed + node.thread.id else closed - node.thread.id }) { onOpen(node.thread.id) }
                    }
                }
            }
        }
    }
    if (starting) NewThread(model, computer, onClose = { starting = false }) {
        starting = false
        onOpen(it)
    }
}

private fun rows(n: ThreadNode, depth: Int, closed: List<String>, row: (ThreadNode, Int, Boolean) -> Unit) {
    val open = n.thread.id !in closed
    row(n, depth, open)
    if (open) for (k in n.children) rows(k, depth + 1, closed, row)
}

fun shapeOf(state: WorkState, child: Boolean = false): Shape? = when (state) {
    WorkState.WORKING -> Shape.WORKING
    WorkState.NEEDS_YOU -> Shape.NEEDS_YOU
    WorkState.FAILED -> Shape.FAILED
    // What another thread started says that it is done; one's own is simply quiet.
    WorkState.QUIET -> if (child) Shape.DONE else null
}

@Composable
private fun ThreadRow(n: ThreadNode, depth: Int, open: Boolean, tree: Boolean, now: Instant, onToggle: () -> Unit, onOpen: () -> Unit) {
    val c = colors
    // Its own state while the others are listed under it; closed, it speaks for them.
    val shape = shapeOf(if (open) n.thread.state else n.state, depth > 0)
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onOpen).defaultMinSize(minHeight = if (depth == 0) 48.dp else 44.dp).padding(start = (22 + 22 * minOf(depth, 3)).dp, end = 20.dp), Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
        Box(Modifier.size(20.dp)) { if (shape != null) StateShape(shape) }
        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
            Text(n.thread.title.ifEmpty { "New thread" }, Modifier.weight(1f, fill = false), style = if (depth == 0) Type.row else Type.label, color = if (depth == 0) c.text else c.text2, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (tree && n.children.isNotEmpty()) Box(Modifier.clip(CircleShape).clickable(role = Role.Button, onClick = onToggle).padding(12.dp)) { Glyph(if (open) Icons.CaretDown else Icons.CaretRight, 16.dp, c.muted, if (open) "Hide what it started" else "Show what it started") }
        }
        if (shape != Shape.WORKING && shape != Shape.NEEDS_YOU) Text(ago(n.thread.updatedAt ?: Instant.EPOCH, now), style = Type.small, color = c.muted)
    }
}

@Composable
private fun ComputerPill(computer: Computer, all: List<Computer>, onChoose: (Computer) -> Unit) {
    val c = colors
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.clip(CircleShape).background(c.fill).clickable(role = Role.DropdownList) { open = true }.height(36.dp).padding(horizontal = 14.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            Text(computer.name, Modifier.weight(1f, fill = false), style = Type.label.copy(fontWeight = FontWeight.SemiBold), color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Glyph(Icons.CaretDown, 14.dp, c.text)
        }
        DropdownMenu(open, { open = false }, containerColor = c.card) {
            for (o in all) DropdownMenuItem(text = { Text(o.name, style = Type.label) }, trailingIcon = { if (o === computer) Glyph(Icons.Check, 18.dp) }, onClick = { open = false; onChoose(o) })
        }
    }
}

/** Nothing while it is connected; else what is going on, and a way to try at once. */
@Composable
fun LinkLine(link: Link, computer: Computer) {
    val text = when (link) {
        is Link.Connected, Link.Stopped -> return
        Link.Connecting -> "Connecting to ${computer.name}…"
        is Link.Unreachable -> link.why
        is Link.UpdateNeeded -> link.why
        Link.Unpaired -> "${computer.name} removed this phone. Pair it again from Computers."
    }
    val retry = link is Link.Unreachable || link is Link.UpdateNeeded
    Row(Modifier.padding(horizontal = 20.dp, vertical = 4.dp).fillMaxWidth().background(colors.card, RoundedCornerShape(18.dp)).padding(start = 16.dp, end = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, Modifier.weight(1f).padding(vertical = 12.dp), style = Type.small, color = colors.text2)
        if (retry) Text("Try again", Modifier.clip(CircleShape).clickable(role = Role.Button) { computer.connection.checkNow() }.padding(12.dp), style = Type.small.copy(fontWeight = FontWeight.SemiBold), color = colors.link)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Sheet(onClose: () -> Unit, content: @Composable () -> Unit) {
    ModalBottomSheet(onClose, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = colors.card, contentWindowInsets = { WindowInsets(0) }) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 12.dp).padding(bottom = 16.dp).navigationBarsPadding().imePadding()) { content() }
    }
}

/** What to do, where, and with which agent; the rest is as the computer has it. */
@Composable
private fun NewThread(model: AppModel, computer: Computer, onClose: () -> Unit, onStarted: (String) -> Unit) {
    val c = colors
    val projects = computer.workspace.collectAsState().value?.projects.orEmpty()
    var text by rememberSaveable { mutableStateOf("") }
    var project by rememberSaveable { mutableStateOf<String?>(null) }
    var options by remember { mutableStateOf<StartOptions?>(null) }
    var agent by remember { mutableStateOf<Agent?>(null) }
    var modelId by remember { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(computer) {
        focus.requestFocus()
        runCatching { computer.startOptions() }.onSuccess { o ->
            options = o
            agent = o.agents.firstOrNull { it.id == o.agent }
            modelId = o.model
        }.onFailure { model.message.value = it.message }
    }
    Sheet(onClose) {
        Field(text, { text = it }, "What should be done?", Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp).defaultMinSize(minHeight = 96.dp).focusRequester(focus), lines = 10)
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            val named = projects.filter { !it.general }
            Pick(projects.firstOrNull { it.id == project }?.label ?: "No project", listOf<Pair<String?, String>>(null to "No project") + named.map { it.id to it.label }, Modifier.weight(1f, fill = false)) { project = it }
            val a = agent
            if (a != null) Pick(a.models.firstOrNull { it.id == modelId }?.label ?: a.label, options!!.agents.flatMap { o -> o.models.map { (o to it.id) to if (options!!.agents.size > 1) "${o.label} · ${it.label}" else it.label } }, Modifier.weight(1f, fill = false)) { (o, m) ->
                agent = o
                modelId = m
            }
        }
        val ready = text.isNotBlank() && agent != null && !sending
        agent?.takeIf { it.needsLogin }?.let { Text("Sign in to ${it.label} on ${computer.name} first.", Modifier.padding(8.dp), style = Type.small, color = c.danger) }
        BigButton(if (sending) "Starting…" else "Start", Modifier.fillMaxWidth().padding(top = 16.dp), enabled = ready && agent?.needsLogin == false) {
            sending = true
            model.act {
                try {
                    val (id, unsent) = Start.thread(computer.connection, text.trim(), project, options!!, agent!!, modelId)
                    if (unsent != null) {
                        drafts[id] = unsent
                        model.message.value = "The thread is there, but your message didn't go. Send it again."
                    }
                    onStarted(id)
                } finally {
                    sending = false
                }
            }
        }
    }
}

@Composable
private fun <T> Pick(label: String, choices: List<Pair<T, String>>, modifier: Modifier = Modifier, onPick: (T) -> Unit) {
    val c = colors
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        Row(Modifier.clip(CircleShape).background(c.fill).clickable(role = Role.DropdownList) { open = true }.height(44.dp).padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
            Text(label, Modifier.weight(1f, fill = false), style = Type.label, color = c.text, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Glyph(Icons.CaretDown, 14.dp, c.text2)
        }
        DropdownMenu(open, { open = false }, containerColor = c.active) { for ((v, words) in choices) DropdownMenuItem(text = { Text(words, style = Type.label) }, onClick = { open = false; onPick(v) }) }
    }
}
