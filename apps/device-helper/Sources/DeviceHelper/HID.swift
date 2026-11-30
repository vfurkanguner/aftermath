import CoreGraphics
import Darwin
import Foundation

// Touch, keyboard and hardware-button input over SimulatorKit's Indigo HID path, the way
// facebook/idb's `SimulatorIndigoHID` (FBSimulatorControl) does it: SimulatorKit's
// `IndigoHIDMessageFor*` builders make the messages and a `SimDeviceLegacyHIDClient` sends them.
//
// Ported from idb (Meta Platforms, MIT) and OpenSimulator (MIT): the single-touch envelope and its
// offsets, the builder signatures, the button sources and targets, and the US keyboard table.
// The rotation message is OpenSimulator's PurpleWorkspacePort GSEvent (from Siniulator, MIT).
// See THIRD_PARTY_NOTICES.md.

@objc protocol PSimDeviceLegacyHIDClient {
    @objc(sendWithMessage:freeWhenDone:completionQueue:completion:)
    func simSend(message: UnsafeMutableRawPointer, freeWhenDone: Bool, completionQueue: DispatchQueue?, completion: ((NSError?) -> Void)?)
}

final class HID: @unchecked Sendable {
    // IndigoHIDMessageForMouseNSEvent(CGPoint *, CGPoint *, target, NSEventType, NSSize, edge)
    private typealias MouseBuilder = @convention(c) (
        UnsafeMutablePointer<CGPoint>?, UnsafeMutablePointer<CGPoint>?, UInt32, UInt, CGSize, UInt32
    ) -> UnsafeMutableRawPointer?
    // IndigoHIDMessageForKeyboardArbitrary(usage, direction)
    private typealias KeyboardBuilder = @convention(c) (Int32, Int32) -> UnsafeMutableRawPointer?
    // IndigoHIDMessageForButton(source, direction, target)
    private typealias ButtonBuilder = @convention(c) (Int32, Int32, Int32) -> UnsafeMutableRawPointer?
    private typealias AllocFunction = @convention(c) (UnsafeRawPointer, Selector) -> UnsafeMutableRawPointer?
    private typealias InitFunction = @convention(c) (
        UnsafeMutableRawPointer, Selector, UnsafeRawPointer, UnsafeMutablePointer<UnsafeMutableRawPointer?>?
    ) -> UnsafeMutableRawPointer?

    // Indigo constants (idb `Indigo.h`).
    private static let digitizerTarget: UInt32 = 0x32
    private static let hardwareButtonTarget: Int32 = 0x33
    private static let directionDown: Int32 = 1
    private static let directionUp: Int32 = 2
    private static let noEdge: UInt32 = 0
    /// The builder divides the point by this size; points here are already ratios.
    private static let unitSize = CGSize(width: 1, height: 1)
    private static let buttonSources: [String: Int32] = ["home": 0, "lock": 1, "siri": 0x400002]

    // The single-touch envelope: the builder always makes a two-contact message, so its first
    // contact is copied into a hand-built single-touch message (idb `touchMessage`).
    private static let messageSize = 320
    private static let innerSizeOffset = 0x18
    private static let innerSize: UInt32 = 0x90
    private static let eventTypeOffset = 0x1c
    private static let eventTypeTouch: UInt8 = 2
    private static let payloadOffset = 0x20
    private static let eventKindTouch: UInt32 = 0xB
    private static let timestampOffset = 0x24
    private static let contactOffset = 0x30
    private static let contactBytes = 112
    private static let xRatioOffset = 0x3c
    private static let yRatioOffset = 0x44
    private static let secondPayloadOffset = 0xb0
    private static let secondMarkerA = 0xc0
    private static let secondMarkerB = 0xc4

    private let client: AnyObject
    private let mouse: MouseBuilder
    private let keyboard: KeyboardBuilder
    private let button: ButtonBuilder
    private let queue = DispatchQueue(label: "aftermath.device-helper.hid")

