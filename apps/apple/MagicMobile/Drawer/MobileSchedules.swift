import MagicKit
import SwiftUI

struct MobileSchedules: View {
    @Bindable var model: MobileModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var showEditor = false
    @State private var editing: CompanionSchedule?
    @State private var deleting: CompanionSchedule?
    @State private var history = ScheduleHistory()

    var body: some View {
        let selected = model.store.schedules.first { $0.key == model.schedule }
        ScrollViewReader { proxy in
            List {
                ForEach(model.store.schedules, id: \.key) { plan in
                    planRow(plan).id(plan.key)
                    if model.schedule == plan.key { details(plan) }
                }
            }
            .onChange(of: selected?.key, initial: true) { _, key in
                if let key { proxy.scrollTo(key, anchor: .top) }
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
        .task(id: ScheduleHistory.Query(store: model.store)) { await model.store.refreshSchedules() }
        .task(id: ScheduleHistory.Query(selected, model.store)) { await history.read(model.store, plan: selected) }
        .confirmationDialog(lang("删除计划？", "Delete schedule?"), isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }), presenting: deleting) { plan in
            Button(lang("删除", "Delete"), role: .destructive) { perform(plan, .scheduleDelete(.init(id: plan.id))) }
        }
    }

    private func planRow(_ plan: CompanionSchedule) -> some View {
        let expanded = model.schedule == plan.key
        let faulted = plan.status == .faulted
        return VStack(alignment: .leading, spacing: 5) {
            Button { model.schedule = expanded ? nil : plan.key } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack {
                        Text(model.store.workspaceLabel(plan.workspace, nodeId: plan.nodeId, name: plan.nodeName))
                            .foregroundStyle(style.muted)
                        Spacer()
                        Text(label(plan.status) + (faulted && plan.consecutiveFailures > 0 ? " (×\(Int(plan.consecutiveFailures)))" : ""))
                            .foregroundStyle(faulted ? style.danger : plan.status == .active ? style.ok : style.secondary)
                    }.font(.caption)
                    HStack {
                        Text(plan.title).font(.system(size: 15, weight: .semibold))
                        Spacer()
                        Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption).foregroundStyle(style.muted)
                    }
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            HStack {
                Text(plan.cadence(lang)).foregroundStyle(style.muted)
                Spacer()
                let active = plan.status == .active
                Button(active ? lang("暂停", "Pause") : lang("恢复", "Resume")) {
                    perform(plan, active ? .schedulePause(.init(id: plan.id)) : .scheduleResume(.init(id: plan.id)))
                }
                .buttonStyle(.plain).foregroundStyle(faulted ? style.onAccent : style.primary)
                .padding(.horizontal, 12).frame(height: 28)
                .background(faulted ? style.brand : style.elevated, in: .rect(cornerRadius: 8))
            }.font(.caption)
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

    @ViewBuilder private func details(_ plan: CompanionSchedule) -> some View {
        HStack {
            if let next = plan.nextRunAt { Text(Date(timeIntervalSince1970: next / 1000), style: .relative).font(.caption) }
            Spacer()
            Button(lang("立即运行", "Run Now")) { perform(plan, .scheduleRunNow(.init(id: plan.id))) }
            Spacer()
            Menu {
                Button(lang("编辑", "Edit")) { editing = plan; showEditor = true }
                Button(lang("删除", "Delete"), role: .destructive) { deleting = plan }
            } label: { Image(systemName: "ellipsis") }
        }.buttonStyle(.borderless)
        if plan.status == .faulted {
            Text(plan.consecutiveFailures > 0 ? plan.lastRunSummary ?? plan.faultReason(lang) : plan.faultReason(lang))
                .foregroundStyle(style.danger)
        }
        Text(plan.prompt).foregroundStyle(style.secondary).textSelection(.enabled)
        ForEach(history.rows.filter { $0.scheduleId == plan.id && $0.nodeId == plan.nodeId }, id: \.key) { run in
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
        if let next = history.next {
            Color.clear.frame(height: 1).task(id: next) { await history.read(model.store, plan: plan, after: next) }
        }
    }

    private func perform(_ plan: CompanionSchedule, _ command: ScheduleCommand) {
        Task {
            do {
                _ = try await model.store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: plan.nodeId, command: command)))
            } catch { model.store.error = error.localizedDescription }
        }
    }
}
