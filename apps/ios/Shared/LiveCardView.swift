import AftermathDesign
import AftermathKit
import SwiftUI

/// The Live Activity on the lock screen, and its preview in Settings.
struct LiveCardView: View {
    let card: LiveCard
    var acts = true

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Layout.cardGap) {
            if case let .list(threads, _) = card.body {
                LiveListHeader(card: card)
                LiveRows(threads: threads, offline: card.offline, at: card.at)
            } else {
                HStack(spacing: Theme.Space.s3) {
                    AppTile()
                    LiveWords(card: card)
                    Spacer(minLength: 0)
                    LiveTrailing(card: card)
                }
                LiveBar(card: card)
                if acts, !card.offline { LiveButtons(card: card) }
            }
            if card.offline {
                Text("Last heard at \(card.at, format: .dateTime.hour().minute())")
                    .font(Theme.Typeface.sm)
                    .foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(.horizontal, Theme.Space.s4)
        .padding(.vertical, Theme.Layout.rowVertical)
        // The lock screen gives it 160 points and no more.
        .dynamicTypeSize(...DynamicTypeSize.large)
    }
}

/// The app's icon, small.
struct AppTile: View {
    var body: some View {
        AftermathMark(color: Theme.Chrome.appTileInk)
            .padding(Theme.Space.s2)
            .frame(width: Theme.Size.liveTile, height: Theme.Size.liveTile)
            .background(Theme.Chrome.appTile, in: RoundedRectangle(cornerRadius: Theme.Radius.tile, style: .continuous))
    }
}

struct LiveWords: View {
    let card: LiveCard

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.s0_5) {
            Text(card.title).font(Theme.Typeface.md.weight(.bold)).foregroundStyle(Theme.text)
            Text(card.line).font(Theme.Typeface.base).foregroundStyle(Theme.textSecondary)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }
}

/// How long it has worked, or how it stands.
struct LiveTrailing: View {
    let card: LiveCard

    var body: some View {
        if card.offline {
            badge(.offline, fill: Theme.hover, ink: Theme.textSecondary)
        } else if case let .one(thread) = card.body {
            switch thread.state {
            case .working: Clock(since: thread.start).font(Theme.Typeface.body).foregroundStyle(Theme.text)
            case .needs: badge(.ask, fill: Theme.state(.needsYou), ink: Theme.ink, label: "Needs you")
            case .done: badge(.check, fill: Theme.state(.done), ink: Theme.ink, label: "Done")
            case .failed: badge(.close, fill: Theme.state(.failed), ink: Theme.ink, label: "Failed")
            }
        } else if case .hidden = card.body, card.needs > 0 {
            badge(.ask, fill: Theme.state(.needsYou), ink: Theme.ink)
        }
    }

    private func badge(_ icon: IconName, fill: Color, ink: Color, label: String? = nil) -> some View {
        Icon(icon, size: .sm, weight: icon == .ask || icon == .offline ? .fill : .regular, label: label)
            .foregroundStyle(ink)
            .frame(width: Theme.Size.liveBadge, height: Theme.Size.liveBadge)
            .background(Circle().fill(fill))
    }
}

/// A clock that iOS keeps going by itself.
struct Clock: View {
    let since: Date

    var body: some View {
        Text(timerInterval: since ... since.addingTimeInterval(Self.longest), countsDown: false)
            .monospacedDigit()
            .multilineTextAlignment(.trailing)
            // It would take all the room there is.
            .frame(maxWidth: Theme.Size.liveClock, alignment: .trailing)
    }

    private static let longest: TimeInterval = 24 * 60 * 60
}

/// How far along the one thread is, when that is known.
struct LiveBar: View {
    let card: LiveCard

    var body: some View {
        if case let .one(thread) = card.body, thread.state == .working || card.offline, let step = thread.step {
            Meter(fraction: step.fraction, color: card.offline ? Theme.textDisabled : Theme.state(.working))
                .frame(height: Theme.Space.s2)
                .accessibilityLabel(step.words)
        }
    }
}

struct Meter: View {
    let fraction: Double
    let color: Color

    var body: some View {
        GeometryReader { geo in
            Capsule().fill(Theme.pressed)
            Capsule().fill(color).frame(width: max(geo.size.width * fraction, geo.size.height))
        }
    }
}

/// "3 threads", "1 needs you".
struct LiveListHeader: View {
    let card: LiveCard

    var body: some View {
        HStack(spacing: Theme.Space.s2) {
            AftermathMark().frame(width: Theme.Size.state, height: Theme.Size.state)
            Text(card.title).font(Theme.Typeface.md.weight(.bold)).foregroundStyle(Theme.text)
            Spacer(minLength: 0)
            Text(card.line)
                .font(Theme.Typeface.base)
                .foregroundStyle(card.offline ? Theme.textSecondary : Theme.state(.needsYou))
        }
        .lineLimit(1)
    }
}

