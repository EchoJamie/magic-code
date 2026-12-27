import MagicKit
import SwiftUI

struct MobileSchedules: View {
    @Bindable var model: MobileModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var showEditor = false
    @State private var editing: CompanionSchedule?
    @State private var deleting: CompanionSchedule?
    @State private var runs = [CompanionReport]()

    var body: some View {
        List {
            ForEach(model.store.schedules, id: \.key) { plan in
                DisclosureGroup(isExpanded: Binding(
                    get: { model.schedule == plan.key },
                    set: { model.schedule = $0 ? plan.key : nil }
                )) {
                    controls(plan)
                    if plan.status == .faulted {
                        Text(plan.lastRunSummary ?? lang("连续失败，计划已熔断", "Paused after repeated failures"))
                            .foregroundStyle(style.danger)
                    }
                    Text(plan.prompt).foregroundStyle(style.secondary).textSelection(.enabled)
                    ForEach(runs.filter { $0.scheduleId == plan.id && $0.nodeId == plan.nodeId }, id: \.key) { run in
                        Button { model.show(run) } label: {
                            HStack {
                                Image(systemName: run.outcome == .succeeded ? "checkmark" : run.outcome == .running ? "clock" : "exclamationmark")
                                    .foregroundStyle(run.outcome == .failed ? style.danger : style.secondary)
                                Text(Date(timeIntervalSince1970: run.startedAt / 1000), style: .date)
                                Text(Date(timeIntervalSince1970: run.startedAt / 1000), style: .time)
                                Spacer()
                                Image(systemName: "chevron.right").font(.caption)
                            }
                        }.buttonStyle(.plain)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(plan.title).font(.system(size: 15, weight: .medium))
                        Text(model.store.workspaceLabel(plan.workspace, nodeId: plan.nodeId, name: plan.nodeName))
                            .font(.caption).foregroundStyle(style.muted)
                        HStack {
                            Text(label(plan.status)).foregroundStyle(plan.status == .faulted ? style.danger : style.secondary)
                            if let next = plan.nextRunAt { Text(Date(timeIntervalSince1970: next / 1000), style: .relative) }
                        }.font(.caption)
                    }
                }
            }
        }
        .listStyle(.plain)
        .overlay {
            if model.store.schedules.isEmpty {
                ContentUnavailableView(lang("暂无计划", "No schedules"), systemImage: "calendar")
            }
        }
        .navigationTitle(lang("定时计划", "Schedules"))
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(lang("新建计划", "New Schedule"), systemImage: "plus") { editing = nil; showEditor = true }
            }
        }
        .sheet(isPresented: $showEditor) { ScheduleEditorSheet(store: model.store, editing: editing) }
        .task(id: model.store.connected ? model.schedule : nil) {
            runs = []
            guard let key = model.schedule, model.store.connected else { return }
            do {
                let result = try await model.store.rpc(.companionSchedule(.init(request: UUID().uuidString,
                    nodeId: key.nodeId, command: .scheduleRuns(.init(scheduleId: key.id)))))
                if !Task.isCancelled { runs = result.runs ?? [] }
            } catch { if !Task.isCancelled { model.store.error = error.localizedDescription } }
        }
        .confirmationDialog(lang("删除计划？", "Delete schedule?"), isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { plan in
            Button(lang("删除", "Delete"), role: .destructive) { perform(plan, .scheduleDelete(.init(id: plan.id))) }
        }
    }

    private func label(_ state: ScheduleStatus) -> String {
        switch state {
        case .active: lang("已启用", "Active")
        case .paused: lang("已暂停", "Paused")
        case .completed: lang("已完成", "Completed")
        case .faulted: lang("已熔断", "Faulted")
        }
    }

    private func controls(_ plan: CompanionSchedule) -> some View {
        HStack {
            if plan.status == .active {
                Button(lang("暂停", "Pause")) { perform(plan, .schedulePause(.init(id: plan.id))) }
            } else if plan.status != .completed {
                Button(lang("恢复计划", "Resume")) { perform(plan, .scheduleResume(.init(id: plan.id))) }
            }
            Spacer()
            Button(lang("立即运行", "Run Now")) { perform(plan, .scheduleRunNow(.init(id: plan.id))) }
            Spacer()
            Menu {
                Button(lang("编辑", "Edit")) { editing = plan; showEditor = true }
                Button(lang("删除", "Delete"), role: .destructive) { deleting = plan }
            } label: { Image(systemName: "ellipsis") }
        }.buttonStyle(.borderless)
    }

    private func perform(_ plan: CompanionSchedule, _ command: ScheduleCommand) {
        Task {
            do {
                _ = try await model.store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: plan.nodeId, command: command)))
                model.store.refreshInbox()
            } catch { model.store.error = error.localizedDescription }
        }
    }
}
