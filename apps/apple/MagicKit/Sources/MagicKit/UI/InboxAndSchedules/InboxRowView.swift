#if os(macOS)
import SwiftUI

public struct InboxRowView: View {
    let title: String
    let subtitle: String
    let at: Double
    let selected: Bool
    let status: ScheduleRunOutcome?
    let unread: Bool
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    public init(title: String, subtitle: String, at: Double, selected: Bool, status: ScheduleRunOutcome?, unread: Bool) {
        self.title = title
        self.subtitle = subtitle
        self.at = at
        self.selected = selected
        self.status = status
        self.unread = unread
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                if let status {
                    Circle().fill(unread ? style.brand : .clear).frame(width: 6, height: 6)
                    let symbol = switch status {
                    case .succeeded: "checkmark"
                    case .failed: "exclamationmark"
                    case .interrupted: "stop.fill"
                    case .running: "clock"
                    }
                    Image(systemName: symbol)
                        .font(.system(size: 10, weight: .medium)).foregroundStyle(status.color(style))
                        .accessibilityLabel(status.title(lang))
                } else {
                    Image(systemName: "diamond.fill").font(.system(size: 8)).foregroundStyle(style.warn)
                }
                Text(title).fontWeight(.medium).foregroundStyle(unread ? style.primary : style.secondary)
                Spacer(minLength: 0)
                Text(Date(timeIntervalSince1970: at / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                    .foregroundStyle(style.muted).fixedSize()
            }
            HStack {
                Text(subtitle).foregroundStyle(style.muted)
                if status == nil {
                    Spacer(minLength: 0)
                    Text(lang("待拍板", "Needs You")).foregroundStyle(style.warn).fixedSize()
                        .padding(.horizontal, 6).background(style.warn.opacity(0.12), in: RoundedRectangle(cornerRadius: 4))
                }
            }.padding(.leading, status == nil ? 15 : 22)
        }
        .lineLimit(1).padding(.horizontal, 12).frame(height: 54)
        .desktopSelection(selected, style: style)
    }
}
#endif
