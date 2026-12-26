import AftermathKit
import SwiftUI

/// Dictation into a message that can be typed in at the same time, as with the keyboard's own: the
/// words go where the caret was, what is typed or corrected stays, and Cancel takes out only what
/// was said.
@MainActor
@Observable
final class Dictation {
    private(set) var listener: SpeechListener?
    private(set) var startedAt = Date()
    var denied = false
    @ObservationIgnored let field = FieldFinder()
    @ObservationIgnored private var words = DictationText("")
    @ObservationIgnored private var message: Binding<String>?
    @ObservationIgnored private var runAt = Date()
    /// The last keystroke, and the last word or keystroke.
    @ObservationIgnored private var typedAt = Date.distantPast
    @ObservationIgnored private var activeAt = Date()
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var waiting: Task<Void, Never>?
    @ObservationIgnored private var watching: Task<Void, Never>?
    @ObservationIgnored private var leaving: Task<Void, Never>?

    /// Words wait this long after a keystroke, so the text never moves under the fingers.
    private static let typing: TimeInterval = 0.7
    /// With nothing said or typed this long the microphone goes off; the words stay.
    private static let silence: TimeInterval = 60

    var on: Bool { listener != nil }

    func start(_ message: Binding<String>, failed: @escaping (String) -> Void) {
        done()
        task = Task {
            let allowed = await VoiceSupport.authorize()
            guard !Task.isCancelled else { return }
            guard allowed else { denied = true; return }
            denied = false
            let l = SpeechListener()
            l.onWords = { [weak self] in self?.heard() }
            // The recognizer ends by itself after a silence or a while: it goes on after the words so
            // far. One that ends at once, or fails, ends the dictation and keeps them.
            l.onEnd = { [weak self, weak l] end in
                guard let self, let l, self.listener === l else { return }
                if end == .finished, Date().timeIntervalSince(self.runAt) > 1 {
                    self.runAt = Date()
                    l.start(keeping: true)
                    if l.failure == nil { return }
                }
                if let failure = l.failure { failed(failure) }
                self.done()
            }
            runAt = Date()
            l.start()
            if let failure = l.failure { failed(failure); return }
            self.message = message
            words = DictationText(message.wrappedValue, caret: field.caret(in: message.wrappedValue))
            startedAt = Date()
            typedAt = .distantPast
            activeAt = Date()
            listener = l
            // A long message is said without touching the phone, which must not lock meanwhile.
            UIApplication.shared.isIdleTimerDisabled = true
            watching = Task { [weak self] in await self?.watch() }
            // Out of sight nothing is heard, so it does not pretend to be.
            leaving = Task { [weak self] in
                for await _ in NotificationCenter.default.notifications(named: UIApplication.didEnterBackgroundNotification) {
                    self?.done()
                    return
                }
            }
        }
    }

    /// The message changed: by hand, unless it is what was just written here.
    func edited() {
        guard on, let now = message?.wrappedValue, now != words.text else { return }
        words.edit(now)
        typedAt = Date()
        activeAt = typedAt
    }

    /// Ends it and keeps the words.
    func done() {
        if on { place() }
        stop()
    }

    /// Ends it and takes out what was said; what was typed stays.
    func cancel() {
        edited()
        let left = words.withoutSpeech
        let message = message
        stop()
        message?.wrappedValue = left
    }

    private func stop() {
        for t in [task, waiting, watching, leaving] { t?.cancel() }
        task = nil
        waiting = nil
        watching = nil
        leaving = nil
        message = nil
        guard let l = listener else { return }
        listener = nil
        l.stop()
        UIApplication.shared.isIdleTimerDisabled = false
    }

    private func heard() {
        activeAt = Date()
        guard on, waiting == nil else { return }
        guard busyTyping else { return place() }
        waiting = Task { [weak self] in
            while let self, self.busyTyping {
                try? await Task.sleep(for: .milliseconds(100))
                if Task.isCancelled { return }
            }
            self?.waiting = nil
            self?.place()
        }
    }

    /// In the middle of a word, or of one an input method still composes (Japanese, Chinese).
    private var busyTyping: Bool {
        Date().timeIntervalSince(typedAt) < Self.typing || field.composing
    }

    /// Writes what was heard into the message.
    private func place() {
        guard let listener, let message else { return }
        edited()
        words.hear(listener.text)
        let old = message.wrappedValue, new = words.text
        guard new != old else { return }
        if !field.write(new, over: old) || message.wrappedValue != new { message.wrappedValue = new }
    }

    private func watch() async {
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, on else { return }
            if Date().timeIntervalSince(activeAt) > Self.silence { return done() }
        }
    }
}

/// The text view behind a SwiftUI field. Text written through the binding would throw the caret to
/// the end while the owner corrects a word; written here it stays where it is.
@MainActor
final class FieldFinder {
    fileprivate weak var probe: UIView?
    private weak var found: UITextView?

    private var view: UITextView? {
        if let found, found.window != nil { return found }
        guard let probe, let window = probe.window else { return nil }
        let place = probe.convert(probe.bounds, to: window)
        found = Self.search(window, at: CGPoint(x: place.midX, y: place.midY))
        return found
    }

    /// The caret (UTF-16) while the field is written in.
    func caret(in text: String) -> Int? {
        guard let view, view.isFirstResponder, view.text == text else { return nil }
        return view.selectedRange.upperBound
    }

    var composing: Bool { view?.markedTextRange != nil }

    /// Changes only what differs, and keeps the selection. False when there is no field to write in.
    func write(_ new: String, over old: String) -> Bool {
        guard let view, view.text == old, view.markedTextRange == nil else { return false }
        let (range, count) = DictationText.change(from: Array(old.utf16), to: Array(new.utf16))
        let start = String.Index(utf16Offset: range.lowerBound, in: new)
        let end = String.Index(utf16Offset: range.lowerBound + count, in: new)
        guard start.samePosition(in: new) != nil, end.samePosition(in: new) != nil,
              let from = view.position(from: view.beginningOfDocument, offset: range.lowerBound),
              let to = view.position(from: from, offset: range.count),
              let place = view.textRange(from: from, to: to)
        else { return false }
        let selected = view.selectedRange
        view.replace(place, withText: String(new[start ..< end]))
        guard view.text == new else { return false }
        if view.isFirstResponder {
            let a = DictationText.caret(selected.lowerBound, from: old, to: new)
            let b = DictationText.caret(selected.upperBound, from: old, to: new)
            view.selectedRange = NSRange(location: min(a, b), length: abs(b - a))
        }
        // The latest words stay in sight, unless the owner is at another place in the text.
        let caret = view.selectedRange.location
        if !view.isFirstResponder || (range.lowerBound ... range.lowerBound + count).contains(caret) {
            view.scrollRangeToVisible(NSRange(location: range.lowerBound + count, length: 0))
        }
        return true
    }

    private static func search(_ view: UIView, at point: CGPoint) -> UITextView? {
        for sub in view.subviews.reversed() where !sub.isHidden {
            if let hit = search(sub, at: point) { return hit }
        }
        guard let text = view as? UITextView, text.isEditable, text.convert(text.bounds, to: nil).contains(point) else { return nil }
        return text
    }
}

/// Marks where the field is.
struct FieldProbe: UIViewRepresentable {
    let finder: FieldFinder

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        finder.probe = view
        return view
    }

    func updateUIView(_ view: UIView, context: Context) { finder.probe = view }
}
