import CoreGraphics
import Foundation
import IOSurface

// CoreSimulator access: the device by UDID, its built-in display port, and that port's frame
// callbacks, which hand over the framebuffer IOSurface.
//
// The selectors are private and change between Xcode releases, so they are declared as @objc
// protocols that nothing conforms to: every receiver is an `AnyObject` from CoreSimulator, checked
// with -respondsToSelector: / -conformsToProtocol: before it is cast and messaged. The selector
// names, the display port selection and the two callback styles (Xcode 27's grouped screen
// callbacks and the older damage / surface-change pair) follow OpenSimulator (MIT), which credits
// OpenDeviceHub (MIT). See THIRD_PARTY_NOTICES.md.

@objc protocol PSimServiceContextClass {
    @objc(sharedServiceContextForDeveloperDir:error:)
    func sharedServiceContext(forDeveloperDir developerDir: String) throws -> AnyObject
}

@objc protocol PSimServiceContext {
    @objc(defaultDeviceSetWithError:)
    func defaultDeviceSet() throws -> AnyObject
    @objc(deviceSetWithPath:error:)
    func deviceSet(path: String) throws -> AnyObject
}

@objc protocol PSimDeviceSet {
    @objc(devices) var simDevices: NSArray? { get }
}

@objc protocol PSimDevice {
    @objc(UDID) var simUDID: NSUUID? { get }
    @objc(name) var simName: NSString? { get }
    @objc(state) var simState: UInt { get }
    @objc(deviceType) var simDeviceType: AnyObject? { get }
    @objc(io) var simIO: AnyObject? { get }
    @objc(lookup:error:)
    func simLookup(_ service: NSString, error: NSErrorPointer) -> UInt32
}

@objc protocol PSimDeviceType {
    @objc(mainScreenScale) var simMainScreenScale: Float { get }
    @objc(mainScreenSize) var simMainScreenSize: CGSize { get }
}

@objc protocol PSimDeviceIO {
    @objc(ioPorts) var simIOPorts: NSArray? { get }
}

@objc protocol PSimDeviceIOPort {
    @objc(descriptor) var simDescriptor: AnyObject? { get }
}

@objc protocol PSimPortDescriptor {
    @objc(state) var simDescriptorState: AnyObject? { get }
}

@objc protocol PSimDisplayDescriptorState {
    /// 0 is a panel the device has, 1 an external display port.
    @objc(displayClass) var simDisplayClass: UInt16 { get }
}

@objc protocol PSimDisplayRenderable {
    @objc(displaySize) var simDisplaySize: CGSize { get }
    @objc(registerCallbackWithUUID:damageRectanglesCallback:)
    func simRegister(uuid: NSUUID, damageRectanglesCallback: @escaping (AnyObject?) -> Void)
    @objc(unregisterDamageRectanglesCallbackWithUUID:)
    func simUnregisterDamage(uuid: NSUUID)
}

@objc protocol PSimDisplayIOSurfaceRenderable {
    @objc(framebufferSurface) var simFramebufferSurface: AnyObject? { get }
    @objc(maskedFramebufferSurface) var simMaskedFramebufferSurface: AnyObject? { get }
    @objc(registerCallbackWithUUID:ioSurfacesChangeCallback:)
    func simRegister(uuid: NSUUID, ioSurfacesChangeCallback: @escaping (AnyObject?) -> Void)
    @objc(unregisterIOSurfacesChangeCallbackWithUUID:)
    func simUnregisterSurfaces(uuid: NSUUID)
}

/// Xcode 27's grouped screen callbacks.
@objc protocol PSimScreen {
    @objc(registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:)
    func simRegisterScreen(
        uuid: NSUUID,
        callbackQueue: DispatchQueue,
        frameCallback: @escaping () -> Void,
        surfacesChangedCallback: @escaping (AnyObject?, AnyObject?) -> Void,
        propertiesChangedCallback: @escaping (AnyObject?) -> Void
    )
    @objc(unregisterScreenCallbacksWithUUID:)
    func simUnregisterScreen(uuid: NSUUID)
}

