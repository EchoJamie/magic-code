#if os(iOS)
import SwiftUI

public struct MobileConversationStream: View {
    let store: CompanionStore
    let session: String?
    let nodeId: String?
    let work: NativeWork?
    let report: CompanionReport?
    let entry: Double?
    let onPatch: (FilePatch) -> Void
    let onEvidence: (EntryReference) -> Void
    let onLog: ((RichStep) -> Void)?
    let onArchive: (() -> Void)?

    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var history = TranscriptHistory()
    @State private var atEnd = true

    private struct ReadKey: Equatable {
        let engine: String?
        let revision: Double?
        let entry: Double?
    }

    public init(store: CompanionStore, session: String?, nodeId: String?, work: NativeWork?, report: CompanionReport?,
                entry: Double?, onPatch: @escaping (FilePatch) -> Void, onEvidence: @escaping (EntryReference) -> Void,
                onLog: ((RichStep) -> Void)? = nil, onArchive: (() -> Void)? = nil) {
        self.store = store
        self.session = session
        self.nodeId = nodeId
        self.work = work
        self.report = report
        self.entry = entry
        self.onPatch = onPatch
        self.onEvidence = onEvidence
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
            }
            ScrollViewReader { proxy in
                ScrollView {
                    if history.loaded || work?.pendingQuestion != nil || report != nil {
                        MobileConversationContent(store: store, rows: history.rows, work: work, report: report,
                            onPatch: onPatch, onEvidence: onEvidence, onLog: onLog, onArchive: onArchive,
                            anchor: history.anchor, before: history.failure == nil ? history.before : nil,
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
                .onChange(of: history.anchor) { _, target in
                    if let target { proxy.scrollTo(target, anchor: .center) }
                }
                .onChange(of: history.rows.last?.id) { previous, _ in
                    if report == nil, history.anchor == nil, previous == nil || atEnd {
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                }
                .onChange(of: work?.pendingQuestion) { _, value in
                    if value != nil && atEnd { proxy.scrollTo("end", anchor: .bottom) }
                }
            }
        }
        .background(style.bg)
        .task(id: ReadKey(engine: store.identity?.serviceInstance, revision: report == nil ? store.projection?.revision : nil, entry: entry)) {
            await read()
        }
    }

    private func read(older: Double? = nil) async {
        guard let session, store.connected else { return }
        await history.read(store: store, session: session, nodeId: nodeId, entry: entry, older: older, language: lang)
    }
}

public struct MobileConversationContent: View {
    let store: CompanionStore
    let rows: [RichEntry]
    let work: NativeWork?
    let report: CompanionReport?
    let onPatch: (FilePatch) -> Void
    let onEvidence: (EntryReference) -> Void
    let onLog: ((RichStep) -> Void)?
    let onArchive: (() -> Void)?
    let anchor: Double?
    let before: Double?
    let onEarlier: ((Double) async -> Void)?
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    public init(store: CompanionStore, rows: [RichEntry], work: NativeWork?, report: CompanionReport?,
                onPatch: @escaping (FilePatch) -> Void, onEvidence: @escaping (EntryReference) -> Void,
                onLog: ((RichStep) -> Void)? = nil, onArchive: (() -> Void)? = nil, anchor: Double? = nil,
                before: Double? = nil, onEarlier: ((Double) async -> Void)? = nil) {
        self.store = store
        self.rows = rows
        self.work = work
        self.report = report
        self.onPatch = onPatch
        self.onEvidence = onEvidence
        self.onLog = onLog
        self.onArchive = onArchive
        self.anchor = anchor
        self.before = before
        self.onEarlier = onEarlier
    }

    public var body: some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            if let report {
                InboxReportOriginCard(store: store, report: report, onArchive: onArchive)
            }
            if let before {
                Color.clear.frame(height: 1).task(id: before) { await onEarlier?(before) }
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
                            ForEach(activity.steps, id: \.id) { step in
                                if let patch = step.patch { FilePatchCard(patch: patch, onPatch: onPatch) }
                            }
                        }
                        if let heading = heading(row) {
                            Text(heading).font(.system(size: 13.5, weight: .medium)).foregroundStyle(style.muted)
                        }
                        if !row.blocks.isEmpty {
                            RichBlockView(blocks: row.blocks, onEvidence: onEvidence, onPatch: onPatch)
                        }
                    }
                }
                .background(row.id == anchor && row.kind != .user ? style.ref.opacity(0.12) : .clear)
                .background {
                    if let work, let notice = work.currentNotice, notice.unread,
                       let source = notice.source?.entry, row.includes(source) {
                        ReadOnScreen(store: store, work: work, id: notice.id)
                    }
                }
                .id(row.id)
            }
            if let work {
                AgentProgressWidget(work: work)
                if work.pendingQuestion != nil {
                    ApprovalView(work: work, store: store).id(work.pendingQuestion)
                }
                if let notice = work.currentNotice, notice.unread, notice.source?.entry == nil,
                   let detail = notice.detail ?? work.reason {
                    Text(detail).foregroundStyle(style.secondary)
                        .background(ReadOnScreen(store: store, work: work, id: notice.id))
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

private struct ReadOnScreen: View {
    let store: CompanionStore
    let work: NativeWork
    let id: String
    @Environment(\.scenePhase) private var phase
    @Environment(\.isEnabled) private var enabled
    @State private var visible = false

    var body: some View {
        Color.clear.onScrollVisibilityChange { visible = $0 }
            .onChange(of: visible && enabled && phase == .active ? id : nil) { _, notice in
                if let notice, let identity = store.identity {
                    store.send(.nativeRead(.init(serviceInstance: identity.serviceInstance,
                                                 nodeId: work.origin?.nodeId, ids: [notice])))
                }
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
                                Image(systemName: ref.kind == "skill" ? "target" : "doc.text")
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