struct LiveRows: View {
    let threads: [GlanceThread]
    let offline: Bool
    let at: Date

    var body: some View {
        ForEach(threads) { thread in
            HStack(spacing: Theme.Space.s2) {
                GlanceMark(state: thread.state, quiet: offline && !thread.ended)
                Text(thread.title).foregroundStyle(offline ? Theme.textTertiary : Theme.text)
                Spacer(minLength: Theme.Space.s2)
                trailing(thread).foregroundStyle(Theme.textTertiary)
            }
            .font(Theme.Typeface.base.weight(.medium))
            .lineLimit(1)
        }
    }

    @ViewBuilder private func trailing(_ thread: GlanceThread) -> some View {
        switch thread.state {
        case .working where !offline: Clock(since: thread.start)
        case .working: EmptyView()
        case .needs: Text(Ago.short(thread.start, now: at))
        case .done: Text("Done")
        case .failed: Text("Failed")
        }
    }
}

/// How a thread stands, in a row: the hand, the ring, the check.
struct GlanceMark: View {
    let state: GlanceThread.State
    /// It is not known whether it still does.
    var quiet = false

    var body: some View {
        if quiet {
            Icon(.clock, size: .sm).foregroundStyle(Theme.textTertiary)
        } else {
            switch state {
            case .needs: Icon(.ask, size: .sm, weight: .fill, label: "Needs you").foregroundStyle(Theme.state(.needsYou))
            case .working: Icon(.running, size: .sm, label: "Working").foregroundStyle(Theme.state(.working))
            case .done: Icon(.success, size: .sm, weight: .fill, label: "Done").foregroundStyle(Theme.state(.done))
            case .failed: Icon(.failed, size: .sm, weight: .fill, label: "Failed").foregroundStyle(Theme.state(.failed))
            }
        }
    }
}

/// What can be done about it from here, and Open.
struct LiveButtons: View {
    let card: LiveCard

    var body: some View {
        if case let .one(thread) = card.body {
            VStack(spacing: Theme.Space.s2) {
                HStack(spacing: Theme.Space.s2) { buttons(thread) }
                if case .choose = card.buttons {
                    Link("Answer in the app", destination: link(thread))
                        .font(Theme.Typeface.sm)
                        .foregroundStyle(Theme.textSecondary)
                }
            }
        }
    }

    @ViewBuilder private func buttons(_ thread: GlanceThread) -> some View {
        switch card.buttons {
        case .none: open(thread)
        case .open: open(thread)
        case .stop:
            act("Stop", .stop, thread, ink: Theme.status(.danger).fg)
            open(thread)
        case let .allow(requestId):
            act("Don't allow", .deny(requestId: requestId), thread)
            act("Allow", .allow(requestId: requestId), thread, main: true)
        case let .choose(requestId, choices):
            ForEach(choices.indices, id: \.self) { index in
                act(choices[index], .choose(requestId: requestId, index: index), thread)
            }
        case .review:
            Link(destination: link(thread, review: true)) { LivePill("Review changes") }
            open(thread)
        case let .retry(turnId):
            Link(destination: link(thread)) { LivePill("Open") }
            act("Try again", .retry(turnId: turnId), thread, main: true)
        }
    }

    private func link(_ thread: GlanceThread, review: Bool = false) -> URL {
        AppLink.thread(hostId: card.hostId, threadId: thread.id, review: review).url
    }

    private func open(_ thread: GlanceThread) -> some View {
        Link(destination: link(thread)) { LivePill("Open", main: true) }
    }

    private func act(_ words: String, _ act: LockAct, _ thread: GlanceThread, ink: Color? = nil, main: Bool = false) -> some View {
        Button(intent: LockIntent(hostId: card.hostId, threadId: thread.id, act: act)) { LivePill(words, ink: ink, main: main) }
            .buttonStyle(.plain)
    }
}

struct LivePill: View {
    let words: String
    let ink: Color?
    let main: Bool

    init(_ words: String, ink: Color? = nil, main: Bool = false) {
        self.words = words
        self.ink = ink
        self.main = main
    }

    var body: some View {
        Text(words)
            .font(Theme.Typeface.md.weight(.bold))
            .foregroundStyle(ink ?? (main ? Theme.onAction : Theme.text))
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .padding(.horizontal, Theme.Space.s2)
            .frame(maxWidth: .infinity, minHeight: Theme.Size.liveButton)
            .background(Capsule().fill(main ? Theme.action : Theme.pressed))
    }
}
