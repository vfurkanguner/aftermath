import XCTest

/// iPhone M6 (spec §10): the flows on the iOS simulator, against a real host. Each test is one
/// `xcodebuild test-without-building -only-testing:AftermathUITests/PhoneFlows/<test>` run that
/// `e2e/ios/iphone-sim.spec.ts` starts, in this order, on one simulator: the pairing made by
/// `testPair` (Keychain, defaults) is what the later flows open on. The phone and Playwright take
/// turns through the `Rig`; every fixed value (thread ids, titles, the test push token) comes from
/// the test environment.
///
/// How this can fail (written before the code): the pair link opens nothing, or no code; the code
/// differs from the host's; Approve never reaches the phone; the paired host's threads never list;
/// a turn's text arrives only at its end (no streaming) or never; Send doesn't reach the host; an
/// approval card never shows or its Approve doesn't resolve; the Notification Service Extension
/// leaves the placeholder ("New activity") or shows nothing.
@MainActor
final class PhoneFlows: XCTestCase {
    private var app: XCUIApplication!
    private var rig: Rig!
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    /// Generous: the simulator, the host and the scripted agent all run on one busy Mac.
    private let uiWait: TimeInterval = 30
    private let turnWait: TimeInterval = 90

    override func setUp() async throws {
        continueAfterFailure = false
        rig = try Rig.fromEnvironment()
        app = XCUIApplication()
        // A software device key (no Secure Enclave on the simulator) and the stand-in APNs token
        // (an unsigned simulator build gets none from Apple). Both are Debug-only switches. These
        // flows start from the host list, past the first-launch onboarding.
        app.launchArguments = ["-AftermathSoftKeys", "YES", "-AftermathTestPushToken", try Rig.env("AFTERMATH_E2E_PUSH_TOKEN"), "-AftermathOnboardingDone", "YES"]
    }

    // MARK: 1. pair

