#if os(iOS)
import SwiftUI

struct ThinkingDisclosurePill: View {
    let summary: String?
    let duration: Double?
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    private var title: String {
        if summary == nil { return lang("正在思考…", "Thinking…") }
        guard let duration else { return lang("思考过程", "Thought") }
        let value = String(format: "%.1fs", duration / 1000)
        return lang("思考了 \(value)", "Thought for \(value)")
    }

    private var pill: some View {
        HStack(spacing: 6) {
            Image(systemName: "brain").foregroundStyle(style.muted)
            Text(title)
            if summary != nil {
                Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.system(size: 11, weight: .medium))
            }
        }
        .font(.system(size: 12.5, weight: .medium)).foregroundStyle(style.secondary)
        .padding(.horizontal, 10).frame(height: 28).background(style.badge, in: Capsule())
        .overlay(Capsule().strokeBorder(style.hairline, lineWidth: 0.5))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if summary == nil { pill }
            else {
                Button {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { expanded.toggle() }
                } label: { pill.contentShape(Rectangle().inset(by: -8)) }
            }
            if expanded, let summary {
                Text(summary).textSelection(.enabled).font(.system(size: 14)).lineSpacing(3)
                    .foregroundStyle(style.secondary).padding(.leading, 12)
                    .overlay(alignment: .leading) { Capsule().fill(style.hairline).frame(width: 2) }
                    .padding(.leading, 8)
            }
        }
    }
}

struct ToolActivityTimelineWidget: View {
    let activity: RichActivity
    let onLog: (RichStep) -> Void
    @State private var expanded = false
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    private var summary: String {
        var parts = [String]()
        let count = Int(activity.inspections)
        let tests = Int(activity.tests)
        if count > 0 { parts.append(lang("探查 \(count) 次", count == 1 ? "1 inspection" : "\(count) inspections")) }
        if tests > 0 { parts.append(lang("测试命令 \(tests) 条", tests == 1 ? "1 test command" : "\(tests) test commands")) }
        if parts.isEmpty, let first = activity.steps.first { return first.detail.isEmpty ? first.name : first.detail }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(spacing: 0) {
            Button { expanded.toggle() } label: {
                HStack(spacing: 8) {
                    if activity.failed {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(style.danger)
                    } else if activity.steps.contains(where: { $0.ok == nil }) {
                        Image(systemName: "clock").foregroundStyle(style.brand)
                    } else {
                        Image(systemName: "checkmark.circle").foregroundStyle(style.ok)
                    }
                    Text(summary).font(.system(size: 13.5, weight: .medium)).lineLimit(1)
                    Spacer(minLength: 0)
                    if let ms = activity.elapsedMs {
                        Text(String(format: "%.1fs", ms / 1000)).font(.system(size: 12.5)).foregroundStyle(style.muted)
                    }
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 12, weight: .medium)).foregroundStyle(style.muted)
                }.padding(.horizontal, 12).frame(height: 40).contentShape(Rectangle())
            }
            if expanded {
                style.hairline.frame(height: 0.5)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(activity.steps, id: \.id) { step in
                        let showLog = step.output?.isEmpty == false
                        Button {
                            onLog(step)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: symbol(step)).frame(width: 16, height: 16)
                                    .foregroundStyle(step.ok == false ? style.danger : style.muted).background(style.elevated)
                                Text(step.detail.isEmpty ? step.name : step.detail)
                                    .foregroundStyle(style.secondary).lineLimit(1)
                                Spacer(minLength: 0)
                                if step.notExecuted == true {
                                    Text(lang("未执行", "Not executed")).foregroundStyle(style.muted)
                                } else if showLog {
                                    Text(lang("查看输出", "Output")).foregroundStyle(style.brand)
                                    Image(systemName: "chevron.right").font(.system(size: 11)).foregroundStyle(style.brand)
                                }
                            }.font(.system(size: 13.5)).frame(minHeight: showLog ? 44 : 28).contentShape(Rectangle())
                        }.disabled(!showLog)
                    }
                }
                .background(alignment: .leading) { style.edge.frame(width: 1).padding(.leading, 7.5).padding(.vertical, 8) }
                .padding(.horizontal, 12).padding(.vertical, 5)
            }
        }
        .agentCard(style)
        .onChange(of: activity.failed, initial: true) { _, failed in if failed { expanded = true } }
    }

    private func symbol(_ step: RichStep) -> String {
        if step.ok == false { return "exclamationmark.circle" }
        switch step.name {
        case "exec": return "terminal"
        case "read", "history_read": return "doc.text"
        case "grep", "glob", "web_search": return "magnifyingglass"
        case "edit", "write": return "pencil"
        case "ls": return "folder"
        default: return "wrench"
        }
    }
}

public struct MobileLogInspector: View {
    let step: RichStep
    let onClose: () -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    public init(step: RichStep, onClose: @escaping () -> Void) {
        self.step = step
        self.onClose = onClose
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(lang("步骤输出", "Step Output")).font(.system(size: 18, weight: .semibold))
                Spacer()
                if let output = step.output { CopyCode { output } }
                Button(action: onClose) { Text(lang("关闭", "Close")).inspectorControl() }
            }.font(.system(size: 14, weight: .medium))
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Text(step.detail.isEmpty ? step.name : step.detail).foregroundStyle(style.secondary).textSelection(.enabled)
                    ScrollView(.horizontal) {
                        Text(step.output ?? "").foregroundStyle(step.ok == false ? style.danger : style.primary)
                            .lineSpacing(3).textSelection(.enabled)
                    }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .font(.system(size: 12, design: .monospaced)).foregroundStyle(style.primary)
        .padding().background(style.bg)
    }
}
#endif
