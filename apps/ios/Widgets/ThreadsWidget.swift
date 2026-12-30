import AftermathDesign
import AftermathKit
import SwiftUI
import WidgetKit

struct BoardEntry: TimelineEntry {
    let date: Date
    let board: WidgetBoard
    let look: LockLook
}

struct BoardProvider: TimelineProvider {
    /// The widget gallery's own example.
    private static func example(_ now: Date) -> WidgetBoard {
        func thread(_ id: String, _ title: String, _ state: GlanceThread.State, _ minutes: Double) -> GlanceThread {
            GlanceThread(id: id, title: title, state: state, since: (now.timeIntervalSince1970 - minutes * 60) * 1000, step: state == .working ? .init(done: 5, of: 13, unit: "step") : nil)
        }
        let threads = [thread("1", "Push the release branch", .needs, 0), thread("2", "Compare the two models", .working, 2), thread("3", "Test the checkout", .done, 4)]
        return WidgetBoard(paired: true, glances: [Glance(hostId: "", hostName: "", at: now.timeIntervalSince1970 * 1000, threads: threads, working: 1, needs: 1)], now: now)
    }

    func placeholder(in _: Context) -> BoardEntry {
        BoardEntry(date: .now, board: Self.example(.now), look: LockLook())
    }

    func getSnapshot(in context: Context, completion: @escaping (BoardEntry) -> Void) {
        let now = Date.now
        completion(context.isPreview ? placeholder(in: context) : Self.entries(at: [now])[0])
    }

    func getTimeline(in _: Context, completion: @escaping (Timeline<BoardEntry>) -> Void) {
        completion(Timeline(entries: Self.entries(at: WidgetBoard.moments(from: .now)), policy: .atEnd))
    }

    private static func entries(at moments: [Date]) -> [BoardEntry] {
        let hosts = Shelf.hosts.hosts()
        let glances = hosts.compactMap { Shelf.glances.glance(hostId: $0.hostId) }
        let look = Shelf.glances.look
        return moments.map { BoardEntry(date: $0, board: WidgetBoard(paired: !hosts.isEmpty, glances: glances, now: $0), look: look) }
    }
}

struct ThreadsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "Threads", provider: BoardProvider()) { entry in
            ThreadsWidgetView(entry: entry)
        }
        .configurationDisplayName("Threads")
        .description("What runs now and what needs you.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryCircular, .accessoryRectangular])
    }
}

private struct ThreadsWidgetView: View {
    let entry: BoardEntry
    @Environment(\.widgetFamily) private var family

    private var board: WidgetBoard { entry.board }
    private var loud: Bool { family == .systemSmall && board.paired && board.needs > 0 && board.silence == nil }

    var body: some View {
        Group {
            switch family {
            case .accessoryCircular: LockCircle(board: board)
            case .accessoryRectangular: LockLines(board: board, look: entry.look)
            case .systemSmall: SmallBoard(board: board, now: entry.date, loud: loud)
            default: BoardList(board: board, now: entry.date, large: family == .systemLarge)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.xLarge)
        .containerBackground(loud ? Theme.state(.needsYou) : Theme.elevated, for: .widget)
    }
}

/// One number, or one line when there is nothing to count.
private struct SmallBoard: View {
    let board: WidgetBoard
    let now: Date
    let loud: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top) {
                if !board.paired {
                    Icon(.account, size: .lg).foregroundStyle(Theme.text)
                } else if loud {
                    Icon(.ask, size: .lg, weight: .fill).foregroundStyle(Theme.ink)
                } else {
                    AftermathMark().frame(width: Theme.Size.stateColumn, height: Theme.Size.stateColumn)
                }
                Spacer(minLength: 0)
                if board.silence != nil {
                    Icon(.offline, weight: .fill).foregroundStyle(Theme.textTertiary)
                } else if !loud, board.working > 0 {
                    Icon(.running).foregroundStyle(Theme.state(.working))
                }
            }
            Spacer(minLength: 0)
            words
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .widgetURL(board.needs > 0 ? (board.asking ?? board.rows.first)?.link : nil)
    }

    @ViewBuilder private var words: some View {
        if !board.paired {
            lines("Sign in", "To see your threads")
        } else if let silence = board.silence {
            count(board.needs + board.working, Ago.words(silence.since, now: now), ink: Theme.textTertiary)
        } else if board.needs > 0 {
            count(board.needs, board.needs == 1 ? "needs you" : "need you", ink: Theme.ink)
        } else if board.working > 0 {
            count(board.working, "working", ink: Theme.text)
        } else {
            lines("Nothing running", board.lastEnded.map { "Last one \(Ago.words($0, now: now))" } ?? "")
        }
    }

    private func count(_ n: Int, _ line: String, ink: Color) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(n, format: .number).font(Theme.Typeface.largeTitle).monospacedDigit()
            Text(line).font(Theme.Typeface.base.weight(.medium)).lineLimit(1)
        }
        .foregroundStyle(ink)
    }
}

/// A widget's title and the line under it.
private func lines(_ title: String, _ line: String) -> some View {
    VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
        Text(title).font(Theme.Typeface.md.weight(.bold)).foregroundStyle(Theme.text)
        if !line.isEmpty { Text(line).font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary) }
    }
    .lineLimit(1)
    .minimumScaleFactor(0.8)
}

/// What needs the owner first, then what runs, then what ended.
private struct BoardList: View {
    let board: WidgetBoard
    let now: Date
    let large: Bool

