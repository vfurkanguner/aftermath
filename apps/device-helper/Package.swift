// swift-tools-version: 6.0
// aftermath-device-helper: streams one booted iOS simulator's screen as H.264 and injects touch,
// keys and hardware buttons, over stdio. CoreSimulator and SimulatorKit are private frameworks
// loaded at runtime with dlopen (never linked), so a missing or moved framework is a reported
// state, not a launch failure. The wire format is documented in Sources/DeviceHelper/Protocol.swift.
import PackageDescription

let package = Package(
    name: "aftermath-device-helper",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "aftermath-device-helper", targets: ["DeviceHelper"]),
        // Computer use: the executable of "Aftermath Computer Use.app" (its own macOS permissions;
        // scripts/bundle-computer-use.mjs wraps it in the app bundle).
        .executable(name: "aftermath-computer-use", targets: ["ComputerUse"]),
    ],
    dependencies: [
        // Whisper dictation (Whisper.swift). Exact: Package.resolved pins the commit.
        .package(url: "https://github.com/argmaxinc/argmax-oss-swift", exact: "1.2.0"),
    ],
    targets: [
        .executableTarget(
            name: "DeviceHelper",
            dependencies: [.product(name: "WhisperKit", package: "argmax-oss-swift")],
            path: "Sources/DeviceHelper",
            linkerSettings: [
                .linkedFramework("CoreMedia"),
                .linkedFramework("CoreVideo"),
                .linkedFramework("IOSurface"),
                .linkedFramework("VideoToolbox"),
            ]
        ),
        .executableTarget(name: "ComputerUse", path: "Sources/ComputerUse"),
        // The pure parts (SpeechPlan.swift): `swift test --package-path apps/device-helper`.
        .testTarget(name: "DeviceHelperTests", dependencies: ["DeviceHelper"], path: "Tests/DeviceHelperTests"),
    ]
)