/// Whether `object` answers `selector` (false for nil and for non-NSObject receivers).
func responds(_ object: AnyObject?, _ selector: String) -> Bool {
    guard let object = object as? NSObjectProtocol else { return false }
    return object.responds(to: NSSelectorFromString(selector))
}

func conforms(_ object: AnyObject?, _ protocolName: String) -> Bool {
    guard let object = object as? NSObjectProtocol, let proto = NSProtocolFromString(protocolName) else { return false }
    return object.conforms(to: proto)
}

/// `object` seen through one of the protocols above. Callers check the selectors first.
func view<T>(_ object: AnyObject, as _: T.Type) -> T {
    unsafeBitCast(object, to: T.self)
}

func ioSurface(_ object: AnyObject?) -> IOSurfaceRef? {
    guard let object else { return nil }
    guard CFGetTypeID(object as CFTypeRef) == IOSurfaceGetTypeID() else { return nil }
    return unsafeDowncast(object, to: IOSurfaceRef.self)
}

/// One simulator, looked up by UDID in the default device set.
final class Simulator: @unchecked Sendable {
    /// SimDeviceState: Creating 0, Shutdown 1, Booting 2, Booted 3, ShuttingDown 4.
    static let booted: UInt = 3

    let device: AnyObject
    /// Kept alive for the session: the device set and the device belong to it.
    private let context: AnyObject

    private init(device: AnyObject, context: AnyObject) {
        self.device = device
        self.context = context
    }

    /// `deviceSetPath` names a device set other than the default one (`simctl --set`); the E2E
    /// fixtures live in one, so Simulator.app (which watches the default set) never shows them.
    static func connect(developerDir: String, udid: String, deviceSetPath: String?) -> Result<Simulator, HelperFailure> {
        guard let contextClass: AnyClass = NSClassFromString(PrivateClass.serviceContext),
              responds(contextClass as AnyObject, "sharedServiceContextForDeveloperDir:error:")
        else {
            return .failure(HelperFailure(reason: .unsupportedXcode, detail: "no SimServiceContext"))
        }
        let context: AnyObject
        let set: AnyObject
        do {
            context = try view(contextClass as AnyObject, as: PSimServiceContextClass.self).sharedServiceContext(forDeveloperDir: developerDir)
            let selector = deviceSetPath == nil ? "defaultDeviceSetWithError:" : "deviceSetWithPath:error:"
            guard responds(context, selector) else {
                return .failure(HelperFailure(reason: .unsupportedXcode, detail: "the service context has no \(selector)"))
            }
            let service = view(context, as: PSimServiceContext.self)
            set = try deviceSetPath.map { try service.deviceSet(path: $0) } ?? service.defaultDeviceSet()
        } catch {
            return .failure(HelperFailure(reason: .unsupportedXcode, detail: "CoreSimulatorService: \(error.localizedDescription)"))
        }
        guard responds(set, "devices") else {
            return .failure(HelperFailure(reason: .unsupportedXcode, detail: "the device set lists no devices"))
        }
        let wanted = udid.uppercased()
        for case let device as AnyObject in view(set, as: PSimDeviceSet.self).simDevices ?? [] {
            guard responds(device, "UDID"), responds(device, "state") else { continue }
            let uuid = view(device, as: PSimDevice.self).simUDID?.uuidString.uppercased()
            if uuid == wanted {
                // Every selector the session sends later is checked here, so a renamed one is an
                // unsupported Xcode, never an unrecognised-selector crash mid-stream.
                let required = ["io", "deviceType", "name"]
                if let missing = required.first(where: { !responds(device, $0) }) {
                    return .failure(HelperFailure(reason: .unsupportedXcode, detail: "SimDevice has no -\(missing)"))
                }
                let simulator = Simulator(device: device, context: context)
                guard simulator.isBooted else {
                    return .failure(HelperFailure(reason: .notBooted, detail: "the device is not booted"))
                }
                return .success(simulator)
            }
        }
        return .failure(HelperFailure(reason: .notBooted, detail: "no simulator with this UDID"))
    }

