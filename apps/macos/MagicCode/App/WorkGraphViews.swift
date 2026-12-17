import SwiftUI

extension NativeBoardTaskStatus {
    var title: String {
        switch self {
        case .pending: return "待处理"
        case .inProgress: return "进行中"
        case .done: return "已完成"
        }
    }

    var symbol: String {
        switch self {
        case .pending: return "circle.dotted"
        case .inProgress: return "arrow.trianglehead.2.clockwise.rotate.90"
        case .done: return "checkmark.circle.fill"
        }
    }

    var color: Color {
        switch self {
        case .pending: return .secondary
        case .inProgress: return MagicStyle.accent
        case .done: return MagicStyle.success
        }
    }
}

extension NativeCollabState {
    var title: String {
        switch self {
        case .working: return "工作中"
        case .waiting: return "等待中"
        case .stopped: return "已停止"
        }
    }

    var color: Color {
        switch self {
        case .working: return MagicStyle.accent
        case .waiting: return MagicStyle.warning
        case .stopped: return .secondary
        }
    }
}

extension NativePendingQuestion {
    var shortSummary: String {
        switch self {
        case .secretAuth(_, let command, _, _, _):
            return "等待 sudo 认证 · \(command)"
        case .choiceInput(_, _, let title, let summary, _, _, _, _):
            if let first = summary.first, !first.isEmpty {
                return "\(title) · \(first)"
            }
            return title
        }
    }
}

enum WorkGraphLayout {
    static func topologicalLayers(tasks: [NativeBoardTask]) -> [[NativeBoardTask]] {
        guard !tasks.isEmpty else { return [] }
        let byId = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var memo: [String: Int] = [:]

        func depth(of taskId: String, visiting: inout Set<String>) -> Int {
            if let cached = memo[taskId] { return cached }
            guard let task = byId[taskId] else { return 0 }
            visiting.insert(taskId)
            var maxParentDepth = -1
            for dep in task.dependsOn where byId[dep] != nil {
                if visiting.contains(dep) { continue }
                maxParentDepth = max(maxParentDepth, depth(of: dep, visiting: &visiting))
            }
            visiting.remove(taskId)
            let result = maxParentDepth + 1
            memo[taskId] = result
            return result
        }

        var maxDepth = 0
        for task in tasks {
            var visiting = Set<String>()
            maxDepth = max(maxDepth, depth(of: task.id, visiting: &visiting))
        }

        var buckets = Array(repeating: [NativeBoardTask](), count: maxDepth + 1)
        for task in tasks {
            let layer = memo[task.id] ?? 0
            buckets[layer].append(task)
        }
        return buckets.filter { !$0.isEmpty }
    }

    static func progressSummary(_ board: NativeBoard) -> (done: Int, total: Int) {
        let done = board.tasks.filter { $0.status == .done }.count
        return (done, board.tasks.count)
    }

    static func progressBadgeText(_ board: NativeBoard) -> String? {
        guard !board.tasks.isEmpty else { return nil }
        let summary = progressSummary(board)
        return "任务 \(summary.done)/\(summary.total)"
    }

