package co.getaftermath.app

import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import org.junit.Assert.assertTrue
import org.junit.Test

/** A bot, made and run from the phone: `e2e/android-bots.spec.ts`. */
class BotPhoneTest : OnPhone() {
    private fun gone(text: String) = rule.waitUntil(15_000) { rule.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isEmpty() }
    private fun press(what: SemanticsMatcher) = rule.onAllNodes(what and hasClickAction()).onFirst().performClick()
    private fun press(text: String) = press(hasText(text))
    private fun back() = press(hasContentDescription("Back"))
    private fun send(hint: String, text: String) {
        // Until its work is over the field says something else.
        see(hint)
        write(hint, text)
        button("Send").performClick()
    }

    @Test fun `makes a bot, answers it, changes it`() {
        pair()
        press("Bots")
        see("No bots yet")
        shot("bots-empty")
        button("New bot").performClick()
        see("What will you call me?", 30_000)
        see("New bot")
        shot("bot-meet")
        send("Or type a name", "Otto")
        see("Otto it is. This is how I look")
        button("moon").performClick()
        button("Violet").performClick()
        shot("bot-look")
        rule.onNodeWithTextClick("Looks good")
        see("What should I do for you?")
        see("Release notes")
        shot("bot-job")
        send("Tell Otto what to do", "Look after our users")
        see("What should make me look", 30_000)
        gone("Release notes")
        shot("bot-asks-back")
        send("Tell Otto what to do", "Sort new issues")
        see("Is this right?", 30_000)
        see("Label them, close repeats, and tell what matters.")
        press("Asks first")
        press("Label and close issues")
        see("Code, Issues, People")
        shot("bot-asks-first")
        press(hasContentDescription("Close sheet"))
        gone("Merging is always yours.")
        shot("bot-right")
        rule.onNodeWithTextClick("Try it first")
        see("Crash on an empty cart", 30_000)
        see("Start working", 30_000)
        shot("bot-try")
        rule.onNodeWithTextClick("Start working")
        see("There are 3 open issues already")
        shot("bot-hello")
        rule.onNodeWithTextClick("Only new ones")

        // It asks before it closes one.
        send("Message Otto", "Close it then.")
        see("Close #483?", 30_000)
        see("Dark mode on the receipt")
        shot("bot-asks")
        press("Close it")
        see("That is settled.")

        // An issue comes in: the spec opens it.
        see("#491 Paid twice for one order", 60_000)
        see("Label #491?", 30_000)
        shot("bot-asks-label")
        press("Label it")
        see("This one is real.", 30_000)

        // What it would like to remember, and a bug it found.
        send("Message Otto", "Note that payment bugs come first")
        see("Should I remember this?", 30_000)
        see("Payment bugs come first.")
        see("Fix the bug")
        shot("bot-remember")
        press("Remember")
        gone("Should I remember this?")

        // A key it does not have.
        send("Message Otto", "Check if order 1182 was paid twice")
        see("I need a Stripe key", 30_000)
        see("Only for api.stripe.com.")
        shot("bot-needs-key")
        write("Paste the key", "sk_e2e_only")
        press("Save")
        gone("I need a Stripe key")
        see("The Stripe key is here")
        // It goes on, and asks again: this one stays as it is.
        see("Label #491?", 30_000)
        press("No")
        see("Message Otto")

        // Its own panel, page by page.
        button("Edit Otto").performClick()
        see("1 thing")
        see("GitHub, 1 key")
        shot("bot-edit")
        for ((row, seen) in listOf("People" to "No one else has this project yet", "Starts" to "A new issue comes in", "Asks first" to "Merging is always yours.", "Can use" to "It can use a key but never see it.", "Remembers" to "Payment bugs come first.", "This month" to "runs in")) {
            press(row)
            see(seen)
            shot("bot-edit-" + row.lowercase().replace(' ', '-'))
            back()
        }
        press("Asks first")
        press("Change code")
        see("Just does it")
        back()
        see("Issues, People, Keys")
        press(hasContentDescription("On"))
        see("Off")
        back()
        back()

        // With the bots, and not among the threads.
        see("Off")
        shot("bots")
        press("Threads")
        see("No threads yet")
        assertTrue(rule.onAllNodes(hasText("Otto", substring = true) or hasText("Sort new issues", substring = true)).fetchSemanticsNodes().isEmpty())
        shot("bots-threads")

        // One that is not finished goes too, and only after a second word.
        press("Bots")
        button("New bot").performClick()
        see("What will you call me?", 30_000)
        button("Edit New bot").performClick()
        press("Delete")
        see("Delete this new bot?")
        shot("bot-delete")
        press("Cancel")
        gone("Delete this new bot?")
        press("Delete")
        press("Delete it")
        gone("Needs a name")
        see("Otto")
    }
}

private fun androidx.compose.ui.test.SemanticsNodeInteractionsProvider.onNodeWithTextClick(text: String) =
    onAllNodes(hasText(text) and hasClickAction() and !hasSetTextAction()).onFirst().performScrollTo().performClick()
