import AftermathDesign
import AftermathKit
import SwiftUI

/// A bot in the list: its figure, its name, and what it needs, does or did last.
struct BotRow: View {
    let bot: Bot
    let thread: ThreadSummary?
    let open: () -> Void

    var body: some View {
        let line = bot.line(thread)
        Button(action: open) {
            HStack(spacing: Theme.Space.s3) {
                BotAvatar(look: bot.look, side: Theme.Size.touch, grey: bot.grey)
                VStack(alignment: .leading, spacing: 0) {
                    Text(bot.title).font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                    if !line.text.isEmpty {
                        Text(line.text)
                            .font(Theme.Typeface.md)
                            .foregroundStyle(line.state == .needsYou ? Theme.state(.needsYou) : Theme.textTertiary)
                    }
                }
                .lineLimit(1)
                Spacer(minLength: 0)
                switch line.state {
                case .needsYou: StateShape(.needsYou, size: Theme.Size.pillShape)
                case .working: StateShape(.working, size: Theme.Size.pillShape)
                case .quiet, .failed: Text(ThreadRow.ago(bot.lastAt)).font(Theme.Typeface.md).monospacedDigit().foregroundStyle(Theme.textTertiary)
                }
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
            .frame(minHeight: Theme.Size.botRow)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("bot-\(bot.id)")
    }
}

/// A round answer in the conversation. `solid`: the one that goes on.
struct BotAnswer: View {
    let text: String
    var icon: IconName?
    var solid = false
    let action: () -> Void

    init(_ text: String, icon: IconName? = nil, solid: Bool = false, action: @escaping () -> Void) {
        self.text = text
        self.icon = icon
        self.solid = solid
        self.action = action
    }

    var body: some View {
        if solid {
            Button(action: action) { ButtonLabel(text, icon: icon) }.buttonStyle(PrimaryButtonStyle(neutral: true, size: .small))
        } else {
            SecondaryButton(text, icon: icon, size: .small, action: action)
        }
    }
}

/// Answers side by side, on more lines where they don't fit.
struct Wrapped: Layout {
    var gap: CGFloat = Theme.Space.s2

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        let all = places(subviews, width)
        let height = all.map(\.maxY).max() ?? 0
        return CGSize(width: proposal.width ?? all.map(\.maxX).max() ?? 0, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, place) in zip(subviews, places(subviews, bounds.width)) {
            view.place(at: CGPoint(x: bounds.minX + place.minX, y: bounds.minY + place.minY), proposal: ProposedViewSize(place.size))
        }
    }

    private func places(_ subviews: Subviews, _ width: CGFloat) -> [CGRect] {
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
        return subviews.map { view in
            let size = view.sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
            if x > 0, x + size.width > width {
                x = 0
                y += line + gap
                line = 0
            }
            defer {
                x += size.width + gap
                line = max(line, size.height)
            }
            return CGRect(origin: CGPoint(x: x, y: y), size: size)
        }
    }
}

/// "Starts: New issues", with a chevron where it can be changed.
struct BotValueRow: View {
    let icon: IconName
    let label: String
    let value: String
    var open: (() -> Void)?

    var body: some View {
        if let open {
            Button(action: open) { row }.buttonStyle(.plain).accessibilityIdentifier("bot-row-\(label)")
        } else {
            row
        }
    }

