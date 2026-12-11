// swift-tools-version: 5.10
import PackageDescription

// The iPhone app's design system core: `Theme` (the desktop's design tokens, ported) and `Icon`.
// The app's components (`App/DesignSystem/`) and screens build on it.
//
// Its one dependency is Phosphor's official Swift package (MIT), pinned to an exact version: the
// owner's only exception to "no third-party Swift packages in v1" (2026-12-08, iPhone spec §2). It
// lives apart from AftermathKit so that package (and the Notification Service Extension that
// links it) stays dependency-free and `swift test` keeps working there.
//
// Tests: Phosphor's icons are an asset catalog, which only Xcode compiles, so run them with
//   xcodebuild test -scheme AftermathDesign -destination 'platform=macOS'
// from this folder (not `swift test`).
let package = Package(
    name: "AftermathDesign",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "AftermathDesign", targets: ["AftermathDesign"]),
    ],
    dependencies: [
        .package(url: "https://github.com/phosphor-icons/swift", exact: "2.1.0"),
    ],
    targets: [
        .target(
            name: "AftermathDesign",
            dependencies: [.product(name: "PhosphorSwift", package: "swift")]
        ),
        .testTarget(
            name: "AftermathDesignTests",
            // The tests import PhosphorSwift themselves (its catalog), so they name it.
            dependencies: ["AftermathDesign", .product(name: "PhosphorSwift", package: "swift")]
        ),
    ]
)
