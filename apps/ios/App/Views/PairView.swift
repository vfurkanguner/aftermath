import AftermathDesign
import AftermathKit
import SwiftUI
import VisionKit

/// "Add a Mac" (spec §5.3): scan the Mac's QR (or open its link), compare the code, approve on the Mac.
struct PairView: View {
    let flow: PairFlow
    @Environment(\.dismiss) private var dismiss
    @State private var pasted = ""

    var body: some View {
        NavigationStack {
            content
                .padding(.horizontal, Theme.Space.s5)
                .padding(.top, Theme.Space.s2)
                .padding(.bottom, Theme.Space.s4)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .themedScreen()
                .navigationTitle("Add a Mac")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(flow.phase == .done ? "Done" : "Cancel") {
                            if flow.phase != .done { flow.cancel() }
                            dismiss()
                        }
                        .accessibilityIdentifier("pair-close")
                    }
                }
        }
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

    @ViewBuilder var content: some View {
        switch flow.phase {
        case .scan:
            ScrollView {
                VStack(spacing: Theme.Space.s4) {
                    ScannerFrame {
                        if QRScanner.isAvailable {
                            QRScanner { flow.use($0) }
                                .accessibilityIdentifier("pair-scanner")
                        } else {
                            ScanPlaceholder()
                        }
                    }
                    if QRScanner.isAvailable {
                        Text("Point the camera at the code on your Mac: Settings → Remote access → Pair a phone.")
                            .font(Theme.Typeface.base)
                            .foregroundStyle(Theme.textMuted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, Theme.Space.s2)
                    } else {
                        VStack(spacing: Theme.Space.s1) {
                            Text("Scan with the Camera app")
                                .font(Theme.Typeface.title)
                                .foregroundStyle(Theme.text)
                                .accessibilityAddTraits(.isHeader)
                            Text("On your Mac: Settings → Remote access → Pair a phone. Scan its code with the Camera app, or paste the link below.")
                                .font(Theme.Typeface.base)
                                .foregroundStyle(Theme.textMuted)
                        }
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, Theme.Space.s2)
                    }
                    HStack(spacing: Theme.Space.s2) {
                        TextField("aftermath://pair?…", text: $pasted)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.system(.subheadline, design: .monospaced))
                            .themedField()
                            .accessibilityIdentifier("pair-link-field")
                        SecondaryButton("Pair", size: .large) { flow.use(pasted) }
                            .disabled(pasted.isEmpty)
                            .accessibilityIdentifier("pair-link-go")
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
        case .connecting:
            PairStep {
                Spinner(tone: .running)
                Text("Reaching \(flow.hostName)…").font(Theme.Typeface.md).foregroundStyle(Theme.textMuted)
            }
        case let .code(code):
            PairStep {
                Text("Check that \(flow.hostName) shows the same code")
                    .font(Theme.Typeface.display)
                    .foregroundStyle(Theme.text)
                CodeText(code: code)
            } actions: {
                PrimaryButton("Codes match", icon: .approve, fullWidth: true) { flow.codesMatch() }
                    .accessibilityIdentifier("codes-match")
                SecondaryButton("Codes don't match", icon: .deny, tone: .danger, fullWidth: true) { flow.codesDontMatch() }
                    .accessibilityIdentifier("codes-dont-match")
            }
        case let .waitingForApproval(code):
            PairStep {
                CodeText(code: code).opacity(Theme.dimmedOpacity)
                Spinner(tone: .running)
                Text("Approve on \(flow.hostName)")
                    .font(Theme.Typeface.display)
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("approve-on-host")
                Text("On \(flow.hostName), a window asks to let this iPhone in.")
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textMuted)
            }
        case .done:
            PairStep {
                Icon(.success, size: .illustration, weight: .fill)
                    .scaleEffect(doneScale)
                    .frame(height: IconSize.illustration.rawValue * doneScale)
                    .foregroundStyle(Theme.status(.success).fg)
                Text("Paired with \(flow.hostName)")
                    .font(Theme.Typeface.display)
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("paired")
                Text("Its chats and boards are on this iPhone now.")
                    .font(Theme.Typeface.base)
                    .foregroundStyle(Theme.textMuted)
            } actions: {
                PrimaryButton("Done", fullWidth: true) { dismiss() }
            }
        case let .failed(why):
            PairStep {
                Icon(.warning, size: .illustration, weight: .duotone).foregroundStyle(Theme.status(.warning).fg)
                Text(why)
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("pair-failed")
            } actions: {
                SecondaryButton("Try again", icon: .refresh, fullWidth: true) { flow.retry() }
            }
        }
    }
}

