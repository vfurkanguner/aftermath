// swift-tools-version: 5.10
import PackageDescription

// The iPhone app's core (iPhone spec §7.1): everything that can be tested without a phone. No
// third-party dependencies: CryptoKit and Foundation only. `swift test` runs on the Mac.
let package = Package(
    name: "AftermathKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "AftermathKit", targets: ["AftermathKit"]),
    ],
    targets: [
        .target(name: "AftermathKit"),
        .testTarget(
            name: "AftermathKitTests",
            dependencies: ["AftermathKit"],
            resources: [.copy("Resources")]
        ),
    ]
)
