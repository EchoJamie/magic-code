import MagicKit
import SwiftUI

extension CompanionStore {
    func goal(_ action: CompanionRequestNativeGoalToggleAction, target: DesktopTarget, text: String? = nil) {
        guard let identity else { return }
        Task {
            do {
                let response = try await call(.nativeGoalToggle(.init(request: UUID().uuidString,
                    serviceInstance: identity.serviceInstance, session: target.id, nodeId: target.nodeId, action: action, text: text)))
                if case .nativeActionResult(let result) = response, !result.ok { self.error = result.error ?? result.note }
            } catch { self.error = error.localizedDescription }
        }
    }
}

struct GoalAndPlanBars: View {
    let store: CompanionStore
    let target: DesktopTarget
    let work: NativeWork
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var verdicts = false
    @State private var expanded = false

    var body: some View {
        if let goal = work.goal {
            HStack(spacing: 6) {
                Text("/goal").font(.system(size: 12, weight: .medium, design: .monospaced)).foregroundStyle(style.brand)
                Text(goal.text).lineLimit(1).help(goal.text)
                Spacer(minLength: 0)
                if let since = goal.activeSince, goal.status == .active {
                    Text(Date(timeIntervalSince1970: (since - goal.elapsedMs) / 1000), style: .timer)
                        .foregroundStyle(style.muted).fixedSize()
                } else {
                    Text(Duration.milliseconds(goal.elapsedMs).formatted(.time(pattern: .minuteSecond))).foregroundStyle(style.muted)
                }
                Button(lang("裁定", "Verdicts") + " (\(goal.verdicts.count))") { verdicts.toggle() }
                    .popover(isPresented: $verdicts) { verdictHistory(goal) }
                if goal.status != .done {
                    Button(goal.status == .active ? lang("暂停", "Pause") : lang("继续", "Resume")) {
                        store.goal(goal.status == .active ? .pause : .resume, target: target)
                    }
                }
            }
            .buttonStyle(DesktopButtonStyle(height: 22)).padding(.horizontal, 12)
            .frame(height: 36).background(style.elevated).desktopRule(style.hairline)
        }
        if let plan = work.plan {
            Button { expanded.toggle() } label: {
                HStack {
                    let done = plan.steps.count { $0.status == .completed }
                    Text(lang("计划 ", "Plan ") + "\(done)/\(plan.steps.count)")
                        .foregroundStyle(style.ok).fixedSize()
                    Text(plan.steps.first { $0.status == .inProgress }?.text ?? plan.goal ?? plan.notes).lineLimit(1)
                    Spacer()
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                }.padding(.horizontal, 16).frame(height: 32).desktopRule(style.hairline).contentShape(Rectangle())
            }.buttonStyle(.plain)
            if expanded {
                ScrollView {
                    VStack(alignment: .leading, spacing: 5) {
                        if let goal = plan.goal { Text(goal).fontWeight(.medium) }
                        ForEach(plan.steps.indices, id: \.self) { index in
                            let step = plan.steps[index]
                            HStack(alignment: .firstTextBaseline) {
                                Image(systemName: step.status == .completed ? "checkmark" : "circle")
                                    .foregroundStyle(step.status == .completed ? style.ok : step.status == .inProgress ? style.brand : style.subtle)
                                Text(step.text)
                            }
                        }
                        if !plan.notes.isEmpty { Text(plan.notes).foregroundStyle(style.muted) }
                    }.textSelection(.enabled).padding(12).frame(maxWidth: .infinity, alignment: .leading)
                }.frame(maxHeight: 150).background(style.elevated)
            }
        }
    }

    private func verdictHistory(_ goal: NativeGoalSummary) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text(goal.text).fontWeight(.semibold)
                ForEach(goal.verdicts.indices.reversed(), id: \.self) { index in
                    let item = goal.verdicts[index]
                    HStack {
                        Text(item.verdict == .continue ? lang("继续", "Continue") : lang("结束", "End"))
                        if let cause = item.cause {
                            Text(cause == .done ? lang("完成", "Done") : lang("待拍板", "Needs You"))
                                .foregroundStyle(cause == .done ? style.ok : style.warn)
                        }
                        Spacer()
                        Text(Date(timeIntervalSince1970: item.at / 1000), style: .time).foregroundStyle(style.muted)
                    }
                    Text(item.reason).padding(.bottom, 8).desktopRule(style.hairline)
                }
            }.padding(12).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
        }.frame(width: 350, height: 250).background(style.bg)
    }
}
