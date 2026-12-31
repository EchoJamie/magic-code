#if os(iOS)
import SwiftUI

public struct MobileConversationStream: View {
    let store: CompanionStore
    let session: String
    let nodeId: String?
    let work: NativeWork?
    let report: CompanionReport?
    let jump: Int
    let onModelChoice: (ModelChoice) -> Void
    let onPatch: (FilePatch) -> Void
    let onLog: (RichStep) -> Void
    let onArchive: (CompanionReport) -> Void

    public init(store: CompanionStore, session: String, nodeId: String?, work: NativeWork?, report: CompanionReport?,
                jump: Int, onModelChoice: @escaping (ModelChoice) -> Void, onPatch: @escaping (FilePatch) -> Void,
                onLog: @escaping (RichStep) -> Void, onArchive: @escaping (CompanionReport) -> Void) {
        self.store = store
        self.session = session
        self.nodeId = nodeId
        self.work = work
        self.report = report
        self.jump = jump
        self.onModelChoice = onModelChoice
        self.onPatch = onPatch
        self.onLog = onLog
        self.onArchive = onArchive
    }

    public var body: some View {
        if let report {
            MobileReportStream(store: store, report: report, nodeId: nodeId, jump: jump,
                               onPatch: onPatch, onArchive: onArchive)
                .id(DesktopTarget(report.id, nodeId: nodeId))
        } else {
            MobileTranscriptStream(store: store, session: session, nodeId: nodeId, work: work,
                                   jump: jump, onModelChoice: onModelChoice, onPatch: onPatch, onLog: onLog)
        }
    }
}

private struct MobileReportStream: View {
    let store: CompanionStore
    let report: CompanionReport
    let nodeId: String?
    let jump: Int
    let onPatch: (FilePatch) -> Void
    let onArchive: (CompanionReport) -> Void

    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled
    @State private var content = ReportContent()
    @State private var loadedQuery: ReportContent.Query?

    private var visible: Bool { enabled && phase == .active }
    private var query: ReportContent.Query {
        ReportContent.Query(
            report: report,
            nodeId: nodeId,
            accessible: store.connected,
            serviceInstance: store.identity?.serviceInstance
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        InboxReportOriginCard(
                            store: store,
                            report: report,
                            showSummary: !store.connected && content.blocks.isEmpty,
                            onArchive: onArchive
                        ).id("report")
                        if !content.blocks.isEmpty {
                            RichBlockView(blocks: content.blocks, onPatch: onPatch)
                        } else if let failure = content.failure {
                            HStack {
                                Text(failure).foregroundStyle(style.danger)
                                Button { Task { await load(force: true) } } label: {
                                    Text(lang("重试", "Retry")).inspectorControl()
                                }
                            }.padding(.vertical, 8)
                        } else if !content.loaded && store.connected {
                            ProgressView().controlSize(.small)
                                .frame(maxWidth: .infinity, alignment: .center)
                                .padding(.vertical, 12)
                        }
                    }
                    .font(.system(size: 15)).foregroundStyle(style.primary).buttonStyle(.plain)
                    .frame(maxWidth: 680, alignment: .leading)
                    .padding(.horizontal, 14).padding(.vertical, 12)
                    .frame(maxWidth: .infinity)
                }
                .defaultScrollAnchor(.top, for: .initialOffset)
                .defaultScrollAnchor(.top, for: .alignment)
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: jump) { _, _ in
                    proxy.scrollTo("report", anchor: .top)
                }
            }
        }
        .background(style.bg)
        .task(id: visible ? query : nil) {
            await load(force: false)
        }
    }

    private func load(force: Bool) async {
        guard visible else { return }
        let target = query
        if !force && loadedQuery == target && content.loaded && content.failure == nil { return }
        await content.read(store: store, report: report, nodeId: nodeId)
        if !Task.isCancelled && content.loaded && content.failure == nil {
            loadedQuery = target
        }
    }
}

