import AftermathDesign
import AftermathKit
import SwiftUI
import VisionKit

/// "Add a Mac" (spec §5.3): scan the Mac's QR (or enter its link), compare the code, approve on the
/// Mac.
struct PairView: View {
    let flow: PairFlow
    @Environment(\.dismiss) private var dismiss
    @State private var pasted = ""
    @State private var entering = false
    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            SheetHeader("Add a Mac", identifier: "pair-close") {
                if flow.phase != .done { flow.cancel() }
                dismiss()
            }
            content
                .padding(.horizontal, Theme.Layout.screenEdge)
                .padding(.bottom, Theme.Space.s4)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .appSheet()
        .interactiveDismissDisabled(isBusy)
        // Debug only: the design snapshots' forced scheme reaches this sheet too.
        .preferredColorScheme(AftermathApp.testColorScheme)
    }

    var isBusy: Bool {
        switch flow.phase {
        case .connecting, .code, .waitingForApproval: return true
        default: return false
        }
    }

    private var tile: MacTile { MacTile(kind: MacKind(name: flow.hostName), fill: Theme.state(.working)) }

    @ViewBuilder var content: some View {
        switch flow.phase {
        case .scan:
            scan
        case .connecting:
            PairStep {
                tile
                title("Reaching \(flow.hostName)")
                StateShape(.working, size: Theme.Size.pairWait)
            }
        case let .code(code):
            PairStep {
                tile
                title("Does \(flow.hostName) show this code?")
                CodeText(code: code)
            } actions: {
                PrimaryButton("Yes, it matches", fullWidth: true) { flow.codesMatch() }
                    .accessibilityIdentifier("codes-match")
                SecondaryButton("No, it's different", tone: .danger, fullWidth: true) { flow.codesDontMatch() }
                    .accessibilityIdentifier("codes-dont-match")
            }
        case let .waitingForApproval(code):
            PairStep {
                tile
                title("Tap Allow on \(flow.hostName)").accessibilityIdentifier("approve-on-host")
                CodeText(code: code).opacity(Theme.dimmedOpacity)
                StateShape(.working, size: Theme.Size.pairWait)
            }
        case .done:
            PairStep {
                MacTile(kind: MacKind(name: flow.hostName), fill: Theme.state(.working), badge: .check)
                title(flow.hostName.prefix(1).uppercased() + flow.hostName.dropFirst() + " is paired").accessibilityIdentifier("paired")
            } actions: {
                PrimaryButton("Done", fullWidth: true) { dismiss() }
            }
        case let .failed(why):
            PairStep {
                StateShape(.failed, size: Theme.Size.emptyShape)
                Text(why)
                    .font(Theme.Typeface.body.weight(.semibold))
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("pair-failed")
            } actions: {
                PrimaryButton("Try again", fullWidth: true) { flow.retry() }
            }
        }
    }

    private func title(_ words: String) -> some View {
        Text(words)
            .font(Theme.Typeface.display)
            .foregroundStyle(Theme.text)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// The scan step: the scanner's frame, then "Enter the code", which opens the manual field (the
    /// host has no short-code entry yet: it takes the pairing link).
    private var scan: some View {
        ScrollView {
            VStack(spacing: Theme.Space.s5) {
                ScannerFrame(looking: QRScanner.isAvailable) {
                    if QRScanner.isAvailable {
                        QRScanner { flow.use($0) }
                            .accessibilityIdentifier("pair-scanner")
                    } else {
                        ScanPlaceholder()
                    }
                }
                if entering {
                    HStack(spacing: Theme.Space.s2) {
                        TextField("aftermath://pair?…", text: $pasted)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .focused($fieldFocused)
                            .submitLabel(.go)
                            .onSubmit { if !pasted.isEmpty { flow.use(pasted) } }
                            .themedField()
                            .accessibilityIdentifier("pair-link-field")
                        PrimaryButton("Pair", size: .large) { flow.use(pasted) }
                            .disabled(pasted.isEmpty)
                            .accessibilityIdentifier("pair-link-go")
                    }
                    .transition(.opacity)
                } else {
                    SecondaryButton("Enter the code", icon: .keyboard, fullWidth: true) {
                        entering = true
                        fieldFocused = true
                    }
                    .accessibilityIdentifier("pair-enter-code")
                }
            }
            .padding(.top, Theme.Space.s2)
            .themeAnimation(Theme.Motion.ease(), value: entering)
        }
        .scrollBounceBehavior(.basedOnSize)
    }
}

/// A pairing step: its parts centred in the sheet and its actions at the bottom. Scrolls at large
/// Dynamic Type sizes instead of clipping.
private struct PairStep<Content: View, Actions: View>: View {
    @ViewBuilder let content: Content
    @ViewBuilder let actions: Actions

