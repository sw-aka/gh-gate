import AppKit

// Single colour menu bar version of macos/menubar-icon.svg: the merge seal from the
// app icon, drawn as a template image so macOS tints it for light and dark menu bars.
func statusIcon(description: String) -> NSImage {
    let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
        NSColor.black.set()
        let rosette = NSBezierPath()
        func polar(_ r: CGFloat, _ step: Double) -> NSPoint {
            let a = step * Double.pi / 6 - Double.pi / 2
            return NSPoint(x: 9 + r * CGFloat(cos(a)), y: 9 + r * CGFloat(sin(a)))
        }
        rosette.move(to: polar(7.4, 0))
        for k in 0..<12 {
            let p0 = polar(7.4, Double(k)), q = polar(8.9, Double(k) + 0.5), p1 = polar(7.4, Double(k + 1))
            rosette.curve(to: p1, controlPoint1: NSPoint(x: p0.x + 2 * (q.x - p0.x) / 3, y: p0.y + 2 * (q.y - p0.y) / 3),
                          controlPoint2: NSPoint(x: p1.x + 2 * (q.x - p1.x) / 3, y: p1.y + 2 * (q.y - p1.y) / 3))
        }
        rosette.close(); rosette.lineWidth = 1.3; rosette.lineJoinStyle = .round; rosette.stroke()
        // Merge glyph in unit space: trunk at x 0, commits at y -1 and 1, merge commit at (1.1, 0.15).
        let s: CGFloat = 3.7
        func p(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: 7.0 + s * x, y: 9 + s * y) }
        func dot(_ x: CGFloat, _ y: CGFloat, _ r: CGFloat) {
            let c = p(x, y); NSBezierPath(ovalIn: NSRect(x: c.x - s * r, y: c.y - s * r, width: 2 * s * r, height: 2 * s * r)).fill()
        }
        let lines = NSBezierPath(); lines.lineWidth = 1.2; lines.lineCapStyle = .round
        lines.move(to: p(0, -1)); lines.line(to: p(0, 1))
        lines.move(to: p(0, -0.6)); lines.curve(to: p(0.75, 0.15), controlPoint1: p(0, -0.6 + 0.4142), controlPoint2: p(0.3358, 0.15))
        lines.line(to: p(1.1, 0.15)); lines.stroke()
        dot(0, -1, 0.3); dot(0, 1, 0.3); dot(1.1, 0.15, 0.55)
        // Knock the check out of the merge commit so it shows the menu bar through it.
        NSGraphicsContext.current?.compositingOperation = .clear
        let check = NSBezierPath(); check.lineWidth = s * 0.17; check.lineCapStyle = .round; check.lineJoinStyle = .round
        check.move(to: p(0.86, 0.17)); check.line(to: p(1.04, 0.35)); check.line(to: p(1.38, -0.03)); check.stroke()
        return true
    }
    image.isTemplate = true
    image.accessibilityDescription = description
    return image
}
