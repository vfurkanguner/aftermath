import SwiftUI
import UIKit

/// Keeps the swipe from the left edge on a screen that draws its own header: hiding the system's
/// bar turns the swipe off with it.
private struct SwipeBack: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {}

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        private weak var before: (any UIGestureRecognizerDelegate)?
        private weak var recognizer: UIGestureRecognizer?

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            guard let pop = navigationController?.interactivePopGestureRecognizer, pop.delegate !== self else { return }
            before = pop.delegate
            recognizer = pop
            pop.delegate = self
            pop.isEnabled = true
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            if recognizer?.delegate === self { recognizer?.delegate = before }
        }

        func gestureRecognizerShouldBegin(_ gesture: UIGestureRecognizer) -> Bool {
            (navigationController?.viewControllers.count ?? 0) > 1
        }
    }
}

extension View {
    /// Hides the system's navigation bar and keeps the swipe back.
    func ownHeader() -> some View {
        toolbar(.hidden, for: .navigationBar).background(SwipeBack().accessibilityHidden(true))
    }
}
