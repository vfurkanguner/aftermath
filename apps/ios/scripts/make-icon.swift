// Renders the iPhone app icon from the Aftermath mark (apps/desktop/build/icon.svg: a sun clearing
// the horizon, its reflection fading below) as a full-bleed, opaque 1024 px PNG: iOS masks the
// corners itself, so the desktop's rounded body and its 100 px inset are dropped and the body's
// gradient fills the square. The mark keeps the desktop's proportions, scaled with the body.
//
//   swift apps/ios/scripts/make-icon.swift apps/ios/App/Assets.xcassets/AppIcon.appiconset/AppIcon.png
import AppKit
import CoreGraphics

let out = CommandLine.arguments.dropFirst().first ?? "AppIcon.png"
let size = 1024
// The desktop body is 824 px inset 100 px: map that square onto the whole icon.
let scale = CGFloat(size) / 824
func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: (x - 100) * scale, y: CGFloat(size) - (y - 100) * scale) }

let space = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!

// The body: #1c1c1c at the top to #050505 at the bottom.
let gradient = CGGradient(colorsSpace: space, colors: [
    CGColor(srgbRed: 0x1C / 255, green: 0x1C / 255, blue: 0x1C / 255, alpha: 1),
    CGColor(srgbRed: 0x05 / 255, green: 0x05 / 255, blue: 0x05 / 255, alpha: 1),
] as CFArray, locations: [0, 1])!
ctx.drawLinearGradient(gradient, start: CGPoint(x: 0, y: CGFloat(size)), end: .zero, options: [])

ctx.setLineCap(.round)
func stroke(_ width: CGFloat, alpha: CGFloat, _ build: (CGMutablePath) -> Void) {
    let path = CGMutablePath()
    build(path)
    ctx.addPath(path)
    ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: alpha))
    ctx.setLineWidth(width * scale)
    ctx.strokePath()
}

// The sun's ring, broken by the horizon (centre 512,560, r 160).
stroke(36, alpha: 1) { $0.addArc(center: p(512, 560), radius: 160 * scale, startAngle: .pi, endAngle: 0, clockwise: true) }
// The horizon.
stroke(36, alpha: 1) { $0.move(to: p(276, 560)); $0.addLine(to: p(748, 560)) }
// The reflection, fading.
stroke(28, alpha: 0.6) { $0.move(to: p(372, 640)); $0.addLine(to: p(652, 640)) }
stroke(24, alpha: 0.3) { $0.move(to: p(444, 708)); $0.addLine(to: p(580, 708)) }
// The sun's core (a half disc, r 72).
let core = CGMutablePath()
core.addArc(center: p(512, 560), radius: 72 * scale, startAngle: .pi, endAngle: 0, clockwise: true)
core.closeSubpath()
ctx.addPath(core)
ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
ctx.fillPath()

let image = ctx.makeImage()!
let rep = NSBitmapImageRep(cgImage: image)
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print("wrote \(out)")
