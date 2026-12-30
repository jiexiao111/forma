import CoreGraphics
import Foundation
import ImageIO

@main
struct MakeIcon {
    static func main() throws {
        let dir = URL(fileURLWithPath: CommandLine.arguments[1])
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let colors = [
            CGColor(red: 0.22, green: 0.67, blue: 0.51, alpha: 1),
            CGColor(red: 0.025, green: 0.31, blue: 0.27, alpha: 1)
        ] as CFArray
        let gradient = CGGradient(colorsSpace: space, colors: colors, locations: nil)!
        for points in [16, 32, 128, 256, 512] {
            for scale in 1...2 {
                let pixels = points * scale
                let ctx = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                                    bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                ctx.scaleBy(x: CGFloat(pixels) / 24, y: CGFloat(pixels) / 24)
                let tile = CGPath(roundedRect: CGRect(x: 2, y: 2, width: 20, height: 20),
                                  cornerWidth: 4.65, cornerHeight: 4.65, transform: nil)
                ctx.saveGState()
                ctx.setShadow(offset: CGSize(width: 0, height: -0.4), blur: 0.8,
                              color: CGColor(gray: 0, alpha: 0.24))
                ctx.addPath(tile)
                ctx.fillPath()
                ctx.restoreGState()
                ctx.addPath(tile)
                ctx.clip()
                ctx.drawLinearGradient(gradient, start: CGPoint(x: 4, y: 22), end: CGPoint(x: 20, y: 2),
                                       options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
                ctx.translateBy(x: 4.35, y: 4.35)
                ctx.scaleBy(x: 0.85, y: 0.85)
                Mark.draw(in: ctx, filled: true)
                let name = "icon_\(points)x\(points)" + (scale == 2 ? "@2x" : "") + ".png"
                let url = dir.appendingPathComponent(name)
                let out = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
                CGImageDestinationAddImage(out, ctx.makeImage()!, nil)
                guard CGImageDestinationFinalize(out) else { throw CocoaError(.fileWriteUnknown) }
            }
        }
    }
}
