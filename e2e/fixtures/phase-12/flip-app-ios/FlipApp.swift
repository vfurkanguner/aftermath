// Phase 12, Task 5: the device perf tests' iOS latency and frame-rate target.
//
// One full-screen view, no status bar:
// - every touch-down flips the whole screen between pure red and pure blue (the first changed
//   frame after a tap is the input-to-photon end point; two far-apart colours survive H.264);
// - launched with `--animate`, the colour also cycles through hues on every display refresh
//   (CADisplayLink), so the simulator's framebuffer changes on every frame (the fps test).
import UIKit

@main
final class FlipAppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = FlipController(animate: ProcessInfo.processInfo.arguments.contains("--animate"))
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

final class FlipController: UIViewController {
    private static let colours: [UIColor] = [UIColor(red: 1, green: 0, blue: 0, alpha: 1), UIColor(red: 0, green: 0, blue: 1, alpha: 1)]
    /** Hue advanced per display refresh in `--animate` mode (a full turn in about two seconds at 60 Hz). */
    private static let hueStep: CGFloat = 1.0 / 120.0
    private let animate: Bool
    private var flips = 0
    private var hue: CGFloat = 0
    private var link: CADisplayLink?

    init(animate: Bool) {
        self.animate = animate
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("not from a storyboard")
    }

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.accessibilityIdentifier = "aftermath_flip"
        view.backgroundColor = Self.colours[0]
        if animate {
            let link = CADisplayLink(target: self, selector: #selector(tick))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
            link.add(to: .main, forMode: .common)
            self.link = link
        }
    }

    @objc private func tick() {
        hue = (hue + Self.hueStep).truncatingRemainder(dividingBy: 1)
        view.backgroundColor = UIColor(hue: hue, saturation: 1, brightness: 1, alpha: 1)
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        flips += 1
        view.backgroundColor = Self.colours[flips % Self.colours.count]
    }
}
