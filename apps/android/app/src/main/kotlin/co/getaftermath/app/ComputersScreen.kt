package co.getaftermath.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.lifecycle.awaitInstance
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import co.getaftermath.core.AccountHost
import co.getaftermath.core.Link
import co.getaftermath.core.PairLink
import co.getaftermath.core.PairingSession
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.concurrent.Executors

private fun Context.browse(url: String) = CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(url))

@Composable
private fun Page(title: String, content: @Composable ColumnScope.() -> Unit) = Column(Modifier.fillMaxSize().statusBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(top = 12.dp, bottom = 120.dp), Arrangement.spacedBy(12.dp)) {
    Text(title, Modifier.padding(bottom = 8.dp), style = Type.title, color = colors.text)
    content()
}

@Composable
private fun Card(content: @Composable ColumnScope.() -> Unit) = Column(Modifier.fillMaxWidth().background(colors.card, RoundedCornerShape(22.dp)), content = content)

@Composable
private fun Small(text: String) = Text(text, Modifier.padding(horizontal = 16.dp), style = Type.small, color = colors.text3)

@Composable
fun WelcomeScreen(model: AppModel, onPair: () -> Unit) {
    val c = colors
    val session by model.account.session.collectAsState()
    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(20.dp), Arrangement.spacedBy(12.dp)) {
        Spacer(Modifier.height(72.dp))
        androidx.compose.material3.Icon(painterResource(R.drawable.mark), null, Modifier.size(72.dp), tint = c.text)
        Text("Your agents, in your pocket", Modifier.padding(top = 12.dp), style = Type.title, color = c.text)
        Text("Connect to the computer Aftermath runs on.", Modifier.padding(bottom = 24.dp), style = Type.body, color = c.text2)
        if (session == null) SignIn(model) else AccountHosts(model)
        BigButton("Scan the code on your computer", Modifier.fillMaxWidth(), if (session == null) Kind.PLAIN else Kind.ACTION, onClick = onPair)
        Small("On the computer: Settings › Remote access › Add a device.")
    }
}

@Composable
private fun SignIn(model: AppModel) {
    val context = LocalContext.current
    BigButton("Sign in", Modifier.fillMaxWidth()) { model.act { context.browse(model.account.begin()) } }
}

/** The account's computers this phone has not joined yet. */
@Composable
private fun AccountHosts(model: AppModel) {
    val session by model.account.session.collectAsState()
    val mine by model.hosts.hosts.collectAsState()
    var found by remember { mutableStateOf<List<AccountHost>?>(null) }
    var why by remember { mutableStateOf<String?>(null) }
    var joining by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(session?.sub) {
        try {
            found = model.account.hosts()
            why = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            why = e.message
        }
    }
    val new = found?.filter { f -> mine.none { it.hostId == f.hostId } }
    if (why != null) Small(why!!)
    else if (new == null) Small("Looking for your computers…")
    else if (new.isEmpty() && mine.isEmpty()) Small("No computer is signed in to this account yet. Sign in to Aftermath on your computer, or scan its code.")
    if (!new.isNullOrEmpty()) Card {
        for (h in new) CardRow(h.name, if (joining == h.hostId) "Connecting…" else "On your account", Icons.Laptop, onClick = if (joining != null) null else ({
            joining = h.hostId
            model.act {
                try {
                    model.account.join(h, model.hosts, model.deviceKey, model.deviceName)
                } finally {
                    joining = null
                }
            }
        })) { Text(if (joining == h.hostId) "" else "Connect", style = Type.label.copy(fontWeight = FontWeight.SemiBold), color = colors.link) }
    }
}

@Composable
fun ComputersScreen(model: AppModel, computers: List<Computer>, onPair: () -> Unit) {
    val session by model.account.session.collectAsState()
    var chosen by remember { mutableStateOf<Computer?>(null) }
    Page("Computers") {
        Card {
            for (computer in computers) {
                val link by computer.link.collectAsState()
                CardRow(computer.name, linkWords(link), Icons.Laptop, onClick = { chosen = computer })
            }
        }
        if (session != null) AccountHosts(model)
        BigButton("Add a computer", Modifier.fillMaxWidth().padding(top = 8.dp), Kind.PLAIN, onClick = onPair)
    }
    chosen?.let { computer ->
        Sheet({ chosen = null }) {
            Text(computer.name, Modifier.padding(horizontal = 16.dp, vertical = 8.dp), style = Type.head, color = colors.text)
            CardRow("Show its threads", icon = Icons.ChatCircle, onClick = { model.choose(computer); chosen = null })
            CardRow("Remove", "This phone can't reach it until you add it again", Icons.Trash, danger = true, onClick = { model.remove(computer); chosen = null })
        }
    }
}

