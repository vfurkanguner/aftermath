import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

// Computer use (card 2026-12-11): `aftermath-computer-use --serve` (main.swift) reads ONE JSON
// request on stdin, does it, prints ONE JSON line and exits. The server decides who may do what
// (the chat's grants, each app's tier); this only acts on the app the request names, and refuses a
// click that lands on a link. Events go to that app's process (`postToPid`): the owner's cursor and
// front app do not change. macOS charges the permissions to "Aftermath Computer Use" (this bundle,
// its own responsible process), never to Aftermath.
//
// Requests (`op`): permissions | request-permissions | apps | windows | screenshot | click | scroll
// | type | key | menu. `request-permissions` (the owner turned the feature on) shows macOS's prompts
// for this bundle; `permissions` only reads.
// Answers: {"ok":true,...} or {"ok":false,"error":<code>,"detail":...}; codes: screen-recording,
// accessibility, not-running, no-window, link, unchecked (Accessibility cannot tell what a click or
// Return would hit: refused, never guessed), no-menu, bad-request, failed.

/// The longest side of a window picture, in pixels (`COMPUTER_SCREENSHOT_MAX` in the contracts).
private let pictureMax = 1568.0
private let typeChunkUnits = 20

private struct ComputerFailure: Error {
    let code: String
    let detail: String
    init(_ code: String, _ detail: String = "") {
        self.code = code
        self.detail = detail
    }
}

private func emit(_ object: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }
    exit(0)
}

/// The running app with this bundle id (a regular app, with a dock icon).
private func runningApp(_ bundleId: String) throws -> NSRunningApplication {
    let wanted = bundleId.lowercased()
    guard let app = NSWorkspace.shared.runningApplications.first(where: {
        $0.bundleIdentifier?.lowercased() == wanted && $0.activationPolicy == .regular
    }) else { throw ComputerFailure("not-running") }
    return app
}

private struct WindowInfo {
    let id: CGWindowID
    let title: String
    let bounds: CGRect
}

/// The app's normal windows on screen, front to back.
private func windows(of pid: pid_t) -> [WindowInfo] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    return list.compactMap { info in
        guard (info[kCGWindowOwnerPID as String] as? Int).map({ pid_t($0) }) == pid,
              (info[kCGWindowLayer as String] as? Int) == 0,
              let number = info[kCGWindowNumber as String] as? Int,
              let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: boundsDict),
              bounds.width > 1, bounds.height > 1 else { return nil }
        return WindowInfo(id: CGWindowID(number), title: info[kCGWindowName as String] as? String ?? "", bounds: bounds)
    }
}

private func window(_ request: [String: Any], of pid: pid_t) throws -> WindowInfo {
    let all = windows(of: pid)
    if let id = request["windowId"] as? Int {
        guard let found = all.first(where: { Int($0.id) == id }) else { throw ComputerFailure("no-window") }
        return found
    }
    guard let front = all.first else { throw ComputerFailure("no-window") }
    return front
}

/// Pixels per point of the main display.
private func backingScale() -> Double {
    guard let mode = CGDisplayCopyDisplayMode(CGMainDisplayID()), mode.width > 0 else { return 2 }
    return Double(mode.pixelWidth) / Double(mode.width)
}

/// The picture's size for a window: its pixels, scaled so the longest side is at most `pictureMax`.
private func pictureSize(_ bounds: CGRect) -> (width: Int, height: Int) {
    let scale = backingScale()
    let w = bounds.width * scale
    let h = bounds.height * scale
    let f = min(1, pictureMax / max(w, h))
    return (max(1, Int((w * f).rounded())), max(1, Int((h * f).rounded())))
}

/// A point of the window's picture, on screen (global points, top-left origin).
private func screenPoint(_ request: [String: Any], in window: WindowInfo) throws -> CGPoint {
    guard let x = request["x"] as? Double ?? (request["x"] as? Int).map(Double.init),
          let y = request["y"] as? Double ?? (request["y"] as? Int).map(Double.init) else {
        throw ComputerFailure("bad-request", "x and y")
    }
    let size = pictureSize(window.bounds)
    guard x >= 0, y >= 0, x <= Double(size.width), y <= Double(size.height) else { throw ComputerFailure("bad-request", "outside the window") }
    return CGPoint(x: window.bounds.minX + x * window.bounds.width / Double(size.width),
                   y: window.bounds.minY + y * window.bounds.height / Double(size.height))
}

