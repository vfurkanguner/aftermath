package co.getaftermath.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // Turned round, it is the same intent: taken once.
        if (savedInstanceState == null) take(intent)
        setContent { AftermathTheme { Screens(model) } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        take(intent)
    }

    override fun onStart() {
        super.onStart()
        model.shown(true)
        WatchService.sync(this)
    }

    override fun onStop() {
        super.onStop()
        model.reading = null
        model.shown(false)
    }

    private fun take(intent: Intent) {
        val uri = intent.data ?: return
        when (uri.scheme) {
            "aftermath" -> model.handle(uri.toString())
            // Another app may send this too: it only opens a thread this phone already has.
            "aftermath-thread" -> model.opened.value = AppModel.Target.Thread(uri.authority ?: return, uri.lastPathSegment ?: return)
        }
    }
}

enum class Tab(val words: String, val icon: () -> ImageVector, val chosen: () -> ImageVector) {
    THREADS("Threads", { Icons.ChatCircle }, { Icons.ChatCircleFill }),
    COMPUTERS("Computers", { Icons.Laptop }, { Icons.LaptopFill }),
    SETTINGS("Settings", { Icons.GearSix }, { Icons.GearSixFill }),
}

@Composable
fun Screens(model: AppModel) {
    val computers by model.computers.collectAsState()
    val current by model.current.collectAsState(null)
    val opened by model.opened.collectAsState()
    val message by model.message.collectAsState()
    var tab by rememberSaveable { mutableStateOf(Tab.THREADS) }
    var thread by rememberSaveable { mutableStateOf<String?>(null) }
    // Which of the two lists: kept while a conversation is open.
    var bots by rememberSaveable { mutableStateOf(false) }
    var newBot by rememberSaveable { mutableStateOf(false) }
    var pairing by rememberSaveable { mutableStateOf<String?>(null) }

    LaunchedEffect(opened, computers) {
        when (val t = opened) {
            is AppModel.Target.Pair -> {
                pairing = t.link
                model.opened.value = null
            }
            is AppModel.Target.Thread -> computers.firstOrNull { it.id == t.computerId }?.let {
                model.choose(it)
                tab = Tab.THREADS
                pairing = null
                thread = t.threadId
                model.opened.value = null
            }
            null -> Unit
        }
    }

    Box(Modifier.fillMaxSize().background(colors.bg)) {
        val computer = current
        val open = thread
        when {
            pairing != null -> {
                BackHandler { pairing = null }
                PairScreen(model, pairing!!, onClose = { pairing = null })
            }
            computers.isEmpty() -> WelcomeScreen(model, onPair = { pairing = "" })
            open != null && computer != null -> {
                BackHandler { thread = null }
                ThreadScreen(model, computer, open, onBack = { thread = null }, onOpen = { thread = it })
            }
            newBot && computer != null -> NewBot(model, computer, onClose = { newBot = false }) {
                newBot = false
                thread = it
            }
            else -> {
                if (tab != Tab.THREADS) BackHandler { tab = Tab.THREADS }
                when (tab) {
                    Tab.THREADS -> if (computer != null) ThreadsScreen(model, computer, computers, bots, { bots = it }, onOpen = { thread = it }, onNewBot = { newBot = true })
                    Tab.COMPUTERS -> ComputersScreen(model, computers, onPair = { pairing = "" })
                    Tab.SETTINGS -> SettingsScreen(model)
                }
                val waiting = computer?.workspace?.collectAsState()?.value?.waiting ?: 0
                TabBar(tab, waiting, Modifier.align(Alignment.BottomCenter)) { tab = it }
            }
        }
    }

    message?.let { text ->
        AlertDialog(onDismissRequest = { model.message.value = null }, confirmButton = { TextButton({ model.message.value = null }) { Text("OK") } }, text = { Text(text, style = Type.label) }, containerColor = colors.card)
    }
}

@Composable
private fun TabBar(tab: Tab, waiting: Int, modifier: Modifier, onTab: (Tab) -> Unit) {
    val c = colors
    Row(modifier.navigationBarsPadding().padding(bottom = 12.dp).background(c.fill, CircleShape).padding(6.dp), Arrangement.spacedBy(2.dp)) {
        for (t in Tab.entries) {
            val on = t == tab
            Box(Modifier.size(82.dp, 52.dp).clip(CircleShape).background(if (on) c.active else Color.Transparent).clickable(role = Role.Tab) { onTab(t) }.semantics { selected = on; contentDescription = if (t == Tab.THREADS && waiting > 0) "${t.words}, $waiting need you" else t.words }, Alignment.Center) {
                Glyph(if (on) t.chosen() else t.icon(), 24.dp, if (on) c.text else c.text2)
                if (t == Tab.THREADS && waiting > 0) Box(Modifier.offset(16.dp, (-10).dp).size(20.dp).background(c.action, CircleShape), Alignment.Center) { Text(if (waiting > 9) "9+" else "$waiting", style = Type.small.copy(fontSize = 12.sp, lineHeight = 14.sp), color = Color.White) }
            }
        }
    }
}