private fun linkWords(link: Link): String = when (link) {
    is Link.Connected -> if (link.route == co.getaftermath.core.RELAY_ROUTE) "Connected from away" else "Connected"
    Link.Connecting, Link.Stopped -> "Connecting…"
    is Link.Unreachable -> link.why
    is Link.UpdateNeeded -> link.why
    Link.Unpaired -> "It removed this phone. Remove it here, then add it again."
}

@Composable
fun SettingsScreen(model: AppModel) {
    val context = LocalContext.current
    val session by model.account.session.collectAsState()
    val watching by model.watching.collectAsState()
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { yes ->
        if (yes) model.watch(true) else model.message.value = "Android doesn't let Aftermath send notifications. Turn them on in the phone's settings."
    }
    fun set(on: Boolean) {
        if (on && Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) ask.launch(Manifest.permission.POST_NOTIFICATIONS) else model.watch(on)
    }
    Page("Settings") {
        Card {
            CardRow("Notifications", "When a thread needs you, finishes or fails", onClick = { set(!watching) }) {
                Switch(watching, ::set, Modifier.semantics { contentDescription = "Notifications" }, colors = SwitchDefaults.colors(checkedTrackColor = colors.on, checkedThumbColor = androidx.compose.ui.graphics.Color.White, uncheckedTrackColor = colors.active, uncheckedBorderColor = colors.active, uncheckedThumbColor = androidx.compose.ui.graphics.Color.White))
            }
        }
        Small("Your phone stays connected to your computer while this is on, and Android shows that.")
        Spacer(Modifier.height(12.dp))
        val s = session
        if (s == null) {
            SignIn(model)
            Small("Signed in, your computers connect without a code, and from anywhere.")
        } else Card {
            CardRow(s.email ?: "Signed in", "Aftermath account")
            CardRow("Sign out", danger = true, onClick = { model.signOut() })
        }
        Spacer(Modifier.height(12.dp))
        Small("Aftermath ${BuildConfig.VERSION_NAME}")
    }
}

// Pairing: the camera, the six digits, the owner's Approve.

private sealed interface Step {
    data object Scan : Step
    data object Reaching : Step
    data class Code(val digits: String) : Step
    data object Waiting : Step
    data class Failed(val why: String) : Step
}

@Composable
fun PairScreen(model: AppModel, given: String, onClose: () -> Unit) {
    var step by remember { mutableStateOf<Step>(Step.Scan) }
    var session by remember { mutableStateOf<PairingSession?>(null) }
    val scope = rememberCoroutineScope()
    fun start(text: String): Boolean {
        val link = PairLink.parse(text) ?: return false
        if (step != Step.Scan) return true
        step = Step.Reaching
        val s = PairingSession(link, model.deviceKey, model.deviceName, BuildConfig.VERSION_NAME)
        session = s
        scope.launch {
            step = try {
                Step.Code(s.reachCode())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Step.Failed(e.message ?: "It didn't work.")
            }
        }
        return true
    }
    LaunchedEffect(given) { if (given.isNotEmpty() && !start(given)) step = Step.Failed("That isn't a code from Aftermath.") }
    DisposableEffect(Unit) { onDispose { session?.close() } }

    PairView(step, onClose, onRead = ::start, onAgain = { session?.close(); step = Step.Scan }, onMatch = { same ->
        val s = session
        if (s == null) Unit
        else if (!same) {
            s.reject()
            step = Step.Failed("The codes differ, so nothing was connected. Make sure you scan the code on your own computer.")
        } else {
            step = Step.Waiting
            scope.launch {
                try {
                    model.hosts.save(s.confirm())
                    onClose()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    step = Step.Failed(e.message ?: "It didn't work.")
                }
            }
        }
    })
}

