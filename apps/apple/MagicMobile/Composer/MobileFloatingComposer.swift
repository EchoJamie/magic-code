import SwiftUI
import MagicKit

struct MobileComposer: View {
    enum Panel: Identifiable {
        case context, tier
        var id: Self { self }
    }

    let store: CompanionStore
    @Bindable var draft: MobileDraft
    @Binding var focused: Bool
    @Binding var panel: Panel?
    let session: String?
    let nodeId: String?
    let workspace: [String]
    let work: NativeWork?
    let report: CompanionReport?
    var sessionTier: ModelChoice?
    let chooseWorkspace: () -> Void
    let onSubmitted: (String, Bool) -> Void

    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled
    @State private var keyboardVisible = false
    @State private var press: Date?
    @GestureState private var touching = false
    @State private var cancelling = false

    private var listening: Bool { draft.dictation?.listening == true }
    private var typing: Bool { focused && keyboardVisible }

    private var running: Bool { report == nil && work?.acceptsFollowUp == true }
    private var needsWorkspace: Bool { session == nil && workspace.isEmpty }
    private var canSend: Bool {
        !needsWorkspace && store.connected && draft.switchingTier == nil && (draft.hasMessage || draft.attachments.contains(.capability(.compact)))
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
            if listening, press != nil {
                Text(cancelling ? lang("松开取消 · 滑回继续", "Release to cancel · Slide back to resume")
                                : lang("上滑取消本段", "Slide up to cancel"))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(cancelling ? style.danger : style.muted)
            } else if !listening, running, let work { activity(work) }
            VStack(alignment: .leading, spacing: 0) {
                if !draft.attachments.isEmpty { chips.disabled(listening) }
                DraftEditor(draft: draft, focused: $focused)
                    .simultaneousGesture(TapGesture().onEnded { draft.dictation = nil })
                    .overlay(alignment: .topLeading) {
                        if draft.text.isEmpty && !listening {
                            Text(placeholder).font(.system(size: 15)).foregroundStyle(style.muted)
                                .padding(.top, 11).allowsHitTesting(false)
                        }
                    }
                    .padding(.horizontal, 15)
                controls.padding(4)
            }
            .background(style.elevated, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous)
                .strokeBorder(focused || listening ? style.edge : style.hairline, lineWidth: 0.5))
            .disabled(draft.sending)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(style.bg)
        .sheet(item: $panel) { item in
            switch item {
            case .context:
                ContextPickerHalfSheet(store: store, draft: draft, nodeId: nodeId, workspace: workspace.first, session: session)
                    .presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
            case .tier:
                ModelTierHalfSheet(selection: draft.modelChoice(session: session, tier: sessionTier), choose: chooseTier)
                    .presentationDetents([.medium]).presentationDragIndicator(.visible)
            }
        }
        .task(id: [store.identity?.serviceInstance, nodeId, session, sessionTier?.rawValue]) {
            guard store.connected, let session, sessionTier == nil else { return }
            let selected = draft.selectedTier
            do {
                let models = try await store.rpc(.companionModelList(.init(request: UUID().uuidString, nodeId: nodeId, session: session)))
                if !Task.isCancelled, draft.selectedTier == selected { draft.selectedTier = models.models?.current?.choice }
            } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
        }
        .task(id: draft.dictation.map(ObjectIdentifier.init)) { [recording = draft.dictation] in
            guard let recording else { return }
            do { try await recording.transcribe(into: draft, language: lang) }
            catch { if draft.dictation === recording { store.error = error.localizedDescription } }
            if draft.dictation === recording { draft.dictation = nil }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardVisible = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardVisible = false }
        .onChange(of: phase) { _, phase in if phase == .background { draft.dictation = nil } }
        .onChange(of: enabled) { _, enabled in
            if !enabled {
                draft.dictation = nil
                focused = false
            }
        }
        .onDisappear { draft.dictation = nil }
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
                        .frame(height: 44).contentShape(Rectangle())
                    }.accessibilityLabel(lang("移除", "Remove") + " " + item.label(lang))
                }
            }.padding(.horizontal, 12)
        }.scrollIndicators(.hidden)
    }

    private var controls: some View {
        HStack(spacing: 4) {
            if listening {
                Button { draft.cancelDictation() } label: {
                    Image(systemName: "xmark").foregroundStyle(style.danger)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel(lang("取消本段听写", "Discard dictation")).opacity(press == nil ? 1 : 0)
            } else {
                Button {
                    if needsWorkspace { chooseWorkspace() }
                    else { panel = .context }
                } label: {
                    Image(systemName: "plus").font(.system(size: 16, weight: .medium))
                        .frame(width: 32, height: 32).background(style.badge, in: Circle())
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .accessibilityLabel(needsWorkspace ? lang("选择工作区", "Choose workspace") : lang("添加文件或能力", "Attach files or capabilities"))
            }
            voice
            if listening {
                Group {
                    if let started = draft.dictation?.started {
                        Text(started, style: .timer).font(.system(size: 12)).monospacedDigit()
                    } else { ProgressView().controlSize(.small) }
                }.frame(width: 44, height: 44)
            } else {
                Button(action: submit) {
                    Group {
                        if draft.sending { ProgressView().tint(style.onAccent).controlSize(.small) }
                        else { Image(systemName: "arrow.up").font(.system(size: 18, weight: .bold)) }
                    }.foregroundStyle(canSend || draft.sending ? style.onAccent : style.muted)
                    .frame(width: 36, height: 36).background(canSend || draft.sending ? style.brand : style.badge, in: Circle())
                    .frame(width: 44, height: 44).contentShape(Rectangle())
                }.disabled(!canSend).accessibilityLabel(lang("发送", "Send"))
            }
        }.foregroundStyle(style.secondary)
    }

    private var voice: some View {
        ZStack {
            if let recording = draft.dictation, recording.listening {
                VoiceWaveform(recording: recording).padding(.horizontal, 14)
            } else if typing {
                Image(systemName: "waveform").font(.system(size: 19, weight: .medium))
            } else {
                Label(lang("按住说话", "Hold to talk"), systemImage: "waveform")
                    .font(.system(size: 15, weight: .semibold))
            }
        }
        .frame(maxWidth: .infinity).frame(height: 42)
        .foregroundStyle(listening ? style.onAccent : style.brand)
        .background(listening ? (cancelling ? style.danger : style.brand) : style.selected, in: Capsule())
        .frame(height: 46).contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .global)
            .updating($touching) { _, state, _ in state = true }
            .onChanged { value in
                if press == nil && !listening {
                    press = value.time
                    draft.beginDictation()
                }
                cancelling = press != nil && value.translation.height <= -74
            }
            .onEnded { value in
                defer { press = nil; cancelling = false }
                if cancelling { draft.cancelDictation(); return }
                if let press, value.time.timeIntervalSince(press) < 0.24 { return }
                endVoice()
            })
        .onChange(of: touching) { _, down in
            if !down, press != nil {
                draft.cancelDictation()
                press = nil
                cancelling = false
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(listening ? lang("结束听写", "Stop dictating") : lang("按住说话，或轻点免手持", "Hold to talk or tap to dictate"))
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { if listening { endVoice() } else { draft.beginDictation() } }
    }

    private func endVoice() {
        if let recording = draft.dictation, recording.started != nil { recording.finish() }
        else { draft.dictation = nil }
    }

    private func activity(_ work: NativeWork) -> some View {
        HStack(spacing: 7) {
            MagicProgressArc()
            Text(work.action ?? lang("执行中…", "Working…"))
                .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Text(Date(timeIntervalSince1970: work.since / 1000), style: .timer)
                .monospacedDigit().fixedSize().foregroundStyle(style.muted)
            Button { draft.insert.toggle() } label: {
                Text(draft.insert ? lang("插入", "Insert") : lang("排队", "Queue"))
                    .foregroundStyle(draft.insert ? style.brand : style.secondary)
                    .padding(.horizontal, 8).frame(height: 22).background(style.bg, in: RoundedRectangle(cornerRadius: 6))
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            Button {
                Task {
                    do {
                        _ = try await store.rpc(.companionTurnInterrupt(.init(request: UUID().uuidString,
                            nodeId: nodeId, session: work.session)))
                    } catch { store.error = error.localizedDescription }
                }
            } label: {
                Text(lang("停止", "Stop")).foregroundStyle(style.danger)
                    .padding(.horizontal, 8).frame(height: 22)
                    .background(style.danger.opacity(0.10), in: RoundedRectangle(cornerRadius: 6))
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
        }.font(.system(size: 12, weight: .medium)).foregroundStyle(style.secondary)
            .padding(.horizontal, 10).frame(height: 36)
            .background(style.elevated, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
    }

    private func chooseTier(_ choice: ModelChoice) {
        panel = nil
        guard let session else {
            draft.tier = choice
            return
        }
        draft.switchingTier = choice
        Task {
            defer { draft.switchingTier = nil }
            do {
                _ = try await store.rpc(.companionModelSwitch(.init(request: UUID().uuidString,
                    nodeId: nodeId, session: session, model: .init(choice: choice))))
                draft.selectedTier = choice
            } catch { store.error = error.localizedDescription }
        }
    }

    private func submit() {
        focused = false
        draft.dictation = nil
        let compact = draft.attachments.contains(.capability(.compact))
        let request = draft.hasMessage
            ? draft.submission(session: session, nodeId: nodeId, workspace: workspace.first ?? "", running: running, lang: lang)
            : nil
        draft.sending = true
        store.notice.clear()
        Task {
            defer { draft.sending = false }
            do {
                if compact, let session {
                    _ = try await store.rpc(.companionCompact(.init(request: UUID().uuidString, nodeId: nodeId, session: session)))
                    draft.attachments.removeAll { $0 == .capability(.compact) }
                }
                guard let request else { return }
                let result = try await store.rpc(request)
                guard let id = result.session else { throw URLError(.badServerResponse) }
                if let error = result.error { store.error = error }
                onSubmitted(id, result.error == nil)
            } catch { store.error = error.localizedDescription }
        }
    }
}

private struct VoiceWaveform: View {
    let recording: MobileDictation

    var body: some View {
        let levels = recording.levels
        Canvas { context, size in
            let step = size.width / CGFloat(levels.count)
            for (index, level) in levels.enumerated() {
                let height = 3 + 23 * CGFloat(level)
                let bar = CGRect(x: step * (CGFloat(index) + 0.25), y: (size.height - height) / 2,
                                 width: step / 2, height: height)
                context.fill(Path(roundedRect: bar, cornerRadius: step / 4), with: .foreground)
            }
        }.frame(maxWidth: 280)
    }
}
