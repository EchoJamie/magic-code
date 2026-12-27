import SwiftUI
import MagicKit

struct MobileComposer: View {
    let store: CompanionStore
    @Bindable var draft: MobileDraft
    let session: String?
    let nodeId: String?
    let workspace: [String]
    let work: NativeWork?
    let report: CompanionReport?
    var sessionTier: ModelChoice?
    let onSubmitted: (String, Bool) -> Void

    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.scenePhase) private var phase
    @FocusState private var focused: Bool
    @State private var contextPicker = false
    @State private var tierPicker = false
    @State private var selectedTier: ModelChoice?
    private var current: ModelChoice? { (session == nil ? draft.tier : nil) ?? selectedTier ?? sessionTier }
    @State private var sending = false
    @State private var dictating = false
    @State private var problem: String?

    var running: Bool {
        report == nil && (work?.state == .running || work?.state == .waiting && work?.pendingQuestion != nil)
    }
    private var canSend: Bool {
        draft.hasMessage || draft.attachments.contains(.capability(.compact))
    }

    private var placeholder: String {
        if report != nil { return lang("回复并转为活跃会话…", "Reply to continue in a live chat…") }
        if running {
            return draft.insert ? lang("插入指令…", "Steer the current task…") : lang("追加下一条消息…", "Queue a follow-up message…")
        }
        return lang("发送消息或委派任务…", "Message or assign a task…")
    }

    var body: some View {
        VStack(spacing: 6) {
            if let problem {
                Text(problem).font(.system(size: 12)).foregroundStyle(style.danger)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if running, let work { activity(work) }
            VStack(alignment: .leading, spacing: 0) {
                if !draft.attachments.isEmpty { chips }
                TextField(placeholder, text: $draft.text, axis: .vertical)
                    .lineLimit(1...5).font(.system(size: 15))
                    .focused($focused).disabled(dictating)
                    .padding(.horizontal, 12).padding(.top, 10)
                controls
            }
            .padding(.bottom, 2)
            .background(style.elevated, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous)
                .strokeBorder(focused || dictating ? style.edge : style.hairline, lineWidth: 0.5))
            .disabled(sending)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(style.bg)
        .sheet(isPresented: $contextPicker) {
            ContextPickerHalfSheet(store: store, draft: draft, nodeId: nodeId, workspace: workspace.first, session: session)
                .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $tierPicker) {
            ModelTierHalfSheet(store: store, nodeId: nodeId, session: session, selection: Binding(
                get: { current },
                set: { if session == nil { draft.tier = $0 } else { selectedTier = $0 } }))
                .presentationDetents([.medium]).presentationDragIndicator(.visible)
        }
        .task(id: [store.identity?.serviceInstance, nodeId, session, sessionTier?.rawValue]) {
            selectedTier = nil
            guard current == nil, store.connected else { return }
            do {
                let models = try await store.rpc(.companionModelList(.init(request: UUID().uuidString, nodeId: nodeId, session: session)))
                if !Task.isCancelled { selectedTier = models.models?.current?.choice }
            } catch { if !Task.isCancelled { problem = error.localizedDescription } }
        }
        .task(id: dictating) {
            guard dictating else { return }
            do { try await MobileDictation.transcribe(into: draft, language: lang) }
            catch { if !Task.isCancelled { problem = error.localizedDescription } }
            if !Task.isCancelled { dictating = false }
        }
        .onChange(of: phase) { _, phase in if phase == .background { dictating = false } }
    }

    private var chips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(draft.attachments, id: \.self) { item in
                    Button { draft.toggle(item) } label: {
                        HStack(spacing: 5) {
                            Image(systemName: item.icon).foregroundStyle(style.brand)
                            Text(item.label(lang)).lineLimit(1)
                            Image(systemName: "xmark").foregroundStyle(style.muted)
                        }
                        .font(.system(size: 12, weight: .medium)).padding(.horizontal, 9).frame(height: 24)
                        .background(style.bg, in: Capsule())
                    }.accessibilityLabel(lang("移除", "Remove") + " " + item.label(lang))
                }
            }.padding(.horizontal, 12)
        }.scrollIndicators(.hidden).padding(.top, 10)
    }

    private var controls: some View {
        HStack(spacing: 0) {
            Button { contextPicker = true } label: {
                Image(systemName: "plus").font(.system(size: 14, weight: .medium))
                    .frame(width: 28, height: 28).background(style.bg, in: Circle())
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel(lang("添加文件或能力", "Attach files or capabilities"))
            Button { tierPicker = true } label: {
                HStack(spacing: 4) {
                    Text((current)?.rawValue.capitalized ?? lang("默认", "Default"))
                    Image(systemName: "chevron.down").font(.system(size: 11))
                }.font(.system(size: 12, weight: .medium))
                    .padding(.horizontal, 10).frame(height: 28).background(style.bg, in: Capsule())
                    .frame(height: 44).contentShape(Rectangle())
            }
            Spacer()
            Button {
                focused = false
                problem = nil
                dictating.toggle()
            } label: {
                Image(systemName: dictating ? "stop.circle.fill" : "mic")
                    .font(.system(size: dictating ? 20 : 15, weight: .medium))
                    .foregroundStyle(dictating ? style.brand : style.muted)
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(dictating ? lang("停止听写", "Stop dictating") : lang("语音听写", "Dictate"))
            Button(action: submit) {
                Image(systemName: "arrow.up").font(.system(size: 17, weight: .bold))
                    .foregroundStyle(style.onAccent)
                    .frame(width: 32, height: 32).background(canSend ? style.brand : style.subtle, in: Circle())
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }.disabled(!canSend).accessibilityLabel(lang("发送", "Send"))
        }.padding(.horizontal, 4).foregroundStyle(style.secondary)
    }

    private func activity(_ work: NativeWork) -> some View {
        HStack(spacing: 7) {
            MagicProgressArc()
            Text(work.action ?? lang("执行中…", "Working…"))
                .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Text(Date(timeIntervalSince1970: work.since / 1000), style: .timer)
                .monospacedDigit().fixedSize().foregroundStyle(style.muted)
            Button(draft.insert ? lang("插入", "Insert") : lang("排队", "Queue")) { draft.insert.toggle() }
                .foregroundStyle(draft.insert ? style.brand : style.secondary)
                .padding(.horizontal, 8).frame(height: 22).background(style.bg, in: RoundedRectangle(cornerRadius: 6))
            Button(lang("停止", "Stop")) {
                Task {
                    do {
                        _ = try await store.rpc(.companionTurnInterrupt(.init(request: UUID().uuidString,
                            nodeId: nodeId, session: work.session)))
                    } catch { problem = error.localizedDescription }
                }
            }.foregroundStyle(style.danger).padding(.horizontal, 8).frame(height: 22)
                .background(style.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 6))
        }.font(.system(size: 12, weight: .medium)).foregroundStyle(style.secondary)
            .padding(.horizontal, 10).frame(height: 36)
            .background(style.elevated, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
    }

    private func submit() {
        dictating = false
        guard session != nil || !workspace.isEmpty else {
            problem = lang("请先选择工作区", "Select a workspace first.")
            return
        }
        let compact = draft.attachments.contains(.capability(.compact))
        let request = draft.hasMessage
            ? draft.submission(session: session, nodeId: nodeId, workspace: workspace.first ?? "", running: running, lang: lang)
            : nil
        sending = true
        problem = nil
        Task {
            defer { sending = false }
            do {
                if compact, let session {
                    _ = try await store.rpc(.companionCompact(.init(request: UUID().uuidString, nodeId: nodeId, session: session)))
                    draft.attachments.removeAll { $0 == .capability(.compact) }
                }
                guard let request else { return }
                let result = try await store.rpc(request)
                guard let id = result.session else { throw URLError(.badServerResponse) }
                problem = result.error
                onSubmitted(id, result.error == nil)
            } catch { problem = error.localizedDescription }
        }
    }
}