    static func formatElapsedMs(_ elapsedMs: Double) -> String {
        let seconds = max(0, Int(elapsedMs / 1000))
        if seconds < 60 { return "<1m" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        let rem = minutes % 60
        return rem == 0 ? "\(hours)h" : "\(hours)h \(rem)m"
    }

    static func formatDuration(fromMs startMs: Double, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> String {
        formatElapsedMs(max(0, nowMs - startMs))
    }

    static func goalElapsedMs(_ goal: NativeGoalSummary, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> Double {
        if goal.status == "active", let since = goal.activeSince {
            return goal.elapsedMs + max(0, nowMs - since)
        }
        return goal.elapsedMs
    }

    static func goalBadgeText(_ goal: NativeGoalSummary, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> String {
        let elapsedText = formatElapsedMs(goalElapsedMs(goal, nowMs: nowMs))
        switch goal.status {
        case "paused": return "🎯 ⏸ \(elapsedText)"
        case "done": return "🎯 ✓ \(elapsedText)"
        default: return "🎯 \(elapsedText)"
        }
    }

    static func memberBadges(_ member: NativeMember) -> [String] {
        var badges: [String] = []
        if let role = member.role, !role.isEmpty {
            badges.append(role)
        }
        if member.readonly == true {
            badges.append("只读")
        }
        if member.workspaceMode == .worktree {
            badges.append("worktree")
        }
        if let model = member.model, !model.isEmpty {
            badges.append(model)
        }
        if let taskId = member.taskId, !taskId.isEmpty {
            badges.append("#\(taskId)")
        }
        return badges
    }
}

struct SecretAuthDraft: Equatable {
    var text: String = ""

    mutating func takeSecretAndClear() -> String {
        let value = text
        text = ""
        return value
    }

    mutating func clear() {
        text = ""
    }
}

struct GoalTopBarView: View {
    let goal: NativeGoalSummary
    var busy: Bool = false
    var online: Bool = true
    var onPause: (() -> Void)? = nil
    var onResume: (() -> Void)? = nil
    var onStop: (() -> Void)? = nil
    @State private var showVerdicts = false

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "target")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(MagicStyle.accent)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("托管目标 /goal")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(MagicStyle.accent)
                    if goal.status == "paused" {
                        Text("已暂停 · 累计 \(WorkGraphLayout.formatElapsedMs(WorkGraphLayout.goalElapsedMs(goal)))")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    } else if goal.status == "done" {
                        Text("已达成 · 用时 \(WorkGraphLayout.formatElapsedMs(WorkGraphLayout.goalElapsedMs(goal)))")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    } else {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text("已运行 \(WorkGraphLayout.formatElapsedMs(WorkGraphLayout.goalElapsedMs(goal, nowMs: context.date.timeIntervalSince1970 * 1000)))")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                Text(goal.text)
                    .font(.callout)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                showVerdicts.toggle()
            } label: {
                Label("判决轨迹 (\(goal.verdicts.count))", systemImage: "list.bullet.rectangle")
                    .font(.caption)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .popover(isPresented: $showVerdicts, arrowEdge: .bottom) {
                GoalVerdictsPopoverView(goal: goal)
            }
            .accessibilityIdentifier("goal-verdicts-button")

            if goal.status == "active", let onPause {
                Button("暂停 /goal") {
                    onPause()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!online || busy)
                .accessibilityIdentifier("goal-pause-button")
            } else if goal.status == "paused", let onResume {
                Button("恢复 /goal") {
                    onResume()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!online || busy)
                .accessibilityIdentifier("goal-resume-button")
            }

            if let onStop {
                Button("停止 /goal") {
                    onStop()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!online || busy)
                .accessibilityIdentifier("goal-clear-button")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(MagicStyle.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(MagicStyle.accent.opacity(0.28), lineWidth: 1))
        .accessibilityIdentifier("goal-top-bar")
    }
}

struct GoalSetupButton: View {
    let busy: Bool
    let online: Bool
    let onSetGoal: (String) -> Void
    @State private var showPopover = false
    @State private var draftText = ""

    private var trimmedDraft: String {
        draftText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        Button {
            showPopover.toggle()
        } label: {
            Label("/goal", systemImage: "target")
        }
        .buttonStyle(.bordered)
        .disabled(!online || busy)
        .accessibilityIdentifier("goal-setup-button")
        .popover(isPresented: $showPopover, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 10) {
                Text("设定托管目标 /goal")
                    .font(.headline)
                Text("独立于计划笔记（PlanNote），每轮结束由监工核验是否达成。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                TextField("输入目标描述…", text: $draftText, axis: .vertical)
                    .lineLimit(2...4)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("goal-setup-input")
                HStack {
                    Spacer()
                    Button("取消") {
                        draftText = ""
                        showPopover = false
                    }
                    .controlSize(.small)
                    Button("启动 /goal") {
                        let text = trimmedDraft
                        guard !text.isEmpty else { return }
                        draftText = ""
                        showPopover = false
                        onSetGoal(text)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(trimmedDraft.isEmpty || !online || busy)
                    .accessibilityIdentifier("goal-setup-submit")
                }
            }
            .padding(14)
            .frame(width: 320)
            .onDisappear {
                draftText = ""
            }
        }
    }
}

struct PendingQuestionBannerView: View {
    let question: NativePendingQuestion
    let busy: Bool
    let online: Bool
    var compact: Bool = false
    let onAnswer: (NativeQuestionAnswer) -> Void

    @State private var secretDraft = SecretAuthDraft()
    @State private var showingFeedback = false
    @State private var feedbackText = ""

    private var trimmedFeedback: String {
        feedbackText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 7 : 9) {
            switch question {
            case let .choiceInput(requestId, _, title, summary, approveLabel, feedbackLabel, _, _):
                HStack(alignment: .top, spacing: 7) {
                    Image(systemName: "hand.raised.fill")
                        .font(.caption)
                        .foregroundStyle(MagicStyle.warning)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title)
                            .font(compact ? .caption.weight(.semibold) : .callout.weight(.semibold))
                            .fixedSize(horizontal: false, vertical: true)
                        ForEach(Array(summary.prefix(compact ? 2 : 5).enumerated()), id: \.offset) { _, line in
                            Text("• \(line)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(compact ? 2 : 4)
                                .textSelection(.enabled)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                HStack(spacing: 8) {
                    Button(approveLabel) {
                        onAnswer(.choiceApprove(requestId: requestId))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(!online || busy)
                    .accessibilityIdentifier("question-approve-\(requestId)")

                    Button(showingFeedback ? "收起建议" : feedbackLabel) {
                        showingFeedback.toggle()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(!online || busy)
                    .accessibilityIdentifier("question-feedback-toggle-\(requestId)")

                    Spacer()
                }

                if showingFeedback {
                    HStack(spacing: 6) {
                        TextField("输入调整建议…", text: $feedbackText)
                            .textFieldStyle(.roundedBorder)
                            .controlSize(.small)
                            .disabled(!online || busy)
                            .onSubmit {
                                submitFeedback(requestId: requestId)
                            }
                            .accessibilityIdentifier("question-feedback-input-\(requestId)")
                        Button("提交建议") {
                            submitFeedback(requestId: requestId)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(trimmedFeedback.isEmpty || !online || busy)
                        .accessibilityIdentifier("question-feedback-submit-\(requestId)")
                    }
                }

            case let .secretAuth(requestId, command, _, _, _):
                HStack(alignment: .top, spacing: 7) {
                    Image(systemName: "lock.shield.fill")
                        .font(.caption)
                        .foregroundStyle(MagicStyle.warning)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                        Text("需要管理员认证（sudo）")
                            .font(compact ? .caption.weight(.semibold) : .callout.weight(.semibold))
                        Text(command)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                            .textSelection(.enabled)
                        Text("仅内存转发至当前命令，不落库、不进日志、不回显。")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                HStack(spacing: 6) {
                    SecureField("输入密码…", text: $secretDraft.text)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                        .disabled(!online || busy)
                        .onSubmit {
                            submitSecret(requestId: requestId)
                        }
                        .accessibilityIdentifier("question-secret-field-\(requestId)")

                    Button("提交认证") {
                        submitSecret(requestId: requestId)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(secretDraft.text.isEmpty || !online || busy)
                    .accessibilityIdentifier("question-secret-submit-\(requestId)")

                    Button("取消认证") {
                        secretDraft.clear()
                        onAnswer(.secretAuth(requestId: requestId, secret: nil, cancelled: true))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(!online || busy)
                    .accessibilityIdentifier("question-secret-cancel-\(requestId)")
                }
            }
        }
        .padding(.horizontal, compact ? 10 : 12)
        .padding(.vertical, compact ? 8 : 10)
        .background(MagicStyle.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(MagicStyle.warning.opacity(0.30), lineWidth: 1))
        .onChange(of: question.requestId) { _, _ in
            secretDraft.clear()
            feedbackText = ""
            showingFeedback = false
        }
        .onDisappear {
            secretDraft.clear()
            feedbackText = ""
            showingFeedback = false
        }
        .accessibilityIdentifier("pending-question-banner")
    }

    private func submitSecret(requestId: String) {
        guard !secretDraft.text.isEmpty, online, !busy else { return }
        let secret = secretDraft.takeSecretAndClear()
        onAnswer(.secretAuth(requestId: requestId, secret: secret, cancelled: nil))
    }

    private func submitFeedback(requestId: String) {
        let text = trimmedFeedback
        guard !text.isEmpty, online, !busy else { return }
        feedbackText = ""
        showingFeedback = false
        onAnswer(.choiceFeedback(requestId: requestId, text: text))
    }
}

struct GoalVerdictsPopoverView: View {
    let goal: NativeGoalSummary

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm:ss"
        return formatter
    }()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("/goal 判决轨迹")
                    .font(.headline)
                Spacer()
                Text("共 \(goal.verdicts.count) 条")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if goal.verdicts.isEmpty {
                Text("尚未记录轮末监督判决。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(Array(goal.verdicts.sorted(by: { $0.at > $1.at }).enumerated()), id: \.offset) { _, verdict in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    MagicBadge(text: verdict.verdict, color: verdictColor(verdict.verdict))
                                    if let cause = verdict.cause, !cause.isEmpty {
                                        MagicBadge(text: cause, color: .secondary)
                                    }
                                    Spacer()
                                    Text(Self.timestampFormatter.string(from: Date(timeIntervalSince1970: verdict.at / 1000)))
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.tertiary)
                                }
                                Text(verdict.reason)
                                    .font(.callout)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 8))
                        }
                    }
                }
                .frame(maxHeight: 280)
            }
        }
        .padding(14)
        .frame(width: 360)
    }

    private func verdictColor(_ verdict: String) -> Color {
        switch verdict.lowercased() {
        case "done", "satisfied", "pass": return MagicStyle.success
        case "continue", "working": return MagicStyle.accent
        case "needs-you", "waiting": return MagicStyle.warning
        case "stop", "error", "failed", "abort": return MagicStyle.danger
        default: return .secondary
        }
    }
}

struct WorkGraphTopologyView: View {
    let board: NativeBoard
    let selectedTaskId: String?
    let onSelectTask: (NativeBoardTask) -> Void

    var body: some View {
        let layers = WorkGraphLayout.topologicalLayers(tasks: board.tasks)
        let summary = WorkGraphLayout.progressSummary(board)

        SettingsCard(title: "协作任务 DAG") {
            HStack(spacing: 8) {
                MagicBadge(
                    text: "已完成 \(summary.done)/\(summary.total)",
                    color: summary.done == summary.total ? MagicStyle.success : MagicStyle.accent
                )
                Spacer()
                Text("点击任务在右侧检查器查看依赖、负责人与备注")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            ScrollView(.horizontal, showsIndicators: true) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(Array(layers.enumerated()), id: \.offset) { index, layerTasks in
                        VStack(alignment: .leading, spacing: 10) {
                            Text("第 \(index + 1) 层")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(layerTasks) { task in
                                BoardTaskCardView(
                                    task: task,
                                    selected: selectedTaskId == task.id,
                                    onTap: { onSelectTask(task) }
                                )
                            }
                        }

                        if index < layers.count - 1 {
                            VStack {
                                Spacer()
                                Image(systemName: "arrow.right")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                                Spacer()
                            }
                            .frame(minHeight: 90)
                        }
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }
}

private struct BoardTaskCardView: View {
    let task: NativeBoardTask
    let selected: Bool
    let onTap: () -> Void

    var body: some View {
        let badgeColor: Color = task.blocked && task.status == .pending ? MagicStyle.warning : task.status.color
        let badgeTitle = task.blocked && task.status == .pending ? "阻塞中" : task.status.title

        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text(task.id)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    HStack(spacing: 4) {
                        Image(systemName: task.status.symbol)
                            .font(.system(size: 10, weight: .semibold))
                        Text(badgeTitle)
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(badgeColor)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(badgeColor.opacity(0.12), in: Capsule())
                }

                Text(task.title)
                    .font(.callout.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                if !task.dependsOn.isEmpty {
                    Text("前置: \(task.dependsOn.joined(separator: ", "))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Divider()

                HStack {
                    Label(task.owner ?? "未分配", systemImage: "person")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer()
                }
            }
            .padding(12)
            .frame(width: 228, alignment: .leading)
            .background(selected ? MagicStyle.accent.opacity(0.08) : MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 10))
            .overlay(
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(selected ? MagicStyle.accent : MagicStyle.border, lineWidth: selected ? 2 : 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("board-task-\(task.id)")
    }
}

struct BoardMessagesCard: View {
    let messages: [NativeBoardMessage]

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm:ss"
        return formatter
    }()

    var body: some View {
        SettingsCard(title: "看板消息（\(messages.count)）") {
            if messages.isEmpty {
                Text("看板暂无协调消息。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(messages) { message in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text("#\(message.seq)")
                                .font(.caption2.monospaced().weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(message.sender)
                                .font(.callout.weight(.medium))
                            ForEach(message.mentions, id: \.self) { mention in
                                MagicBadge(text: "@\(mention)", color: MagicStyle.accent)
                            }
                            Spacer()
                            Text(Self.timestampFormatter.string(from: Date(timeIntervalSince1970: message.createdAt / 1000)))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.tertiary)
                        }
                        Text(message.content)
                            .font(.callout)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 4)
                    if message.id != messages.last?.id { Divider() }
                }
            }
        }
    }
}

struct WorkTaskInspectorCard: View {
    let task: NativeBoardTask
    let members: [NativeMember]
    let onClear: () -> Void
    let onOpenMemberSession: ((String) -> Void)?

    var body: some View {
        let ownerMember = task.owner.flatMap { owner in members.first(where: { $0.name == owner }) }

        SettingsCard(title: "任务详情 · \(task.id)") {
            HStack(spacing: 8) {
                MagicBadge(text: task.status.title, color: task.status.color)
                if task.blocked && task.status != .done {
                    MagicBadge(text: "等待前置", color: MagicStyle.warning)
                }
                Spacer()
                Button("收起任务", action: onClear)
                    .controlSize(.small)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("任务标题")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(task.title)
                    .font(.callout)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !task.dependsOn.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("前置依赖")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(task.dependsOn.joined(separator: ", "))
                        .font(.caption2.monospaced())
                        .textSelection(.enabled)
                }
            }

            if let owner = task.owner {
                HStack {
                    LabeledContent("负责成员", value: owner)
                    Spacer()
                    if let session = ownerMember?.session, let onOpenMemberSession {
                        Button("查看对话") { onOpenMemberSession(session) }
                            .controlSize(.small)
                    }
                }
            }

            if let note = task.note, !note.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 4) {
                    Text("状态备注")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(note)
                        .font(.callout)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

struct PlanNoteView: View {
    let plan: NativePlanSummary?
    let hasIndependentGoal: Bool
    let copyCode: (String) -> Void

    private var hasContent: Bool {
        guard let plan else { return false }
        let hasGoal = !(plan.goal ?? "").isEmpty
        return hasGoal || !plan.steps.isEmpty || !plan.notes.isEmpty
    }

    var body: some View {
        if let plan, hasContent {
            if let goal = plan.goal, !goal.isEmpty {
                SettingsCard(title: "计划目标（PlanNote）") {
                    Text(goal)
                        .font(.callout)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    if hasIndependentGoal {
                        Text("此计划目标用于梳理步骤，与顶部 /goal 外部监工目标相互独立。")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if !plan.steps.isEmpty {
                let completedCount = plan.steps.filter { $0.status == "completed" }.count
                SettingsCard(title: "步骤清单（已完成 \(completedCount)/\(plan.steps.count)）") {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(plan.steps.enumerated()), id: \.offset) { _, step in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: stepSymbol(step.status))
                                    .font(.system(size: 13))
                                    .foregroundStyle(stepColor(step.status))
                                    .padding(.top, 2)
                                Text(step.text)
                                    .font(step.status == "in_progress" ? .callout.weight(.medium) : .callout)
                                    .foregroundStyle(step.status == "completed" ? .secondary : .primary)
                                    .strikethrough(step.status == "completed")
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                        }
                    }
                }
            }

            if !plan.notes.isEmpty {
                SettingsCard(title: "计划备注") {
                    MarkdownBlockView(text: plan.notes, copyAction: copyCode)
                }
            }
        } else {
            SettingsCard(title: "计划笔记") {
                Text("当前会话尚未建立 PlanNote（计划目标与步骤清单）。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func stepSymbol(_ status: String) -> String {
        switch status {
        case "completed": return "checkmark.circle.fill"
        case "in_progress": return "arrow.trianglehead.2.clockwise.rotate.90"
        default: return "circle"
        }
    }

    private func stepColor(_ status: String) -> Color {
        switch status {
        case "completed": return MagicStyle.success
        case "in_progress": return MagicStyle.accent
        default: return .secondary
        }
    }
}