    private var row: some View {
        HStack(spacing: Theme.Space.s3) {
            Icon(icon).foregroundStyle(Theme.textTertiary)
            Text(label).font(Theme.Typeface.body).foregroundStyle(Theme.text).fixedSize()
            Text(value).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary).lineLimit(1).frame(maxWidth: .infinity, alignment: .trailing)
            if open != nil { Icon(.chevronRight, size: .sm).foregroundStyle(Theme.iconMuted) }
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .frame(minHeight: Theme.Size.row)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// The icon of what sets a bot off; nil is a time.
func startIcon(_ kind: String?) -> IconName {
    switch kind {
    case "issue": return .github
    case "pull-request": return .pullRequest
    case "slack": return .slack
    case "webhook": return .webhook
    case "work": return .check
    case "bot": return .agent
    case "key": return .key
    case "backlog": return .backlog
    case "try": return .test
    default: return .clock
    }
}

// MARK: the conversation

/// A row only a bot's conversation has (`TranscriptItem.BotRow`).
struct BotTranscriptRow: View {
    let row: TranscriptItem.BotRow
    let bot: Bot
    let turn: AftermathKit.TurnView
    let place: BotPlace
    let open: (String) -> Void
    @Environment(HostModel.self) private var host

    var body: some View {
        switch row {
        case .cause: if let cause = turn.cause { causeLine(cause) }
        case .who: who
        case .thinks: Busy(bot: bot, text: "Thinking")
        case .keys:
            HStack(spacing: Theme.Space.s1_5) {
                Icon(.key, size: .sm)
                Text("Used \(turn.keysUsed.joined(separator: ", "))").messageFont(.meta).lineLimit(1)
            }
            .foregroundStyle(Theme.textTertiary)
            .accessibilityElement(children: .combine)
        case .shown: BotShown(bot: bot, turn: turn, last: place.last, open: open)
        case .after: BotAfter(bot: bot, turn: turn, place: place)
        }
    }

    /// Someone in a shared bot, over what they wrote.
    private var who: some View {
        let name = turn.userActor?.name ?? bot.owner.map { $0.isEmpty ? "Owner" : $0 } ?? "You"
        return HStack(spacing: Theme.Space.s2) {
            Text(firstName(name)).messageFont(.meta).foregroundStyle(Theme.textTertiary)
            Face(name: name, seed: turn.userActor?.accountId ?? name, side: Theme.Size.face)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
    }

    /// What set it off: an issue, the time, another bot, its own finished work.
    private func causeLine(_ cause: BotCause) -> some View {
        let from = host.bots?.first { $0.id == cause.botId }
        return BotLink(bot: from, icon: startIcon(cause.kind), text: cause.words(from: from?.title), at: turn.startedAt, threadId: from?.threadId ?? cause.threadId, open: open)
    }
}

/// A quiet line about something elsewhere; it opens where it leads.
private struct BotLink: View {
    let bot: Bot?
    let icon: IconName
    let text: String
    var at: Date?
    let threadId: String?
    let open: (String) -> Void

    var body: some View {
        if let threadId {
            Button { open(threadId) } label: { line.frame(minHeight: Theme.Size.touch).contentShape(Rectangle()) }.buttonStyle(.plain)
        } else {
            line
        }
    }

    private var line: some View {
        HStack(spacing: Theme.Space.s2) {
            if let bot { BotAvatar(look: bot.look, side: Theme.Size.face) } else { Icon(icon, size: .sm).foregroundStyle(Theme.textTertiary) }
            Text(text).messageFont(.sub).foregroundStyle(Theme.textSecondary).lineLimit(1)
            if let at { Text(at.formatted(date: .omitted, time: .shortened)).messageFont(.meta).foregroundStyle(Theme.textTertiary).fixedSize() }
        }
        .accessibilityElement(children: .combine)
    }
}

/// After what it said: its list, what it gave to another bot, and a way to have a bug fixed.
private struct BotShown: View {
    let bot: Bot
    let turn: AftermathKit.TurnView
    let last: Bool
    let open: (String) -> Void
    @Environment(HostModel.self) private var host
    @Environment(ThreadModel.self) private var model
    @Environment(\.showToast) private var showToast

    var body: some View {
        let items = turn.botItems
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            if !items.isEmpty {
                RowGroup {
                    ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                        if i > 0 { Hairline() }
                        self.item(item)
                    }
                }
            }
            ForEach(Array(turn.handed.enumerated()), id: \.offset) { _, gift in
                let other = host.bots?.first { $0.name == gift.to && $0.projectId == bot.projectId }
                BotLink(bot: other, icon: .agent, text: "Handed to \(gift.to): \(gift.title)", threadId: other?.threadId, open: open)
            }
            let bugs = items.filter { $0.kind == "bug" && $0.number != nil }.prefix(3)
            if !bugs.isEmpty, last, bot.owner == nil, turn.state != .running, turn.cause?.kind != "try" {
                Wrapped {
                    ForEach(Array(bugs.enumerated()), id: \.offset) { _, bug in
                        let number = bug.number ?? 0
                        let asked = model.bot.fixing.contains(number)
                        BotAnswer(bugs.count == 1 ? "Fix the bug" : "Fix #\(number)", icon: asked ? .check : .bug, solid: true) {
                            model.bot.ask(bot, .fix(number), on: host) { showToast("It opened a thread for #\(number)") }
                        }
                        .disabled(asked || model.bot.busy)
                        .accessibilityIdentifier("bot-fix-\(number)")
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func item(_ x: BotItem) -> some View {
        HStack(spacing: Theme.Space.s3) {
            Icon(icon(x.kind)).foregroundStyle(x.bad ? Theme.status(.danger).fg : Theme.textTertiary)
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text((x.number.map { "#\($0) " } ?? "") + x.title)
                    .messageFont(.sub)
                    .foregroundStyle(x.kind == "repeat" ? Theme.textTertiary : Theme.text)
                    .lineLimit(2)
                if !x.end.isEmpty { Text(x.end).messageFont(.meta).foregroundStyle(x.bad ? Theme.status(.danger).fg : Theme.textTertiary) }
            }
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .padding(.vertical, Theme.Space.s2)
        .frame(maxWidth: .infinity, minHeight: Theme.Size.row, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func icon(_ kind: String) -> IconName {
        switch kind {
        case "bug": return .bug
        case "idea": return .tip
        case "repeat": return .copy
        case "question": return .question
        case "change": return .edit
        case "ok": return .check
        case "problem": return .warning
        default: return .shapeNote
        }
    }
}

private struct Told: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).messageFont().foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
    }
}

private struct Said: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View { TrailingFraction { BubbleText(text: text) } }
}

private struct Asked: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View { Text(text).messageFont(.heading).foregroundStyle(Theme.text) }
}

private struct Busy: View {
    let bot: Bot
    let text: String

    var body: some View {
        HStack(spacing: Theme.Space.s3) {
            BotAvatar(look: bot.look, side: Theme.Size.botHeader, grey: bot.name.isEmpty)
            Told(text)
            StateShape(.working, size: Theme.Size.pillShape)
        }
        .accessibilityElement(children: .combine)
    }
}

/// How its conversation begins, over the first message. `quiet`: nothing was said yet.
struct BotBeginning: View {
    let bot: Bot
    let quiet: Bool
    @Environment(HostModel.self) private var host
    @Environment(ThreadModel.self) private var model

    private static let examples = [
        ("Bug triage", "Sort new issues. Label them, close the ones we already have, and tell me what matters."),
        ("Release notes", "Every Friday at 16:00, write what changed this week in words our users understand."),
        ("Dependencies", "Every Monday at 9:00, look for outdated packages. Update the safe ones, run the tests, and tell me about the rest."),
        ("Night checks", "Every day at 3:00, run all the tests. Tell me only when something fails, and why."),
    ]

    private var asker: BotAsker { model.bot }
    private func ask(_ what: BotCall) { asker.ask(bot, what, on: host) }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            BotAvatar(look: bot.look, side: Theme.Size.touch, grey: bot.name.isEmpty)
            Told("Hi! I am your new bot. What will you call me?")
            if bot.step == .name {
                Wrapped {
                    ForEach(botNames(taken: (host.bots ?? []).map(\.name)), id: \.self) { name in
                        BotAnswer(name) { ask(.name(name)) }.accessibilityIdentifier("bot-name-\(name)")
                    }
                    BotAnswer("Custom", icon: .edit) { asker.typeName() }
                }
            } else {
                Said(bot.name)
                Told(bot.step == .look ? "\(bot.name) it is. This is how I look. Want to change it?" : "\(bot.name) it is.")
                if bot.step == .look { look } else { job }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(asker.busy)
        .accessibilityIdentifier("bot-beginning")
    }

    @ViewBuilder private var look: some View {
        let look = asker.look ?? bot.look
        VStack(spacing: Theme.Space.s5) {
            BotAvatar(look: look, side: Theme.Size.botLook)
            LookPicker(look: look) { asker.look = $0 }
        }
        .padding(Theme.Space.s4)
        .frame(maxWidth: .infinity)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
        BotAnswer("Looks good") { ask(.look(look, keep: true)) }
    }

    @ViewBuilder private var job: some View {
        Said("Looks good")
        Told("What should I do for you? Tell me in your own words, and we work out the rest together.")
        if bot.step == .job, quiet {
            Wrapped {
                ForEach(Self.examples, id: \.0) { role, words in
                    BotAnswer(role) { ask(.tell(words)) }
                }
            }
        }
    }
}

/// What follows a turn while the bot is set up, and stays of it afterwards.
private struct BotAfter: View {
    let bot: Bot
    let turn: AftermathKit.TurnView
    let place: BotPlace
    @Environment(HostModel.self) private var host
    @Environment(ThreadModel.self) private var model

    private var asker: BotAsker { model.bot }
    private func ask(_ what: BotCall) { asker.ask(bot, what, on: host) }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            if place.settled, turn.state == .completed { plan }
            if place.last { next }
            if place.ready, bot.isSetUp { started }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(asker.busy)
    }

    private var plan: some View {
        let open = bot.step == .connect || bot.step == .tried
        return RowGroup {
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text("Job").messageFont(.meta).foregroundStyle(Theme.textTertiary)
                Text(bot.job).messageFont(.sub).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, Theme.Layout.rowHorizontal)
            .padding(.vertical, Theme.Space.s3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            Hairline()
            BotValueRow(icon: startIcon(bot.wishes.first?.kind), label: "Starts", value: bot.wishes.isEmpty ? "When you write" : bot.wishes.map(\.short).joined(separator: ", "), open: open ? { asker.sheet = .starts } : nil)
            Hairline()
            BotValueRow(icon: .folder, label: "Works in", value: host.project(for: bot.projectId)?.label ?? "")
            Hairline()
            BotValueRow(icon: .palm, label: "Asks first", value: bot.asks.short(hasKeys: false), open: open ? { asker.sheet = .asks } : nil)
        }
    }

    @ViewBuilder private var next: some View {
        if bot.step == .connect {
            Told("One thing before I start. I cannot see what I need until \(host.name) is signed in to GitHub.")
            Text("Open this bot there to connect it.").messageFont(.sub).foregroundStyle(Theme.textTertiary)
            BotAnswer("Look again", icon: .refresh) { ask(.checkGithub) }
        } else if let problem = bot.problem, bot.step == .reading || bot.step == .trying {
            Told("I could not go on")
            Text(problem).messageFont(.sub).foregroundStyle(Theme.textTertiary)
            BotAnswer("Try again", icon: .refresh) { ask(.tell("")) }
        } else if bot.step == .trying, turn.cause?.kind != "try" {
            Busy(bot: bot, text: "Trying it out")
        } else if bot.step == .tried {
            Asked("Is this right?")
            Wrapped {
                BotAnswer("Start working", icon: .play, solid: true) { ask(.start) }
                if turn.cause?.kind != "try", !bot.wishes.isEmpty { BotAnswer("Try it first", icon: .test) { ask(.tryOut) } }
            }
        }
    }

    @ViewBuilder private var started: some View {
        Said("Start working")
        Told(bot.wishes.isEmpty ? "I am on. Write to me here whenever you need me." : "I am on. I will tell you here when \(bot.wishes.contains { $0.kind == "issue" } ? "an issue" : "something") matters.")
        if bot.step == .hello {
            let n = bot.backlog
            Told(n == 1 ? "There is 1 open issue already. Should I sort it too?" : "There are \(n) open issues already. Should I sort them too?")
            Wrapped {
                BotAnswer(n == 1 ? "Sort it" : "Sort the \(n) issues", icon: .play, solid: true) { ask(.backlog(sort: true)) }
                BotAnswer("Only new ones") { ask(.backlog(sort: false)) }
            }
        }
    }
}

// MARK: how it works

/// What sets it off, while it is still asked about.
struct BotWishes: View {
    let bot: Bot
    let host: HostModel
    let asker: BotAsker
    @State private var time = ""

    private var kept: String { bot.wishes.first { $0.kind == "time" }?.on ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            RowGroup(fill: Theme.hover) {
                ForEach(Array(BotWish.choices.enumerated()), id: \.element) { i, wish in
                    if i > 0 { Hairline() }
                    let on = bot.wishes.contains(wish)
                    Button { asker.ask(bot, .wishes(on ? bot.wishes.filter { $0 != wish } : bot.wishes + [wish]), on: host) } label: {
                        ListRow(icon: startIcon(wish.kind), title: wish.words) { if on { Icon(.check).foregroundStyle(Theme.text) } }
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
            let words = time.trimmingCharacters(in: .whitespacesAndNewlines)
            BotLineField(text: $time, hint: "Every weekday at 9:00", ready: words != kept && !asker.busy) {
                let others = bot.wishes.filter { $0.kind != "time" }
                asker.ask(bot, .wishes(words.isEmpty ? others : others + [BotWish("time", words)]), on: host)
            }
        }
        .disabled(asker.busy)
        .onAppear { time = kept }
    }
}

/// One line to write, and its button once there is something to keep.
struct BotLineField: View {
    @Binding var text: String
    let hint: String
    let ready: Bool
    var fill = Theme.hover
    let keep: () -> Void

    var body: some View {
        HStack(spacing: Theme.Space.s1) {
            TextField(text: $text, axis: .vertical) { Text(hint).foregroundStyle(Theme.textTertiary) }
                .font(Theme.Typeface.body)
                .foregroundStyle(Theme.text)
                .lineLimit(1 ... 4)
                .padding(.vertical, Theme.Space.s3)
                .accessibilityLabel(hint)
            if ready { CircleButton(.check, label: "Save", filled: true, side: Theme.Size.chip, action: keep) }
        }
        .padding(.leading, Theme.Layout.rowHorizontal)
        .padding(.trailing, Theme.Space.s1)
        .frame(minHeight: Theme.Size.row)
        .background(fill, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
    }
}

/// What it does by itself, and what it asks about first.
struct BotAsksRows: View {
    let bot: Bot
    let host: HostModel
    let asker: BotAsker
    var fill = Theme.elevated

    private static let all: [(IconName, String, WritableKeyPath<BotAsks, Bool>)] = [
        (.code, "Change code", \.code), (.tag, "Label and close issues", \.issues), (.thread, "Write to people", \.people), (.key, "Change things with a key", \.keys),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            RowGroup(fill: fill) {
                ForEach(Array(Self.all.enumerated()), id: \.offset) { i, row in
                    if i > 0 { Hairline() }
                    BotValueRow(icon: row.0, label: row.1, value: bot.asks[keyPath: row.2] ? "Asks" : "Just does it") {
                        var asks = bot.asks
                        asks[keyPath: row.2].toggle()
                        asker.ask(bot, .asks(asks), on: host)
                    }
                }
            }
            .disabled(asker.busy)
            BotHint("Merging is always yours.", icon: .merge)
        }
    }
}

struct BotHint: View {
    let text: String
    var icon: IconName?

    init(_ text: String, icon: IconName? = nil) {
        self.text = text
        self.icon = icon
    }

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            if let icon { Icon(icon, size: .sm) }
            Text(text).font(Theme.Typeface.md)
        }
        .foregroundStyle(Theme.textTertiary)
        .padding(.horizontal, Theme.Layout.rowHorizontal)
    }
}

// MARK: under the conversation

/// What it waits for: a face, the question, and two answers.
private struct AskPanel<Mark: View, More: View>: View {
    let title: String
    var no = "No"
    let yes: String
    var ready = true
    let busy: Bool
    @ViewBuilder let mark: Mark
    @ViewBuilder let more: More
    let decide: (Bool) -> Void
    @State private var height: CGFloat = 0

    var body: some View {
        VStack(spacing: Theme.Space.s3) {
            // As tall as what it says, and scrolling once that is too much.
            ScrollView {
                HStack(alignment: .top, spacing: Theme.Space.s3) {
                    mark
                    VStack(alignment: .leading, spacing: Theme.Space.s1) {
                        Text(title).font(Theme.Typeface.title3).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                        more
                    }
                    .frame(maxWidth: .infinity, minHeight: Theme.Size.avatar, alignment: .leading)
                }
                .padding(.horizontal, Theme.Space.s1)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(height, Theme.Size.askCard))
            HStack(spacing: Theme.Space.s2) {
                SecondaryButton(no, icon: .close, size: .large) { decide(false) }
                    .accessibilityIdentifier("bot-no")
                PrimaryButton(yes, icon: .check, fullWidth: true, size: .large) { decide(true) }
                    .disabled(!ready)
                    .accessibilityIdentifier("bot-yes")
            }
        }
        .disabled(busy)
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Space.s3)
        .background(Theme.bg.ignoresSafeArea(edges: .bottom))
    }
}

/// The owner's yes or no to one of its own calls, whoever wanted it.
struct BotPermission: View {
    let host: HostModel
    let model: ThreadModel
    let bot: Bot
    let approval: ApprovalPart
    let question: BotQuestion
    @State private var open = false