/// The done check: 72 pt from the 48 pt illustration glyph.
private let doneScale: CGFloat = 1.5

/// A pairing step (`iOS-PairCode.html`): its parts centred in the sheet, 26 pt apart, and its
/// actions at the bottom, 10 pt apart. Scrolls at large Dynamic Type sizes instead of clipping.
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
                    VStack(spacing: 26) { content }
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                    Spacer(minLength: Theme.Space.s4)
                    VStack(spacing: 10) { actions }
                }
                .frame(maxWidth: .infinity, minHeight: proxy.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/// The scanner's frame (`iOS-PairScan.html`): 360 pt tall, radius 28, continuous corners, on a soft
/// dark radial (the camera's own picture covers it once it runs).
private struct ScannerFrame<Content: View>: View {
    @ViewBuilder let content: Content

    private static var height: CGFloat { 360 }
    private static var center: Color { Color(red: 0x3A / 255, green: 0x3A / 255, blue: 0x3C / 255) }
    private static var edge: Color { Color(red: 0x14 / 255, green: 0x14 / 255, blue: 0x16 / 255) }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.sheet, style: .continuous)
        ZStack { content }
            .frame(maxWidth: .infinity)
            .frame(height: Self.height)
            .background(RadialGradient(colors: [Self.center, Self.edge], center: UnitPoint(x: 0.5, y: 0.4), startRadius: 0, endRadius: Self.height * 0.7))
            .clipShape(shape)
            .environment(\.colorScheme, .dark)
    }
}

/// What the frame shows where there is no camera scanner (the simulator, an older iPhone): a QR code
/// on paper, tilted, in a white viewfinder.
private struct ScanPlaceholder: View {
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: Theme.Radius.field, style: .continuous)
                .fill(Color(white: 0.95))
                .frame(width: 150, height: 150)
                .overlay {
                    Icon(.scan, size: .illustration)
                        .scaleEffect(2.4)
                        .foregroundStyle(Color(white: 0.07))
                }
                .shadow(color: .black.opacity(0.5), radius: 15, y: 10)
            RoundedRectangle(cornerRadius: Theme.Space.s5, style: .continuous)
                .strokeBorder(Color(white: 0.96), lineWidth: 3)
                .frame(width: 172, height: 172)
        }
        .rotationEffect(.degrees(-4))
        .offset(y: -Theme.Space.s3)
        .accessibilityHidden(true)
    }
}

/// The comparison code (Calm): large mono, 6 digits as "482 913", on an elevated tile, radius 20.
struct CodeText: View {
    let code: String
    @ScaledMetric(relativeTo: .largeTitle) private var size: CGFloat = 40

    var body: some View {
        Text(code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code)
            .font(.system(size: size, weight: .semibold, design: .monospaced))
            .tracking(4)
            .monospacedDigit()
            .foregroundStyle(Theme.text)
            .lineLimit(1)
            .minimumScaleFactor(0.5)
            .padding(.horizontal, 28)
            .padding(.vertical, 14)
            .background(Theme.elevated, in: RoundedRectangle(cornerRadius: Theme.Space.s5, style: .continuous))
            // The elevated tile on a light sheet is white on white: its hairline edge shows it.
            .overlay(RoundedRectangle(cornerRadius: Theme.Space.s5, style: .continuous).strokeBorder(Theme.border, lineWidth: Theme.hairline))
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
