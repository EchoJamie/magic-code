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
    @State private var pending: Set<DesktopTarget> = []

    var body: some View {
        let selected = model.store.schedules.first { $0.key == model.schedule }
        ScrollViewReader { proxy in
            List {
                if let note = model.store.scheduleNote {
                    PartialResultsButton(note) { await model.store.refreshSchedules() }
                }
                ForEach(model.store.schedules, id: \.key) { plan in
                    Group {
                        planRow(plan).id(plan.key)
                        if model.schedule == plan.key { details(plan) }
                    }.disabled(pending.contains(plan.key))
                }
            }
            .onChange(of: selected?.key, initial: true) { _, key in
                if let key { proxy.scrollTo(key, anchor: .top) }
            }
        }
        .listStyle(.plain)
        .overlay {
            if model.store.schedules.isEmpty && model.store.scheduleNote == nil {
                ContentUnavailableView(lang("暂无计划", "No schedules"), systemImage: "calendar")
            }
        }
        .navigationTitle(lang("定时计划", "Schedules"))
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(lang("新建计划", "New Schedule"), systemImage: "plus") { editing = nil; showEditor = true }
                    .disabled(!model.store.connected)
            }
        }
        .sheet(isPresented: $showEditor) { ScheduleEditorSheet(store: model.store, editing: editing) }
        .task(id: ScheduleHistory.Query(store: model.store)) {
            if model.store.connected {
                await model.store.refreshSchedules()
            } else if let gateway = model.activeNodeId {
                await model.store.hydrateOfflineCache(for: gateway)
            }
        }
        .task(id: ScheduleHistory.Query(selected, model.store)) { await history.read(model.store, plan: selected) }
        .confirmationDialog(lang("删除计划？", "Delete schedule?"), isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible, presenting: deleting) { plan in
            Button(lang("删除", "Delete"), role: .destructive) { perform(plan, .scheduleDelete(.init(id: plan.id))) }
        } message: { plan in
            Text(plan.title + "\n" + plan.deletionMessage(lang))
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
                        Text(plan.statusTitle(lang))
                            .foregroundStyle(faulted ? style.danger : plan.status == .active ? style.ok : style.secondary)
                            .layoutPriority(1)
                    }.font(.caption)
                    HStack {
                        Text(plan.title).font(.system(size: 15, weight: .semibold))
                        Spacer()
                        Image(systemName: expanded ? "chevron.up" : "chevron.down").font(.caption).foregroundStyle(style.muted)
                    }
                }.frame(minHeight: 44).contentShape(Rectangle())
            }.buttonStyle(.plain)
            HStack {
                Text(plan.cadence(lang)).foregroundStyle(style.muted)
                Spacer()
                let active = plan.status == .active
                let title = active ? lang("暂停", "Pause") : plan.needsNewTime ? lang("更改时间", "Change Time") : lang("恢复", "Resume")
                Button {
                    if plan.needsNewTime { editing = plan; showEditor = true }
                    else { perform(plan, active ? .schedulePause(.init(id: plan.id)) : .scheduleResume(.init(id: plan.id))) }
                } label: {
                    Text(title).foregroundStyle(faulted ? style.onAccent : style.primary)
                        .padding(.horizontal, 12).frame(minHeight: 28)
                        .background(faulted ? style.brand : style.elevated, in: .rect(cornerRadius: 8))
                        .frame(minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).layoutPriority(1).disabled(!model.store.connected)
            }.font(.caption)
        }
    }

    @ViewBuilder private func details(_ plan: CompanionSchedule) -> some View {
        HStack {
            if let next = plan.nextRunAt { Text(Date(timeIntervalSince1970: next / 1000), style: .relative).font(.caption) }
            Spacer()
            Button { perform(plan, .scheduleRunNow(.init(id: plan.id))) } label: {
                Text(lang("立即运行", "Run Now")).frame(minHeight: 44).contentShape(Rectangle())
            }.disabled(!model.store.connected)
            Spacer()
            Menu {
                Button(lang("编辑", "Edit")) { editing = plan; showEditor = true }
                Button(lang("删除", "Delete"), role: .destructive) { deleting = plan }
            } label: {
                Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(lang("计划操作", "Schedule actions"))
                .disabled(!model.store.connected)
        }.buttonStyle(.borderless)
        if plan.status == .faulted {
            Text(plan.consecutiveFailures > 0 ? plan.lastRunSummary ?? plan.faultReason(lang) : plan.faultReason(lang))
                .foregroundStyle(style.danger)
        }
        Text(plan.prompt).foregroundStyle(style.secondary).textSelection(.enabled)
        ForEach(history.rows.filter { $0.scheduleId == plan.id && $0.nodeId == plan.nodeId }, id: \.key) { run in
            Button { model.show(run) } label: {
                HStack {
                    Text(run.outcome.title(lang)).foregroundStyle(run.outcome.color(style))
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
        pending.insert(plan.key)
        Task {
            defer { pending.remove(plan.key) }
            do {
                _ = try await model.store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: plan.nodeId, command: command)))
                if case .scheduleDelete = command, model.schedule == plan.key { model.schedule = nil }
            } catch { model.store.error = error.localizedDescription }
        }
    }
}
