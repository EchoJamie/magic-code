import SwiftUI

@MainActor @Observable public final class ScheduleHistory {
    public struct Query: Equatable {
        let target: DesktopTarget?
        let gateway: String?
        let connected: Bool
        let summary: ScheduleSummary?
        let nodes: Set<String>?

        @MainActor public init(target: DesktopTarget? = nil, store: CompanionStore) {
            self.target = target
            gateway = store.activeGatewayId
            connected = store.connected
            nodes = store.projection?.directoryNodes
            summary = store.projection?.scheduleSummary
        }

        @MainActor public init(_ plan: CompanionSchedule?, _ store: CompanionStore) {
            self.init(target: plan.map { DesktopTarget($0.id, nodeId: $0.nodeId) }, store: store)
        }
    }

    public private(set) var rows: [CompanionReport] = []
    public private(set) var next: CompanionRunCursor?
    public private(set) var note: String?

    public init() {}

    public func hydrate(_ store: CompanionStore, plan: CompanionSchedule? = nil,
                        status: ScheduleInboxStatus? = nil) async {
        guard let gateway = store.activeGatewayId, let cache = store.offlineCache else { return }
        if let plan {
            guard let cached = await cache.loadScheduleRuns(gateway: gateway, scheduleId: plan.id, nodeId: plan.nodeId),
                  !Task.isCancelled, rows.isEmpty else { return }
            rows = cached
            next = nil
        } else if let status {
            guard let snapshot = await cache.loadSnapshot(gateway: gateway),
                  !Task.isCancelled, rows.isEmpty else { return }
            switch status {
            case .unread: rows = snapshot.unreadReports
            case .archived: rows = snapshot.archivedReports
            case .promoted: return
            }
            next = nil
        }
    }

    public func read(_ store: CompanionStore, plan: CompanionSchedule? = nil,
                     status: ScheduleInboxStatus? = nil, after: CompanionRunCursor? = nil) async {
        if status == nil && (rows.first?.scheduleId != plan?.id || rows.first?.nodeId != plan?.nodeId) {
            rows = []
            next = nil
        }
        if rows.isEmpty && after == nil {
            await hydrate(store, plan: plan, status: status)
        }
        guard store.connected, plan != nil || status != nil else { return }
        do {
            let result = try await store.scheduleRuns(plan: plan, status: status, after: after, preserving: after == nil ? rows.count : 0)
            try Task.checkCancellation()
            if let after {
                guard after == next else { return }
                rows.append(contentsOf: result.runs ?? [])
            } else {
                rows = result.runs ?? []
            }
            next = result.nextRun
            note = result.note
            if let gateway = store.activeGatewayId, let cache = store.offlineCache {
                if let plan {
                    await cache.saveScheduleRuns(rows, gateway: gateway, scheduleId: plan.id, nodeId: plan.nodeId)
                } else if let status, status == .unread || status == .archived {
                    let snapshotRows = rows
                    await cache.updateSnapshot(gateway: gateway) { snapshot in
                        if status == .unread { snapshot.unreadReports = snapshotRows }
                        else { snapshot.archivedReports = snapshotRows }
                    }
                }
            }
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }
}

extension ScheduleTrigger {
    var expiredOnce: Bool {
        guard case .once(let time) = self else { return false }
        return time.runAt <= Date.now.timeIntervalSince1970 * 1000
    }
}

extension CompanionSchedule {
    public var needsNewTime: Bool { status != .active && trigger.expiredOnce }

    public func statusTitle(_ lang: MagicLanguage) -> String {
        switch status {
        case .active: lang("已启用", "Active")
        case .paused: lang("已暂停", "Paused")
        case .completed: needsNewTime ? lang("已完成", "Completed") : lang("待恢复", "On hold")
        case .faulted: lang("已熔断", "Faulted") + (consecutiveFailures > 0 ? " (×\(Int(consecutiveFailures)))" : "")
        }
    }

    public func deletionMessage(_ lang: MagicLanguage) -> String {
        lang("将停止正在运行的任务，并删除未转为会话的战报。已转为会话的内容会保留。",
             "This stops running tasks and removes reports that haven’t been turned into conversations. Existing conversations are kept.")
    }

    public func faultReason(_ lang: MagicLanguage) -> String {
        let n = Int(consecutiveFailures)
        return n == 0 ? lang("等待手动恢复", "Resume manually") : lang("连续失败 \(n) 次", "\(n) consecutive failures")
    }

