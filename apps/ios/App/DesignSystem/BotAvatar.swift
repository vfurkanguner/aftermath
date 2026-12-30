import AftermathDesign
import AftermathKit
import SwiftUI

/// A bot's figure in its rounded square. Beside its name it says nothing of its own.
struct BotAvatar: View {
    let look: BotLook
    let side: CGFloat
    /// Off, or without a name yet.
    var grey = false

    var body: some View {
        let hue = BotFigures.hue(look, grey: grey)
        let square = RoundedRectangle(cornerRadius: side * BotFigures.corner / 100, style: .circular)
        ZStack {
            square.fill(Theme.paint(hue.dark))
            ForEach(Array(BotFigures.pieces(look).enumerated()), id: \.offset) { _, piece in
                BotPieceShape(strokes: piece.strokes)
                    .fill(Theme.paint(piece.tone == "l" ? hue.light : piece.tone == "m" ? hue.mid : hue.dark))
            }
            square.strokeBorder(Theme.figureEdge, lineWidth: side / 50)
        }
        .frame(width: side, height: side)
        .accessibilityHidden(true)
    }
}

/// A piece of a figure, drawn in a square of 100.
private struct BotPieceShape: Shape {
    let strokes: [BotStroke]

    func path(in rect: CGRect) -> Path {
        var p = Path()
        for stroke in strokes {
            switch stroke {
            case let .move(to): p.move(to: to)
            case let .line(to): p.addLine(to: to)
            case let .curve(a, b, to): p.addCurve(to: to, control1: a, control2: b)
            case .close: p.closeSubpath()
            }
        }
        let scale = rect.width / 100
        return p.applying(CGAffineTransform(translationX: rect.minX, y: rect.minY).scaledBy(x: scale, y: scale))
    }
}

/// Someone, by their first letters in a colour of their own.
struct Face: View {
    let name: String
    let seed: String
    var side: CGFloat = Theme.Size.avatar

    var body: some View {
        let face = BotFace(name: name, seed: seed)
        Text(face.letters)
            .font(side > Theme.Size.touch ? Theme.Typeface.body.weight(.semibold) : side > Theme.Size.face ? Theme.Typeface.base.weight(.semibold) : Theme.Typeface.xs.weight(.semibold))
            .minimumScaleFactor(0.5)
            .lineLimit(1)
            .foregroundStyle(Theme.paint(face.hue.light))
            .padding(Theme.Space.s0_5)
            .frame(width: side, height: side)
            .background(Theme.paint(face.hue.dark), in: Circle())
            .accessibilityHidden(true)
    }
}

/// The twelve figures and eight colours.
struct LookPicker: View {
    let look: BotLook
    let pick: (BotLook) -> Void

    var body: some View {
        VStack(spacing: Theme.Space.s3) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: 6), spacing: Theme.Space.s2) {
                ForEach(BotFigures.shapes, id: \.self) { shape in
                    let this = BotLook(shape: shape, hue: look.hue)
                    Button { pick(this) } label: {
                        BotAvatar(look: this, side: Theme.Size.botChoice)
                            .padding(Theme.Space.s1)
                            .overlay {
                                if shape == look.shape { RoundedRectangle(cornerRadius: Theme.Radius.md, style: .continuous).strokeBorder(Theme.text, lineWidth: Theme.Size.pickedLine) }
                            }
                            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(shape)
                    .accessibilityAddTraits(shape == look.shape ? .isSelected : [])
                    .accessibilityIdentifier("look-\(shape)")
                }
            }
            HStack(spacing: 0) {
                ForEach(BotFigures.hues, id: \.hue) { hue in
                    Button { pick(BotLook(shape: look.shape, hue: hue.hue)) } label: {
                        Circle()
                            .fill(Theme.paint(hue.dot))
                            .frame(width: Theme.Size.botDot, height: Theme.Size.botDot)
                            .padding(Theme.Space.s1)
                            .overlay {
                                if hue.hue == look.hue { Circle().strokeBorder(Theme.text, lineWidth: Theme.Size.pickedLine) }
                            }
                            .frame(maxWidth: .infinity, minHeight: Theme.Size.touch)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(hue.name)
                    .accessibilityAddTraits(hue.hue == look.hue ? .isSelected : [])
                }
            }
        }
    }
}
