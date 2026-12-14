import AftermathKit
import AuthenticationServices
import UIKit

/// Native Sign in with Apple (spec 2026-12-11, "iPhone"): `ASAuthorizationController` with the
/// hashed nonce; the Apple ID token it returns goes to the Worker's `/token`, never anywhere else.
@MainActor
final class AppleSignIn: NSObject, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    private var continuation: CheckedContinuation<String, Error>?
    /// The request in flight (the controller does not keep its delegate alive).
    private static var current: AppleSignIn?

    /// Apple's ID token for `nonce`; `AccountError.cancelled` when the sheet is closed.
    static func idToken(nonce: AppleNonce) async throws -> String {
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = [.email]
        request.nonce = nonce.hashed
        let flow = AppleSignIn()
        current = flow
        defer { current = nil }
        return try await withCheckedThrowingContinuation { c in
            flow.continuation = c
            let controller = ASAuthorizationController(authorizationRequests: [request])
            controller.delegate = flow
            controller.presentationContextProvider = flow
            controller.performRequests()
        }
    }

    private func finish(_ result: Result<String, Error>) {
        continuation?.resume(with: result)
        continuation = nil
    }

    nonisolated func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        let token = (authorization.credential as? ASAuthorizationAppleIDCredential)?.identityToken.flatMap { String(data: $0, encoding: .utf8) }
        MainActor.assumeIsolated {
            if let token { finish(.success(token)) } else { finish(.failure(AccountError.badAnswer)) }
        }
    }

    nonisolated func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        let cancelled = (error as? ASAuthorizationError)?.code == .canceled
        MainActor.assumeIsolated {
            finish(.failure(cancelled ? AccountError.cancelled : AccountError.refused(error.localizedDescription)))
        }
    }

    nonisolated func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            return scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? scenes.first.map { UIWindow(windowScene: $0) } ?? UIWindow()
        }
    }
}