    /// The one answered here, on the large widget.
    private var asking: (row: WidgetBoard.Row, ask: GlanceThread.Ask)? {
        guard large, let row = board.asking, let ask = row.thread.ask else { return nil }
        return (row, ask)
    }

    private var rows: [WidgetBoard.Row] {
        let rest = board.rows.filter { $0.id != asking?.row.id }
        // Quiet ones leave room for the line that says so.
        return Array(rest.prefix(large ? (asking == nil ? 8 : 4) : board.silence == nil ? 3 : 2))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Layout.cardGap) {
            HStack {
                Text(board.silence.map { "No news from \($0.hostName)" } ?? "Threads")
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textSecondary)
                    .lineLimit(1)
                Spacer(minLength: 0)
                AftermathMark().frame(width: Theme.Size.state, height: Theme.Size.state)
            }
            if !board.paired {
                quiet(.account, "Sign in", "To see your threads")
            } else if board.rows.isEmpty {
                quiet(.asleep, "All quiet", "Nothing is running")
            } else {
                if let asking { AskBox(row: asking.row, ask: asking.ask) }
                ForEach(rows) { row in
                    Link(destination: row.link) { BoardRow(row: row, now: now) }
                }
                if let silence = board.silence {
                    Text("Shows what it knew \(Ago.words(silence.since, now: now))")
                        .font(Theme.Typeface.sm)
                        .foregroundStyle(Theme.textTertiary)
                }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func quiet(_ icon: IconName, _ title: String, _ line: String) -> some View {
        HStack(spacing: Theme.Space.s3) {
            Icon(icon, weight: .fill)
                .foregroundStyle(Theme.text)
                .frame(width: Theme.Size.touch, height: Theme.Size.touch)
                .background(Circle().fill(Theme.pressed))
            lines(title, line)
        }
        .padding(.top, Theme.Space.s1)
    }
}

private struct BoardRow: View {
    let row: WidgetBoard.Row
    let now: Date

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            GlanceMark(state: row.thread.state, quiet: row.quiet)
            Text(row.thread.title).foregroundStyle(row.quiet ? Theme.textTertiary : Theme.text)
            Spacer(minLength: Theme.Space.s2)
            if row.thread.state == .working, !row.quiet {
                Clock(since: row.thread.start).foregroundStyle(Theme.textTertiary)
            } else {
                Text(Ago.short(row.quiet ? row.heard : row.thread.start, now: now)).foregroundStyle(Theme.textTertiary)
            }
        }
        .font(Theme.Typeface.md.weight(.medium))
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }
}

/// The thread that waits, with its answers.
private struct AskBox: View {
    let row: WidgetBoard.Row
    let ask: GlanceThread.Ask

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s2) {
            Link(destination: row.link) { lines(row.thread.title, row.thread.words) }
            HStack(spacing: Theme.Space.s2) {
                if let choices = ask.choices {
                    ForEach(choices.indices, id: \.self) { index in
                        button(choices[index], .choose(requestId: ask.requestId, index: index), main: false)
                    }
                } else {
                    button("Don't allow", .deny(requestId: ask.requestId), main: false)
                    button("Allow", .allow(requestId: ask.requestId), main: true)
                }
            }
        }
        .padding(Theme.Space.s3)
        .background(Theme.hover, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
    }

    private func button(_ words: String, _ act: LockAct, main: Bool) -> some View {
        Button(intent: LockIntent(hostId: row.hostId, threadId: row.thread.id, act: act)) { LivePill(words, main: main) }
            .buttonStyle(.plain)
    }
}

// MARK: the lock screen

/// How many need the owner; else how far along the one at work is; else how many work.
private struct LockCircle: View {
    let board: WidgetBoard

    var body: some View {
        ZStack {
            AccessoryWidgetBackground()
            if board.silence == nil, board.needs > 0 {
                VStack(spacing: 0) {
                    Icon(.ask, size: .sm, weight: .fill, label: "Needs you")
                    Text(board.needs, format: .number).font(Theme.Typeface.md.weight(.bold))
                }
            } else if let step = board.lead?.thread.step {
                Gauge(value: step.fraction) {} currentValueLabel: {
                    Text("\(min(step.done + 1, step.of))/\(step.of)")
                }
                .gaugeStyle(.accessoryCircularCapacity)
            } else if board.silence == nil, board.working > 0 {
                VStack(spacing: 0) {
                    Icon(.running, size: .sm, label: "Working")
                    Text(board.working, format: .number).font(Theme.Typeface.md.weight(.bold))
                }
            } else {
                AftermathMark().padding(Theme.Space.s3)
            }
        }
        .widgetURL(board.lead?.link)
    }
}

private struct LockLines: View {
    let board: WidgetBoard
    let look: LockLook

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
            if let silence = board.silence {
                Text("No news from \(silence.hostName)").font(Theme.Typeface.md.weight(.bold))
            } else if let thread = board.lead?.thread {
                Text(look.details ? thread.title : thread.state == .needs ? "A thread needs you" : "A thread is running").font(Theme.Typeface.md.weight(.bold))
                Text(look.details ? thread.words : "Unlock to see it").font(Theme.Typeface.base)
                if look.details, thread.state == .working, let step = thread.step {
                    ProgressView(value: step.fraction)
                }
            } else {
                Text(board.paired ? "All quiet" : "Sign in").font(Theme.Typeface.md.weight(.bold))
                Text(board.paired ? "Nothing is running" : "To see your threads").font(Theme.Typeface.base)
            }
        }
        .lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(board.lead?.link)
    }
}