private struct MobileTranscriptStream: View {
    let store: CompanionStore
    let session: String
    let nodeId: String?
    let work: NativeWork?
    let jump: Int
    let onModelChoice: (ModelChoice) -> Void
    let onPatch: (FilePatch) -> Void
    let onLog: (RichStep) -> Void

    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var history = TranscriptHistory()
    @State private var displayed: (String, Double)?
    @State private var atEnd = true
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled

    @ViewBuilder private var retry: some View {
        if let failure = history.failure {
            HStack {
                Text(failure.message).foregroundStyle(style.danger)
                Button { Task { await read(older: failure.before) } } label: {
                    Text(lang("重试", "Retry")).inspectorControl()
                }
            }.padding(12)
        }
    }

    var body: some View {
        let visible = enabled && phase == .active
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                let hasContent = history.loaded || work?.thinking == true || work?.pendingQuestion != nil
                ScrollView {
                    if history.failure?.before != nil { retry }
                    if hasContent {
                        MobileConversationContent(store: store, history: history, work: work,
                            onPatch: onPatch, onLog: onLog,
                            onEarlier: visible && store.connected ? { await read(older: $0) } : nil,
                            revealProgress: { proxy.scrollTo("progress") })
                    }
                    if history.failure?.before == nil { retry }
                    Color.clear.frame(height: 1).id("end")
                }
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.top, for: .alignment)
                .scrollDismissesKeyboard(.interactively)
                .overlay {
                    if !hasContent && history.failure == nil {
                        if store.connected {
                            ProgressView().controlSize(.small)
                        } else {
                            VStack(spacing: 10) {
                                Image(systemName: "wifi.slash")
                                    .font(.system(size: 24))
                                    .foregroundStyle(style.muted)
                                Text(lang("离线状态 · 该对话尚未在本地缓存，连上引擎后自动加载",
                                          "Offline · This conversation isn’t cached locally yet. Connect to load it."))
                                    .font(.system(size: 14))
                                    .foregroundStyle(style.muted)
                                    .multilineTextAlignment(.center)
                            }
                            .padding(.horizontal, 28)
                        }
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if !atEnd {
                        LatestMessageButton { proxy.scrollTo("end", anchor: .bottom) }
                    }
                }
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.visibleRect.maxY >= geometry.contentSize.height - 1
                } action: { _, pinned in atEnd = pinned }
                .onChange(of: jump) { _, _ in
                    proxy.scrollTo("end", anchor: .bottom)
                }
                .onChange(of: history.rows.last) { previous, _ in
                    if previous == nil || atEnd {
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                }
                .onChange(of: work?.pendingQuestion) { _, value in
                    if value != nil && atEnd { proxy.scrollTo("end", anchor: .bottom) }
                }
                .onChange(of: work?.thinking) { _, value in
                    if value == true && atEnd { proxy.scrollTo("end", anchor: .bottom) }
                }
            }
        }
        .background(style.bg)
        .onChange(of: visible && atEnd ? history.unreadNoticeID(work?.currentNotice) : nil, initial: true) { _, id in
            if let id, let identity = store.identity {
                store.send(.nativeRead(.init(serviceInstance: identity.serviceInstance, nodeId: nodeId, ids: [id])))
            }
        }
        .task(id: [store.activeGatewayId, nodeId, session]) {
            await history.hydrate(store: store, session: session, nodeId: nodeId)
            if let choice = history.modelChoice { onModelChoice(choice) }
        }
        .projectionTask(store, live: true, query: visible) {
            guard visible, let projection = store.projection else { return }
            // 收起抽屉或面板时，仅补读遮挡期间发生的变化。
            let current = (projection.serviceInstance, projection.revision)
            if let displayed, displayed == current { return }
            await read()
            if !Task.isCancelled { displayed = current }
        }
    }

    private func read(older: Double? = nil) async {
        guard store.connected else { return }
        await history.read(store: store, session: session, nodeId: nodeId, older: older, onModelChoice: onModelChoice)
    }
}

