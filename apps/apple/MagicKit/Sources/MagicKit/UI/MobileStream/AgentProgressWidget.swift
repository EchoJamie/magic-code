#if os(iOS)
import SwiftUI

struct AgentProgressWidget: View {
    let work: NativeWork
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var expanded = false

    struct Step {
        let title: String
        let owner: String?
        let status: PlanStepStatus
    }

    // 展示一个进度分母，不把协作任务、Plan 与独立的目标判决累加。
    var steps: [Step] {
        if let tasks = work.board?.tasks, !tasks.isEmpty {
            return tasks.map { task in
                let owner = work.members?.first { $0.session == task.owner }?.name ?? task.owner
                return Step(title: task.title, owner: owner,
                            status: task.status == .done ? .completed : task.status == .inProgress ? .inProgress : .pending)
            }
        }
        return work.plan?.steps.map { Step(title: $0.text, owner: nil, status: $0.status) } ?? []
    }

    private var members: [NativeMember] {
        work.members?.filter { $0.session != work.session } ?? []
    }

    var body: some View {
        let items = steps
        if !items.isEmpty || work.goal != nil || !members.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Button { expanded.toggle() } label: {
                    HStack(spacing: 4) {
                        Text(lang("目标与子任务进度", "Goal & Subagent Progress"))
                            .font(.system(size: 14, weight: .semibold))
                        Spacer(minLength: 0)
                        if !items.isEmpty {
                            let done = items.count { $0.status == .completed }
                            Text(lang("已完成 \(done) / \(items.count) 步", "\(done) of \(items.count) steps"))
                                .foregroundStyle(style.brand).fixedSize()
                        }
                        Image(systemName: expanded ? "chevron.down" : "chevron.right").foregroundStyle(style.brand)
                    }.contentShape(Rectangle())
                }
                if !items.isEmpty {
                    HStack(spacing: 6) {
                        ForEach(items.indices, id: \.self) { i in
                            Capsule().fill(color(items[i].status)).frame(height: 4)
                        }
                    }
                    ForEach(items.indices.suffix(expanded ? items.count : 3), id: \.self) { i in
                        let step = items[i]
                        HStack(spacing: 8) {
                            Image(systemName: symbol(step.status)).foregroundStyle(color(step.status))
                            Text(step.title).font(.system(size: 13.5)).lineLimit(expanded ? nil : 1)
                                .foregroundStyle(step.status == .pending ? style.muted : style.secondary)
                            Spacer(minLength: 0)
                            if let owner = step.owner { Text(owner).foregroundStyle(style.muted).lineLimit(1) }
                        }
                    }
                }
                if let goal = work.goal {
                    Label(goal.text, systemImage: "target").lineLimit(expanded ? nil : 2)
                    if expanded {
                        ForEach(goal.verdicts.indices.reversed(), id: \.self) { i in
                            let verdict = goal.verdicts[i]
                            style.hairline.frame(height: 0.5)
                            Text(title(verdict)).fontWeight(.medium).foregroundStyle(style.brand)
                            Text(verdict.reason).foregroundStyle(style.secondary).textSelection(.enabled)
                        }
                    }
                }
                if expanded || items.isEmpty {
                    ForEach(members, id: \.session) { member in
                        HStack {
                            Text(member.name).fontWeight(.medium)
                            Spacer()
                            Text(state(member.state)).foregroundStyle(style.muted)
                        }
                        if expanded {
                            if let action = member.lastError ?? member.action ?? member.reason {
                                Text(action).textSelection(.enabled)
                                    .foregroundStyle(member.lastError != nil ? style.danger : style.secondary)
                            }
                            if let model = member.model { Text(model).foregroundStyle(style.muted) }
                        }
                    }
                }
            }.font(.system(size: 12.5)).padding(12).agentCard(style)
        }
    }

    private func color(_ status: PlanStepStatus) -> Color {
        switch status {
        case .completed: style.ok
        case .inProgress: style.brand
        case .pending: style.edge
        }
    }
    private func symbol(_ status: PlanStepStatus) -> String {
        switch status {
        case .completed: "checkmark"
        case .inProgress: "circle.dashed"
        case .pending: "circle"
        }
    }
    private func state(_ value: RunState) -> String {
        switch value {
        case .idle: lang("空闲", "Idle")
        case .waiting: lang("等待中", "Waiting")
        case .running: lang("进行中", "Running")
        case .stopping: lang("停止中", "Stopping")
        case .stopped: lang("已停止", "Stopped")
        case .unknown: lang("未知", "Unknown")
        }
    }
    private func title(_ verdict: GoalVerdict) -> String {
        switch verdict.cause {
        case .needsYou: lang("需要你拍板", "Needs You")
        case .done: lang("已完成", "Done")
        case nil: verdict.verdict == .continue ? lang("继续", "Continue") : lang("结束", "End")
        }
    }
}
#endif
