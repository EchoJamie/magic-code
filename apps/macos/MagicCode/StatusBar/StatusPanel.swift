import SwiftUI

struct StatusPanel: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: String?
    @State private var listFocus: String?
    @State private var listPosition = ScrollPosition(idType: String.self)

    private var rows: [NativeWork] { WorkGroup.allCases.flatMap { model.list.rows($0, works: model.works) } }
    static func focusKey(for work: NativeWork) -> String { work.routingKey.storageKey }
    static func nextFocus(current: String?, direction: MoveCommandDirection, keys: [String]) -> String? {
        guard !keys.isEmpty, direction == .down || direction == .up else { return current }
        let index = keys.firstIndex { $0 == current } ?? -1
        let next = direction == .down ? min(index + 1, keys.count - 1) : max(index - 1, 0)
        return keys[next]
    }
    static func reconciledFocus(current: String?, previousKeys: [String], currentKeys: [String]) -> String? {
        guard let current, !currentKeys.contains(current) else { return current }
        let index = previousKeys.firstIndex(of: current) ?? 0
        return currentKeys.isEmpty ? nil : currentKeys[min(index, currentKeys.count - 1)]
    }
    private var stale: Bool {
        guard model.projection != nil else { return false }
        switch model.phase { case .starting, .stopped, .unreachable, .fault: return true; default: return false }
    }
    private var connectionSummary: String {
        guard stale else { return model.summary }
        if case .starting = model.phase { return "正在连接 · 以下为上次快照" }
        return "连接中断 · 以下为上次快照"
    }
    private var engineStatus: String {
        switch model.phase {
        case .starting: "正在启动"
        case .ready: "运行中"
        case .stopping: "正在停止"
        case .stopped: "已停止"
        case .unreachable: "无法连接"
        case .fault: "启动或运行失败"
        }
    }
    private var width: CGFloat { min(360, (NSScreen.main?.visibleFrame.width ?? 1024) - 32) }
    private var scrollLimit: CGFloat { max(120, min(520, (NSScreen.main?.visibleFrame.height ?? 720) - 220)) }

    private var onlinePeerCount: Int {
        model.cluster?.peers.filter { $0.state == .online }.count ?? 0
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                MagicBrandIcon(size: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Magic Code").font(.system(size: 14, weight: .semibold))
                    Label(
                        onlinePeerCount > 0 ? "Engine · \(engineStatus) · \(onlinePeerCount) 节点在线" : "Engine · \(engineStatus)",
                        systemImage: model.isCurrent ? "circle.fill" : "circle"
                    )
                        .font(.system(size: 11))
                        .foregroundStyle(model.isCurrent ? MagicStyle.success : .secondary)
                }
                Spacer()
                Button("刷新", systemImage: "arrow.clockwise") { model.refreshAfterWake() }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                    .disabled(model.engineBusy)
                    .help("刷新 Engine 状态")
                Button("设置", systemImage: "gearshape") { model.manageSettings(); dismiss() }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                    .help("打开设置 · ⌘,")
                    .accessibilityLabel("打开 Magic Code 设置")
            }

            Group {
                switch model.phase {
                case .starting, .stopping:
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(engineStatus).font(.caption).foregroundStyle(.secondary)
                    }
                case .stopped:
                    Button("启动 Magic Engine", systemImage: "power") { model.startEngine() }.disabled(model.engineBusy)
                case .fault:
                    Button("重试启动", systemImage: "arrow.clockwise") { model.startEngine() }.disabled(model.engineBusy)
                default:
                    EmptyView()
                }
            }.accessibilityIdentifier("engine-status")

            if (model.isCurrent && !rows.isEmpty) || stale {
                Text(connectionSummary)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("status-summary")
            }

            if !rows.isEmpty {
                PanelScroll(limit: scrollLimit, initialHeight: CGFloat(rows.count) * 84 + 60, position: $listPosition) {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(WorkGroup.allCases) { group in
                            let works = model.list.rows(group, works: model.works)
                            if !works.isEmpty {
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        Text(group.title).font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                                        Spacer()
                                        Text("\(works.count)").font(.system(size: 11)).foregroundStyle(.tertiary)
                                    }.padding(.horizontal, 4)

                                    ForEach(works, id: \.routingKey) { work in
                                        Group {
                                            if group == .needsYou || group == .uncertain {
                                                sentinelCard(work, group: group)
                                            } else {
                                                compactRow(work, group: group)
                                            }
                                        }
                                        .id(Self.focusKey(for: work))
                                        .contextMenu { workContextMenu(work) }
                                    }
                                }
                            }
                        }
                    }.scrollTargetLayout()
                }
            } else if model.isCurrent {
                VStack(spacing: 8) {
                    MagicIcon(name: "checkmark", size: 38)
                    Text("当前没有需要关注的工作").font(.callout).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity).padding(.vertical, 20)
            }

            if case .fault(let reason) = model.phase {
                Text(reason).font(.caption).foregroundStyle(MagicStyle.danger).textSelection(.enabled)
            }

            if let message = model.terminalLaunchNotice ?? model.actionMessage {
                HStack(spacing: 8) {
                    Text(message).font(.caption).foregroundStyle(.secondary).lineLimit(2).textSelection(.enabled)
                    Spacer()
                    if model.terminalNeedsAutomationPermission {
                        Button("授权") { TerminalLauncher.openAutomationPrivacySettings() }
                            .font(.caption)
                    }
                }
            }

            Divider()

            HStack {
                Button("打开工作台", systemImage: "rectangle.split.2x1") { model.manageSessions(); dismiss() }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("open-workbench")
                Spacer()
                Button("刷新") { model.refreshAfterWake() }.disabled(model.engineBusy)
                Menu {
                    Button("设置…") { model.manageSettings(); dismiss() }
                    Button("刷新 Engine 状态") { model.refreshAfterWake() }.disabled(model.engineBusy)
                    if model.phase != .stopped {
                        Button("停止 Magic Engine…", role: .destructive) { model.presentEngineStopAlert() }.disabled(model.engineBusy)
                    }
                    Divider()
                    Button("退出 Magic Code") { NSApp.terminate(nil) }
                } label: { Image(systemName: "ellipsis") }
                    .menuStyle(.borderlessButton).fixedSize().accessibilityLabel("更多操作")
            }
        }
        .padding(16).frame(width: width).background(MagicStyle.canvas).tint(MagicStyle.accent)
        .background(InitialContentFocus())
        .onAppear {
            focused = nil; listFocus = nil
            model.panelVisibility(true)
        }
        .onDisappear { model.panelVisibility(false) }
        .onChange(of: rows.map(Self.focusKey(for:))) { old, keys in
            guard let focus = listFocus ?? focused, !keys.contains(focus) else { return }
            listFocus = Self.reconciledFocus(current: focus, previousKeys: old, currentKeys: keys)
            focused = listFocus
        }
        .onExitCommand {
            if model.stopTarget != nil { model.stopTarget = nil }
            else { dismiss() }
        }
        .onMoveCommand { direction in
            guard model.stopTarget == nil, !rows.isEmpty, direction == .down || direction == .up else { return }
            let keys = rows.map(Self.focusKey(for:))
            guard let target = Self.nextFocus(current: focused, direction: direction, keys: keys) else { return }
            focused = target; listFocus = target
            listPosition.scrollTo(id: target)
        }
        .confirmationDialog(model.stopTarget.map { model.stopConfirmationTitle(for: $0.work) } ?? "停止任务？",
                            isPresented: Binding(get: { model.stopTarget != nil }, set: { if !$0 { model.stopTarget = nil } }), titleVisibility: .visible) {
            Button("停止任务", role: .destructive) { model.confirmStop() }
            Button("取消", role: .cancel) { model.stopTarget = nil }
        } message: {
            if let work = model.stopTarget?.work {
                Text(model.stopConfirmationMessage(for: work))
            }
        }
    }

    private func sentinelCard(_ work: NativeWork, group: WorkGroup) -> some View {
        let tint: Color = group == .uncertain ? MagicStyle.warning : MagicStyle.accent
        let summary = work.pendingQuestion?.shortSummary ?? workSummary(work, resultUnread: false)
        let inlineQuestion = group == .needsYou ? work.pendingQuestion : nil
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: work.state.symbol).foregroundStyle(tint).font(.system(size: 13, weight: .semibold))
                VStack(alignment: .leading, spacing: 3) {
                    Text(work.title.isEmpty ? "未命名工作" : work.title).font(.system(size: 13, weight: .semibold)).lineLimit(2)
                    Text("\(stale ? "上次状态：" : "")\(summary)").font(.caption).foregroundStyle(.secondary).lineLimit(3)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }
            .contentShape(Rectangle())
            .onTapGesture {
                if inlineQuestion != nil {
                    model.openWorkInWorkbench(work)
                    dismiss()
                }
            }
            metaLine(work)
            if let question = inlineQuestion {
                PendingQuestionBannerView(question: question, busy: model.governanceBusy, online: model.isCurrent, compact: true) { answer in
                    model.answerQuestion(answer, nodeId: work.remoteNodeId)
                }
            }
            HStack(spacing: 8) {
                Button("在工作台处理") { model.openWorkInWorkbench(work); dismiss() }
                    .buttonStyle(.borderedProminent).controlSize(.small)
                Button("终端", systemImage: "terminal") { model.openInTerminal(work) }
                    .buttonStyle(.bordered).controlSize(.small)
                Spacer()
            }
        }
        .padding(11)
        .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(tint.opacity(0.28), lineWidth: 1))
        .contentShape(Rectangle())
        .onTapGesture {
            if inlineQuestion == nil {
                model.openWorkInWorkbench(work)
                dismiss()
            }
        }
        .focused($focused, equals: Self.focusKey(for: work))
        .onKeyPress(.return) { model.openWorkInWorkbench(work); dismiss(); return .handled }
        .onChange(of: focused) { _, id in if id == Self.focusKey(for: work) { listFocus = id } }
        .accessibilityLabel("\(work.title)，\(work.project)，\(summary)")
        .accessibilityIdentifier("work-\(Self.focusKey(for: work))")
    }

    private func compactRow(_ work: NativeWork, group: WorkGroup) -> some View {
        let resultUnread = group == .results
        let summary = workSummary(work, resultUnread: resultUnread)
        let key = Self.focusKey(for: work)
        return StatusCompactRow(
            focused: focused == key,
            openWorkbench: { model.openWorkInWorkbench(work); dismiss() },
            openTerminal: { model.openInTerminal(work) },
            stopWork: work.affected && model.isCurrent && work.gen != nil ? { model.prepareStop(work) } : nil,
            viewResult: resultUnread ? { model.viewReason(work); dismiss() } : nil,
            work: work,
            summary: summary,
            stale: stale,
            metaLine: { AnyView(metaLine(work)) }
        )
        .focused($focused, equals: key)
        .onKeyPress(.return) { model.openWorkInWorkbench(work); dismiss(); return .handled }
        .onChange(of: focused) { _, id in if id == key { listFocus = id } }
        .accessibilityIdentifier("work-\(key)")
        .accessibilityLabel("\(work.title)，\(work.project)，\(summary)")
    }

    private func metaLine(_ work: NativeWork) -> some View {
        let sameTitle = model.works.filter { $0.routingKey != work.routingKey && $0.title == work.title && $0.project == work.project }
        return VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                if let remoteNodeName = work.remoteNodeName {
                    Text("[\(remoteNodeName)]")
                        .fontWeight(.medium)
                        .foregroundStyle(MagicStyle.accent)
                        .lineLimit(1)
                }
                Image(systemName: "folder")
                Text(work.project).lineLimit(1)
                if let gitLabel = work.git?.displayLabel {
                    Text("· \(gitLabel)").lineLimit(1)
                }
                if let goal = work.goal {
                    Text("· \(WorkGraphLayout.goalBadgeText(goal))")
                        .foregroundStyle(MagicStyle.accent)
                        .lineLimit(1)
                }
                if let graph = work.workGraph, let badge = WorkGraphLayout.progressBadgeText(graph) {
                    Text("· \(badge)").lineLimit(1)
                }
                if let count = stale ? "后台待确认" : work.backgroundText {
                    Text("· \(count)").lineLimit(1)
                }
                if work.terminalOpen {
                    Text("· 终端已开").lineLimit(1)
                }
            }.font(.system(size: 11)).foregroundStyle(.secondary)
            if !sameTitle.isEmpty, let path = work.workspace.first {
                let allPaths = ([work] + sameTitle).compactMap { $0.workspace.first }
                Text(WorkList.shortPath(path, among: allPaths))
                    .font(.caption2).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
            }
        }
    }

    @ViewBuilder
    private func workContextMenu(_ work: NativeWork) -> some View {
        Button("在终端接回") { model.openInTerminal(work) }
        Button("复制接回命令") { model.copyCommand(work) }
        Button("在工作台打开") { model.openWorkInWorkbench(work); dismiss() }
        if work.canArchive || (work.affected && model.isCurrent && work.gen != nil) {
            Divider()
        }
        if work.canArchive {
            Button("归档") { model.archive(work) }.disabled(!model.isCurrent || model.sessions.busy)
        }
        if work.affected {
            Button("停止任务…", role: .destructive) { model.prepareStop(work) }.disabled(!model.isCurrent || work.gen == nil)
        }
    }

    private func workSummary(_ work: NativeWork, resultUnread: Bool) -> String {
        let explanation = work.statusText
        let status = work.state == .unknown && explanation != work.state.title ? "状态待确认 · \(explanation)" : work.statusText
        let detail = !work.affected && work.currentNotice?.unread == true ? work.currentNotice?.detail : nil
        return detail ?? (resultUnread ? "工作已结束，结果待查看" : status)
    }
}

