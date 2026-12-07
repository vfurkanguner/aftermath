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
                .padding()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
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
            VStack(spacing: 16) {
                if QRScanner.isAvailable {
                    QRScanner { flow.use($0) }
                        .clipShape(RoundedRectangle(cornerRadius: 16))
                        .frame(maxHeight: 420)
                        .accessibilityIdentifier("pair-scanner")
                    Text("Point the camera at the code on your Mac: Settings → Remote access → Pair a phone.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                } else {
                    ContentUnavailableView("Scan with the Camera app", systemImage: "qrcode.viewfinder", description: Text("On your Mac: Settings → Remote access → Pair a phone. Scan its code with the Camera app, or paste the link below."))
                }
                HStack {
                    TextField("aftermath://pair?…", text: $pasted)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .textFieldStyle(.roundedBorder)
                        .accessibilityIdentifier("pair-link-field")
                    Button("Pair") { flow.use(pasted) }
                        .disabled(pasted.isEmpty)
                        .accessibilityIdentifier("pair-link-go")
                }
            }
        case .connecting:
            VStack(spacing: 12) {
                ProgressView()
                Text("Reaching \(flow.hostName)…").foregroundStyle(.secondary)
            }
        case let .code(code):
            VStack(spacing: 24) {
                Text("Check that \(flow.hostName) shows the same code").multilineTextAlignment(.center)
                CodeText(code: code)
                Button {
                    flow.codesMatch()
                } label: {
                    Text("Codes match").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .accessibilityIdentifier("codes-match")
                Button("Codes don't match", role: .destructive) { flow.codesDontMatch() }
                    .accessibilityIdentifier("codes-dont-match")
            }
        case let .waitingForApproval(code):
            VStack(spacing: 20) {
                CodeText(code: code).opacity(0.5)
                ProgressView()
                Text("Approve on \(flow.hostName)").font(.headline).accessibilityIdentifier("approve-on-host")
            }
        case .done:
            VStack(spacing: 12) {
                Image(systemName: "checkmark.circle.fill").font(.system(size: 56)).foregroundStyle(.green)
                Text("Paired with \(flow.hostName)").font(.headline).accessibilityIdentifier("paired")
                Button("Done") { dismiss() }.buttonStyle(.borderedProminent)
            }
        case let .failed(why):
            VStack(spacing: 16) {
                Image(systemName: "exclamationmark.triangle").font(.system(size: 44)).foregroundStyle(.orange)
                Text(why).multilineTextAlignment(.center).accessibilityIdentifier("pair-failed")
                Button("Try again") { flow.retry() }.buttonStyle(.bordered)
            }
        }
    }
}

struct CodeText: View {
    let code: String

    var body: some View {
        Text(code.count == 6 ? "\(code.prefix(3)) \(code.suffix(3))" : code)
            .font(.system(size: 52, weight: .semibold, design: .monospaced))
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