private func requireScreenRecording() throws {
    if !CGPreflightScreenCaptureAccess() { throw ComputerFailure("screen-recording") }
}

private func requireAccessibility() throws {
    if !AXIsProcessTrusted() { throw ComputerFailure("accessibility") }
}

/// A result an async call hands back to the waiting thread.
private final class Box<T>: @unchecked Sendable {
    var value: Result<T, Error>?
}

private func waitFor<T>(_ body: @escaping @Sendable () async throws -> T) throws -> T {
    let box = Box<T>()
    let done = DispatchSemaphore(value: 0)
    Task.detached {
        do { box.value = .success(try await body()) } catch { box.value = .failure(error) }
        done.signal()
    }
    if done.wait(timeout: .now() + 15) == .timedOut { throw ComputerFailure("failed", "capture timed out") }
    guard let value = box.value else { throw ComputerFailure("failed") }
    return try value.get()
}

private func png(_ image: CGImage) throws -> String {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.png" as CFString, 1, nil) else {
        throw ComputerFailure("failed", "png")
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { throw ComputerFailure("failed", "png") }
    return (data as Data).base64EncodedString()
}

/// One window's picture, through ScreenCaptureKit (the window alone, even when covered).
private func capture(_ info: WindowInfo) throws -> CGImage {
    let id = info.id
    let size = pictureSize(info.bounds)
    let width = size.width
    let height = size.height
    return try waitFor {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let window = content.windows.first(where: { $0.windowID == id }) else { throw ComputerFailure("no-window") }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.showsCursor = false
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    }
}

private func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

/// What a click (or Return on the focus) would act on, as far as Accessibility can tell.
private enum LinkCheck {
    /// Not a link.
    case clear
    /// A link, or inside one.
    case link
    /// The app does not say what is there (a web page whose tree is not built): never acted on.
    case unchecked
}

private func asElement(_ object: AnyObject?) -> AXUIElement? {
    guard let object, CFGetTypeID(object) == AXUIElementGetTypeID() else { return nil }
    return (object as! AXUIElement)
}

/// Electron (Linear, Slack, VS Code…) builds its web pages' accessibility tree for a third-party
/// client only once asked with `AXManualAccessibility`. True when the app took it (an Electron app).
private func exposeWebTree(_ app: AXUIElement) -> Bool {
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success
}

/// Leaf AX roles that never contain an `AXWebArea`, so fetching their children is wasted Mach IPC.
private let axLeafRoles: Set<String> = [
    "AXStaticText", "AXImage", "AXButton", "AXTextField", "AXTextArea",
    "AXLink", "AXCheckBox", "AXMenuItem", "AXRadioButton", "AXSlider",
    "AXMenuBarItem", "AXPopUpButton", "AXHeading", "AXValueIndicator",
]

/// Maximum AX nodes visited in one empty-web-area check (bounds worst-case Mach IPC).
private let emptyWebAreaNodeBudget = 250

/// A web area with nothing in it, at or below `element`: a page whose tree is not built (yet).
private func hasEmptyWebArea(_ element: AXUIElement, depth: Int) -> Bool {
    var remaining = emptyWebAreaNodeBudget
    return hasEmptyWebArea(element, depth: depth, remaining: &remaining)
}

private func hasEmptyWebArea(_ element: AXUIElement, depth: Int, remaining: inout Int) -> Bool {
    guard remaining > 0 else { return false }
    remaining -= 1
    let role = attribute(element, kAXRoleAttribute) as? String
    if role == "AXWebArea" {
        var count: CFIndex = 0
        if AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count) == .success {
            return count == 0
        }
        return children(element).isEmpty
    }
    guard depth > 0 else { return false }
    if let role, axLeafRoles.contains(role) { return false }
    return children(element).prefix(50).contains { hasEmptyWebArea($0, depth: depth - 1, remaining: &remaining) }
}

/// `element` or one of its parents is a link; `unchecked` when it sits on an empty web area.
private func classify(_ start: AXUIElement) -> LinkCheck {
    if hasEmptyWebArea(start, depth: 4) { return .unchecked }
    var element = start
    for _ in 0..<16 {
        if (attribute(element, kAXRoleAttribute) as? String) == "AXLink" { return .link }
        guard let parent = asElement(attribute(element, kAXParentAttribute)) else { return .clear }
        element = parent
    }
    return .clear
}