private struct StatusCompactRow: View {
    let focused: Bool
    let openWorkbench: () -> Void
    let openTerminal: () -> Void
    let stopWork: (() -> Void)?
    let viewResult: (() -> Void)?
    let work: NativeWork
    let summary: String
    let stale: Bool
    let metaLine: () -> AnyView
    @State private var hovered = false

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: viewResult != nil ? "doc.text" : work.state.symbol)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(work.state.color)
                .frame(width: 20, height: 20)
                .padding(.top, 1)

            VStack(alignment: .leading, spacing: 3) {
                Text(work.title.isEmpty ? "未命名工作" : work.title)
                    .font(.system(size: 13, weight: .medium))
                    .lineLimit(2)
                if summary != work.state.title {
                    Text("\(stale ? "上次状态：" : "")\(summary)")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                metaLine()
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 4) {
                if let viewResult {
                    Button(action: viewResult) { Image(systemName: "arrow.up.right") }
                        .buttonStyle(.borderless)
                        .help("在工作台查看结果")
                } else {
                    if hovered || focused {
                        Button(action: openTerminal) { Image(systemName: "terminal") }
                            .buttonStyle(.borderless)
                            .help("在终端接回")
                        if let stopWork {
                            Button(role: .destructive, action: stopWork) { Image(systemName: "stop.fill") }
                                .buttonStyle(.borderless)
                                .help("停止任务")
                        }
                    } else if let text = work.members.map({ "\($0.count)成员" }) {
                        Text(text).font(.caption2).foregroundStyle(.tertiary)
                    }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(focused ? MagicStyle.accent.opacity(0.12) : hovered ? MagicStyle.subtle : Color.clear,
                    in: RoundedRectangle(cornerRadius: 8))
        .contentShape(Rectangle())
        .onHover { hovered = $0 }
        .onTapGesture { openWorkbench() }
    }
}

/// Measure content rather than reserving a minimum height for every list.
private struct PanelScroll<Content: View>: View {
    let limit: CGFloat
    let initialHeight: CGFloat
    var position: Binding<ScrollPosition>?
    @ViewBuilder var content: () -> Content
    @State private var contentHeight: CGFloat?
    var body: some View {
        scroll.frame(height: min(contentHeight ?? initialHeight, limit))
    }
    @ViewBuilder private var scroll: some View {
        if let position { base.scrollPosition(position) } else { base }
    }
    private var base: some View {
        ScrollView {
            content().frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
        }.defaultScrollAnchor(.top)
    }
}

private extension NoticeKind {
    var title: String { switch self { case .done: "结果可查看"; case .failed: "工作遇到问题"; case .needsYou: "答复事项" } }
}
extension RunState {
    var symbol: String { switch self { case .running: "arrow.trianglehead.2.clockwise.rotate.90"; case .waiting: "hand.raised"; case .stopping: "pause"; case .stopped: "stop"; case .idle: "circle"; case .unknown: "exclamationmark" } }
    var color: Color { switch self { case .waiting: MagicStyle.accent; case .running: MagicStyle.accent; case .idle: .secondary; case .unknown: MagicStyle.warning; case .stopped, .stopping: .secondary } }
    var title: String { switch self { case .running: "正在执行"; case .waiting: "等待你的答复"; case .stopping: "正在停止"; case .stopped: "已停止"; case .idle: "当前空闲"; case .unknown: "状态待确认" } }
    var mark: String { switch self { case .running: "●"; case .waiting: "◊"; case .stopping: "●"; case .stopped, .idle: "○"; case .unknown: "■" } }
}

struct QuitImpactList: View {
    let affected: [NativeWork]
    var remoteCount: Int = 0
    private var localWorks: [NativeWork] { affected.filter { !$0.isRemote } }
    private var effectiveRemoteCount: Int { max(remoteCount, affected.filter(\.isRemote).count) }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                ForEach(localWorks, id: \.routingKey) { work in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(work.title).fontWeight(.medium).fixedSize(horizontal: false, vertical: true)
                        Text(work.statusText).foregroundStyle(.secondary)
                        if let path = work.workspace.first { Text(path).font(.caption).foregroundStyle(.secondary) }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                if effectiveRemoteCount > 0 {
                    Text("另有 \(effectiveRemoteCount) 项远端节点工作将继续在各自节点上运行，不受本机 Engine 停止影响。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }.padding(4)
        }.frame(width: 360, height: min(300, max(60, CGFloat(localWorks.count) * 100 + (effectiveRemoteCount > 0 ? 40 : 0))))
    }
}

struct FullPath: View {
    let label: String
    let path: String
    let copy: () -> Void
    var body: some View {
        HStack(alignment: .top) {
            Text(path).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel("\(label)：\(path)")
            Button("复制完整路径", systemImage: "doc.on.doc", action: copy).labelStyle(.iconOnly)
                .help("复制\(label)的完整路径").accessibilityLabel("复制\(label)完整路径")
                .accessibilityIdentifier("copy-path-\(label)")
        }
    }
}

extension AppModel {
    func presentEngineStopAlert() {
        let alert = makeEngineStopAlert()
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertSecondButtonReturn { confirmEngineStop() }
    }
    func makeEngineStopAlert() -> NSAlert {
        let alert = NSAlert()
        alert.messageText = "停止 Magic Engine？"
        let localWorks = localAffected
        let remoteCount = remoteAffected.count
        if remoteCount > 0 {
            alert.informativeText = "将停止本机全部后台工作并收回所属工具。退出 App 不会停止 Engine。\n另有 \(remoteCount) 项远端节点工作将继续在各自节点上运行，不受影响。"
        } else {
            alert.informativeText = "将停止本机全部后台工作并收回所属工具。退出 App 不会停止 Engine；远端节点上的工作将继续在各自节点上运行。"
        }
        let cancel = alert.addButton(withTitle: "取消")
        let stop = alert.addButton(withTitle: "停止 Engine")
        stop.hasDestructiveAction = true
        stop.keyEquivalent = ""
        if !localWorks.isEmpty {
            let list = NSHostingView(rootView: QuitImpactList(affected: localWorks, remoteCount: remoteCount))
            list.frame.size = list.fittingSize
            alert.accessoryView = list
        }
        alert.window.initialFirstResponder = cancel
        return alert
    }
}
