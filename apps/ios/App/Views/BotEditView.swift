import AftermathDesign
import AftermathKit
import SwiftUI

/// What its owner changes of a bot. Each change is kept at once.
struct BotEditView: View {
    let host: HostModel
    let botId: String
    /// It was deleted: its conversation closes too.
    let onGone: () -> Void
    @State private var asker = BotAsker()
    @State private var page = Page.main
    @State private var writing: Writing?
    @State private var text = ""
    @State private var usage: BotUsage?
    @State private var people: [BotPerson]?
    @State private var keys: [BotKey]?
    @State private var toast: String?
    @State private var deleting = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum Page: String {
        case main = "", look = "Look", people = "People", starts = "Starts", asks = "Asks first", uses = "Can use", memory = "Remembers", usage = "This month"
    }

    private enum Writing: Identifiable {
        case name, job
        var id: Self { self }
    }

    private var bot: Bot? { host.bots?.first { $0.id == botId } }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: Theme.Space.s3) {
                CircleButton(.chevronLeft, label: "Back") { if page == .main { dismiss() } else { go(.main) } }
                    .accessibilityIdentifier("bot-edit-back")
                Text(page.rawValue).font(Theme.Typeface.title).foregroundStyle(Theme.text)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.Space.s4)
            .padding(.vertical, Theme.Space.s1_5)
            ScrollView {
                VStack(alignment: .leading, spacing: Theme.Space.s4) {
                    if let bot { content(bot) }
                }
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.bottom, Theme.Space.s6)
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollIndicators(.hidden)
        }
        .themedScreen()
        .ownHeader()
        .toast($toast)
        .onChange(of: asker.failure) { _, why in if let why { toast = why } }
        .onChange(of: bot == nil) { _, gone in if gone { dismiss() } }
        .task(id: bot?.lastAt) { if let now = try? await host.connection.connectedClient().botUsage(botId) { usage = now } }
        .sheet(item: $writing) { what in
            if let bot { write(what, bot) }
        }
    }

    private func go(_ to: Page) {
        text = ""
        withThemeAnimation(reduceMotion: reduceMotion) { page = to }
    }

    @ViewBuilder private func content(_ bot: Bot) -> some View {
        switch page {
        case .main:
            if bot.isSetUp { main(bot) } else { unfinished(bot) }
            delete(bot)
        case .look:
            VStack(spacing: Theme.Space.s8) {
                BotAvatar(look: bot.look, side: Theme.Size.botLook)
                LookPicker(look: bot.look) { asker.ask(bot, .look($0, keep: false), on: host) }
            }
            .padding(.top, Theme.Space.s3)
        case .people: peoplePage(bot)
        case .starts: starts(bot)
        case .asks: BotAsksRows(bot: bot, host: host, asker: asker)
        case .uses: uses(bot)
        case .memory: memory(bot)
        case .usage: if let usage { BotMonth(usage: usage, look: bot.look) }
        }
    }

    // MARK: the first page

    @ViewBuilder private func main(_ bot: Bot) -> some View {
        VStack(spacing: Theme.Space.s1) {
            Button { go(.look) } label: { BotAvatar(look: bot.look, side: Theme.Size.botEdit, grey: bot.grey) }
                .buttonStyle(.plain)
                .accessibilityLabel("Change its look")
                .accessibilityIdentifier("bot-edit-look")
            Button {
                text = bot.name
                writing = .name
            } label: {
                Text(bot.name).font(Theme.Typeface.display).foregroundStyle(Theme.text).frame(minHeight: Theme.Size.touch).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Changes its name")
            .accessibilityIdentifier("bot-edit-name")
            Button {
                text = bot.job
                writing = .job
            } label: {
                Text(bot.job)
                    .font(Theme.Typeface.md)
                    .foregroundStyle(Theme.textTertiary)
                    .multilineTextAlignment(.center)
                    .lineLimit(4)
                    .padding(.horizontal, Theme.Space.s5)
                    .frame(minHeight: Theme.Size.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Changes its job")
            .accessibilityIdentifier("bot-edit-job")
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Theme.Space.s2)
        RowGroup {
            BotValueRow(icon: .people, label: "People", value: bot.people.isEmpty ? "Only you" : nameList(bot.people.map { firstName($0.name) })) { go(.people) }
            Hairline()
            BotValueRow(icon: .starts, label: "Starts", value: bot.startsShort) { go(.starts) }
            Hairline()
            BotValueRow(icon: .palm, label: "Asks first", value: bot.asks.short(hasKeys: !bot.keys.isEmpty)) { go(.asks) }
            Hairline()
            BotValueRow(icon: .uses, label: "Can use", value: bot.uses) { go(.uses) }
            Hairline()
            BotValueRow(icon: .thinking, label: "Remembers", value: bot.kept.isEmpty ? "Nothing yet" : bot.kept.count == 1 ? "1 thing" : "\(bot.kept.count) things") { go(.memory) }
            Hairline()
            BotValueRow(icon: .usage, label: "This month", value: usage.map { $0.runs == 1 ? "1 run" : "\($0.runs) runs" } ?? "") { go(.usage) }
        }
        RowGroup {
            Toggle(isOn: Binding(get: { bot.on }, set: { asker.ask(bot, .on($0), on: host) })) {
                Text(bot.on ? "On" : "Off").font(Theme.Typeface.body).foregroundStyle(Theme.text)
            }
            .padding(.horizontal, Theme.Layout.rowHorizontal)
            .frame(minHeight: Theme.Layout.rowMin)
            .accessibilityIdentifier("bot-on")
        }
        .disabled(asker.busy)
    }

    /// Its name, look and job are still talked over: here it can only go.
    private func unfinished(_ bot: Bot) -> some View {
        VStack(spacing: Theme.Space.s3) {
            BotAvatar(look: bot.look, side: Theme.Size.botEdit, grey: bot.grey)
            Text(bot.title).font(Theme.Typeface.display).foregroundStyle(Theme.text)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, Theme.Space.s2)
    }

    private func delete(_ bot: Bot) -> some View {
        RowGroup {
            Button { deleting = true } label: {
                Text("Delete")
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.status(.danger).fg)
                    .frame(maxWidth: .infinity, minHeight: Theme.Layout.rowMin, alignment: .leading)
                    .padding(.horizontal, Theme.Layout.rowHorizontal)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("bot-delete")
        }
        .disabled(asker.busy)
        .confirmationDialog(bot.name.isEmpty ? "Delete this new bot?" : "Delete \(bot.name)?", isPresented: $deleting, titleVisibility: .visible) {
            Button("Delete", role: .destructive) { asker.ask(bot, .delete, on: host) { onGone() } }
        } message: {
            Text(bot.isSetUp ? "Its conversation and what it remembers go too." : "Its conversation goes too.")
        }
    }

    private func write(_ what: Writing, _ bot: Bot) -> some View {
        let most = what == .name ? 24 : 4000
        return FittedSheet {
            SheetHeader(what == .name ? "Name" : "Job", identifier: "bot-write-close") { writing = nil }
            TextField(what == .name ? "Its name" : "What should it do?", text: Binding(get: { text }, set: { text = String($0.prefix(most)) }), axis: what == .name ? .horizontal : .vertical)
                .lineLimit(what == .name ? 1 ... 1 : 4 ... 12)
                .themedField()
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s3)
                .accessibilityIdentifier("bot-write")
        } footer: {
            PrimaryButton("Save", fullWidth: true) { asker.ask(bot, what == .name ? .rename(text) : .job(text), on: host) { writing = nil } }
                .disabled(asker.busy || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.vertical, Theme.Space.s3)
        }
    }

    // MARK: who, when and with what

    @ViewBuilder private func peoplePage(_ bot: Bot) -> some View {
        Group {
            if let people, people.isEmpty {
                BotHint("No one else has this project yet. Let someone in from the computer.")
            } else if let people {
                RowGroup {
                    ForEach(Array(people.enumerated()), id: \.element.id) { i, person in
                        if i > 0 { Hairline() }
                        self.person(person, bot)
                    }
                }
                BotHint("Whatever they ask it to change waits for your yes.")
            } else {
                Spinner().frame(maxWidth: .infinity)
            }
        }
        .task(id: bot.people) {
            do { people = try await host.connection.connectedClient().botPeople(bot.id) } catch { toast = ThreadModel.words(error) }
        }
    }

    private static let can: [(String?, String)] = [(nil, "Not shared"), ("ask", "Can ask"), ("work", "Works with it")]

    private func person(_ person: BotPerson, _ bot: Bot) -> some View {
        Menu {
            Picker(person.name, selection: Binding(get: { person.can }, set: { asker.ask(bot, .person(person.accountId, can: $0), on: host) })) {
                ForEach(Self.can, id: \.0) { Text($0.1).tag($0.0) }
            }
        } label: {
            HStack(spacing: Theme.Space.s3) {
                Face(name: person.name, seed: person.accountId, side: Theme.Size.tile)
                Text(person.name).font(Theme.Typeface.body).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: Theme.Space.s2)
                Text(Self.can.first { $0.0 == person.can }?.1 ?? "").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
                Icon(.chevronDown, size: .sm).foregroundStyle(Theme.iconMuted)
            }
            .padding(.horizontal, Theme.Layout.rowHorizontal)
            .frame(minHeight: Theme.Layout.rowMin)
            .contentShape(Rectangle())
        }
        .disabled(asker.busy)
        .accessibilityIdentifier("bot-person-\(person.accountId)")
    }

    @ViewBuilder private func starts(_ bot: Bot) -> some View {
        if !bot.starts.isEmpty {
            RowGroup {
                ForEach(Array(bot.starts.enumerated()), id: \.element.id) { i, start in
                    if i > 0 { Hairline() }
                    let next = start.nextRunAt.map { "Next \($0.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute()))" }
                    removable(start.words, start.blind ? "Cannot see it right now" : next ?? "", icon: startIcon(start.event), warn: start.blind, label: "Remove: \(start.words)") { asker.ask(bot, .removeStart(start.id), on: host) }
                }
            }
        }
        line("Every Monday at 9:00") { asker.ask(bot, .addTime(text), on: host) { text = "" } }
        BotHint("Issues, pull requests and Slack are added on \(host.name).")
    }

    @ViewBuilder private func memory(_ bot: Bot) -> some View {
        if !bot.kept.isEmpty {
            RowGroup {
                ForEach(Array(bot.kept.enumerated()), id: \.element.id) { i, memory in
                    if i > 0 { Hairline() }
                    removable(memory.text, "\(memory.who), \(memory.at.formatted(.dateTime.day().month(.abbreviated)))", label: "Forget: \(memory.text)") { asker.ask(bot, .forget(memory.id), on: host) }
                }
            }
        }
        line("Tell it something to remember") { asker.ask(bot, .remember(String(text.prefix(300))), on: host) { text = "" } }
    }

    private func line(_ hint: String, keep: @escaping () -> Void) -> some View {
        BotLineField(text: $text, hint: hint, ready: !asker.busy && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, fill: Theme.elevated, keep: keep)
    }

    /// A row with a cross at its end.
    private func removable(_ title: String, _ detail: String, icon: IconName? = nil, warn: Bool = false, label: String, remove: @escaping () -> Void) -> some View {
        HStack(spacing: Theme.Space.s3) {
            if let icon { Icon(icon).foregroundStyle(Theme.textTertiary) }
            VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
                Text(title).font(Theme.Typeface.body).foregroundStyle(Theme.text)
                if !detail.isEmpty { Text(detail).font(Theme.Typeface.md).foregroundStyle(warn ? Theme.state(.needsYou) : Theme.textTertiary) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            IconButton(.close, label: label, size: .sm, action: remove).disabled(asker.busy)
        }
        .padding(.leading, Theme.Layout.rowHorizontal)
        .padding(.trailing, Theme.Space.s1)
        .padding(.vertical, Theme.Space.s2)
        .frame(minHeight: Theme.Layout.rowMin)
    }

    @ViewBuilder private func uses(_ bot: Bot) -> some View {
        Group {
            RowGroup {
                switchRow(.github, "GitHub", nil, on: bot.github) { asker.ask(bot, .github($0), on: host) }
            }
            let keys = keys ?? bot.keys
            if !keys.isEmpty {
                RowGroup {
                    ForEach(Array(keys.enumerated()), id: \.element.id) { i, key in
                        if i > 0 { Hairline() }
                        switchRow(.key, key.name, key.host, on: bot.keys.contains { $0.id == key.id }) { asker.ask(bot, .key(key.id, on: $0), on: host) }
                    }
                }
            }
            BotHint("It can use a key but never see it.", icon: .lock)
        }
        .disabled(asker.busy)
        .task { await host.connection.followKeys { all in await MainActor.run { keys = all } } }
    }

    private func switchRow(_ icon: IconName, _ title: String, _ detail: String?, on: Bool, change: @escaping (Bool) -> Void) -> some View {
        Toggle(isOn: Binding(get: { on }, set: change)) {
            HStack(spacing: Theme.Space.s3) {
                Icon(icon).foregroundStyle(Theme.textSecondary)
                VStack(alignment: .leading, spacing: 0) {
                    Text(title).font(Theme.Typeface.body).foregroundStyle(Theme.text)
                    if let detail { Text(detail).font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary) }
                }
            }
        }
        .padding(.horizontal, Theme.Layout.rowHorizontal)
        .frame(minHeight: Theme.Layout.rowMin)
    }
}