    /// The host's pair link opened by `simctl openurl` → the code on both → the host approves →
    /// the phone lists the host's threads.
    func testPair() async throws {
        app.launch()
        XCTAssertTrue(element("add-mac").waitForExistence(timeout: uiWait), "a fresh install opens on Hosts with Add a Mac")
        try await rig.say("ready")

        // Playwright opens the link (`simctl openurl`, after a screenshot); iOS may ask before opening
        // our scheme. The prompt is looked for as long as the code is waited for, so a slow screenshot
        // or `openurl` on a busy Mac never leaves it unanswered over the code. (No go-ahead from the
        // host: `openurl` may itself wait until the prompt is answered.)
        let code = element("pair-code")
        XCTAssertTrue(waitAcceptingOpenPrompt(for: code, timeout: turnWait), "the pair link shows a comparison code")
        let digits = String(code.label.filter(\.isNumber))
        XCTAssertEqual(digits.count, 6, "the code is six digits: \(code.label)")
        attach("pair-code")
        try await rig.say("code", digits)

        // The host showed the same code; the phone says so, then waits for the owner's Approve.
        _ = try await rig.hear("code-checked")
        element("codes-match").tap()
        XCTAssertTrue(element("approve-on-host").waitForExistence(timeout: uiWait), "after Codes match the phone waits for the host")
        try await rig.say("waiting-approval")

        XCTAssertTrue(element("paired").waitForExistence(timeout: turnWait), "the host's Approve reaches the phone")
        // Spec §5.3 step 4: paired, it asks for notifications (the push flow needs them).
        allowNotifications()
        attach("paired")
        element("pair-close").tap()

        let threadId = try Rig.env("AFTERMATH_E2E_THREAD_ID")
        XCTAssertTrue(element("thread-\(threadId)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
        attach("threads")
        try await rig.say("threads")
    }

    // MARK: 2. watch

    /// A scripted turn started on the host streams to the phone; the phone shows its final text.
    func testWatch() async throws {
        app.launch()
        try openThread(try Rig.env("AFTERMATH_E2E_THREAD_ID"))
        try await rig.say("watching")

        let first = text(containing: try Rig.env("AFTERMATH_E2E_FIRST_TEXT"))
        let last = text(containing: try Rig.env("AFTERMATH_E2E_FINAL_TEXT"))
        XCTAssertTrue(first.waitForExistence(timeout: turnWait), "the turn's first words reach the phone")
        // Streamed: the start was on screen before the end had arrived.
        let streamed = !last.exists
        XCTAssertTrue(last.waitForExistence(timeout: turnWait), "the turn's final text reaches the phone")
        attach("final")
        try await rig.say("final", streamed ? "streamed" : "all-at-once")
    }

    // MARK: 3. steer

    /// Send from the phone reaches the host's thread; an approval card's Approve resolves it.
    func testSteer() async throws {
        app.launch()
        try openThread(try Rig.env("AFTERMATH_E2E_THREAD_ID"))

        try send(try Rig.env("AFTERMATH_E2E_SEND_TEXT"))
        // The reply to this message, not the opener's: it begins like every echo reply and carries
        // words only this message has (the user bubble doesn't begin with the reply's prefix).
        let reply = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label CONTAINS %@",
            try Rig.env("AFTERMATH_E2E_REPLY_PREFIX"), try Rig.env("AFTERMATH_E2E_REPLY_MARK")
        )).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: turnWait), "the host's reply to the phone's message shows")
        try await rig.say("sent")
        _ = try await rig.hear("sent-checked")

        try send(try Rig.env("AFTERMATH_E2E_TOOLS_TEXT"))
        let approve = element("approval-approve")
        XCTAssertTrue(approve.waitForExistence(timeout: turnWait), "the turn's approval shows as a card with Approve")
        attach("approval")
        try await rig.say("approval-shown")
        approve.tap()
        XCTAssertTrue(waitGone(approve, timeout: uiWait), "an answered card no longer offers Approve")
        attach("approved")
        try await rig.say("approved")
    }

    // MARK: 4. push

    /// A captured APNs request delivered by `simctl push`: the Notification Service Extension opens
    /// it and the banner shows the real title and text, not the placeholder Apple saw.
    func testPush() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        app.launch()
        // Connected (the list loaded) and so registered with the stand-in token.
        XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
        try await rig.say("launched")
        _ = try await rig.hear("registered")
        // Away from the app: the push shows as a banner, and the phone watches no thread.
        XCUIDevice.shared.press(.home)
        try await rig.say("home")

        _ = try await rig.hear("pushed")
        let title = try Rig.env("AFTERMATH_E2E_PUSH_TITLE")
        let body = try Rig.env("AFTERMATH_E2E_PUSH_BODY")
        let shown = try notification(containing: title)
        XCTAssertTrue(shown.label.contains(body), "the banner carries the decrypted body: \(shown.label)")
        XCTAssertFalse(shown.label.contains("New activity"), "the extension replaced the placeholder: \(shown.label)")
        attach("banner", app: springboard)
        try await rig.say("shown", shown.label)
    }

    // MARK: 5. new chat

    /// iPhone spec §12: the compose button opens the new-chat sheet with the message field focused
    /// (keyboard up) and the Mac's options read; Send creates the thread and opens it; the host's
    /// reply streams in.
    func testNewChat() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        app.launch()
        XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
        let compose = element("new-chat-button")
        XCTAssertTrue(compose.waitForExistence(timeout: uiWait), "a 1.2 host offers New chat")
        compose.tap()

        let input = element("new-chat-input")
        XCTAssertTrue(input.waitForExistence(timeout: uiWait), "the new-chat sheet opens on the message (one project: no question)")
        let focused = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hasKeyboardFocus == true"), object: input)
        XCTAssertEqual(XCTWaiter().wait(for: [focused], timeout: uiWait), .completed, "the message field has the keyboard at once")
        XCTAssertTrue(element("choice-model").waitForExistence(timeout: uiWait), "the Mac's options are read (model chip)")
        XCTAssertTrue(element("choice-worktree").exists, "the Worktree toggle shows")
        attach("new-chat-sheet")
        // Typed straight away: the field already has focus.
        input.typeText(try Rig.env("AFTERMATH_E2E_NEW_CHAT_TEXT"))
        let send = element("new-chat-send")
        XCTAssertTrue(send.isEnabled, "Send is enabled with a message and a project")
        send.tap()

        XCTAssertTrue(element("thread-screen").waitForExistence(timeout: uiWait), "the new thread opens")
        let reply = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label CONTAINS %@",
            try Rig.env("AFTERMATH_E2E_REPLY_PREFIX"), try Rig.env("AFTERMATH_E2E_REPLY_MARK")
        )).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: turnWait), "the new thread's stream shows the host's reply")
        attach("new-chat-thread")
        try await rig.say("sent")
    }

    // MARK: 5a. new chat without a project

    /// The project chip offers "No project": picked, the chip says so and Worktree goes; Send opens
    /// the thread and its reply streams in.
    func testNewChatNoProject() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        app.launch()
        XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
        element("new-chat-button").tap()
        let input = element("new-chat-input")
        XCTAssertTrue(input.waitForExistence(timeout: uiWait), "the new-chat sheet opens")
        XCTAssertTrue(element("choice-worktree").waitForExistence(timeout: uiWait), "a project offers Worktree")

        element("new-chat-project").tap()
        let none = element("new-chat-no-project")
        XCTAssertTrue(none.waitForExistence(timeout: uiWait), "the project list offers No project")
        attach("new-chat-no-project-list")
        none.tap()
        XCTAssertTrue(waitGone(element("choice-worktree"), timeout: uiWait), "no project: no Worktree")
        XCTAssertEqual(element("new-chat-project").label, "Project, No project")
        attach("new-chat-no-project")

        try typeSettled(try Rig.env("AFTERMATH_E2E_NEW_CHAT_TEXT"), into: input)
        element("new-chat-send").tap()
        XCTAssertTrue(element("thread-screen").waitForExistence(timeout: uiWait), "the new thread opens")
        let reply = app.descendants(matching: .any).matching(NSPredicate(
            format: "label BEGINSWITH %@ AND label CONTAINS %@",
            try Rig.env("AFTERMATH_E2E_REPLY_PREFIX"), try Rig.env("AFTERMATH_E2E_REPLY_MARK")
        )).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: turnWait), "the new thread's stream shows the host's reply")
        attach("new-chat-no-project-thread")
        try await rig.say("sent")
    }

    // MARK: 5b. attach a file

    /// Any file from the phone: Attach files adds a PDF as a chip (its kind's icon, name and size);
    /// Send uploads it (the host judges it `pdf`) with the first message, and the thread shows it as
    /// a file row. The system document picker runs out of process, so the rig's PDF stands in for
    /// the pick (`-AftermathTestPickFile`, Debug only); everything after the pick is the real path.
    func testAttachFile() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        let pdf = try Rig.env("AFTERMATH_E2E_PDF_PATH")
        let name = (pdf as NSString).lastPathComponent
        app.launchArguments += ["-AftermathTestPickFile", pdf]
        app.launch()
        XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
        element("new-chat-button").tap()

        let input = element("new-chat-input")
        XCTAssertTrue(input.waitForExistence(timeout: uiWait), "the new-chat sheet opens")
        XCTAssertTrue(element("choice-model").waitForExistence(timeout: uiWait), "the Mac's options are read")
        element("composer-attach").tap()
        // A system menu keeps its items' words, not their identifiers.
        let files = app.buttons["Files"].firstMatch
        XCTAssertTrue(files.waitForExistence(timeout: uiWait), "the attach menu offers files")
        files.tap()
        // Chips are named by the draft attachment's id (two picked README.md stay apart): found by label.
        let chip = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'new-chat-file-' AND label CONTAINS %@", name)).firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: uiWait), "the picked PDF shows as a file chip")
        XCTAssertTrue(chip.label.contains(name), "the chip names the file: \(chip.label)")
        XCTAssertTrue(chip.label.contains(try Rig.env("AFTERMATH_E2E_PDF_SIZE")), "the chip shows its size: \(chip.label)")
        attach("attach-file-chip")

        try typeSettled(try Rig.env("AFTERMATH_E2E_ATTACH_TEXT"), into: input)
        element("new-chat-send").tap()

        XCTAssertTrue(element("thread-screen").waitForExistence(timeout: uiWait), "the new thread opens")
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'attachment-' AND label CONTAINS %@", name)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: turnWait), "the sent message shows the PDF as a file row")
        attach("attach-file-thread")
        try await rig.say("sent")
    }

    // MARK: 6. notification switches

    /// Spec §6.5/§7.3: Settings → the host's Notifications group. The switches read `GetPushPrefs`
    /// and a flip saves `SetPushPrefs`; a host without an APNs key says so instead of the switches.
    func testNotificationSwitches() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        let hostId = try Rig.env("AFTERMATH_E2E_HOST_ID")
        app.launch()
        XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")

        // The key is set and notifications were allowed at pairing: the three switches, all on.
        openSettings()
        let approvals = element("settings-push-approvals-\(hostId)")
        let turns = element("settings-push-turns-\(hostId)")
        let cards = element("settings-push-cards-\(hostId)")
        XCTAssertTrue(turns.waitForExistence(timeout: uiWait), "the Notifications group shows the switches")
        XCTAssertTrue(approvals.exists && cards.exists, "Approvals and Cards show beside Turns")
        // Calm redesign 1: the Calm switch style draws its own track and knob, but VoiceOver and this
        // test still see the system switch (its 0/1 value), not a button.
        for id in ["approvals", "turns", "cards"] {
            XCTAssertTrue(app.switches["settings-push-\(id)-\(hostId)"].exists, "\(id) is a switch to accessibility")
        }
        XCTAssertTrue(waitValue(turns, "1"), "Turns starts on (the host's default)")
        XCTAssertEqual(approvals.value as? String, "1")
        XCTAssertEqual(cards.value as? String, "1")
        XCTAssertFalse(element("settings-push-denied-\(hostId)").exists, "notifications are allowed on this iPhone")
        attach("push-switches")
        try await rig.say("switches")

        // Turns off: saved on the host.
        flip(turns)
        XCTAssertTrue(waitValue(turns, "0"), "Turns flips off")
        try await rig.say("turns-off")
        _ = try await rig.hear("key-cleared")

        // The host's key is gone: reopened, Settings says so instead of the switches.
        reopenSettings()
        let noKey = element("settings-push-nokey-\(hostId)")
        XCTAssertTrue(noKey.waitForExistence(timeout: uiWait), "a host without an APNs key says so")
        XCTAssertFalse(turns.exists, "no switches without a key")
        attach("push-nokey")
        try await rig.say("nokey", noKey.label)
        _ = try await rig.hear("key-set")

        // Key back: the switches again, Turns still off as saved; turned back on.
        reopenSettings()
        XCTAssertTrue(turns.waitForExistence(timeout: uiWait), "the switches are back with the key")
        XCTAssertTrue(waitValue(turns, "0"), "Turns reads off, as saved on the host")
        flip(turns)
        XCTAssertTrue(waitValue(turns, "1"), "Turns flips back on")
        attach("push-restored")
        try await rig.say("turns-on")
    }

    // MARK: 7. UI snapshots

    /// The UI uplift's screenshots: each main screen (threads, a thread, the board, new chat,
    /// settings, hosts) in light and in dark, attached to the result bundle; the spec takes a
    /// `simctl io` screenshot of each too (`<screen>-<appearance>`), so the report links them.
    func testSnapshots() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        let threadId = try Rig.env("AFTERMATH_E2E_THREAD_ID")
        // Forced by the Debug-only argument: the simulator's own switch was seen not to reach the app.
        let base = app.launchArguments
        for name in ["light", "dark"] {
            app.terminate()
            app.launchArguments = base + ["-AftermathTestAppearance", name]
            app.launch()
            XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
            // Past the splash (≤ 1.2 s) and its cross-fade.
            try await Task.sleep(for: .seconds(2))
            try await shot("threads-\(name)")

            try openThread(threadId)
            try await Task.sleep(for: .seconds(1))
            try await shot("thread-\(name)")
            goBack()

            // Calm redesign 2: Board, Macs and Settings are tabs; the old identifiers name the tabs.
            let board = element("board-button")
            XCTAssertTrue(board.waitForExistence(timeout: uiWait), "the Board tab shows")
            board.tap()
            // Calm v2: a board with no cards shows its empty state instead of the lanes.
            let lanesOrEmpty = app.descendants(matching: .any).matching(NSPredicate(format: "identifier IN %@", ["board-column-backlog", "board-empty"])).firstMatch
            XCTAssertTrue(lanesOrEmpty.waitForExistence(timeout: uiWait), "the board's lanes (or its empty state) show")
            try await shot("board-\(name)")

            // Calm redesign 6: the board's "Card" pill opens the new-card sheet (its title focused).
            let newCard = element("new-card-button")
            XCTAssertTrue(newCard.waitForExistence(timeout: uiWait), "the board offers a new card")
            newCard.tap()
            XCTAssertTrue(element("new-card-title").waitForExistence(timeout: uiWait), "the new-card sheet opens")
            XCTAssertTrue(element("choice-model").waitForExistence(timeout: uiWait), "the new-card sheet reads the Mac's options")
            try await Task.sleep(for: .seconds(1))
            try await shot("new-card-\(name)")
            element("new-card-cancel").tap()
            XCTAssertTrue(waitGone(element("new-card-title"), timeout: uiWait), "Cancel closes the new-card sheet")
            showChats()

            let compose = element("new-chat-button")
            XCTAssertTrue(compose.waitForExistence(timeout: uiWait), "a 1.2 host offers New chat")
            compose.tap()
            XCTAssertTrue(element("choice-model").waitForExistence(timeout: uiWait), "the new-chat sheet reads the Mac's options")
            try await shot("new-chat-\(name)")
            // Calm redesign 6: the project chip goes back to the project list.
            element("new-chat-project").tap()
            let project = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'new-chat-project-'")).firstMatch
            XCTAssertTrue(project.waitForExistence(timeout: uiWait), "the project chip lists the projects")
            try await Task.sleep(for: .seconds(1))
            try await shot("new-chat-project-\(name)")
            // Calm v2: the project list's Back returns to the message, whose Cancel closes the sheet.
            element("new-chat-project-back").tap()
            element("new-chat-cancel").tap()

            openSettings()
            XCTAssertTrue(element("settings-app-version").waitForExistence(timeout: uiWait), "Settings opens")
            try await shot("settings-\(name)")

            let hosts = element("hosts-button")
            XCTAssertTrue(hosts.waitForExistence(timeout: uiWait), "the Macs tab shows")
            hosts.tap()
            XCTAssertTrue(element("add-mac").waitForExistence(timeout: uiWait), "the hosts list shows")
            // Calm v2: one row per Mac with its state (read by label: the row's button may merge it
            // into its own). The Encrypted pill is gone from the design.
            XCTAssertTrue(text(containing: "Connected").waitForExistence(timeout: uiWait), "the Mac row says Connected")
            try await shot("hosts-\(name)")
        }
        app.launchArguments = base
        try await rig.say("done")
    }

    /// The Calm redesign's onboarding, pairing and Settings screens (card 7) in light and in dark, for
    /// the review beside their design PNGs. Each screen is a fresh launch with the Debug-only
    /// `-AftermathTestAppearance <scheme>` (the simulator's own appearance switch was seen not to
    /// reach the screen): each setup step (`-AftermathTestOnboardingStep`), each Add a Mac step
    /// (`-AftermathTestPairPhase`, a stand-in flow that pairs nothing), and the Unpair confirmation,
    /// cancelled.
    func testCalmSetupSnapshots() async throws {
        let hostId = try Rig.env("AFTERMATH_E2E_HOST_ID")
        let base = app.launchArguments
        let screens: [(name: String, args: [String], ready: String)] = [
            // The splash, held once the mark is drawn (it is hidden from accessibility: the tab
            // bar under it says the app is up).
            ("splash", ["-AftermathTestHoldSplash", "YES"], "tab-chats"),
            ("setup-welcome", ["-AftermathTestOnboardingStep", "welcome"], "onboarding-start"),
            ("setup-sign-in", ["-AftermathTestOnboardingStep", "signIn"], "signin-qr"),
            ("setup-no-answer", ["-AftermathTestOnboardingStep", "noAnswer"], "no-answer-retry"),
            ("setup-notifications", ["-AftermathTestOnboardingStep", "notifications"], "notifications-allow"),
            ("pair-scan", ["-AftermathTestPairPhase", "scan"], "pair-enter-code"),
            ("pair-code", ["-AftermathTestPairPhase", "code"], "codes-match"),
            ("pair-wait", ["-AftermathTestPairPhase", "wait"], "approve-on-host"),
            ("pair-done", ["-AftermathTestPairPhase", "done"], "paired"),
        ]
        for scheme in ["light", "dark"] {
            let forced = ["-AftermathTestAppearance", scheme]
            for (screen, args, ready) in screens {
                app.terminate()
                app.launchArguments = base + forced + args
                app.launch()
                XCTAssertTrue(element(ready).waitForExistence(timeout: uiWait), "\(screen) opens")
                // Past the splash and the cover's or sheet's slide.
                try await Task.sleep(for: .seconds(2))
                if screen == "setup-sign-in" && scheme == "light" { try await checkSignInButtons() }
                try await shot("\(screen)-\(scheme)")
            }

            // Settings → Unpair → its confirmation, cancelled.
            app.terminate()
            app.launchArguments = base + forced
            app.launch()
            openSettings()
            let unpair = element("settings-unpair-\(hostId)")
            XCTAssertTrue(unpair.waitForExistence(timeout: uiWait), "Settings offers Unpair")
            unpair.tap()
            let asks = element("unpair-confirm")
            XCTAssertTrue(asks.waitForExistence(timeout: uiWait), "Unpair asks first")
            try await Task.sleep(for: .seconds(1))
            try await shot("unpair-\(scheme)")
            let cancel = app.buttons["Cancel"]
            if cancel.exists {
                cancel.tap()
            } else {
                // A popover-style dialog has no Cancel: a tap outside it closes it.
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
            }
            XCTAssertTrue(waitGone(asks, timeout: uiWait), "the confirmation closes without unpairing")
            XCTAssertTrue(unpair.exists, "the Mac is still paired")
        }
        app.terminate()
        app.launchArguments = base
        try await rig.say("done")
    }

    /// The sign-in step's provider buttons after the Calm restyle (a custom button style): each one
    /// shown is still an enabled, hittable button under its identifier, at least 52 pt tall, and
    /// "Pair with a QR code instead" stays. Which ones show depends on the account Worker's offer:
    /// the phone tells the spec the list.
    private func checkSignInButtons() async throws {
        var shown: [String] = []
        for provider in ["apple", "google", "email"] {
            let button = app.buttons["signin-\(provider)"]
            guard button.exists else { continue }
            shown.append(provider)
            XCTAssertTrue(button.isEnabled && button.isHittable, "signin-\(provider) is a button you can tap")
            XCTAssertGreaterThanOrEqual(button.frame.height, 52, "signin-\(provider) is 52 pt tall")
        }
        XCTAssertTrue(element("signin-qr").exists, "the QR pairing stays on the sign-in step")
        // Kept in the result bundle, not said to the rig: the spec waits on the shots in order, and
        // an extra key it hasn't read makes the rig refuse the next one (404).
        let note = XCTAttachment(string: shown.isEmpty ? "none: QR only" : shown.joined(separator: ","))
        note.name = "signin-providers"
        note.lifetime = .keepAlways
        add(note)
    }

    /// Calm redesign 5: a waiting tool approval, question and plan, each shot in light and dark,
    /// then answered here: Deny, an answer to each question then Send, Start with Ask.
    func testApprovalSnapshots() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        let tool = try Rig.env("AFTERMATH_E2E_TOOL_THREAD_ID")
        let question = try Rig.env("AFTERMATH_E2E_QUESTION_THREAD_ID")
        let plan = try Rig.env("AFTERMATH_E2E_PLAN_THREAD_ID")
        let screens = [(tool, "approval", "approval-approve"), (question, "question", "question-next"), (plan, "plan", "plan-approve-auto")]
        // Forced by the Debug-only argument: the simulator's own switch was seen not to reach the app.
        let base = app.launchArguments
        for name in ["light", "dark"] {
            app.terminate()
            app.launchArguments = base + ["-AftermathTestAppearance", name]
            app.launch()
            XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
            try await Task.sleep(for: .seconds(2))
            // Calm redesign 3: the Chats list with rows waiting on the phone, each marked
            // "Needs you", shot beside iOS-Chats.png.
            for threadId in [tool, question, plan] {
                XCTAssertTrue(waitingMark(on: element("thread-\(threadId)")), "thread \(threadId)'s row shows it waits for approval")
            }
            try await shot("chats-waiting-\(name)")
            for (threadId, screen, ready) in screens {
                try openThread(threadId)
                XCTAssertTrue(element(ready).waitForExistence(timeout: uiWait), "the \(screen) card offers \(ready)")
                try await Task.sleep(for: .seconds(1))
                try await shot("\(screen)-\(name)")
                goBack()
            }
        }
        app.launchArguments = base

        try openThread(tool)
        let deny = element("approval-deny")
        XCTAssertTrue(deny.waitForExistence(timeout: uiWait), "the tool approval offers Deny")
        deny.tap()
        XCTAssertTrue(waitGone(deny, timeout: uiWait), "a denied card no longer offers Deny")
        goBack()

        try openThread(question)
        let next = element("question-next")
        XCTAssertTrue(next.waitForExistence(timeout: uiWait), "the first of two questions offers Next")
        XCTAssertFalse(next.isEnabled, "Next waits for an answer")
        element("question-0-Nearest lane").tap()
        next.tap()
        let send = element("question-send")
        XCTAssertTrue(send.waitForExistence(timeout: uiWait), "the last question offers Send")
        XCTAssertFalse(send.isEnabled, "Send waits for an answer")
        element("question-1-lane-drag e2e").tap()
        element("question-1-Board unit tests").tap()
        XCTAssertTrue(send.isEnabled, "every question answered: Send is on")
        send.tap()
        XCTAssertTrue(waitGone(send, timeout: uiWait), "an answered question no longer offers Send")
        goBack()

        try openThread(plan)
        let ask = element("plan-approve-ask")
        XCTAssertTrue(ask.waitForExistence(timeout: uiWait), "the plan offers Start with Ask")
        ask.tap()
        XCTAssertTrue(waitGone(ask, timeout: uiWait), "an approved plan no longer offers its buttons")
        goBack()

        // The other paths: Always allow, Allow this folder, Start with Auto, Revise.
        try answer(try Rig.env("AFTERMATH_E2E_ALWAYS_THREAD_ID"), tap: "approval-approve-always")
        try answer(try Rig.env("AFTERMATH_E2E_FOLDER_THREAD_ID"), tap: "approval-allow-folder")
        try answer(try Rig.env("AFTERMATH_E2E_PLAN_AUTO_THREAD_ID"), tap: "plan-approve-auto")

        try openThread(try Rig.env("AFTERMATH_E2E_PLAN_REVISE_THREAD_ID"))
        let revise = element("plan-revise")
        XCTAssertTrue(revise.waitForExistence(timeout: uiWait), "the plan offers Revise")
        revise.tap()
        let feedback = element("plan-feedback-input")
        XCTAssertTrue(feedback.waitForExistence(timeout: uiWait), "Revise asks what should change")
        let sendBack = element("plan-feedback-send")
        XCTAssertFalse(sendBack.isEnabled, "Send back waits for words")
        feedback.tap()
        feedback.typeText(try Rig.env("AFTERMATH_E2E_REVISE_TEXT"))
        XCTAssertTrue(sendBack.isEnabled, "with words, Send back is on")
        sendBack.tap()
        XCTAssertTrue(waitGone(sendBack, timeout: uiWait), "a sent-back plan no longer offers its buttons")
        try await rig.say("done")
    }

    /// Calm redesign 4: the queue. A message sent while the turn waits on an approval is queued
    /// (an outlined bubble, "Queued", its remove button); Stop pauses the queue ("Paused: …" with
    /// Send now). Shot in light and dark with words typed in the composer, as the design, then the
    /// queued message is removed here.
    func testQueueSnapshots() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        let threadId = try Rig.env("AFTERMATH_E2E_THREAD_ID")
        let queued = try Rig.env("AFTERMATH_E2E_QUEUE_TEXT")
        let draft = try Rig.env("AFTERMATH_E2E_DRAFT_TEXT")
        app.launch()
        try openThread(threadId)
        XCTAssertTrue(element("approval-approve").waitForExistence(timeout: turnWait), "the turn waits on its approval")
        try send(queued)
        let bubble = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "queued-")).firstMatch
        XCTAssertTrue(bubble.waitForExistence(timeout: uiWait), "the message waits in the queue while the turn runs")
        XCTAssertTrue(bubble.label.contains(queued) || text(containing: queued).exists, "the queued bubble shows its words")
        let stop = element("composer-stop")
        XCTAssertTrue(stop.waitForExistence(timeout: uiWait), "Stop shows while the turn runs")
        stop.tap()
        XCTAssertTrue(element("queue-send-now").waitForExistence(timeout: turnWait), "a stopped turn pauses the queue: Send now")
        try await rig.say("paused")

        // Forced by the Debug-only argument: the simulator's own switch was seen not to reach the app.
        let base = app.launchArguments
        for name in ["light", "dark"] {
            app.terminate()
            app.launchArguments = base + ["-AftermathTestAppearance", name]
            app.launch()
            XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
            try await Task.sleep(for: .seconds(2))
            try openThread(threadId)
            XCTAssertTrue(element("queue-send-now").waitForExistence(timeout: uiWait), "the paused queue offers Send now")
            let input = element("composer-input")
            XCTAssertTrue(input.waitForExistence(timeout: uiWait), "the composer shows")
            input.tap()
            input.typeText(draft)
            XCTAssertTrue(element("composer-send").isEnabled, "with words, Send is on")
            try await Task.sleep(for: .seconds(1))
            try await shot("queue-\(name)")
            goBack()
        }
        app.launchArguments = base

        try openThread(threadId)
        let remove = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "queue-remove-")).firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: uiWait), "the queued message offers its remove button")
        remove.tap()
        XCTAssertTrue(waitGone(remove, timeout: uiWait), "a removed message leaves the queue")
        try await rig.say("done")
    }

    /// AFT-539: a finished turn's suggested next message as a chip over the input, shot in light and
    /// dark; a tap fills the input and sends nothing; a keystroke hides it; Settings › Chat's
    /// "Suggest next message" turned off on the Mac hides it.
    func testSuggestionChip() async throws {
        let threadId = try Rig.env("AFTERMATH_E2E_THREAD_ID")
        let suggestion = try Rig.env("AFTERMATH_E2E_SUGGESTION")
        let chip = element("composer-suggestion")
        // The scheme is forced with the Debug-only `-AftermathTestAppearance` (the simulator's own
        // appearance switch was seen not to reach the screen).
        let base = app.launchArguments
        for name in ["light", "dark"] {
            app.terminate()
            app.launchArguments = base + ["-AftermathTestAppearance", name]
            app.launch()
            XCTAssertTrue(element("thread-\(threadId)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
            try await Task.sleep(for: .seconds(2))
            try openThread(threadId)
            XCTAssertTrue(chip.waitForExistence(timeout: uiWait), "the finished turn's suggestion shows over the input")
            XCTAssertTrue(chip.label.contains(suggestion), "the chip carries the suggestion's words")
            try await Task.sleep(for: .seconds(1))
            try await shot("suggestion-\(name)")
        }
        // Back to the launch without a forced scheme for the checks.
        app.terminate()
        app.launchArguments = base
        app.launch()
        XCTAssertTrue(element("thread-\(threadId)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")

        try openThread(threadId)
        let input = element("composer-input")
        XCTAssertTrue(chip.waitForExistence(timeout: uiWait), "the chip shows")
        chip.tap()
        XCTAssertEqual(input.value as? String, suggestion, "a tap fills the input with the suggestion")
        XCTAssertTrue(waitGone(chip, timeout: uiWait), "a filled input hides the chip")
        try await rig.say("filled")
        _ = try await rig.hear("nothing-sent")

        // Cleared, it is back; one key typed hides it.
        input.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: suggestion.count + 2))
        XCTAssertTrue(chip.waitForExistence(timeout: uiWait), "an emptied input offers the suggestion again")
        input.typeText("y")
        XCTAssertTrue(waitGone(chip, timeout: uiWait), "typing hides the chip")
        input.typeText(XCUIKeyboardKey.delete.rawValue)
        XCTAssertTrue(chip.waitForExistence(timeout: uiWait), "the chip is back once the input is empty")

        // The Mac turns suggestions off: the chip goes; back on, it returns.
        try await rig.say("turn-off")
        _ = try await rig.hear("off")
        XCTAssertTrue(waitGone(chip, timeout: uiWait), "Suggest next message off hides the chip")
        try await rig.say("turn-on")
        _ = try await rig.hear("on")
        XCTAssertTrue(chip.waitForExistence(timeout: uiWait), "back on, the chip shows again")
        try await rig.say("done")
    }

    /// A thread row's status mark for a thread waiting on the phone: the warning dot's VoiceOver
    /// label, read on the row (a button merges its children's labels) or on the dot inside it.
    private func waitingMark(on row: XCUIElement) -> Bool {
        guard row.waitForExistence(timeout: uiWait) else { return false }
        let deadline = Date().addingTimeInterval(uiWait)
        while Date() < deadline {
            if row.label.contains("Needs you") { return true }
            if row.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Needs you")).firstMatch.exists { return true }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return false
    }

    /// Opens a thread waiting on the phone, taps one of its card's actions, and waits for the
    /// answered card to stop offering it.
    private func answer(_ threadId: String, tap id: String) throws {
        try openThread(threadId)
        let action = element(id)
        XCTAssertTrue(action.waitForExistence(timeout: uiWait), "the waiting card offers \(id)")
        action.tap()
        XCTAssertTrue(waitGone(action, timeout: uiWait), "the answered card no longer offers \(id)")
        goBack()
    }

    /// One snapshot: attached here, and the spec's own `simctl io` shot before going on (the rig
    /// keeps each key's value, so each shot has its own pair of keys).
    /// The Board's lanes turn with a swipe on the cards and the switcher follows; a lane picked in the
    /// switcher slides in. Then voice mode on a phone set to Turkish hears Turkish.
    func testBoardSwipe() async throws {
        let listed = try Rig.env("AFTERMATH_E2E_LISTED_THREAD_ID")
        let card = element("card-\(try Rig.env("AFTERMATH_E2E_CARD_ID"))")
        app.terminate()
        app.launchArguments += ["-AftermathTestAppearance", "dark", "-AppleLanguages", "(tr-TR, en-US)"]
        app.launch()
        XCTAssertTrue(element("thread-\(listed)").waitForExistence(timeout: uiWait), "the paired host's threads are listed")
        try await Task.sleep(for: .seconds(2))
        element("board-button").tap()
        let backlog = element("board-column-backlog"), todo = element("board-column-todo")
        XCTAssertTrue(backlog.waitForExistence(timeout: uiWait), "the lanes show")
        backlog.tap()
        XCTAssertTrue(card.waitForExistence(timeout: uiWait), "the lane's card shows")
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(backlog.isSelected, "the switcher shows the lane")
        try await shot("board-backlog")

        app.swipeLeft()
        try await shot("board-between")
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(todo.isSelected, "a swipe left goes to the next lane, and the switcher follows")
        XCTAssertFalse(card.isHittable, "the lane before is off the screen")
        try await shot("board-todo")
        app.swipeRight()
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(backlog.isSelected, "a swipe right goes back")
        XCTAssertTrue(card.isHittable, "its card is on the screen again")
        todo.tap()
        try await Task.sleep(for: .seconds(1))
        XCTAssertFalse(card.isHittable, "a lane picked in the switcher slides in")
        let far = element("board-column-review")
        far.tap()
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(far.isSelected, "a lane further away stays picked once it has slid in")
        XCTAssertTrue(text(containing: "Nothing in Review").isHittable, "and it is the one shown")

        showChats()
        try openThread(listed)
        try await selectWords()
        element("composer-voice").tap()
        for _ in 0 ..< 2 {
            let alert = springboard.alerts.firstMatch
            guard alert.waitForExistence(timeout: 5) else { break }
            alert.buttons.element(boundBy: alert.buttons.count - 1).tap()
        }
        let language = element("voice-language")
        XCTAssertTrue(language.waitForExistence(timeout: uiWait), "voice mode offers its language")
        XCTAssertTrue(language.label.contains("Türkçe"), "it is the phone's own: \(language.label)")
        try await Task.sleep(for: .seconds(1))
        try await shot("voice-tr")
        try await chooseVoice(from: language)
        element("voice-end").tap()
        goBack()
        try await rig.say("done")
    }

    /// A word of a message is selected on its own, with the handles to take more.
    private func selectWords() async throws {
        let words = app.textViews.matching(NSPredicate(format: "value CONTAINS %@", try Rig.env("AFTERMATH_E2E_WORDS"))).firstMatch
        XCTAssertTrue(words.waitForExistence(timeout: uiWait), "the message shows as selectable text")
        words.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0)).withOffset(CGVector(dx: 14, dy: 12)).press(forDuration: 1)
        XCTAssertTrue(app.menuItems["Copy"].waitForExistence(timeout: 5) || app.buttons["Copy"].firstMatch.exists, "a word can be copied")
        try await shot("select")
        app.navigationBars.firstMatch.exists ? app.navigationBars.firstMatch.tap() : app.swipeDown()
    }

    /// The voice sheet: the iPhone's own is in use and the natural ones wait for a download. With
    /// `AFTERMATH_E2E_VOICE_DOWNLOAD` they are really downloaded, played and removed.
    private func chooseVoice(from language: XCUIElement) async throws {
        language.tap()
        let open = app.buttons["Voice: iPhone"]
        XCTAssertTrue(open.waitForExistence(timeout: 5), "voice mode offers its voice")
        open.tap()
        let download = element("voice-download")
        XCTAssertTrue(download.waitForExistence(timeout: uiWait), "nothing is downloaded unasked")
        XCTAssertTrue(element("voice-iphone").isSelected, "the iPhone's own voice is in use")
        try await Task.sleep(for: .seconds(1))
        try await shot("voice-sheet")
        if try Rig.env("AFTERMATH_E2E_VOICE_DOWNLOAD") == "1" {
            download.tap()
            let first = element("voice-F1")
            XCTAssertTrue(first.waitForExistence(timeout: 240), "the voices come")
            XCTAssertTrue(first.isSelected, "and the first one is in use")
            attach("voice-ready")
            element("voice-M2").tap()
            try await Task.sleep(for: .seconds(6))
            XCTAssertTrue(element("voice-M2").isSelected)
            let remove = element("voice-remove")
            if !remove.isHittable { app.swipeUp() }
            remove.tap()
            XCTAssertTrue(download.waitForExistence(timeout: 5), "removed, it is offered again")
        }
        element("sheet-close").tap()
        XCTAssertTrue(waitGone(download, timeout: uiWait), "the sheet closes")
    }

    private func shot(_ name: String) async throws {
        attach(name)
        try await rig.say("shot-\(name)")
        _ = try await rig.hear("taken-\(name)")
    }

    private func goBack() {
        let back = element("thread-back")
        if back.waitForExistence(timeout: uiWait) { back.tap() }
    }

    // MARK: helpers

    /// Calm redesign 2: Settings is a tab; `settings-button` is its tab bar item.
    private func openSettings() {
        let gear = element("settings-button")
        XCTAssertTrue(gear.waitForExistence(timeout: uiWait), "the Settings tab shows")
        gear.tap()
    }

    /// Settings left for Chats and opened again, so it reads the host's state afresh.
    private func reopenSettings() {
        let version = element("settings-app-version")
        if version.exists {
            showChats()
            XCTAssertTrue(waitGone(version, timeout: uiWait), "Settings closes")
        }
        openSettings()
    }

    private func showChats() {
        let chats = element("tab-chats")
        XCTAssertTrue(chats.waitForExistence(timeout: uiWait), "the Chats tab shows")
        chats.tap()
    }

    /// A SwiftUI Toggle row: tapping its middle hits the label, so tap the switch at the trailing edge.
    /// Calm redesign 2: the floating tab bar may cover the row; it is scrolled above the bar first.
    private func flip(_ toggle: XCUIElement) {
        let bar = element("tab-chats")
        var tries = 0
        while bar.exists, toggle.frame.maxY > bar.frame.minY - 8, tries < 4 {
            app.swipeUp(velocity: .slow)
            tries += 1
        }
        toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    }

    private func waitValue(_ e: XCUIElement, _ value: String) -> Bool {
        let match = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: e)
        return XCTWaiter().wait(for: [match], timeout: uiWait) == .completed
    }

    private func element(_ id: String) -> XCUIElement {
        return app.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    private func text(containing s: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", s, s)).firstMatch
    }

    private func openThread(_ id: String) throws {
        let row = element("thread-\(id)")
        XCTAssertTrue(row.waitForExistence(timeout: uiWait), "thread \(id) is listed")
        row.tap()
        XCTAssertTrue(element("thread-screen").waitForExistence(timeout: uiWait), "the thread opens")
    }

    private func send(_ message: String) throws {
        let input = element("composer-input")
        XCTAssertTrue(input.waitForExistence(timeout: uiWait), "the composer shows")
        input.tap()
        input.typeText(message)
        XCTAssertEqual(input.value as? String, message, "the composer holds what was typed, word for word")
        let send = element("composer-send")
        XCTAssertTrue(send.isEnabled, "Send is enabled with text in the composer")
        send.tap()
    }

    /// Types `text` into `field` once its keyboard is up, then checks what the field holds (case
    /// aside: the keyboard capitalises). A key typed while the keyboard still slides in can land
    /// twice ("eecho …"): then the field is cleared and the text typed again, once.
    private func typeSettled(_ text: String, into field: XCUIElement) throws {
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: uiWait), "the keyboard shows")
        field.typeText(text)
        let held = (field.value as? String) ?? ""
        if held.lowercased() != text.lowercased() {
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: held.count))
            field.typeText(text)
        }
        XCTAssertEqual(((field.value as? String) ?? "").lowercased(), text.lowercased(), "the field holds what was typed")
    }

    private func waitGone(_ e: XCUIElement, timeout: TimeInterval) -> Bool {
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: e)
        return XCTWaiter().wait(for: [gone], timeout: timeout) == .completed
    }

    /// Waits for `target`, tapping iOS's "Open" whenever it asks before an `openurl` opens our scheme.
    private func waitAcceptingOpenPrompt(for target: XCUIElement, timeout: TimeInterval) -> Bool {
        let open = springboard.buttons["Open"]
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if target.exists { return true }
            if open.exists { open.tap() }
            _ = target.waitForExistence(timeout: 1)
        }
        return target.exists
    }

    private func allowNotifications() {
        let allow = springboard.alerts.buttons["Allow"]
        if allow.waitForExistence(timeout: 10) { allow.tap() }
    }

    /// The banner, or (gone already) the same notification in Notification Center.
    private func notification(containing s: String) throws -> XCUIElement {
        let predicate = NSPredicate(format: "label CONTAINS %@", s)
        let banner = springboard.descendants(matching: .any).matching(predicate).firstMatch
        if banner.waitForExistence(timeout: uiWait) { return banner }
        let top = springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.005))
        top.press(forDuration: 0.1, thenDragTo: springboard.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.7)))
        let listed = springboard.descendants(matching: .any).matching(predicate).firstMatch
        if !listed.waitForExistence(timeout: uiWait) {
            // Say what is there instead: Apple's placeholder means the extension didn't decrypt it.
            let placeholder = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "New activity")).firstMatch
            XCTAssertFalse(placeholder.exists, "the notification shows Apple's placeholder, not \"\(s)\": \(placeholder.label)")
            XCTFail("a notification saying \"\(s)\" shows (none listed)")
        }
        return listed
    }

    /// A screenshot in the result bundle (the rig also keeps its own `simctl io` ones).
    private func attach(_ name: String, app target: XCUIApplication? = nil) {
        let shot = XCTAttachment(screenshot: (target ?? app).screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
