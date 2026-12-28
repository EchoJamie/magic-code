import MagicKit
import SwiftUI

struct WorkbenchComposer: View {
    let model: AppModel
    let target: DesktopTarget
    let report: Bool
    var running = false
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var insert = false
    @FocusState private var focused: Bool

    private var needsStart: Bool {
        report && target.nodeId == nil && !model.store.canAccessReport(nodeId: nil)
    }

    private var hint: String {
        if report { return lang("回复一句，转为活跃会话…", "Reply 1 sentence to promote into an active session…") }
        if !running { return lang("发送消息…", "Send a message…") }
        return insert ? lang("插入指令…", "Steer session (insert)…") : lang("排队发送…", "Steer session (queue)…")
    }

    var body: some View {
        let state = model.workbench
        HStack(spacing: 8) {
            if running {
                DesktopTabs([(false, lang("排队", "Queue")), (true, lang("插入", "Insert"))], selection: $insert)
            }
            HStack(spacing: 8) {
                Text(state.memberSource == nil ? "❯" : lang("发给协调者", "To coordinator"))
                    .foregroundStyle(style.brand).fixedSize()
                TextField(hint, text: Binding(get: { state.drafts[target] ?? "" }, set: { state.drafts[target] = $0 }))
                    .textFieldStyle(.plain).focused($focused)
                    .onSubmit(submit).onExitCommand { focused = false }
                if report {
                    Button(needsStart ? lang("启动并回复", "Start & Reply") : lang("↵ 转正", "↵ Promote"), action: submit)
                        .buttonStyle(.plain).foregroundStyle(style.muted).fixedSize()
                        .disabled(state.sending.contains(target) || !model.store.connected && !needsStart)
                }
            }
            .padding(.horizontal, 10).frame(height: 32)
            .background(style.bg, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(focused ? style.edge : style.hairline, lineWidth: 0.5))
            if running {
                Button(lang("停止", "Stop"), systemImage: "stop") {
                    Task {
                        do {
                            _ = try await model.store.rpc(.companionTurnInterrupt(.init(
                                request: UUID().uuidString, nodeId: target.nodeId, session: target.id)))
                        } catch { model.store.error = error.localizedDescription }
                    }
                }
                .buttonStyle(.plain).foregroundStyle(style.danger)
                .padding(.horizontal, 10).frame(height: 32)
                .background(style.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 6))
                .disabled(!model.store.connected)
            }
        }
    }

    private func submit() {
        let state = model.workbench
        guard model.store.connected || needsStart, let text = state.beginSubmission(to: target) else { return }
        let base = model.base
        let member = state.memberSource
        model.store.notice.clear()
        Task {
            defer { state.sending.remove(target) }
            do {
                if needsStart { try await model.startForReport() }
                guard model.base == base else { return }
                let response = try await model.store.rpc(.companionSessionSubmit(.init(
                    request: UUID().uuidString, nodeId: target.nodeId, session: target.id,
                    input: .init(insert: running && insert, text: text))))
                state.acceptSubmission(to: target, text: text, from: member)
                if report, let session = response.session, state.page == .inbox, state.terminal?.session == target {
                    state.report = nil
                    state.showSession(DesktopTarget(session, nodeId: target.nodeId))
                }
            } catch { model.store.error = error.localizedDescription }
        }
    }
}

struct NewSessionSheet: View {
    let store: CompanionStore
    @Bindable var state: WorkbenchState
    @State private var workspace: DesktopTarget?
    @State private var busy = false
    @State private var failure: String?
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        VStack(alignment: .leading, spacing: 15) {
            Text(lang("新建会话", "New Session")).font(.system(size: 17, weight: .semibold))
            WorkspacePicker(store: store, selection: $workspace)
            TextField(lang("描述任务…", "Describe the task…"), text: $state.newSessionText, axis: .vertical).lineLimit(4...10)
            if let failure { Text(failure).foregroundStyle(style.danger).textSelection(.enabled) }
            HStack {
                Spacer()
                Button(lang("取消", "Cancel")) { state.composing = false }.keyboardShortcut(.cancelAction)
                Button(lang("提交", "Submit")) { create() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(workspace == nil || state.newSessionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }.padding(22).frame(width: 500).background(style.bg).disabled(busy)
            .onChange(of: state.newSessionText) { failure = nil }
            .onChange(of: workspace) { failure = nil }
    }

    private func create() {
        guard let workspace else { return }
        let text = state.newSessionText
        failure = nil
        busy = true
        Task {
            defer { busy = false }
            do {
                let result = try await store.rpc(.companionSessionCreate(.init(request: UUID().uuidString,
                    nodeId: workspace.nodeId, workspace: workspace.id, input: .init(text: text))))
                guard let session = result.session else { throw URLError(.badServerResponse) }
                let target = store.target(session, nodeId: workspace.nodeId)
                if let error = result.error {
                    state.drafts[target] = text
                    store.error = error
                }
                state.showSession(target)
                state.composing = false
            } catch { failure = error.localizedDescription }
        }
    }
}