    init(frameworks: LoadedFrameworks, device: AnyObject) throws(HelperFailure) {
        guard let mouse = frameworks.symbol(IndigoSymbol.mouse),
              let keyboard = frameworks.symbol(IndigoSymbol.keyboard),
              let button = frameworks.symbol(IndigoSymbol.button)
        else { throw HelperFailure(reason: .unsupportedXcode, detail: "SimulatorKit has no Indigo builders") }
        self.mouse = unsafeBitCast(mouse, to: MouseBuilder.self)
        self.keyboard = unsafeBitCast(keyboard, to: KeyboardBuilder.self)
        self.button = unsafeBitCast(button, to: ButtonBuilder.self)

        // A Swift class inside SimulatorKit: +alloc then -initWithDevice:error:, with the ownership
        // of each step handled by hand (alloc returns +1, init consumes it and returns +1).
        let initSelector = NSSelectorFromString("initWithDevice:error:")
        guard let clientClass: AnyClass = NSClassFromString(PrivateClass.legacyHIDClient),
              clientClass.instancesRespond(to: initSelector),
              let msgSend = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "objc_msgSend")
        else { throw HelperFailure(reason: .unsupportedXcode, detail: "SimulatorKit has no SimDeviceLegacyHIDClient") }
        let alloc = unsafeBitCast(msgSend, to: AllocFunction.self)
        let initialise = unsafeBitCast(msgSend, to: InitFunction.self)
        guard let allocated = alloc(unsafeBitCast(clientClass, to: UnsafeRawPointer.self), NSSelectorFromString("alloc")) else {
            throw HelperFailure(reason: .unsupportedXcode, detail: "SimDeviceLegacyHIDClient alloc failed")
        }
        var errorOut: UnsafeMutableRawPointer?
        let initialised = withExtendedLifetime(device) {
            initialise(allocated, initSelector, Unmanaged.passUnretained(device).toOpaque(), &errorOut)
        }
        guard let initialised else {
            let reason = errorOut.map { Unmanaged<NSError>.fromOpaque($0).takeUnretainedValue().localizedDescription } ?? "no client"
            throw HelperFailure(reason: .unsupportedXcode, detail: "input could not connect: \(reason)")
        }
        let client = Unmanaged<AnyObject>.fromOpaque(initialised).takeRetainedValue()
        guard responds(client, "sendWithMessage:freeWhenDone:completionQueue:completion:") else {
            throw HelperFailure(reason: .unsupportedXcode, detail: "the HID client cannot send")
        }
        self.client = client
    }

    /// Takes ownership of `message` (malloc'd).
    private func send(_ message: UnsafeMutableRawPointer?) {
        guard let message else { return }
        view(client, as: PSimDeviceLegacyHIDClient.self).simSend(message: message, freeWhenDone: true, completionQueue: queue) { error in
            if let error {
                FileHandle.standardError.write(Data("device-helper: HID send failed: \(error.localizedDescription)\n".utf8))
            }
        }
    }

    private static func write<T>(_ value: T, at offset: Int, in base: UnsafeMutableRawPointer) {
        var value = value
        withUnsafeBytes(of: &value) { base.advanced(by: offset).copyMemory(from: $0.baseAddress!, byteCount: $0.count) }
    }

    /// One contact at (`x`, `y`) as shares of the portrait screen, (0, 0) top left.
    func touch(_ phase: TouchPhase, x: Double, y: Double) {
        // The builder knows contact down (1) and up (2); a move is a down at the new position.
        let direction: UInt = phase == .up ? UInt(HID.directionUp) : UInt(HID.directionDown)
        var point = CGPoint(x: min(1, max(0, x)), y: min(1, max(0, y)))
        guard let source = mouse(&point, nil, HID.digitizerTarget, direction, HID.unitSize, HID.noEdge) else { return }
        HID.write(Double(point.x), at: HID.xRatioOffset, in: source)
        HID.write(Double(point.y), at: HID.yRatioOffset, in: source)

        guard let message = calloc(1, HID.messageSize) else {
            free(source)
            return
        }
        HID.write(HID.innerSize, at: HID.innerSizeOffset, in: message)
        message.storeBytes(of: HID.eventTypeTouch, toByteOffset: HID.eventTypeOffset, as: UInt8.self)
        HID.write(HID.eventKindTouch, at: HID.payloadOffset, in: message)
        HID.write(mach_absolute_time(), at: HID.timestampOffset, in: message)
        message.advanced(by: HID.contactOffset).copyMemory(from: source.advanced(by: HID.contactOffset), byteCount: HID.contactBytes)
        free(source)
        message.advanced(by: HID.secondPayloadOffset).copyMemory(from: message.advanced(by: HID.payloadOffset), byteCount: Int(HID.innerSize))
        HID.write(UInt32(1), at: HID.secondMarkerA, in: message)
        HID.write(UInt32(2), at: HID.secondMarkerB, in: message)
        send(message)
    }

    private func key(_ usage: UInt32, down: Bool) {
        send(keyboard(Int32(bitPattern: usage), down ? HID.directionDown : HID.directionUp))
    }

    /// Types `text` key by key on a US layout; characters with no key are skipped (logged).
    func type(_ text: String) {
        for character in text {
            guard let stroke = Keyboard.strokes[character] else {
                FileHandle.standardError.write(Data("device-helper: no key for \(character.unicodeScalars.map { String($0.value, radix: 16) })\n".utf8))
                continue
            }
            if stroke.shift { key(Keyboard.leftShift, down: true) }
            key(stroke.usage, down: true)
            key(stroke.usage, down: false)
            if stroke.shift { key(Keyboard.leftShift, down: false) }
        }
    }

    /// A press and release of `name` (`home`, `lock`, `siri`); false for an unknown name.
    @discardableResult
    func press(_ name: String) -> Bool {
        guard let source = HID.buttonSources[name] else { return false }
        send(button(source, HID.directionDown, HID.hardwareButtonTarget))
        send(button(source, HID.directionUp, HID.hardwareButtonTarget))
        return true
    }
}

