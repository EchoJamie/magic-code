#if os(iOS)
import SwiftUI

public struct MobileConversationStream: View {
    let store: CompanionStore
    let session: String
    let nodeId: String?
    let work: NativeWork?
    let report: CompanionReport?
    let jump: Int
    let onPatch: (FilePatch) -> Void
    let onLog: (RichStep) -> Void
    let onArchive: (CompanionReport) -> Void

    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var history = TranscriptHistory()
    @State private var atEnd = true
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled

    public init(store: CompanionStore, session: String, nodeId: String?, work: NativeWork?, report: CompanionReport?,
                jump: Int, onPatch: @escaping (FilePatch) -> Void,
                onLog: @escaping (RichStep) -> Void, onArchive: @escaping (CompanionReport) -> Void) {
        self.store = store
        self.session = session
        self.nodeId = nodeId
        self.work = work
        self.report = report
        self.jump = jump
        self.onPatch = onPatch
        self.onLog = onLog
        self.onArchive = onArchive
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let failure = history.failure {
                HStack {
                    Text(failure).foregroundStyle(style.danger)
                    Button(lang("重试", "Retry")) { Task { await read() } }
                }.padding(12)
            } else if let note = history.note {
                Text(note).foregroundStyle(style.danger).textSelection(.enabled).padding(10)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    if history.loaded || work?.thinking == true || work?.pendingQuestion != nil || report != nil {
                        MobileConversationContent(store: store, rows: history.rows, work: work, report: report,
                            onPatch: onPatch, onLog: onLog, onArchive: onArchive,
                            before: history.failure == nil ? history.before : nil,
                            onEarlier: { await read(older: $0) })
                        Color.clear.frame(height: 1).id("end")
                    }
                }
                .defaultScrollAnchor(report == nil ? .bottom : .top, for: .initialOffset)
                .defaultScrollAnchor(.top, for: .alignment)
                .scrollDismissesKeyboard(.interactively)
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.visibleRect.maxY >= geometry.contentSize.height - 1
                } action: { _, pinned in atEnd = pinned }
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.contentOffset.y + geometry.contentInsets.top <= 0
                } action: { _, reached in
                    if report != nil, reached, let before = history.before { Task { await read(older: before) } }
                }
                .onChange(of: jump) { _, _ in
                    if report != nil { proxy.scrollTo("report", anchor: .top) }
                    else { proxy.scrollTo("end", anchor: .bottom) }
                }
                .onChange(of: history.rows.last?.id) { previous, _ in
                    if report == nil, previous == nil || atEnd {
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
        .onChange(of: enabled && phase == .active && atEnd ? history.unreadNoticeID(work?.currentNotice) : nil, initial: true) { _, id in
            if let id, let identity = store.identity {
                store.send(.nativeRead(.init(serviceInstance: identity.serviceInstance, nodeId: nodeId, ids: [id])))
            }
        }
        .projectionTask(store, live: report == nil) {
            await read()
        }
    }

    private func read(older: Double? = nil) async {
        guard store.connected else { return }
        await history.read(store: store, session: session, nodeId: nodeId, older: older)
    }
}

private struct MobileConversationContent: View {
    let store: CompanionStore
    let rows: [RichEntry]
    let work: NativeWork?
    let report: CompanionReport?
    let onPatch: (FilePatch) -> Void
    let onLog: (RichStep) -> Void
    let onArchive: (CompanionReport) -> Void
    let before: Double?
    let onEarlier: (Double) async -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            if let report {
                InboxReportOriginCard(store: store, report: report, onArchive: onArchive).id("report")
            }
            if report == nil, let before {
                Color.clear.frame(height: 1).task(id: before) { await onEarlier(before) }
            }
            ForEach(rows, id: \.id) { row in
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
            if let work {
                if work.thinking == true {
                    ThinkingDisclosurePill(summary: nil, duration: nil)
                }
                AgentProgressWidget(work: work)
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