    var body: some View {
        let turns = model.view.turns
        let by = turns.last?.userActor.flatMap { a in bot.people.contains { $0.accountId == a.accountId } ? a : nil }
        VStack(spacing: 0) {
            if let error = model.actionError {
                InlineNotice(text: error, tone: .danger) { model.clearActionError() }.padding(.horizontal, Theme.Space.s4)
            }
            AskPanel(title: by.map { question.by($0.name) } ?? question.title, yes: question.yes, busy: model.answering.contains(approval.requestId) || !host.takesAnswers) {
                if let by { Face(name: by.name, seed: by.accountId) } else { BotAvatar(look: bot.look, side: Theme.Size.avatar) }
            } more: {
                if let about = question.number.flatMap(turns.issueTitle) { Text(about).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary) }
                if let line = question.line { Text(line).font(Theme.Typeface.md).foregroundStyle(Theme.textSecondary) }
                if let key = question.key { request(key) }
            } decide: { yes in
                model.respond(approval, .decide(yes ? .approve : .deny), on: host)
            }
        }
        .background(Theme.bg)
        .accessibilityIdentifier("bot-permission")
    }

    /// The request as it is, never only in the bot's words.
    @ViewBuilder private func request(_ key: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
            Icon(.key, size: .sm)
            Text(key).font(Theme.Typeface.md).fixedSize()
            Text(question.request ?? "").font(Theme.Typeface.base.monospaced())
        }
        .foregroundStyle(Theme.textTertiary)
        if let body = question.body {
            Button { open.toggle() } label: {
                HStack(spacing: Theme.Space.s1_5) {
                    Text("What is sent").font(Theme.Typeface.md)
                    Icon(open ? .chevronDown : .chevronRight, size: .sm)
                }
                .foregroundStyle(Theme.textSecondary)
                .frame(minHeight: Theme.Size.touch)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open {
                Text(body)
                    .font(Theme.Typeface.base.monospaced())
                    .foregroundStyle(Theme.textSecondary)
                    .textSelection(.enabled)
                    .padding(Theme.Space.s3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous))
            }
        }
    }
}

