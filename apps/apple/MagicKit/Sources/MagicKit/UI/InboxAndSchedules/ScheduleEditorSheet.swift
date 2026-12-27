import SwiftUI

public struct ScheduleEditorSheet: View {
    enum Cadence { case once, interval, cron }
    let store: CompanionStore
    let editing: CompanionSchedule?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var workspace: DesktopTarget?
    @State private var title: String
    @State private var prompt: String
    @State private var cadence: Cadence = .cron
    @State private var runAt = Date.now.addingTimeInterval(3600)
    @State private var interval: Double = 60
    @State private var expression = "0 9 * * *"
    @State private var zone = TimeZone.current.identifier
    @State private var failure: String?
    @State private var busy = false

    public init(store: CompanionStore, editing: CompanionSchedule?) {
        self.store = store
        self.editing = editing
        _workspace = State(initialValue: editing.map { DesktopTarget($0.workspace, nodeId: $0.nodeId) })
        _title = State(initialValue: editing?.title ?? "")
        _prompt = State(initialValue: editing?.prompt ?? "")
        switch editing?.trigger {
        case .once(let trigger):
            _cadence = State(initialValue: .once)
            _runAt = State(initialValue: Date(timeIntervalSince1970: trigger.runAt / 1000))
        case .interval(let trigger):
            _cadence = State(initialValue: .interval)
            _interval = State(initialValue: trigger.everyMs / 60_000)
        case .cron(let trigger):
            _expression = State(initialValue: trigger.expr)
            _zone = State(initialValue: trigger.timezone)
        case nil: break
        }
    }

    private var trigger: ScheduleTrigger {
        switch cadence {
        case .once: .once(.init(runAt: (runAt.timeIntervalSince1970 * 1000).rounded()))
        case .interval: .interval(.init(everyMs: (interval * 60_000).rounded()))
        case .cron: .cron(.init(expr: expression, timezone: zone))
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(editing == nil ? lang("新建计划", "New Schedule") : lang("编辑计划", "Edit Schedule"))
                .font(.system(size: 17, weight: .semibold))
            Form {
                WorkspacePicker(store: store, selection: $workspace, editing: editing)
                TextField(lang("标题", "Title"), text: $title)
                Picker(lang("频率", "Cadence"), selection: $cadence) {
                    Text(lang("单次", "Once")).tag(Cadence.once)
                    Text(lang("间隔", "Interval")).tag(Cadence.interval)
                    Text("Cron").tag(Cadence.cron)
                }.pickerStyle(.segmented)
                switch cadence {
                case .once: DatePicker(lang("执行时间", "Run at"), selection: $runAt)
                case .interval: TextField(lang("间隔（分钟）", "Interval (minutes)"), value: $interval, format: .number)
                case .cron:
                    TextField(lang("Cron 表达式", "Cron expression"), text: $expression)
                    TextField(lang("时区", "Time zone"), text: $zone)
                }
                TextField(lang("任务", "Prompt"), text: $prompt, axis: .vertical).lineLimit(4...10)
            }
            if let failure { Text(failure).foregroundStyle(style.danger).textSelection(.enabled) }
            HStack {
                Spacer()
                Button(lang("取消", "Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(lang("保存", "Save")) { save() }.keyboardShortcut(.defaultAction)
                    .disabled(workspace == nil || title.isEmpty || prompt.isEmpty)
            }
        }
        #if os(macOS)
        .padding(22).frame(width: 510)
        #else
        .padding(.vertical, 20).padding(.horizontal, 16)
        #endif
        .background(style.bg).disabled(busy)
    }

    private func save() {
        guard let workspace else { return }
        let command: ScheduleCommand
        if let editing {
            // Updating the trigger reschedules the next run and removes queued triggers.
            command = .scheduleUpdate(.init(id: editing.id,
                title: title == editing.title ? nil : title,
                workspace: workspace.id == editing.workspace ? nil : workspace.id,
                prompt: prompt == editing.prompt ? nil : prompt,
                trigger: trigger == editing.trigger ? nil : trigger))
        } else {
            command = .scheduleCreate(.init(title: title, workspace: workspace.id, prompt: prompt, trigger: trigger))
        }
        busy = true
        Task {
            defer { busy = false }
            do {
                _ = try await store.rpc(.companionSchedule(.init(
                    request: UUID().uuidString, nodeId: workspace.nodeId, command: command)))
                dismiss()
            } catch { failure = error.localizedDescription }
        }
    }
}