@Composable
private fun PairView(step: Step, onClose: () -> Unit, onRead: (String) -> Boolean, onAgain: () -> Unit, onMatch: (Boolean) -> Unit) {
    val c = colors
    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding().verticalScroll(rememberScrollState()).padding(20.dp), Arrangement.spacedBy(16.dp)) {
        RoundButton(Icons.CaretLeft, "Back", onClick = onClose)
        when (step) {
            Step.Scan -> {
                Text("Scan the code", style = Type.title, color = c.text)
                Text("On the computer, open Settings › Remote access › Add a device.", style = Type.body, color = c.text2)
                Scanner(onRead)
            }
            Step.Reaching -> Text("Connecting…", style = Type.title, color = c.text)
            is Step.Code -> {
                CodeView(step.digits)
                BigButton("The codes match", Modifier.fillMaxWidth()) { onMatch(true) }
                BigButton("They differ", Modifier.fillMaxWidth(), Kind.PLAIN) { onMatch(false) }
            }
            Step.Waiting -> {
                Text("Now approve it on the computer", style = Type.title, color = c.text)
                Row(Modifier.padding(top = 8.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                    StateShape(Shape.WORKING)
                    Text("Waiting for Approve", style = Type.label, color = c.text2)
                }
            }
            is Step.Failed -> {
                Text("Not connected", style = Type.title, color = c.text)
                Text(step.why, style = Type.body, color = c.text2)
                BigButton("Try again", Modifier.fillMaxWidth(), onClick = onAgain)
            }
        }
    }
}

@Composable
fun CodeView(digits: String) {
    val c = colors
    Text("Is this the code on your computer?", style = Type.title, color = c.text)
    Text("${digits.take(3)} ${digits.drop(3)}", Modifier.fillMaxWidth().background(c.card, RoundedCornerShape(28.dp)).padding(vertical = 36.dp).semantics { contentDescription = digits.toList().joinToString(" ") }, style = Type.title.copy(fontSize = 48.sp, lineHeight = 56.sp, fontFamily = FontFamily.Monospace), color = c.text, textAlign = TextAlign.Center)
}

@Composable
private fun Scanner(onRead: (String) -> Boolean) {
    val context = LocalContext.current
    val c = colors
    var allowed by remember { mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) }
    var refused by rememberSaveable { mutableStateOf(false) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
        allowed = it
        refused = !it
    }
    LaunchedEffect(Unit) { if (!allowed && !refused) ask.launch(Manifest.permission.CAMERA) }
    if (allowed) Camera(Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(28.dp)).background(c.card), onRead)
    else if (refused) {
        Text("Aftermath can't use the camera. Allow it in the phone's settings, or paste the link under the code.", style = Type.label, color = c.text2)
    }
    var text by rememberSaveable { mutableStateOf("") }
    var wrong by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth().background(c.card, RoundedCornerShape(22.dp)).padding(16.dp)) {
        Field(text, {
            text = it
            wrong = it.isNotBlank() && !onRead(it.trim())
        }, "Or paste its link", Modifier.fillMaxWidth())
    }
    if (wrong) Small("That isn't a link from Aftermath.")
}

@Composable
private fun Camera(modifier: Modifier, onRead: (String) -> Boolean) {
    val context = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val view = remember { PreviewView(context) }
    AndroidView({ view }, modifier)
    val worker = remember { Executors.newSingleThreadExecutor() }
    var provider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
    LaunchedEffect(owner) {
        try {
            val p = ProcessCameraProvider.awaitInstance(context)
            provider = p
            val preview = Preview.Builder().build().apply { surfaceProvider = view.surfaceProvider }
            val frames = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
            val reader = QrReader()
            frames.setAnalyzer(worker) { frame ->
                val text = frame.use {
                    val plane = it.planes[0]
                    val bytes = ByteArray(plane.buffer.remaining()).also(plane.buffer::get)
                    reader.read(bytes, plane.rowStride, it.width, it.height)
                }
                if (text != null) ContextCompat.getMainExecutor(context).execute { onRead(text) }
            }
            p.unbindAll()
            p.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, preview, frames)
        } catch (e: IllegalArgumentException) {
            // No camera at the back: the link can be pasted.
        }
    }
    DisposableEffect(Unit) {
        onDispose {
            provider?.unbindAll()
            worker.shutdown()
        }
    }
}

/** A QR code's text in a frame's brightness plane; null when there is none. */
class QrReader {
    private val reader = MultiFormatReader().apply { setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE), DecodeHintType.TRY_HARDER to true)) }

    fun read(luminance: ByteArray, stride: Int, width: Int, height: Int): String? {
        // The last row may be shorter than the stride.
        val full = if (luminance.size >= stride * height) luminance else luminance.copyOf(stride * height)
        return try {
            reader.decodeWithState(BinaryBitmap(HybridBinarizer(PlanarYUVLuminanceSource(full, stride, height, 0, 0, width, height, false)))).text
        } catch (_: NotFoundException) {
            null
        } finally {
            reader.reset()
        }
    }
}
