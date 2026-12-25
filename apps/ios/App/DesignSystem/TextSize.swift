import AftermathDesign
import SwiftUI

/// Puts the reader's text size (Settings, or a thread's menu) in the environment.
struct ReadsAtMessageSize: ViewModifier {
    @AppStorage(MessageSizeSetting.stopKey) private var stop = MessageText.standard
    @AppStorage(MessageSizeSetting.matchKey) private var match: Bool?
    @Environment(\.dynamicTypeSize) private var type

    func body(content: Content) -> some View {
        content.environment(\.messageSize, MessageSizeSetting.matches(match, type) ? MessageText.phone(type) : MessageText.size(stop))
    }
}

enum MessageSizeSetting {
    static let stopKey = "MessageTextStop"
    static let matchKey = "MessageTextMatchesPhone"

    /// Off unless switched on; on by itself for the accessibility sizes, which are larger than ours.
    static func matches(_ chosen: Bool?, _ type: DynamicTypeSize) -> Bool { chosen ?? type.isAccessibilitySize }
}

extension View {
    func readsAtMessageSize() -> some View { modifier(ReadsAtMessageSize()) }
}

/// The text size sheet: a slider over seven stops, and the iPhone's own size instead. The thread
/// behind it changes while the knob moves.
struct TextSizeSheet: View {
    @AppStorage(MessageSizeSetting.stopKey) private var stop = MessageText.standard
    @AppStorage(MessageSizeSetting.matchKey) private var match: Bool?
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.dismiss) private var dismiss

    private var matches: Bool { MessageSizeSetting.matches(match, type) }

    var body: some View {
        FittedSheet {
            SheetHeader("Text size") { dismiss() }
            VStack(spacing: Theme.Space.s4) {
                HStack(spacing: Theme.Space.s4) {
                    Text("A").font(Theme.Typeface.body.weight(.bold))
                    StopSlider(
                        value: $stop, count: MessageText.stops.count, label: "Text size", spoken: MessageText.name(stop),
                        fill: Theme.iconMuted, dots: true
                    )
                    .accessibilityIdentifier("text-size-slider")
                    Text("A").font(Theme.Typeface.largeTitle)
                }
                .foregroundStyle(Theme.text)
                Text(MessageText.name(stop))
                    .font(Theme.Typeface.md.weight(.semibold))
                    .foregroundStyle(Theme.textSecondary)
            }
            .opacity(matches ? Theme.dimmedOpacity : 1)
            .disabled(matches)
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s2)
            RowGroup(fill: Theme.hover) {
                Toggle(isOn: Binding(get: { matches }, set: { match = $0 })) {
                    HStack(spacing: Theme.Space.s3) {
                        Icon(.phone).foregroundStyle(Theme.textSecondary)
                        Text("Match iPhone text size").font(Theme.Typeface.body.weight(.semibold)).foregroundStyle(Theme.text)
                    }
                }
                .padding(.horizontal, Theme.Layout.rowHorizontal)
                .frame(minHeight: Theme.Layout.rowMin)
                .accessibilityIdentifier("text-size-match")
            }
            .padding(.horizontal, Theme.Layout.screenEdge)
            .padding(.vertical, Theme.Space.s3)
        }
        .presentationBackgroundInteraction(.enabled)
    }
}

/// A slider with a few stops: the track fills up to its knob.
struct StopSlider: View {
    @Binding var value: Int
    let count: Int
    let label: String
    let spoken: String
    var fill: Color = Theme.avatar
    var dots = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GeometryReader { geo in
            let side = geo.size.height
            let run = geo.size.width - side
            let step = count > 1 ? run / CGFloat(count - 1) : 0
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.hover)
                Capsule().fill(fill).frame(width: side + step * CGFloat(value))
                if dots {
                    ForEach(0 ..< count, id: \.self) { i in
                        Circle().fill(Theme.textTertiary)
                            .frame(width: Theme.Space.s1, height: Theme.Space.s1)
                            .offset(x: side / 2 + step * CGFloat(i) - Theme.Space.s0_5)
                    }
                }
                Circle().fill(Theme.knob)
                    .padding(Theme.Space.s1)
                    .frame(width: side, height: side)
                    .offset(x: step * CGFloat(value))
            }
            .contentShape(Capsule())
            .gesture(DragGesture(minimumDistance: 0).onChanged { g in
                guard step > 0 else { return }
                let stop = min(max(Int(((g.location.x - side / 2) / step).rounded()), 0), count - 1)
                guard stop != value else { return }
                withThemeAnimation(Theme.Motion.ease(Theme.Motion.fast), reduceMotion: reduceMotion) { value = stop }
            })
        }
        .frame(height: Theme.Size.slider)
        .sensoryFeedback(.selection, trigger: value)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue(spoken)
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: value = min(value + 1, count - 1)
            case .decrement: value = max(value - 1, 0)
            @unknown default: break
            }
        }
    }
}