private struct MobileConversationContent: View {
    let store: CompanionStore
    let history: TranscriptHistory
    let work: NativeWork?
    let onPatch: (FilePatch) -> Void
    let onLog: (RichStep) -> Void
    let onEarlier: ((Double) async -> Void)?
    let revealProgress: () -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            if let onEarlier, history.failure == nil, let before = history.before {
                Color.clear.frame(height: 1).task(id: before) { await onEarlier(before) }
            }
            ForEach(history.rows, id: \.id) { row in
                VStack(alignment: .leading, spacing: 10) {
                    if row.kind == .user {
                        UserMessageBubble(row: row).padding(.bottom, 4)
                    } else {
                        if let reasoning = row.reasoning, !reasoning.isEmpty {
                            ThinkingDisclosurePill(summary: reasoning, duration: row.reasoningMs)
                        }
                        if let activity = row.activity {
                            ToolActivityTimelineWidget(activity: activity, onLog: onLog)
                        }
                        if let heading = heading(row) {
                            Text(heading).font(.system(size: 13.5, weight: .medium)).foregroundStyle(style.muted)
                        }
                        if !row.blocks.isEmpty {
                            RichBlockView(blocks: row.blocks, onPatch: onPatch)
                        }
                    }
                }
            }
            if let note = history.note {
                Text(note).foregroundStyle(style.secondary).textSelection(.enabled)
            }
            if let work {
                if work.thinking == true {
                    ThinkingDisclosurePill(summary: nil, duration: nil)
                }
                AgentProgressWidget(work: work, reveal: revealProgress).id("progress")
                if work.pendingQuestion != nil {
                    ApprovalView(work: work, store: store).id(work.pendingQuestion)
                }
                if let notice = work.currentNotice, notice.showsInlineDetail(alongside: work.pendingQuestion),
                   let detail = notice.detail ?? work.reason {
                    Text(detail).foregroundStyle(style.secondary)
                }
            }
        }
        .font(.system(size: 15)).foregroundStyle(style.primary).buttonStyle(.plain)
        .frame(maxWidth: 680, alignment: .leading)
        .padding(.horizontal, 14).padding(.vertical, 12)
        .frame(maxWidth: .infinity)
    }

    private func heading(_ row: RichEntry) -> String? {
        switch row.kind {
        case .notice: lang("系统通知", "System notice")
        case .handoff: lang("交接", "Handoff")
        case .local: lang("本地命令", "Local command")
        case .summary: lang("会话摘要", "Summary")
        case .agentMessage: row.sender ?? lang("协作消息", "Agent message")
        default: nil
        }
    }
}

private struct UserMessageBubble: View {
    let row: RichEntry
    @Environment(\.magicStyle) private var style
    @State private var width: CGFloat = 680

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if let refs = row.refs, !refs.isEmpty {
                ScrollView(.horizontal) {
                    HStack(spacing: 6) {
                        ForEach(refs.indices, id: \.self) { index in
                            let ref = refs[index]
                            HStack(spacing: 6) {
                                Image(systemName: ref.kind == "capability" ? "target" : ref.kind == "skill" ? "slider.horizontal.3" : "doc.text")
                                    .foregroundStyle(style.brand)
                                Text(ref.label).foregroundStyle(style.secondary)
                            }
                            .font(.system(size: 12.5, weight: .medium)).padding(.horizontal, 10).frame(height: 24)
                            .background(style.elevated, in: Capsule())
                            .overlay(Capsule().strokeBorder(style.hairline, lineWidth: 0.5))
                        }
                    }
                }.scrollIndicators(.hidden).defaultScrollAnchor(.trailing, for: .alignment)
            }
            let content = row.blocks.compactMap { block -> String? in
                if case .prose(let prose) = block { return prose.spans.map(\.text).joined() }
                return nil
            }.joined(separator: "\n")
            if !content.isEmpty {
                Text(content).font(.system(size: 15)).lineSpacing(4).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 14).padding(.vertical, 10)
                    .background(style.user, in: .rect(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(style.hairline, lineWidth: 0.5))
                    .frame(maxWidth: width * 0.82, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}

extension View {
    func agentCard(_ style: MagicStyle, border: Color? = nil) -> some View {
        background(style.elevated)
            .clipShape(.rect(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(border ?? style.hairline, lineWidth: 0.5))
    }
}
#endif
