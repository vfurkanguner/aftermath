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
                .padding(Theme.Space.s4)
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
            VStack(spacing: Theme.Space.s4) {
                if QRScanner.isAvailable {
                    QRScanner { flow.use($0) }
                        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous).strokeBorder(Theme.border, lineWidth: Theme.hairline))
                        .frame(maxHeight: Theme.Size.scanner)
                        .accessibilityIdentifier("pair-scanner")
                    Text("Point the camera at the code on your Mac: Settings → Remote access → Pair a phone.")
                        .font(Theme.Typeface.base)
                        .foregroundStyle(Theme.textMuted)
                        .multilineTextAlignment(.center)
                } else {
                    EmptyState(illustration: .phonePairing, title: "Scan with the Camera app", message: "On your Mac: Settings → Remote access → Pair a phone. Scan its code with the Camera app, or paste the link below.")
                }
                HStack(spacing: Theme.Space.s2) {
                    TextField("aftermath://pair?…", text: $pasted)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .themedField()
                        .accessibilityIdentifier("pair-link-field")
                    SecondaryButton("Pair") { flow.use(pasted) }
                        .disabled(pasted.isEmpty)
                        .accessibilityIdentifier("pair-link-go")
                }
            }
        case .connecting:
            VStack(spacing: Theme.Space.s3) {
                Spinner(tone: .running)
                Text("Reaching \(flow.hostName)…").font(Theme.Typeface.md).foregroundStyle(Theme.textMuted)
            }
        case let .code(code):
            VStack(spacing: Theme.Space.s6) {
                Text("Check that \(flow.hostName) shows the same code")
                    .font(Theme.Typeface.title)
                    .foregroundStyle(Theme.text)
                    .multilineTextAlignment(.center)
                CodeText(code: code)
                VStack(spacing: Theme.Space.s3) {
                    PrimaryButton("Codes match", icon: .approve, fullWidth: true) { flow.codesMatch() }
                        .accessibilityIdentifier("codes-match")
                    SecondaryButton("Codes don't match", icon: .deny, tone: .danger, fullWidth: true) { flow.codesDontMatch() }
                        .accessibilityIdentifier("codes-dont-match")
                }
            }
        case let .waitingForApproval(code):
            VStack(spacing: Theme.Space.s5) {
                CodeText(code: code).opacity(Theme.dimmedOpacity)
                Spinner(tone: .running)
                Text("Approve on \(flow.hostName)")
                    .font(Theme.Typeface.title)
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("approve-on-host")
            }
        case .done:
            VStack(spacing: Theme.Space.s3) {
                Icon(.success, size: .illustration, weight: .duotone).foregroundStyle(Theme.status(.success).fg)
                Text("Paired with \(flow.hostName)")
                    .font(Theme.Typeface.title)
                    .foregroundStyle(Theme.text)
                    .accessibilityIdentifier("paired")
                PrimaryButton("Done") { dismiss() }
            }
        case let .failed(why):
            VStack(spacing: Theme.Space.s4) {
                Icon(.warning, size: .illustration, weight: .duotone).foregroundStyle(Theme.status(.warning).fg)
                Text(why)
                    .font(Theme.Typeface.body)
                    .foregroundStyle(Theme.text)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("pair-failed")
                SecondaryButton("Try again", icon: .refresh) { flow.retry() }
            }
        }
    }
}

struct CodeText: View {
    let code: String

    var body: some View {
        Text(code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code)
            .font(Theme.Typeface.code)
            .foregroundStyle(Theme.text)
            .padding(.horizontal, Theme.Space.s6)
            .padding(.vertical, Theme.Space.s3)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Theme.Radius.xl, style: .continuous).strokeBorder(Theme.border, lineWidth: Theme.hairline))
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