/// For someone it is shared with: it waits for its owner. What they asked themselves can be taken back.
struct BotWaits: View {
    let host: HostModel
    let model: ThreadModel
    let bot: Bot
    let needs: String

    var body: some View {
        let owner = bot.owner.flatMap { $0.isEmpty ? nil : $0 } ?? "Owner"
        HStack(spacing: Theme.Space.s3) {
            Face(name: owner, seed: owner)
            VStack(alignment: .leading, spacing: 0) {
                Text("Waiting for \(bot.ownerFirst)").font(Theme.Typeface.rowTitle).foregroundStyle(Theme.text)
                Text("\(needs) needs a yes from the owner.").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // They see only themselves among its people.
            if let me = bot.people.first, model.view.turns.last?.userActor?.accountId == me.accountId {
                BotAnswer("Take back") { model.stopTurn(on: host.connection) }.disabled(model.stopping || !host.isConnected)
            }
        }
        .padding(.horizontal, Theme.Layout.screenEdge)
        .padding(.vertical, Theme.Space.s4)
        .background(Theme.bg.ignoresSafeArea(edges: .bottom))
        .accessibilityIdentifier("bot-waits")
    }
}

/// What it would like to have from its owner while it works on: something to remember, or a key.
struct BotWants: View {
    let host: HostModel
    let model: ThreadModel
    let bot: Bot
    @State private var secret = ""
    @State private var shown = false

