import SwiftUI

struct LatestMessageButton: View {
    let jump: () -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Button {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { jump() }
        } label: {
            Image(systemName: "arrow.down").font(.system(size: 14, weight: .medium))
                .foregroundStyle(style.primary).frame(width: 32, height: 32)
                .background(style.elevated, in: Circle())
                .overlay(Circle().strokeBorder(style.hairline, lineWidth: 0.5))
                .frame(width: 44, height: 44).contentShape(Circle())
        }
        .buttonStyle(.plain).padding(6)
        .accessibilityLabel(lang("回到最新消息", "Jump to latest message"))
        .help(lang("回到最新消息", "Jump to latest message"))
    }
}