/// USB HID keyboard usages (page 0x07) for typing on a US layout (OpenSimulator `KeyboardMap`).
enum Keyboard {
    struct Stroke {
        let usage: UInt32
        let shift: Bool
    }

    static let leftShift: UInt32 = 0xE1

    static let strokes: [Character: Stroke] = {
        var map: [Character: Stroke] = [:]
        for (index, letter) in "abcdefghijklmnopqrstuvwxyz".enumerated() {
            map[letter] = Stroke(usage: UInt32(0x04 + index), shift: false)
            map[Character(letter.uppercased())] = Stroke(usage: UInt32(0x04 + index), shift: true)
        }
        let digits = Array("1234567890")
        let shiftedDigits = Array("!@#$%^&*()")
        for index in 0 ..< 10 {
            map[digits[index]] = Stroke(usage: UInt32(0x1E + index), shift: false)
            map[shiftedDigits[index]] = Stroke(usage: UInt32(0x1E + index), shift: true)
        }
        let pairs: [(Character, Character, UInt32)] = [
            ("-", "_", 0x2D), ("=", "+", 0x2E), ("[", "{", 0x2F), ("]", "}", 0x30),
            ("\\", "|", 0x31), (";", ":", 0x33), ("'", "\"", 0x34), ("`", "~", 0x35),
            (",", "<", 0x36), (".", ">", 0x37), ("/", "?", 0x38),
        ]
        for (plain, shifted, usage) in pairs {
            map[plain] = Stroke(usage: usage, shift: false)
            map[shifted] = Stroke(usage: usage, shift: true)
        }
        map["\n"] = Stroke(usage: 0x28, shift: false)
        map["\t"] = Stroke(usage: 0x2B, shift: false)
        map[" "] = Stroke(usage: 0x2C, shift: false)
        map["\u{8}"] = Stroke(usage: 0x2A, shift: false)
        return map
    }()
}

/// Device rotation: a GSEvent to the guest's PurpleWorkspacePort (OpenSimulator `setOrientation`).
enum Rotation {
    static let values: [String: UInt32] = [
        "portrait": 1,
        "portrait-upside-down": 2,
        "landscape-right": 3,
        "landscape-left": 4,
    ]
    private static let bufferBytes = 112
    private static let messageBytes: mach_msg_size_t = 108
    private static let bitsCopySend: UInt32 = 0x13
    private static let messageID: UInt32 = 0x7b
    private static let orientationEvent: UInt32 = 50 | 0x20000
    private static let recordSubtype: UInt32 = 4
    private static let sendTimeoutMs: mach_msg_timeout_t = 2000

    /// False for an unknown name, a device not ready to rotate, or a failed send.
    static func rotate(_ simulator: Simulator, to name: String) -> Bool {
        guard let value = values[name] else { return false }
        let port = simulator.lookup("PurpleWorkspacePort")
        guard port != 0 else { return false }
        defer { mach_port_deallocate(mach_task_self_, port) }
        var buffer = [UInt8](repeating: 0, count: bufferBytes)
        let result = buffer.withUnsafeMutableBytes { raw -> kern_return_t in
            let base = raw.baseAddress!
            base.storeBytes(of: bitsCopySend, toByteOffset: 0x00, as: UInt32.self)
            base.storeBytes(of: UInt32(messageBytes), toByteOffset: 0x04, as: UInt32.self)
            base.storeBytes(of: port, toByteOffset: 0x08, as: UInt32.self)
            base.storeBytes(of: messageID, toByteOffset: 0x14, as: UInt32.self)
            base.storeBytes(of: orientationEvent, toByteOffset: 0x18, as: UInt32.self)
            base.storeBytes(of: recordSubtype, toByteOffset: 0x48, as: UInt32.self)
            base.storeBytes(of: value, toByteOffset: 0x4c, as: UInt32.self)
            return mach_msg(
                base.assumingMemoryBound(to: mach_msg_header_t.self),
                MACH_SEND_MSG | MACH_SEND_TIMEOUT, messageBytes, 0, mach_port_name_t(MACH_PORT_NULL), sendTimeoutMs, mach_port_name_t(MACH_PORT_NULL)
            )
        }
        return result == KERN_SUCCESS
    }
}
