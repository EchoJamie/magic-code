import SwiftUI

public struct MagicProgressArc: View {
    @Environment(\.magicStyle) private var style
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.magicWindowVisible) private var windowVisible
    public init() {}

    public var body: some View {
        let paused = reduced || !windowVisible
        TimelineView(.animation(minimumInterval: 1 / 30, paused: paused)) { clock in
            Canvas { context, size in
                let box = CGRect(origin: .zero, size: size).insetBy(dx: 1, dy: 1)
                context.stroke(Path(ellipseIn: box), with: .color(style.hairline), lineWidth: 1.5)
                let angle = paused ? 0 : clock.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1) * 360
                var arc = Path()
                arc.addArc(center: CGPoint(x: box.midX, y: box.midY), radius: box.width / 2,
                           startAngle: .degrees(angle), endAngle: .degrees(angle + 240), clockwise: false)
                context.stroke(arc, with: .color(style.brand), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
            }
        }.frame(width: 14, height: 14)
    }
}

/// 窗口不可见时冻结为静态文本，避免后台或已关闭的常驻窗口维持定时器刷新。
public struct MagicElapsedTimerText: View {
    let since: Date
    @Environment(\.magicWindowVisible) private var windowVisible

    public init(since: Date) {
        self.since = since
    }

    public var body: some View {
        if windowVisible {
            Text(since, style: .timer)
        } else {
            Text(Duration.seconds(Int(max(0, Date().timeIntervalSince(since)))).formatted(.time(pattern: .minuteSecond)))
        }
    }
}

/// 窗口不可见时冻结为静态相对时间文本，可见后立即恢复实时更新。
public struct MagicRelativeTimeText: View {
    let date: Date
    @Environment(\.magicWindowVisible) private var windowVisible
    @Environment(\.locale) private var locale

    public init(date: Date) {
        self.date = date
    }

    public var body: some View {
        if windowVisible {
            Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow))
        } else {
            let format = Date.RelativeFormatStyle(presentation: .numeric, unitsStyle: .narrow, locale: locale)
            Text(date.formatted(format))
        }
    }
}
