import SwiftUI

/// The size a thread's words are read at: seven stops the reader picks from, 19 pt unless changed.
/// Everything in a thread (steps, cards, the composer) is a share of it.
public enum MessageText {
    public static let stops: [CGFloat] = [15, 17, 19, 21, 24, 27, 31]
    public static let names = ["Smallest", "Small", "Default", "Large", "Larger", "Extra large", "Largest"]
    public static let standard = 2

    public static func size(_ stop: Int) -> CGFloat { stops[min(max(stop, 0), stops.count - 1)] }
    public static func name(_ stop: Int) -> String { names[min(max(stop, 0), names.count - 1)] }

    /// The body size iOS uses at a Dynamic Type size.
    public static func phone(_ type: DynamicTypeSize) -> CGFloat {
        switch type {
        case .xSmall: return 14
        case .small: return 15
        case .medium: return 16
        case .large: return 17
        case .xLarge: return 19
        case .xxLarge: return 21
        case .xxxLarge: return 23
        case .accessibility1: return 28
        case .accessibility2: return 33
        case .accessibility3: return 40
        case .accessibility4: return 47
        default: return 53
        }
    }

    public enum Role {
        /// The words themselves, a bubble, the composer.
        case body
        /// A heading in the agent's words.
        case heading
        /// A step, a card's title.
        case step
        /// "Worked for 1m 12s", what runs now.
        case worked
        /// A line under a title.
        case sub
        /// A time.
        case meta
        case button

        public var share: CGFloat {
            switch self {
            case .body: return 1
            case .heading: return 1.2
            case .step: return 0.92
            case .worked: return 0.86
            case .sub: return 0.84
            case .meta: return 0.8
            case .button: return 0.89
            }
        }
    }

    /// Room added between lines: 1.47 lines for the agent's words, 1.37 in a bubble.
    public static let proseLeading: CGFloat = 0.27
    public static let bubbleLeading: CGFloat = 0.17
}

private struct MessageSizeKey: EnvironmentKey {
    static let defaultValue: CGFloat = MessageText.size(MessageText.standard)
}

public extension EnvironmentValues {
    var messageSize: CGFloat {
        get { self[MessageSizeKey.self] }
        set { self[MessageSizeKey.self] = newValue }
    }
}

private struct MessageFont: ViewModifier {
    let role: MessageText.Role
    let weight: Font.Weight
    let mono: Bool
    let leading: CGFloat
    @Environment(\.messageSize) private var size

    func body(content: Content) -> some View {
        content
            .font(.system(size: size * role.share, weight: weight, design: mono ? .monospaced : .rounded))
            .lineSpacing(size * leading)
    }
}

public extension View {
    /// A font that follows the thread's text size.
    func messageFont(_ role: MessageText.Role = .body, weight: Font.Weight = .regular, mono: Bool = false, leading: CGFloat = 0) -> some View {
        modifier(MessageFont(role: role, weight: weight, mono: mono, leading: leading))
    }
}
