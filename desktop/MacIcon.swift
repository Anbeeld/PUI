import AppKit
import SwiftUI

let source = URL(fileURLWithPath: CommandLine.arguments[1])
let iconset = URL(fileURLWithPath: CommandLine.arguments[2])
guard let artwork = NSBitmapImageRep(data: try Data(contentsOf: source))?.cgImage,
      let colorSpace = artwork.colorSpace else {
    throw CocoaError(.fileReadCorruptFile)
}

// Match the Safari web app's 824px tile centered on a 1024px canvas.
let tile = CGRect(x: 100, y: 100, width: 824, height: 824)
let outline = RoundedRectangle(cornerRadius: 164, style: .continuous).path(in: tile).cgPath
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let pixels = size * scale
        guard let context = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
                                      bytesPerRow: 0, space: colorSpace,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
            throw CocoaError(.fileWriteUnknown)
        }
        let factor = CGFloat(pixels) / 1024
        context.scaleBy(x: factor, y: factor)
        context.addPath(outline)
        context.clip()
        context.setFillColor(gray: 1, alpha: 1)
        context.fill(tile)

        // Snap the logo's four equal cells to device pixels at each resolution.
        let cell = (520 * factor / 4).rounded()
        let side = cell * 4 / factor
        context.interpolationQuality = .none
        context.draw(artwork, in: tile.insetBy(dx: (tile.width - side) / 2, dy: (tile.height - side) / 2))
        guard let image = context.makeImage(),
              let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        let name = "icon_\(size)x\(size)\(scale == 2 ? "@2x" : "").png"
        try png.write(to: iconset.appendingPathComponent(name))
    }
}