    private var sim: PSimDevice { view(device, as: PSimDevice.self) }

    var isBooted: Bool { sim.simState == Simulator.booted }

    /// Pixels per point of the main screen (2 or 3 on an iPhone).
    var screenScale: Double {
        guard responds(device, "deviceType"), let type = sim.simDeviceType, responds(type, "mainScreenScale") else { return 1 }
        let scale = Double(view(type, as: PSimDeviceType.self).simMainScreenScale)
        return scale > 0 ? scale : 1
    }

    private var mainScreenPixels: CGSize {
        guard responds(device, "deviceType"), let type = sim.simDeviceType, responds(type, "mainScreenSize") else { return .zero }
        return view(type, as: PSimDeviceType.self).simMainScreenSize
    }

    /// A mach send right to a guest service (the caller deallocates it), or 0.
    func lookup(_ service: String) -> mach_port_t {
        guard responds(device, "lookup:error:") else { return 0 }
        return sim.simLookup(service as NSString, error: nil)
    }

    /// The device's main built-in panel: the one whose size matches the main screen, else the first.
    func openDisplay() -> Result<Display, HelperFailure> {
        guard responds(device, "io"), let io = sim.simIO, responds(io, "ioPorts") else {
            return .failure(HelperFailure(reason: .noDisplay, detail: "the device has no IO ports"))
        }
        let main = mainScreenPixels
        var first: AnyObject?
        var matching: AnyObject?
        for case let port as AnyObject in view(io, as: PSimDeviceIO.self).simIOPorts ?? [] {
            guard responds(port, "descriptor"), let descriptor = view(port, as: PSimDeviceIOPort.self).simDescriptor else { continue }
            guard conforms(descriptor, "SimDisplayRenderable"), conforms(descriptor, "SimDisplayIOSurfaceRenderable"),
                  responds(descriptor, "state"), responds(descriptor, "displaySize")
            else { continue }
            guard let state = view(descriptor, as: PSimPortDescriptor.self).simDescriptorState,
                  conforms(state, "SimDisplayDescriptorState"), responds(state, "displayClass"),
                  view(state, as: PSimDisplayDescriptorState.self).simDisplayClass == 0
            else { continue }
            if first == nil { first = descriptor }
            if matching == nil, view(descriptor, as: PSimDisplayRenderable.self).simDisplaySize == main {
                matching = descriptor
            }
        }
        guard let chosen = matching ?? first else {
            return .failure(HelperFailure(reason: .noDisplay, detail: "the device has no display port yet"))
        }
        guard let display = Display(descriptor: chosen) else {
            return .failure(HelperFailure(reason: .noDisplay, detail: "the display port offers no frame callbacks"))
        }
        return .success(display)
    }
}

/// One display port's frames. Every callback, and `onFrame`, runs on `queue`.
final class Display: @unchecked Sendable {
    let pixelSize: CGSize
    let queue = DispatchQueue(label: "aftermath.device-helper.display", qos: .userInteractive)

    private let descriptor: AnyObject
    private let usesScreenCallbacks: Bool
    /// `screen` (Xcode 27's grouped callbacks) or `legacy` (damage + surface change).
    var callbacksKind: String { usesScreenCallbacks ? "screen" : "legacy" }
    /// Whether frame callbacks are registered now. Read on any thread.
    var isRegistered: Bool { queue.sync { token != nil } }
    private var token: NSUUID?
    /// Guarded by `queue`.
    private var surface: IOSurfaceRef?
    private var onFrame: ((IOSurfaceRef) -> Void)?

