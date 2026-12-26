import AppKit
// Draws macos/icon.svg (merge seal). Coordinates are SVG space: origin top left, y down.
let output = CommandLine.arguments[1]
let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024, bitsPerSample: 8, samplesPerPixel: 4,
    hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!.retagging(with: .sRGB)!
func rgb(_ hex: Int) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
}
let green = rgb(0x3fb950), white = rgb(0xe8edf5), ink = rgb(0x0f1b30)
func stroke(_ path: NSBezierPath, _ color: NSColor, _ width: CGFloat) {
    color.setStroke(); path.lineWidth = width; path.lineCapStyle = .round; path.lineJoinStyle = .round; path.stroke()
}
func dot(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat, _ color: NSColor) {
    color.setFill(); NSBezierPath(ovalIn: NSRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r)).fill()
}
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
let flip = NSAffineTransform(); flip.translateX(by: 0, yBy: 1024); flip.scaleX(by: 1, yBy: -1); flip.concat()
let background = NSBezierPath(roundedRect: NSRect(x: 40, y: 40, width: 944, height: 944), xRadius: 210, yRadius: 210)
NSGradient(starting: rgb(0x1b2a44), ending: rgb(0x0c1526))!.draw(in: background, angle: 90)
// Scalloped rosette: 16 quadratic bumps, valleys at r 306, controls at r 354.
let rosette = NSBezierPath()
func polar(_ r: CGFloat, _ step: Double) -> NSPoint {
    let a = step * Double.pi / 8 - Double.pi / 2
    return NSPoint(x: 512 + r * CGFloat(cos(a)), y: 512 + r * CGFloat(sin(a)))
}
rosette.move(to: polar(306, 0))
for k in 0..<16 {
    let p0 = polar(306, Double(k)), q = polar(354, Double(k) + 0.5), p1 = polar(306, Double(k + 1))
    rosette.curve(to: p1, controlPoint1: NSPoint(x: p0.x + 2 * (q.x - p0.x) / 3, y: p0.y + 2 * (q.y - p0.y) / 3),
                  controlPoint2: NSPoint(x: p1.x + 2 * (q.x - p1.x) / 3, y: p1.y + 2 * (q.y - p1.y) / 3))
}
rosette.close()
stroke(rosette, green, 36)
let ring = NSBezierPath(ovalIn: NSRect(x: 262, y: 262, width: 500, height: 500))
ring.setLineDash([3, 26], count: 2, phase: 0)
stroke(ring, green, 12)
// Merge glyph, scaled 0.8 and centred inside the ring.
let glyph = NSAffineTransform(); glyph.translateX(by: 91.2, yBy: 102.4); glyph.scale(by: 0.8); glyph.concat()
let trunk = NSBezierPath(); trunk.move(to: NSPoint(x: 392, y: 372)); trunk.line(to: NSPoint(x: 392, y: 652))
stroke(trunk, white, 44)
let branch = NSBezierPath(); branch.move(to: NSPoint(x: 392, y: 412)); branch.line(to: NSPoint(x: 392, y: 422))
branch.curve(to: NSPoint(x: 502, y: 532), controlPoint1: NSPoint(x: 392, y: 482.75), controlPoint2: NSPoint(x: 441.25, y: 532))
branch.line(to: NSPoint(x: 632, y: 532))
stroke(branch, white, 44)
dot(392, 372, 46, white); dot(392, 652, 46, white); dot(632, 532, 74, green)
let check = NSBezierPath(); check.move(to: NSPoint(x: 598, y: 534)); check.line(to: NSPoint(x: 622, y: 558)); check.line(to: NSPoint(x: 668, y: 508))
stroke(check, ink, 22)
NSGraphicsContext.current?.flushGraphics()
try bitmap.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output))