/// How often it ran: a square a day, in its own colour.
private struct BotMonth: View {
    let usage: BotUsage
    let look: BotLook

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s4) {
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.s2) {
                Text("\(usage.runs)").font(Theme.Typeface.largeTitle).monospacedDigit().foregroundStyle(Theme.text)
                Text("\(usage.runs == 1 ? "run" : "runs") in \(usage.month)").font(Theme.Typeface.md).foregroundStyle(Theme.textTertiary)
            }
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: Theme.Space.s1), count: 7), spacing: Theme.Space.s1) {
                ForEach(-usage.before ..< usage.length, id: \.self) { day in
                    if day < 0 { Color.clear } else { square(day) }
                }
            }
        }
        .padding(Theme.Space.s4)
        .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous))
    }

    private func square(_ day: Int) -> some View {
        let hue = BotFigures.hue(look)
        let level = usage.level(day)
        let past = day < usage.days.count
        return Text("\(day + 1)")
            .font(Theme.Typeface.md)
            .monospacedDigit()
            .foregroundStyle(!past ? Theme.textDisabled : level == 4 ? Theme.paint(hue.dark) : level == 0 ? Theme.textTertiary : Theme.onAction)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.tile)
            .background {
                if past {
                    RoundedRectangle(cornerRadius: Theme.Radius.sm, style: .continuous)
                        .fill(level == 0 ? Theme.hover : Theme.paint(level == 4 ? hue.light : hue.mid).opacity(Theme.dayTones[level]))
                }
            }
            .accessibilityLabel(past ? "\(usage.month) \(day + 1), \(usage.days[day]) runs" : "\(usage.month) \(day + 1)")
    }
}
