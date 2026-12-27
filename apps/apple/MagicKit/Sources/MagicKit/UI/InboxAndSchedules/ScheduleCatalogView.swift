#if os(macOS)
import SwiftUI

public struct ScheduleCatalogView: View {
    let store: CompanionStore
    @Binding var selected: DesktopTarget?
    let open: (CompanionReport) -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var editing: CompanionSchedule?
    @State private var editor = false
    @State private var deleting = false
    @State private var runs: [CompanionReport] = []
    @State private var failure: String?
    @State private var busy = false

    public init(store: CompanionStore, selected: Binding<DesktopTarget?>, open: @escaping (CompanionReport) -> Void) {
        self.store = store
        _selected = selected
        self.open = open
    }

    private var current: CompanionSchedule? {
        store.schedules.first { $0.target == selected } ?? store.schedules.first
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(lang("定时计划", "Schedules")).font(.system(size: 14, weight: .semibold))
                let faults = store.schedules.count { $0.status == .faulted }
                let count = store.schedules.count
                Text(lang("\(count) 项计划", "\(count) pipelines") + (faults == 0 ? "" : lang(" · \(faults) 项熔断", " · \(faults) faulted")))
                    .foregroundStyle(style.muted)
                Spacer()
                Button(lang("新建计划", "New Schedule"), systemImage: "plus") {
                    editing = nil
                    editor = true
                }.buttonStyle(DesktopButtonStyle())
            }
            .padding(.horizontal, 16).frame(height: 40).background(style.sidebar).desktopRule(style.hairline)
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
                    } else {
                        Text(lang("暂无计划", "No schedules")).foregroundStyle(style.muted).padding()
                    }
                    if let failure { Text(failure).foregroundStyle(style.danger).padding().textSelection(.enabled) }
                }
            }
        }
        .sheet(isPresented: $editor) { ScheduleEditorSheet(store: store, editing: editing) }
        .task(id: store.projection?.revision) {
            guard store.connected else { return }
            do {
                let result = try await store.rpc(.companionSchedule(.init(
                    request: UUID().uuidString, command: .scheduleRuns(.init()))))
                runs = result.runs ?? []
                if let note = result.note { failure = note }
            } catch { if !Task.isCancelled { failure = error.localizedDescription } }
        }
    }

    private func scheduleRow(_ row: CompanionSchedule) -> some View {
        let status: (String, Color, String) = switch row.status {
        case .active: ("circle.fill", style.ok, lang("启用", "Active"))
        case .paused: ("circle.lefthalf.filled", style.warn, lang("暂停", "Paused"))
        case .completed: ("checkmark", style.muted, lang("已完成", "Completed"))
        case .faulted: ("exclamationmark", style.danger, lang("熔断", "Faulted") + " (\(Int(row.consecutiveFailures))×)")
        }
        return Button { selected = row.target } label: {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(row.title).font(.system(size: 13, weight: .medium))
                    Text(store.workspaceLabel(row.workspace, nodeId: row.nodeId, name: row.nodeName)).foregroundStyle(style.muted)
                }.frame(maxWidth: .infinity, alignment: .leading)
                Text(cadence(row)).frame(width: 150, alignment: .leading)
                Label(status.2, systemImage: status.0).foregroundStyle(status.1).frame(width: 100, alignment: .leading)
                Text(row.nextRunAt.map(date) ?? "—").frame(width: 128, alignment: .leading)
                HStack(spacing: 4) {
                    ForEach(historyRuns(row).prefix(5), id: \.id) { run in
                        Circle().fill(color(run)).frame(width: 7, height: 7).help(date(run.startedAt))
                    }
                }.frame(width: 62)
            }
            .lineLimit(1).padding(.horizontal, 20).frame(height: 54)
            .desktopSelection(current?.target == row.target, style: style)
        }.buttonStyle(.plain)
    }

    private func historyRuns(_ row: CompanionSchedule) -> [CompanionReport] {
        runs.filter { $0.nodeId == row.nodeId && $0.scheduleId == row.id }
    }

    private func history(_ row: CompanionSchedule) -> some View {
        let records = historyRuns(row)
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(row.title + lang(" · 运行历史", " · Run History")).font(.system(size: 15, weight: .semibold))
                    Text("\(row.workspace) · \(cadence(row))").foregroundStyle(style.muted).textSelection(.enabled)
                }
                Spacer()
                if row.status == .active {
                    Button(lang("暂停", "Pause"), systemImage: "pause") { perform(row, .schedulePause(.init(id: row.id))) }
                } else if row.status != .completed {
                    Button(lang("恢复计划", "Resume Schedule"), systemImage: "arrow.counterclockwise") {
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
            }
            Text(row.prompt).textSelection(.enabled).foregroundStyle(style.secondary)
            if row.status == .faulted {
                VStack(alignment: .leading, spacing: 6) {
                    let n = Int(row.consecutiveFailures)
                    Text(lang("连续失败 \(n) 次，计划已熔断", "Circuit breaker tripped after \(n) consecutive failures"))
                        .fontWeight(.semibold).foregroundStyle(style.danger)
                    if let message = records.first?.error ?? row.lastRunSummary { Text(message).textSelection(.enabled) }
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading).background(style.danger.opacity(0.08))
                .overlay(alignment: .leading) { style.danger.frame(width: 3) }
            }
            ForEach(records, id: \.id) { run in
                Button { open(run) } label: {
                    HStack {
                        Circle().fill(color(run)).frame(width: 7, height: 7)
                        Text(date(run.startedAt)).foregroundStyle(style.muted)
                        Text(run.error ?? run.summary ?? run.outcome.rawValue).lineLimit(2)
                        Spacer()
                        Text(run.inboxStatus.rawValue)
                        if let end = run.endedAt { Text(String(format: "%.1fs", (end - run.startedAt) / 1000)) }
                        Image(systemName: "chevron.right")
                    }.frame(minHeight: 32).desktopRule(style.hairline).contentShape(Rectangle())
                }.buttonStyle(.plain)
            }
        }.padding(20)
    }

    private func date(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(date: .numeric, time: .shortened)
    }

    private func cadence(_ row: CompanionSchedule) -> String {
        switch row.trigger {
        case .cron(let value): "\(value.expr) · \(value.timezone)"
        case .interval(let value): lang("每 \(value.everyMs / 60000) 分钟", "Every \(value.everyMs / 60000) min")
        case .once(let value): date(value.runAt)
        }
    }

    private func color(_ run: CompanionReport) -> Color {
        switch run.outcome {
        case .succeeded: style.ok
        case .failed: style.danger
        case .interrupted: style.warn
        case .running: style.brand
        }
    }

    private func perform(_ row: CompanionSchedule, _ command: ScheduleCommand) {
        busy = true
        Task {
            defer { busy = false }
            do {
                _ = try await store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: row.nodeId, command: command)))
                failure = nil
                await store.refresh()
            } catch { failure = error.localizedDescription }
        }
    }
}

private extension CompanionSchedule {
    var target: DesktopTarget { DesktopTarget(id, nodeId: nodeId) }
}
#endif
