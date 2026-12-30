package co.getaftermath.app

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import androidx.core.content.ContextCompat
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import co.getaftermath.core.JcaDeviceKey
import co.getaftermath.core.MemoryStore
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Instant

class TestApp : App() {
    override fun makeModel(): AppModel {
        val key = JcaDeviceKey(JcaDeviceKey.generate())
        return AppModel(this, MemoryStore()) { key }
    }
}

/** The whole app, drawn on the build machine, against a real computer; an e2e spec gives its link. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(application = TestApp::class, sdk = [35], qualifiers = "w393dp-h852dp-night-xhdpi")
abstract class OnPhone {
    @get:Rule val rule = createAndroidComposeRule<MainActivity>()
    protected val link: String? = System.getenv("AFTERMATH_TEST_LINK")
    protected val shots = System.getenv("AFTERMATH_TEST_SHOTS")?.let(::File)

    protected fun shot(name: String) {
        rule.waitForIdle()
        rule.runOnUiThread {
            val view = rule.activity.window.decorView
            val picture = Bitmap.createBitmap(view.width, view.height, Bitmap.Config.ARGB_8888)
            view.draw(Canvas(picture))
            shots?.apply { mkdirs() }?.resolve("$name.png")?.outputStream()?.use { picture.compress(Bitmap.CompressFormat.PNG, 100, it) }
        }
    }

    protected fun see(text: String, ms: Long = 15_000) = try {
        rule.waitUntil(ms) { rule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty() }
    } catch (e: Throwable) {
        shot("failed")
        throw AssertionError("never saw \"$text\"", e)
    }

    protected fun touch(text: String) = rule.onNodeWithText(text).performClick()
    protected fun write(hint: String, text: String) = rule.onNode(hasSetTextAction() and hasText(hint)).performTextInput(text)
    protected fun button(words: String) = rule.onNode(hasContentDescription(words))

    /** Up to its list; the computer's owner approves it in the spec. */
    protected fun pair() {
        assumeTrue("no computer given", link != null)
        rule.runOnUiThread { rule.activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)).setClass(rule.activity, MainActivity::class.java)) }
        rule.runOnUiThread { rule.activity.model.handle(link!!) }
        see("Is this the code on your computer?")
        shot("code")
        touch("The codes match")
        see("Now approve it on the computer")
        // The computer's owner approves (the spec). Then the list.
        see("Threads", 30_000)
        rule.waitUntil(15_000) { rule.onAllNodesWithContentDescription("New thread").fetchSemanticsNodes().isNotEmpty() && rule.onAllNodesWithText("Connecting", substring = true).fetchSemanticsNodes().isEmpty() }
    }
}

/** `e2e/android-app.spec.ts`. */
class PhoneTest : OnPhone() {
    @Test fun `the first screen offers both ways in`() {
        see("Your agents, in your pocket")
        shot("welcome")
        touch("Scan the code on your computer")
        see("Scan the code")
        write("Or paste its link", "https://example.com")
        see("That isn't a link from Aftermath.")
    }

    @Test fun `pairs, starts a thread, allows, answers`() {
        pair()
        shot("threads-empty")

        button("New thread").performClick()
        see("What should be done?")
        rule.onNodeWithText("Start").assertIsNotEnabled()
        write("What should be done?", "phone-question please")
        see("No project")
        rule.waitUntil(10_000) { runCatching { rule.onNodeWithText("Start").performScrollTo().performClick() }.isSuccess && rule.onAllNodesWithText("Start").fetchSemanticsNodes().isEmpty() }
        see("Where should a card dropped on the gap go?")
        shot("question")
        touch("Nearest lane")
        shot("question-picked")
        touch("Next")
        see("Which tests should run after the fix?")
        touch("Board unit tests")
        write("Something else", "and lint")
        touch("Send")
        see("Thanks, starting now.")
        shot("answered")

        write("Message", "echo **bold** and `code`\n\n- one\n- two")
        button("Send").performClick()
        see("You said: ")
        shot("answer")
        button("Back").performClick()
        see("phone-question please")
        shot("threads")

        // The computer's own thread waits for a command: the spec started it.
        see("Asks first")
        rule.waitUntil(15_000) { rule.onAllNodesWithContentDescription("Needs you").fetchSemanticsNodes().isNotEmpty() }
        shot("threads-waiting")
        touch("Asks first")
        see("Allow this")
        shot("permission")
        touch("Allow")
        rule.waitUntil(15_000) { rule.onAllNodesWithText("Worked", substring = true).fetchSemanticsNodes().isNotEmpty() }
        touch(rule.onAllNodesWithText("Worked", substring = true).fetchSemanticsNodes().last().config[androidx.compose.ui.semantics.SemanticsProperties.Text].first().text)
        shot("done-open")
        button("Back").performClick()

        // The other one is answered on its notification, with no screen of it open.
        see("Asks by notification")
        shadowOf(rule.activity.application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        // The manifest's receiver: Robolectric registers only those with a filter.
        ContextCompat.registerReceiver(rule.activity.application, AnswerReceiver(), IntentFilter("test"), ContextCompat.RECEIVER_NOT_EXPORTED)
        val service = Robolectric.buildService(WatchService::class.java).create().startCommand(0, 1)
        val told = shadowOf(rule.activity.getSystemService(NotificationManager::class.java))
        fun waiting() = told.allNotifications.firstOrNull { it.extras.getString(Notification.EXTRA_TITLE) == "Asks by notification" && it.actions?.size == 2 }
        // Without a look at the screen nothing runs the main thread: `waitForIdle` does.
        rule.waitUntil(15_000) { rule.waitForIdle(); waiting() != null }
        assertEquals(listOf("Allow", "Don't allow"), waiting()!!.actions.map { it.title.toString() })
        assertEquals(listOf(true, false), waiting()!!.actions.map { it.isAuthenticationRequired })
        waiting()!!.actions[0].actionIntent.send()
        rule.waitUntil(15_000) { rule.waitForIdle(); told.allNotifications.any { it.extras.getString(Notification.EXTRA_TITLE) == "Asks by notification" && it.extras.getString(Notification.EXTRA_TEXT) == "Finished." } }
        service.destroy()

        rule.onNodeWithContentDescription("Computers").performClick()
        see("Add a computer")
        shot("computers")
        rule.onNodeWithContentDescription("Settings").performClick()
        see("Notifications")
        shot("settings")
    }
}

class PiecesTest {
    @Test fun `times are short`() {
        val now = Instant.parse("2026-01-08T10:00:00Z")
        assertEquals(listOf("now", "4m", "17h", "3d", "5w", ""), listOf(30L, 240, 61_200, 259_200, 3_100_000).map { ago(now.minusSeconds(it), now) } + ago(Instant.EPOCH, now))
    }

    @Test fun `a QR in a camera frame is read, with padded rows`() {
        val text = "aftermath://pair?v=2&h=abc&k=11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo&n=Studio&a=192.168.1.20%3A52345&t=MzMzMzMzMzMzMzMzMzMzMw"
        val qr = QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 400, 400)
        val (w, h, stride) = Triple(640, 480, 704)
        // As a camera gives it: the last row without its padding.
        val frame = ByteArray(stride * (h - 1) + w) { i ->
            val (x, y) = i % stride - 120 to i / stride - 40
            if (x in 0..<400 && y in 0..<400 && qr[x, y]) 20 else 200.toByte()
        }
        assertEquals(text, QrReader().read(frame, stride, w, h))
        assertNull(QrReader().read(ByteArray(stride * h) { 90 }, stride, w, h))
    }
}
