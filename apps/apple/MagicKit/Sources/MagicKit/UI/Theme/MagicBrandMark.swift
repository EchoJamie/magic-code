import SwiftUI

public struct MagicBrandMark: Shape {
    public init() {}

    public func path(in rect: CGRect) -> Path {
        let points: [(CGFloat, CGFloat)] = [
            (32,40), (128,106), (224,40), (224,216), (168,216), (168,178),
            (203,148), (168,115), (168,145), (128,174), (80,141), (80,183), (32,216),
        ]
        var path = Path()
        path.addLines(points.map { x, y in
            CGPoint(x: rect.minX + (x - 32) * rect.width / 192, y: rect.minY + (y - 40) * rect.height / 176)
        })
        path.closeSubpath()
        return path
    }
}

#if os(macOS)
public enum MenuMark: CaseIterable {
    case idle, active, attention

    public var image: NSImage {
        let image = NSImage(size: NSSize(width: 23.6, height: 18), flipped: true) { _ in
            NSColor.black.setFill()
            let path = MagicBrandMark().path(in: CGRect(x: 0, y: 1.7, width: 16, height: 14.6))
            NSBezierPath(cgPath: path.cgPath).fill()
            switch self {
            case .idle: break
            case .active:
                NSBezierPath(ovalIn: NSRect(x: 17.6, y: 6, width: 6, height: 6)).fill()
            case .attention:
                NSBezierPath(roundedRect: NSRect(x: 19.58, y: 6, width: 2.04, height: 3.36), xRadius: 1, yRadius: 1).fill()
                NSBezierPath(ovalIn: NSRect(x: 19.58, y: 10, width: 2.04, height: 2.04)).fill()
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}
#endif