/// Asks again while a just-asked Electron app builds its tree (it builds it asynchronously).
private func checkWithRetry(_ check: () -> LinkCheck) -> LinkCheck {
    var result = check()
    for _ in 0..<6 where result == .unchecked {
        usleep(150_000)
        result = check()
    }
    return result
}

/// A click at `point` would follow a link, or cannot be checked (fail safe: both are refused).
private func linkAt(pid: pid_t, point: CGPoint) -> LinkCheck {
    let app = AXUIElementCreateApplication(pid)
    _ = exposeWebTree(app)
    return checkWithRetry {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success, let element = hit else {
            return .unchecked
        }
        return classify(element)
    }
}

/// Return (or text) would land on a focused link, or the focus cannot be checked in a web app.
private func linkFocused(pid: pid_t) -> LinkCheck {
    let app = AXUIElementCreateApplication(pid)
    let electron = exposeWebTree(app)
    return checkWithRetry {
        if let focused = asElement(attribute(app, kAXFocusedUIElementAttribute)) { return classify(focused) }
        // No focus reported: a native app with nothing focused is fine; a web app's is unknown.
        if electron { return .unchecked }
        if let window = asElement(attribute(app, kAXFocusedWindowAttribute)), hasEmptyWebArea(window, depth: 6) { return .unchecked }
        return .clear
    }
}

private func refuseLink(_ check: LinkCheck) throws {
    switch check {
    case .clear: return
    case .link: throw ComputerFailure("link")
    case .unchecked: throw ComputerFailure("unchecked")
    }
}

private func click(_ request: [String: Any], pid: pid_t, at point: CGPoint) throws {
    let right = (request["button"] as? String) == "right"
    let clicks = (request["clicks"] as? Int) == 2 ? 2 : 1
    let (down, up, button): (CGEventType, CGEventType, CGMouseButton) =
        right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
    for n in 1...clicks {
        for type in [down, up] {
            guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
                throw ComputerFailure("failed", "event")
            }
            event.setIntegerValueField(.mouseEventClickState, value: Int64(n))
            event.postToPid(pid)
            usleep(30_000)
        }
    }
}

private func scroll(_ request: [String: Any], pid: pid_t, at point: CGPoint) throws {
    let amount = Int32(min(20, max(1, request["amount"] as? Int ?? 3)))
    let direction = request["direction"] as? String ?? "down"
    let dy: Int32 = direction == "up" ? amount : direction == "down" ? -amount : 0
    let dx: Int32 = direction == "left" ? amount : direction == "right" ? -amount : 0
    guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else {
        throw ComputerFailure("failed", "event")
    }
    event.location = point
    event.postToPid(pid)
}

private func typeText(_ text: String, pid: pid_t) throws {
    let units = Array(text.utf16)
    var index = 0
    while index < units.count {
        let chunk = Array(units[index..<min(units.count, index + typeChunkUnits)])
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else { throw ComputerFailure("failed", "event") }
            chunk.withUnsafeBufferPointer { event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: $0.baseAddress) }
            event.postToPid(pid)
        }
        usleep(10_000)
        index += typeChunkUnits
    }
}

/// US-layout virtual key codes (Carbon's kVK_*).
private let keyCodes: [String: CGKeyCode] = [
    "return": 36, "tab": 48, "space": 49, "delete": 51, "escape": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
    "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
    "9": 25, "7": 26, "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40,
    "n": 45, "m": 46,
]

private func pressKey(_ request: [String: Any], pid: pid_t) throws {
    guard let name = request["key"] as? String, let code = keyCodes[name] else { throw ComputerFailure("bad-request", "key") }
    var flags = CGEventFlags()
    for modifier in request["modifiers"] as? [String] ?? [] {
        switch modifier {
        case "cmd": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "option": flags.insert(.maskAlternate)
        case "control": flags.insert(.maskControl)
        default: throw ComputerFailure("bad-request", "modifier")
        }
    }
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { throw ComputerFailure("failed", "event") }
        event.flags = flags
        event.postToPid(pid)
    }
}

private func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