    init(@ViewBuilder content: () -> Content, @ViewBuilder actions: () -> Actions = { EmptyView() }) {
        self.content = content()
        self.actions = actions()
    }

    var body: some View {
        GeometryReader { proxy in
            ScrollView {
                VStack(spacing: Theme.Space.s4) {
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: Theme.Size.pairGap) { content }
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: Theme.Size.stepActionGap) { actions }
                }
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/// The scanner's frame: the camera (or its stand-in) under four corner marks and what it does.
private struct ScannerFrame<Content: View>: View {
    let looking: Bool
    @ViewBuilder let content: Content

    var body: some View {
        ZStack {
            content
            ScanCorners()
                .stroke(Theme.Chrome.scanPaper, style: StrokeStyle(lineWidth: Theme.Size.scanViewfinderStroke, lineCap: .round))
                .frame(width: Theme.Size.scanViewfinder, height: Theme.Size.scanViewfinder)
                .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity)
        .frame(height: Theme.Size.scannerFrame)
        .background(Theme.Chrome.scanner)
        .overlay(alignment: .bottom) {
            HStack(spacing: Theme.Space.s2) {
                if looking { Spinner() }
                Text(looking ? "Looking for the code" : "Scan it with the Camera app")
                    .font(Theme.Typeface.md.weight(.semibold))
                    .foregroundStyle(Theme.Chrome.scanPaper)
            }
            .padding(.bottom, Theme.Space.s5)
            .accessibilityElement(children: .combine)
        }
        .clipShape(CardShape())
    }
}

/// Four rounded corners of a square.
private struct ScanCorners: Shape {
    func path(in rect: CGRect) -> Path {
        let arm = rect.width * 0.16
        let r = rect.width * 0.09
        var p = Path()
        for turn in 0 ..< 4 {
            var corner = Path()
            corner.move(to: CGPoint(x: -rect.width / 2, y: -rect.height / 2 + arm))
            corner.addLine(to: CGPoint(x: -rect.width / 2, y: -rect.height / 2 + r))
            corner.addQuadCurve(to: CGPoint(x: -rect.width / 2 + r, y: -rect.height / 2), control: CGPoint(x: -rect.width / 2, y: -rect.height / 2))
            corner.addLine(to: CGPoint(x: -rect.width / 2 + arm, y: -rect.height / 2))
            p.addPath(corner, transform: CGAffineTransform(translationX: rect.midX, y: rect.midY).rotated(by: .pi / 2 * CGFloat(turn)))
        }
        return p
    }
}

/// What the frame shows where there is no camera scanner (the simulator, an older iPhone): a QR code
/// on paper, tilted.
private struct ScanPlaceholder: View {
    var body: some View {
        RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous)
            .fill(Theme.Chrome.scanPaper)
            .frame(width: Theme.Size.scanPaper, height: Theme.Size.scanPaper)
            .overlay {
                Icon(.scan, size: .illustration)
                    .scaleEffect(Theme.Size.scanGlyphScale)
                    .foregroundStyle(Theme.Chrome.scanInk)
            }
            .rotationEffect(.degrees(Theme.Size.scanTilt))
            .accessibilityHidden(true)
    }
}

/// The comparison code: a tile per digit, a wider gap in the middle of six.
struct CodeText: View {
    let code: String

    private var halfway: Int? { code.count == 6 ? 3 : nil }

    var body: some View {
        HStack(spacing: Theme.Space.s1_5) {
            ForEach(Array(code.enumerated()), id: \.offset) { i, digit in
                Text(String(digit))
                    .font(Theme.Typeface.codeDigit)
                    .monospacedDigit()
                    .foregroundStyle(Theme.text)
                    .frame(maxWidth: Theme.Size.codeTile.width, minHeight: Theme.Size.codeTile.height)
                    .background(Theme.pressed, in: RoundedRectangle(cornerRadius: Theme.Radius.lg, style: .continuous))
                    .padding(.leading, i == halfway ? Theme.Space.s2 : 0)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(code.map(String.init).joined(separator: " "))
        .accessibilityIdentifier("pair-code")
    }
}

/// VisionKit's scanner, QR codes only; the first `aftermath://` payload wins.
struct QRScanner: UIViewControllerRepresentable {
    let found: (String) -> Void

    @MainActor static var isAvailable: Bool {
        DataScannerViewController.isSupported && DataScannerViewController.isAvailable
    }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        controller.stopScanning()
    }

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let found: (String) -> Void
        var done = false

        init(found: @escaping (String) -> Void) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            guard !done else { return }
            for item in items {
                if case let .barcode(code) = item, let text = code.payloadStringValue, text.hasPrefix("aftermath://") {
                    done = true
                    scanner.stopScanning()
                    found(text)
                    return
                }
            }
        }
    }
}