    public func cadence(_ lang: MagicLanguage) -> String {
        switch trigger {
        case .cron(let value): "\(value.expr) · \(value.timezone)"
        case .interval(let value): lang("每 \((value.everyMs / 60_000).formatted()) 分钟", "Every \((value.everyMs / 60_000).formatted()) min")
        case .once(let value): Date(timeIntervalSince1970: value.runAt / 1000).formatted(date: .numeric, time: .shortened)
        }
    }
}

public extension CompanionReport {
    var modelLabel: String? {
        let tier = modelChoice?.rawValue.capitalized
        let name = modelName?.isEmpty == false ? modelName : nil
        switch (tier, name) {
        case let (t?, n?): return "\(t) · \(n)"
        case let (t?, nil): return t
        case let (nil, n?): return n
        case (nil, nil): return nil
        }
    }
}

public extension ScheduleRunOutcome {
    func title(_ lang: MagicLanguage) -> String {
        switch self {
        case .succeeded: lang("已完成", "Succeeded")
        case .failed: lang("运行失败", "Failed")
        case .running: lang("进行中", "Running")
        case .interrupted: lang("已中断", "Interrupted")
        }
    }

    func color(_ style: MagicStyle) -> Color {
        switch self {
        case .succeeded: style.ok
        case .failed: style.danger
        case .interrupted: style.warn
        case .running: style.brand
        }
    }
}

#if os(macOS)

public struct ScheduleCatalogView: View {
    let store: CompanionStore
    @Binding var selected: DesktopTarget?
    let open: (CompanionReport) -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var editing: CompanionSchedule?
    @State private var editor = false
    @State private var deleting = false
    @State private var historyRows = ScheduleHistory()
    @State private var busy = false

    public init(store: CompanionStore, selected: Binding<DesktopTarget?>, open: @escaping (CompanionReport) -> Void) {
        self.store = store
        _selected = selected
        self.open = open
    }

