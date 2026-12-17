import AftermathDesign
import AftermathKit
import SwiftUI
import VisionKit

/// "Add a Mac" (spec §5.3): scan the Mac's QR (or enter its link), compare the code, approve on the
/// Mac. Calm v2 (`iOS-PairScan.png` … `iOS-PairDone.png`): no instructions, the scanner in its
/// frame with "Looking for the code…" at its foot, "Enter the code instead" for manual entry.
struct PairView: View {
    let flow: PairFlow
    @Environment(\.dismiss) private var dismiss
    @State private var pasted = ""
    @State private var entering = false
    @FocusState private var fieldFocused: Bool

    var body: some View {
        NavigationStack {
            content
                .padding(.horizontal, Theme.Layout.screenEdge)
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
            scan
        case .connecting:
            PairStep {
                Spinner()
                Text("Reaching \(flow.hostName)…").font(Theme.Typeface.md).foregroundStyle(Theme.textMuted)
            }
        case let .code(code):
            PairStep {
                Text("Check that \(flow.hostName) shows the same code")
                    .font(Theme.Typeface.display)
                    .foregroundStyle(Theme.text)
                CodeText(code: code)
            } actions: {
                PrimaryButton("Codes match", fullWidth: true) { flow.codesMatch() }
                    .accessibilityIdentifier("codes-match")
                SecondaryButton("Codes don't match", tone: .danger, fullWidth: true) { flow.codesDontMatch() }
                    .accessibilityIdentifier("codes-dont-match")
            }
        case let .waitingForApproval(code):
            PairStep {
                CodeText(code: code).opacity(Theme.dimmedOpacity)
                Spinner()
                VStack(spacing: Theme.Space.s3) {
                    Text("Approve on \(flow.hostName)")
                        .font(Theme.Typeface.display)
                        .foregroundStyle(Theme.text)
                        .accessibilityIdentifier("approve-on-host")
                    Text("Tap Allow on the Mac")
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textMuted)
                }
            }
        case .done:
            PairStep {
                Icon(.check, size: .lg)
                    .foregroundStyle(Theme.text)
                    .frame(width: Theme.Size.doneCircle, height: Theme.Size.doneCircle)
                    .background(Theme.hover, in: Circle())
                    .accessibilityHidden(true)
                Text("Paired with \(flow.hostName)")
                    .font(Theme.Typeface.display)
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("paired")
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
                SecondaryButton("Try again", fullWidth: true) { flow.retry() }
            }
        }
    }

    /// The scan step: the scanner's frame, then "Enter the code instead", which opens the manual
    /// field (today's paste-a-link entry: the host has no short-code entry yet).
    private var scan: some View {
        ScrollView {
            VStack(spacing: Theme.Space.s5) {
                ScannerFrame(caption: QRScanner.isAvailable ? "Looking for the code…" : "Scan it with the Camera app") {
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
                            .font(Theme.Typeface.mono)
                            .focused($fieldFocused)
                            .submitLabel(.go)
                            .onSubmit { if !pasted.isEmpty { flow.use(pasted) } }
                            .themedField()
                            .accessibilityIdentifier("pair-link-field")
                        SecondaryButton("Pair", size: .large) { flow.use(pasted) }
                            .disabled(pasted.isEmpty)
                            .accessibilityIdentifier("pair-link-go")
                    }
                    .transition(.opacity)
                } else {
                    SecondaryButton("Enter the code instead", fullWidth: true) {
                        entering = true
                        fieldFocused = true
                    }
                    .accessibilityIdentifier("pair-enter-code")
                }
            }
            .themeAnimation(Theme.Motion.ease(), value: entering)
        }
        .scrollBounceBehavior(.basedOnSize)
    }
}

/// A pairing step (`iOS-PairCode.png`): its parts centred in the sheet, 26 pt apart, and its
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

/// The scanner's frame (`iOS-PairScan.png`): 360 pt tall, radius 28, continuous corners, on a soft
/// dark radial (the camera's own picture covers it once it runs), with a dark pill at its foot.
private struct ScannerFrame<Content: View>: View {
    let caption: String
    @ViewBuilder let content: Content

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Radius.sheet, style: .continuous)
        ZStack { content }
            .frame(maxWidth: .infinity)
            .frame(height: Theme.Size.scannerFrame)
            .background(RadialGradient(colors: [Theme.Chrome.scannerCenter, Theme.Chrome.scannerEdge], center: UnitPoint(x: 0.5, y: 0.4), startRadius: 0, endRadius: Theme.Size.scannerFrame * Theme.Size.scannerFalloff))
            .overlay(alignment: .bottom) {
                HStack(spacing: Theme.Space.s2) {
                    Icon(.scan, size: .sm)
                    Text(caption).font(Theme.Typeface.base)
                }
                .foregroundStyle(Theme.Chrome.scannerPillText)
                .padding(.horizontal, Theme.Space.s3)
                .padding(.vertical, Theme.Space.s1_5)
                .background(Theme.Chrome.scannerPill, in: Capsule())
                .padding(.bottom, Theme.Space.s3)
                .accessibilityElement(children: .combine)
            }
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
                .fill(Theme.Chrome.scanPaper)
                .frame(width: Theme.Size.scanPaper, height: Theme.Size.scanPaper)
                .overlay {
                    Icon(.scan, size: .illustration)
                        .scaleEffect(Theme.Size.scanGlyphScale)
                        .foregroundStyle(Theme.Chrome.scanInk)
                }
                .shadow(color: Theme.Chrome.scanShadow, radius: Theme.Size.scanShadow, y: Theme.Size.scanShadowY)
            RoundedRectangle(cornerRadius: Theme.Space.s5, style: .continuous)
                .strokeBorder(Theme.Chrome.scanViewfinder, lineWidth: Theme.Size.scanViewfinderStroke)
                .frame(width: Theme.Size.scanViewfinder, height: Theme.Size.scanViewfinder)
        }
        .rotationEffect(.degrees(Theme.Size.scanTilt))
        .offset(y: -Theme.Space.s5)
        .accessibilityHidden(true)
    }
}

/// The comparison code (Calm): large mono, 6 digits as "482 913", on a filled tile, radius 20.
struct CodeText: View {
    let code: String

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Layout.groupRadius, style: .continuous)
        Text(code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code)
            .font(Theme.Typeface.code)
            .tracking(Theme.Size.codeTracking)
            .monospacedDigit()
            .foregroundStyle(Theme.text)
            .lineLimit(1)
            .minimumScaleFactor(Theme.Size.codeMinScale)
            .padding(Theme.Size.codeInsets)
            .background(Theme.hover, in: shape)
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