    init?(descriptor: AnyObject) {
        let screen = conforms(descriptor, "SimScreen")
            && responds(descriptor, "registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:")
            && responds(descriptor, "unregisterScreenCallbacksWithUUID:")
        let legacy = responds(descriptor, "registerCallbackWithUUID:damageRectanglesCallback:")
            && responds(descriptor, "registerCallbackWithUUID:ioSurfacesChangeCallback:")
            && responds(descriptor, "framebufferSurface")
        guard screen || legacy else { return nil }
        self.descriptor = descriptor
        usesScreenCallbacks = screen
        pixelSize = view(descriptor, as: PSimDisplayRenderable.self).simDisplaySize
    }

    /// The unmasked framebuffer (square corners, full content), else the masked one.
    private func refreshSurfaceFromDescriptor() {
        guard responds(descriptor, "framebufferSurface") else { return }
        let renderable = view(descriptor, as: PSimDisplayIOSurfaceRenderable.self)
        let masked = responds(descriptor, "maskedFramebufferSurface") ? renderable.simMaskedFramebufferSurface : nil
        if let next = ioSurface(renderable.simFramebufferSurface) ?? ioSurface(masked) {
            surface = next
        }
    }

    /// Runs on `queue`.
    private func emit() {
        if let surface, let onFrame { onFrame(surface) }
    }

    /// The surface shown now. Call on `queue`.
    func currentSurface() -> IOSurfaceRef? {
        dispatchPrecondition(condition: .onQueue(queue))
        if surface == nil { refreshSurfaceFromDescriptor() }
        return surface
    }

    /// Registers the frame callbacks (a no-op while registered). Not on `queue`.
    func start(onFrame: @escaping (IOSurfaceRef) -> Void) {
        let uuid = NSUUID()
        let registered = queue.sync { () -> Bool in
            guard token == nil else { return false }
            self.onFrame = onFrame
            self.token = uuid
            return true
        }
        guard registered else { return }
        if usesScreenCallbacks {
            view(descriptor, as: PSimScreen.self).simRegisterScreen(
                uuid: uuid,
                callbackQueue: queue,
                frameCallback: { [weak self] in self?.emit() },
                surfacesChangedCallback: { [weak self] primary, masked in
                    guard let self else { return }
                    if let next = ioSurface(primary) ?? ioSurface(masked) { self.surface = next }
                    self.emit()
                },
                propertiesChangedCallback: { _ in }
            )
        } else {
            let queue = self.queue
            view(descriptor, as: PSimDisplayIOSurfaceRenderable.self).simRegister(uuid: uuid, ioSurfacesChangeCallback: { [weak self] _ in
                queue.async { [weak self] in
                    self?.refreshSurfaceFromDescriptor()
                    self?.emit()
                }
            })
            view(descriptor, as: PSimDisplayRenderable.self).simRegister(uuid: uuid, damageRectanglesCallback: { [weak self] _ in
                queue.async { [weak self] in self?.emit() }
            })
        }
        // The guest redraws only on change: show what is there now.
        queue.async {
            self.refreshSurfaceFromDescriptor()
            self.emit()
        }
    }

    /// Unregisters the frame callbacks: CoreSimulator stops calling. Not on `queue`.
    func stop() {
        var uuid: NSUUID?
        queue.sync {
            uuid = token
            token = nil
            onFrame = nil
        }
        guard let uuid else { return }
        if usesScreenCallbacks {
            view(descriptor, as: PSimScreen.self).simUnregisterScreen(uuid: uuid)
        } else {
            if responds(descriptor, "unregisterDamageRectanglesCallbackWithUUID:") {
                view(descriptor, as: PSimDisplayRenderable.self).simUnregisterDamage(uuid: uuid)
            }
            if responds(descriptor, "unregisterIOSurfacesChangeCallbackWithUUID:") {
                view(descriptor, as: PSimDisplayIOSurfaceRenderable.self).simUnregisterSurfaces(uuid: uuid)
            }
        }
    }
}
