import SwiftUI

extension NativeWorkNodeDisplayState {
    var title: String {
        switch self {
        case .pending: return "待前置"
        case .ready: return "就绪"
        case .running: return "执行中"
        case .awaitingReview: return "待验收"
        case .rework: return "返工"
        case .passed: return "已通过"
        }
    }

    var symbol: String {
        switch self {
        case .pending: return "clock"
        case .ready: return "circle.dotted"
        case .running: return "arrow.trianglehead.2.clockwise.rotate.90"
        case .awaitingReview: return "checklist"
        case .rework: return "arrow.uturn.backward.circle"
        case .passed: return "checkmark.circle.fill"
        }
    }

    var color: Color {
        switch self {
        case .pending: return .secondary
        case .ready: return MagicStyle.accent
        case .running: return MagicStyle.accent
        case .awaitingReview: return MagicStyle.warning
        case .rework: return MagicStyle.danger
        case .passed: return MagicStyle.success
        }
    }
}

extension NativeDelegationState {
    var title: String {
        switch self {
        case .queued: return "排队中"
        case .clarification: return "待澄清"
        case .accepted: return "已接单"
        case .rejected: return "已退回"
        case .delivered: return "已交付"
        case .received: return "已认收"
        case .cancelled: return "已取消"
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
    static func topologicalLayers(nodes: [NativeWorkNode]) -> [[NativeWorkNode]] {
        guard !nodes.isEmpty else { return [] }
        let byId = Dictionary(nodes.map { ($0.nodeId, $0) }, uniquingKeysWith: { first, _ in first })
        var memo: [String: Int] = [:]

        func depth(of nodeId: String, visiting: inout Set<String>) -> Int {
            if let cached = memo[nodeId] { return cached }
            guard let node = byId[nodeId] else { return 0 }
            visiting.insert(nodeId)
            var maxParentDepth = -1
            for dep in node.dependsOn where byId[dep] != nil {
                if visiting.contains(dep) { continue }
                maxParentDepth = max(maxParentDepth, depth(of: dep, visiting: &visiting))
            }
            visiting.remove(nodeId)
            let result = maxParentDepth + 1
            memo[nodeId] = result
            return result
        }

        var maxDepth = 0
        for node in nodes {
            var visiting = Set<String>()
            maxDepth = max(maxDepth, depth(of: node.nodeId, visiting: &visiting))
        }

        var buckets = Array(repeating: [NativeWorkNode](), count: maxDepth + 1)
        for node in nodes {
            let layer = memo[node.nodeId] ?? 0
            buckets[layer].append(node)
        }
        return buckets.filter { !$0.isEmpty }
    }

    static func progressSummary(_ graph: NativeWorkGraph) -> (passed: Int, total: Int) {
        let passed = graph.nodes.filter { $0.state == .pass }.count
        return (passed, graph.nodes.count)
    }

    static func progressBadgeText(_ graph: NativeWorkGraph) -> String? {
        guard !graph.nodes.isEmpty else { return nil }
        let summary = progressSummary(graph)
        return "图 \(summary.passed)/\(summary.total)"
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

    static func formatTokenUsage(_ usage: NativeWorkNodeUsage) -> String {
        func formatCount(_ value: Double) -> String {
            if value >= 1_000_000 {
                return String(format: "%.1fM", value / 1_000_000)
            }
            if value >= 1_000 {
                return String(format: "%.1fk", value / 1_000)
            }
            return "\(Int(value))"
        }

        if let total = usage.totalTokens {
            return "\(usage.calls) 次 · \(formatCount(total)) tok"
        }
        if usage.inputTokens != nil || usage.outputTokens != nil {
            let summed = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
            return "\(usage.calls) 次 · \(formatCount(summed)) tok"
        }
        return "\(usage.calls) 次调用"
    }

    static func nodeRoleBadges(_ node: NativeWorkNode) -> [String] {
        var badges: [String] = []
        let writeEmpty = (node.writePaths ?? []).isEmpty
        let hasMutatingTool = node.tools.contains { ["write", "edit", "exec", "bash", "shell"].contains($0.lowercased()) }
        if writeEmpty && !hasMutatingTool {
            badges.append("只读")
        }
        if let verify = node.verify, !verify.isEmpty {
            badges.append("核验(\(verify.count))")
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
    let graph: NativeWorkGraph
    let selectedNodeId: String?
    let onSelectNode: (NativeWorkNode) -> Void

    var body: some View {
        let layers = WorkGraphLayout.topologicalLayers(nodes: graph.nodes)
        let summary = WorkGraphLayout.progressSummary(graph)

        SettingsCard(title: "工作图 DAG") {
            HStack(spacing: 8) {
                MagicBadge(text: "已通过 \(summary.passed)/\(summary.total)", color: summary.passed == summary.total ? MagicStyle.success : MagicStyle.accent)
                MagicBadge(text: graph.authorized ? "已授权开工" : "待确认开工", color: graph.authorized ? MagicStyle.success : MagicStyle.warning)
                Spacer()
                Text("点击节点在右侧检查器查看 expects / 路径边界 / 独立核验")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            ScrollView(.horizontal, showsIndicators: true) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(Array(layers.enumerated()), id: \.offset) { index, layerNodes in
                        VStack(alignment: .leading, spacing: 10) {
                            Text("第 \(index + 1) 层")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(layerNodes) { node in
                                WorkNodeCardView(
                                    node: node,
                                    selected: selectedNodeId == node.nodeId,
                                    onTap: { onSelectNode(node) }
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
                            .frame(minHeight: 110)
                        }
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }
}

private struct WorkNodeCardView: View {
    let node: NativeWorkNode
    let selected: Bool
    let onTap: () -> Void

    var body: some View {
        let roleBadges = WorkGraphLayout.nodeRoleBadges(node)

        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text(node.nodeId)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    HStack(spacing: 4) {
                        Image(systemName: node.displayState.symbol)
                            .font(.system(size: 10, weight: .semibold))
                        Text(node.displayState.title)
                            .font(.system(size: 11, weight: .medium))
                    }
                    .foregroundStyle(node.displayState.color)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(node.displayState.color.opacity(0.12), in: Capsule())
                }

                Text(node.scope)
                    .font(.callout.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                if !node.dependsOn.isEmpty {
                    Text("前置: \(node.dependsOn.joined(separator: ", "))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                if !roleBadges.isEmpty || node.verification != nil {
                    HStack(spacing: 6) {
                        ForEach(roleBadges, id: \.self) { badge in
                            MagicBadge(text: badge, color: .secondary)
                        }
                        if let v = node.verification {
                            MagicBadge(
                                text: "✓\(v.satisfied.count) ✗\(v.missing.count) ?\(v.uncertain.count)",
                                color: !v.missing.isEmpty ? MagicStyle.danger : !v.uncertain.isEmpty ? MagicStyle.warning : MagicStyle.success
                            )
                        }
                    }
                }

                Divider()

                HStack {
                    Label(node.assigneeName ?? "未分配", systemImage: "person")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer()
                    if let usage = node.usage {
                        Text(WorkGraphLayout.formatTokenUsage(usage))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }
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
        .accessibilityIdentifier("work-node-\(node.nodeId)")
    }
}

struct WorkNodeInspectorCard: View {
    let node: NativeWorkNode
    let onClear: () -> Void
    let onOpenMemberSession: ((String) -> Void)?
    @State private var expandedCheckIndices: Set<Int> = []

    private static let timestampFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "MM-dd HH:mm:ss"
        return formatter
    }()

    var body: some View {
        SettingsCard(title: "节点详情 · \(node.nodeId)") {
            HStack(spacing: 8) {
                MagicBadge(text: node.displayState.title, color: node.displayState.color)
                Text("持久态: \(node.state.rawValue)")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                Spacer()
                Button("收起节点", action: onClear)
                    .controlSize(.small)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("职责范围（scope）")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(node.scope)
                    .font(.callout)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("预期产出（expects）")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(node.expects)
                    .font(.callout)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let name = node.assigneeName {
                HStack {
                    LabeledContent("执行成员", value: name)
                    Spacer()
                    if let session = node.assigneeSession, let onOpenMemberSession {
                        Button("查看对话") { onOpenMemberSession(session) }
                            .controlSize(.small)
                    }
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                Text("权限与路径边界")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)

                if !node.tools.isEmpty {
                    Text("工具: \(node.tools.joined(separator: ", "))")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }

                pathList(label: "readPaths", paths: node.readPaths, emptyFallback: "未限定")
                pathList(label: "writePaths", paths: node.writePaths, emptyFallback: "无写入路径（只读）")

                if let verify = node.verify, !verify.isEmpty {
                    pathList(label: "verify 命令", paths: verify, emptyFallback: "无")
                }
            }

            if let delivery = node.delivery {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("交付包")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                        MagicBadge(text: delivery.state.title, color: MagicStyle.accent)
                    }
                    if let conclusion = delivery.conclusion, !conclusion.isEmpty {
                        Text(conclusion)
                            .font(.callout)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let artifacts = delivery.artifacts, !artifacts.isEmpty {
                        pathList(label: "交付产物", paths: artifacts, emptyFallback: "无")
                    }
                    if let unresolved = delivery.unresolved, !unresolved.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("未决事项")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(MagicStyle.warning)
                            ForEach(unresolved, id: \.self) { item in
                                Text("• \(item)")
                                    .font(.caption)
                                    .foregroundStyle(MagicStyle.warning)
                            }
                        }
                    }
                }
            }

            if let verification = node.verification {
                Divider()
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text("无上下文核验（DeliveryVerification）")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Text(Self.timestampFormatter.string(from: Date(timeIntervalSince1970: verification.at / 1000)))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }

                    verificationGroup(title: "已满足", items: verification.satisfied, symbol: "checkmark.circle.fill", color: MagicStyle.success)
                    verificationGroup(title: "缺失", items: verification.missing, symbol: "xmark.circle.fill", color: MagicStyle.danger)
                    verificationGroup(title: "存疑", items: verification.uncertain, symbol: "questionmark.circle.fill", color: MagicStyle.warning)

                    if let checks = verification.commandChecks, !checks.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("verify 命令实测")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(Array(checks.enumerated()), id: \.offset) { index, check in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(check.command)
                                            .font(.caption.monospaced())
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer()
                                        MagicBadge(
                                            text: "exit \(check.exitCode)",
                                            color: check.exitCode == 0 ? MagicStyle.success : MagicStyle.danger
                                        )
                                        if !check.output.isEmpty {
                                            Button(expandedCheckIndices.contains(index) ? "收起" : "输出") {
                                                if expandedCheckIndices.contains(index) {
                                                    expandedCheckIndices.remove(index)
                                                } else {
                                                    expandedCheckIndices.insert(index)
                                                }
                                            }
                                            .buttonStyle(.borderless)
                                            .font(.caption2)
                                        }
                                    }
                                    if expandedCheckIndices.contains(index), !check.output.isEmpty {
                                        Text(check.output)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.secondary)
                                            .textSelection(.enabled)
                                            .padding(6)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 6))
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if let usage = node.usage {
                Divider()
                VStack(alignment: .leading, spacing: 4) {
                    Text("节点资源消耗")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(WorkGraphLayout.formatTokenUsage(usage))
                        .font(.caption.monospacedDigit())
                    if usage.inputTokens != nil || usage.outputTokens != nil {
                        Text("输入 \(Int(usage.inputTokens ?? 0)) · 输出 \(Int(usage.outputTokens ?? 0))")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func pathList(label: String, paths: [String]?, emptyFallback: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
            if let paths, !paths.isEmpty {
                ForEach(paths, id: \.self) { path in
                    Text(path)
                        .font(.caption2.monospaced())
                        .textSelection(.enabled)
                        .foregroundStyle(.primary)
                }
            } else {
                Text(emptyFallback)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
    }

    @ViewBuilder
    private func verificationGroup(title: String, items: [String], symbol: String, color: Color) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 3) {
                Label("\(title)（\(items.count)）", systemImage: symbol)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(color)
                ForEach(items, id: \.self) { item in
                    Text("• \(item)")
                        .font(.caption)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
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
