// Render the same folded page at menu-bar and Finder icon sizes.
import CoreGraphics

enum Mark {
    static func draw(in ctx: CGContext, filled: Bool) {
        ctx.saveGState()
        defer { ctx.restoreGState() }
        ctx.setLineJoin(.round)
        ctx.setLineCap(.round)
        ctx.setLineWidth(1.5)
        ctx.move(to: CGPoint(x: 4.5, y: 1.25))
        ctx.addLine(to: CGPoint(x: 13.5, y: 1.25))
        ctx.addQuadCurve(to: CGPoint(x: 15.5, y: 3.25), control: CGPoint(x: 15.5, y: 1.25))
        ctx.addLine(to: CGPoint(x: 15.5, y: 11.5))
        ctx.addLine(to: CGPoint(x: 10.25, y: 16.75))
        ctx.addLine(to: CGPoint(x: 4.5, y: 16.75))
        ctx.addQuadCurve(to: CGPoint(x: 2.5, y: 14.75), control: CGPoint(x: 2.5, y: 16.75))
        ctx.addLine(to: CGPoint(x: 2.5, y: 3.25))
        ctx.addQuadCurve(to: CGPoint(x: 4.5, y: 1.25), control: CGPoint(x: 2.5, y: 1.25))
        ctx.closePath()

        if filled {
            ctx.setShadow(offset: CGSize(width: 0, height: -0.45), blur: 0.7,
                          color: CGColor(gray: 0, alpha: 0.28))
            ctx.setFillColor(CGColor(gray: 1, alpha: 1))
            ctx.fillPath()
            ctx.setShadow(offset: .zero, blur: 0, color: nil)
        } else {
            ctx.setStrokeColor(CGColor(gray: 0, alpha: 1))
            ctx.strokePath()
        }
        ctx.move(to: CGPoint(x: 10.25, y: 16.75))
        ctx.addLine(to: CGPoint(x: 10.25, y: 12.75))
        ctx.addQuadCurve(to: CGPoint(x: 11.5, y: 11.5), control: CGPoint(x: 10.25, y: 11.5))
        ctx.addLine(to: CGPoint(x: 15.5, y: 11.5))
        if filled {
            ctx.setFillColor(CGColor(red: 0.53, green: 0.83, blue: 0.70, alpha: 1))
            ctx.fillPath()
            ctx.setStrokeColor(CGColor(red: 0.04, green: 0.35, blue: 0.28, alpha: 1))
        } else {
            ctx.strokePath()
        }
        // An F drawn like two lines of type on the page.
        ctx.move(to: CGPoint(x: 6, y: 4))
        ctx.addLine(to: CGPoint(x: 6, y: 8.75))
        ctx.addLine(to: CGPoint(x: 12, y: 8.75))
        ctx.move(to: CGPoint(x: 6, y: 6.25))
        ctx.addLine(to: CGPoint(x: 10, y: 6.25))
        ctx.strokePath()
    }
}