/// Presses the menu bar item at `path` (titles from the menu bar down).
private func chooseMenu(_ request: [String: Any], pid: pid_t) throws {
    guard let path = request["path"] as? [String], path.count >= 2 else { throw ComputerFailure("bad-request", "path") }
    let app = AXUIElementCreateApplication(pid)
    guard let barObject = attribute(app, kAXMenuBarAttribute), CFGetTypeID(barObject) == AXUIElementGetTypeID() else {
        throw ComputerFailure("no-menu")
    }
    var current = barObject as! AXUIElement
    for (depth, title) in path.enumerated() {
        // Below the bar, an item's children are its menu; the menu's children are the items.
        let candidates = depth == 0 ? children(current) : children(current).flatMap { children($0) }
        guard let item = candidates.first(where: {
            (attribute($0, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespaces).lowercased() == title.lowercased()
        }) else { throw ComputerFailure("no-menu") }
        if (attribute(item, kAXEnabledAttribute) as? Bool) == false { throw ComputerFailure("no-menu") }
        current = item
    }
    guard AXUIElementPerformAction(current, kAXPressAction as CFString) == .success else { throw ComputerFailure("no-menu") }
}

private func handle(_ request: [String: Any]) throws -> [String: Any] {
    let op = request["op"] as? String ?? ""
    switch op {
    case "permissions":
        return ["ok": true, "screenRecording": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()]
    case "request-permissions":
        // Shown for "Aftermath Computer Use"; a grant takes effect on its next run (each run is a new process).
        let accessibility = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        let screenRecording = CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess()
        return ["ok": true, "screenRecording": screenRecording, "accessibility": accessibility]
    case "apps":
        let apps = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular && $0.bundleIdentifier != nil }
            .map { ["bundleId": $0.bundleIdentifier ?? "", "name": $0.localizedName ?? "", "active": $0.isActive] as [String: Any] }
        return ["ok": true, "apps": apps]
    default:
        break
    }
    guard let bundleId = request["bundleId"] as? String else { throw ComputerFailure("bad-request", "bundleId") }
    let app = try runningApp(bundleId)
    let pid = app.processIdentifier
    let list = { windows(of: pid).map { ["id": Int($0.id), "title": $0.title, "width": Int($0.bounds.width), "height": Int($0.bounds.height)] as [String: Any] } }
    switch op {
    case "windows":
        try requireScreenRecording()
        return ["ok": true, "windows": list()]
    case "screenshot":
        try requireScreenRecording()
        let target = try window(request, of: pid)
        let image = try capture(target)
        return ["ok": true, "png": try png(image), "windowId": Int(target.id), "width": image.width, "height": image.height, "windows": list()]
    case "click", "scroll":
        try requireAccessibility()
        let target = try window(request, of: pid)
        let point = try screenPoint(request, in: target)
        if op == "click" {
            // Links open the owner's browser, signed in: never clicked (the agent uses Aftermath's browser).
            // A link, or a spot Accessibility cannot describe (an Electron page not exposed yet), is refused.
            try refuseLink(linkAt(pid: pid, point: point))
            try click(request, pid: pid, at: point)
        } else {
            try scroll(request, pid: pid, at: point)
        }
        return ["ok": true]
    case "type":
        try requireAccessibility()
        guard let text = request["text"] as? String, !text.isEmpty else { throw ComputerFailure("bad-request", "text") }
        // Tab and Return would move focus onto a link and follow it past the focus check below:
        // they go through `key`, which checks the focus before each press.
        if text.unicodeScalars.contains(where: { $0 == "\t" || $0 == "\n" || $0 == "\r" || $0 == "\u{2028}" || $0 == "\u{2029}" }) { throw ComputerFailure("bad-request", "tab or newline") }
        // Text (a newline is Return) never goes to a focused link, or to a focus that cannot be checked.
        try refuseLink(linkFocused(pid: pid))
        try typeText(text, pid: pid)
        return ["ok": true]
    case "key":
        try requireAccessibility()
        // Return or Space on a focused link would follow it: refused, as is an unknown focus in a web app.
        if ["return", "space"].contains(request["key"] as? String ?? "") { try refuseLink(linkFocused(pid: pid)) }
        try pressKey(request, pid: pid)
        return ["ok": true]
    case "menu":
        try requireAccessibility()
        try chooseMenu(request, pid: pid)
        return ["ok": true]
    default:
        throw ComputerFailure("bad-request", "op")
    }
}

/// `--computer`: one request on stdin, one answer on stdout.
func runComputer() -> Never {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = (try? JSONSerialization.jsonObject(with: input)) as? [String: Any] else {
        emit(["ok": false, "error": "bad-request", "detail": "not JSON"])
    }
    do {
        emit(try handle(request))
    } catch let failure as ComputerFailure {
        emit(["ok": false, "error": failure.code, "detail": failure.detail])
    } catch {
        emit(["ok": false, "error": "failed", "detail": String(describing: error)])
    }
}