    private var asker: BotAsker { model.bot }

    var body: some View {
        if let wish = bot.keyWish {
            key(wish)
        } else if let memory = bot.proposed {
            let over = bot.memory.filter { memory.replaces.contains($0.id) }.map(\.text)
            AskPanel(title: "Should I remember this?", yes: "Remember", busy: asker.busy || !host.isConnected) {
                BotAvatar(look: bot.look, side: Theme.Size.avatar)
            } more: {
                Text(memory.text).font(Theme.Typeface.body).foregroundStyle(Theme.textSecondary)
                if !over.isEmpty { Text("In place of: \(over.joined(separator: " "))").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary) }
            } decide: { yes in
                asker.ask(bot, .answerMemory(memory.id, keep: yes), on: host)
            }
        }
    }

    /// Pasted here, it is locked on the computer and the bot goes on.
    private func key(_ wish: KeyWish) -> some View {
        let words = wish.why.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        return AskPanel(
            title: wish.keyId == nil ? "I need a \(wish.name) key" : "Can I use your \(wish.name) key?", no: "Not now", yes: wish.keyId == nil ? "Save" : "Allow",
            ready: wish.keyId != nil || !secret.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, busy: asker.busy || !host.isConnected
        ) {
            BotAvatar(look: bot.look, side: Theme.Size.avatar)
        } more: {
            Text((words.isEmpty ? "" : "\(words). ") + "Only for \(wish.host).").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
            if wish.keyId == nil {
                HStack(spacing: 0) {
                    Group {
                        if shown { TextField("Paste the key", text: $secret) } else { SecureField("Paste the key", text: $secret) }
                    }
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.text)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityLabel("\(wish.name) key")
                    .accessibilityIdentifier("bot-key")
                    IconButton(shown ? .review : .hide, label: shown ? "Hide the key" : "Show the key") { shown.toggle() }
                }
                .padding(.leading, Theme.Space.s4)
                .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous))
                .padding(.top, Theme.Space.s2)
            }
        } decide: { yes in
            if !yes {
                asker.ask(bot, .dropWish, on: host) { secret = "" }
            } else if let id = wish.keyId {
                asker.ask(bot, .key(id, on: true), on: host)
            } else {
                asker.ask(bot, .addKey(wish, secret: secret), on: host) { secret = "" }
            }
        }
    }
}
