import SwiftUI

public struct MagicProgressArc: View {
    @Environment(\.magicStyle) private var style
    @Environment(\.accessibilityReduceMotion) private var reduced
    public init() {}

    public var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduced)) { clock in
            Canvas { context, size in
                let box = CGRect(origin: .zero, size: size).insetBy(dx: 1, dy: 1)
                context.stroke(Path(ellipseIn: box), with: .color(style.hairline), lineWidth: 1.5)
                let angle = reduced ? 0 : clock.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1) * 360
                var arc = Path()
                arc.addArc(center: CGPoint(x: box.midX, y: box.midY), radius: box.width / 2,
                           startAngle: .degrees(angle), endAngle: .degrees(angle + 240), clockwise: false)
                context.stroke(arc, with: .color(style.brand), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
            }
        }.frame(width: 14, height: 14)
    }
}