    private var current: CompanionSchedule? {
        store.schedules.first { selected == nil || $0.target == selected }
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(lang("定时计划", "Schedules")).font(.system(size: 14, weight: .semibold))
                let faults = store.schedules.count { $0.status == .faulted }
                let count = store.schedules.count
                Text(lang("\(count) 项计划", "\(count) pipelines") + (faults == 0 ? "" : lang(" · \(faults) 项熔断", " · \(faults) faulted")))
                    .foregroundStyle(style.muted)
                if let note = store.scheduleNote {
                    PartialResultsButton(note) { store.refreshInbox() }
                }
                Spacer()
                Button(lang("新建计划", "New Schedule"), systemImage: "plus") {
                    editing = nil
                    editor = true
                }.buttonStyle(DesktopButtonStyle())
            }
            .padding(.horizontal, 16).frame(height: 40).background(DesktopTitleBar()).background(style.sidebar).desktopRule(style.hairline)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    HStack {
                        Text(lang("计划", "Schedule Pipeline")).frame(maxWidth: .infinity, alignment: .leading)
                        Text(lang("频率", "Cadence")).frame(width: 150, alignment: .leading)
                        Text(lang("状态", "Status")).frame(width: 100, alignment: .leading)
                        Text(lang("下次运行", "Next Run")).frame(width: 128, alignment: .leading)
                        Text(lang("近 5 次", "Last 5")).frame(width: 62)
                    }.padding(.horizontal, 20).frame(height: 36).foregroundStyle(style.muted).desktopRule(style.hairline)
                    ForEach(store.schedules, id: \.target) { row in
                        scheduleRow(row)
                    }
                    if let current {
                        history(current)
                    } else if store.scheduleNote == nil {
                        Text(selected == nil ? lang("暂无计划", "No schedules") : lang("所选计划不可用", "Selected schedule unavailable"))
                            .foregroundStyle(style.muted).padding()
                    }
                }
            }
        }
        .sheet(isPresented: $editor) { ScheduleEditorSheet(store: store, editing: editing) }
        .task(id: ScheduleHistory.Query(current, store)) { await historyRows.read(store, plan: current) }
    }

    private func scheduleRow(_ row: CompanionSchedule) -> some View {
        let status: (String, Color) = switch row.status {
        case .active: ("circle.fill", style.ok)
        case .paused: ("circle.lefthalf.filled", style.warn)
        case .completed: row.needsNewTime ? ("checkmark", style.muted) : ("arrow.counterclockwise", style.warn)
        case .faulted: ("exclamationmark", style.danger)
        }
        return Button { selected = row.target } label: {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(row.title).font(.system(size: 13, weight: .medium))
                    Text(store.workspaceLabel(row.workspace, nodeId: row.nodeId, name: row.nodeName)).foregroundStyle(style.muted)
                }.frame(maxWidth: .infinity, alignment: .leading)
                Text(row.cadence(lang)).frame(width: 150, alignment: .leading)
                Label(row.statusTitle(lang), systemImage: status.0).foregroundStyle(status.1).frame(width: 100, alignment: .leading)
                Text(row.nextRunAt.map(date) ?? "—").frame(width: 128, alignment: .leading)
                HStack(spacing: 4) {
                    ForEach(Array((row.recent ?? []).enumerated()), id: \.offset) { _, run in
                        Circle().fill(run.outcome.color(style)).frame(width: 7, height: 7).help(date(run.startedAt))
                    }
                }.frame(width: 62)
            }
            .lineLimit(1).padding(.horizontal, 20).frame(height: 54)
            .desktopSelection(current?.target == row.target, style: style)
        }.buttonStyle(.plain)
    }

    private func history(_ row: CompanionSchedule) -> some View {
        let records = historyRows.rows.filter { $0.nodeId == row.nodeId && $0.scheduleId == row.id }
        return LazyVStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(row.title + lang(" · 运行历史", " · Run History")).font(.system(size: 15, weight: .semibold))
                    Text("\(row.workspace) · \(row.cadence(lang))").foregroundStyle(style.muted).textSelection(.enabled)
                }
                Spacer()
                if row.status == .active {
                    Button(lang("暂停", "Pause"), systemImage: "pause") { perform(row, .schedulePause(.init(id: row.id))) }
                } else if row.needsNewTime {
                    Button(lang("更改时间…", "Change Time…"), systemImage: "clock") { editing = row; editor = true }
                } else {
                    Button(lang("恢复", "Resume"), systemImage: "arrow.counterclockwise") {
                        perform(row, .scheduleResume(.init(id: row.id)))
                    }
                }
                Button(lang("立即运行", "Run Now"), systemImage: "play") { perform(row, .scheduleRunNow(.init(id: row.id))) }
                Menu {
                    Button(lang("编辑…", "Edit…")) { editing = row; editor = true }
                    Button(lang("删除…", "Delete…"), role: .destructive) { deleting = true }
                } label: { Image(systemName: "ellipsis") }.menuStyle(.borderlessButton).fixedSize()
            }
            .buttonStyle(DesktopButtonStyle()).disabled(busy)
            .confirmationDialog(lang("删除计划“\(row.title)”？", "Delete “\(row.title)”?"), isPresented: $deleting) {
                Button(lang("删除计划", "Delete Schedule"), role: .destructive) { perform(row, .scheduleDelete(.init(id: row.id))) }
            } message: { Text(row.deletionMessage(lang)) }
            Text(row.prompt).textSelection(.enabled).foregroundStyle(style.secondary)
            if row.status == .faulted {
                VStack(alignment: .leading, spacing: 6) {
                    Text(lang("已熔断", "Faulted") + " · " + row.faultReason(lang))
                        .fontWeight(.semibold).foregroundStyle(style.danger)
                    if row.consecutiveFailures > 0, let message = records.first?.error ?? row.lastRunSummary { Text(message).textSelection(.enabled) }
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading).background(style.danger.opacity(0.08))
                .overlay(alignment: .leading) { style.danger.frame(width: 3) }
            }
            ForEach(records, id: \.id) { run in
                Button { open(run) } label: {
                    HStack {
                        Circle().fill(run.outcome.color(style)).frame(width: 7, height: 7)
                        Text(date(run.startedAt)).foregroundStyle(style.muted)
                        Text(run.error ?? run.summary ?? run.outcome.title(lang)).lineLimit(2)
                        Spacer()
                        Text(run.inboxStatus.title(lang))
                        if let end = run.endedAt { Text(String(format: "%.1fs", (end - run.startedAt) / 1000)) }
                        Image(systemName: "chevron.right")
                    }.frame(minHeight: 32).desktopRule(style.hairline).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
            if let next = historyRows.next {
                Color.clear.frame(height: 1).task(id: next) { await historyRows.read(store, plan: row, after: next) }
            }
        }.padding(20)
    }

    private func date(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(date: .numeric, time: .shortened)
    }

    private func perform(_ row: CompanionSchedule, _ command: ScheduleCommand) {
        busy = true
        Task {
            defer { busy = false }
            do {
                _ = try await store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: row.nodeId, command: command)))
                if case .scheduleDelete = command, selected == row.target { selected = nil }
            } catch { store.error = error.localizedDescription }
        }
    }
}

extension ScheduleInboxStatus {
    func title(_ lang: MagicLanguage) -> String {
        switch self {
        case .unread: lang("未读", "Unread")
        case .archived: lang("已归档", "Archived")
        case .promoted: lang("已转正", "Promoted")
        }
    }
}

private extension CompanionSchedule {
    var target: DesktopTarget { DesktopTarget(id, nodeId: nodeId) }
}
#endif
