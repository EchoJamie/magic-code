#if os(macOS)
import SwiftUI

public struct DesktopTranscriptView: View {
    public enum Mode { case transcript, report, trace, diffs }

    let store: CompanionStore
    let session: DesktopTarget
    let mode: Mode
    let reportAtTop: Bool
    let noticeEntry: Double?
    let notice: AttentionItem?
    let noticeDetail: String?
    @Environment(\.controlActiveState) private var active
    @State private var atTop = false
    @State private var atEnd: Bool
    @State private var position = ScrollPosition(edge: .bottom)
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var history = TranscriptHistory()

    public init(store: CompanionStore, session: DesktopTarget, mode: Mode = .transcript, reportAtTop: Bool = false,
                noticeEntry: Double? = nil, notice: AttentionItem? = nil, noticeDetail: String? = nil) {
        self.store = store
        self.session = session
        self.mode = mode
        self.reportAtTop = reportAtTop
        self.noticeEntry = noticeEntry
        self.notice = notice
        self.noticeDetail = noticeDetail
        _atEnd = State(initialValue: noticeEntry == nil)
    }

    private var trace: Bool { mode == .trace || mode == .diffs }

    public var body: some View {
        VStack(spacing: 0) {
            if history.loaded {
                if mode == .report {
                    stream.onChange(of: reportAtTop) { _, reached in
                        if reached, history.failure == nil, let before = history.before { Task { await read(older: before) } }
                    }
                } else {
                    ScrollView {
                        stream.scrollTargetLayout()
                    }
                    .scrollPosition($position, anchor: .top)
                    .defaultScrollAnchor(.bottom)
                    .defaultScrollAnchor(.top, for: .alignment)
                    .overlay(alignment: .bottomTrailing) {
                        if !atEnd && !trace {
                            LatestMessageButton { position.scrollTo(edge: .bottom) }
                        }
                    }
                    .onChange(of: history.rows.last) { [atEnd] in
                        if atEnd && !trace { position.scrollTo(edge: .bottom) }
                    }
                    .onChange(of: noticeDetail) { [atEnd] _, detail in
                        if detail != nil && atEnd && !trace { position.scrollTo(edge: .bottom) }
                    }
                    .onGeometryChange(for: CGSize.self, of: { $0.size }) { [atEnd] _ in
                        if atEnd { position.scrollTo(edge: .bottom) }
                    }
                    .onScrollGeometryChange(for: Bool.self) { geometry in
                        geometry.visibleRect.maxY >= geometry.contentSize.height - 1
                    } action: { _, pinned in atEnd = pinned }
                    .onAppear {
                        if let noticeEntry { position.scrollTo(id: noticeEntry, anchor: .center) }
                    }
                }
            } else if history.failure != nil {
                retry
            } else {
                ProgressView().controlSize(.small).padding()
            }
        }
        .onChange(of: active == .key && atEnd ? history.unreadNoticeID(notice) : nil, initial: true) { _, id in
            if let id, let identity = store.identity {
                store.send(.nativeRead(.init(serviceInstance: identity.serviceInstance, nodeId: session.nodeId, ids: [id])))
            }
        }
        .projectionTask(store, live: mode != .report) {
            await read()
        }
    }

    @ViewBuilder private var retry: some View {
        if let failure = history.failure {
            HStack {
                Text(failure.message).foregroundStyle(style.danger).textSelection(.enabled)
                Button(lang("重试", "Retry")) { Task { await read(older: failure.before) } }
            }.padding(10)
        }
    }

    private var stream: some View {
        // 窗口缩放时，可选文本反复换行会让懒列表在估算行高和校正滚动位置之间循环。
        VStack(alignment: .leading, spacing: trace ? 0 : 14) {
            if history.failure?.before != nil {
                retry
            } else if mode != .report, let before = history.before {
                Color.clear.frame(height: 1)
                    .onScrollVisibilityChange { atTop = $0 }
                    .task(id: atTop ? before : nil) {
                        if atTop { await read(older: before) }
                    }
            }
            ForEach(history.rows, id: \.id) { row in
                Group {
                    if trace {
                        if mode == .trace {
                            ForEach(row.activity?.steps ?? [], id: \.id) { step in
                                ToolStepView(step: step).padding(12).desktopRule(style.hairline)
                            }
                        } else {
                            ForEach(row.blocks.indices, id: \.self) { index in
                                if case .diff(let diff) = row.blocks[index] {
                                    UnifiedAndSplitDiffView(patch: diff.patch).padding(8)
                                }
                            }
                        }
                    } else {
                        DesktopEntryView(row: row, highlight: row.id == noticeEntry)
                    }
                }
                .id(row.id)
            }
            if let failure = history.failure, failure.before == nil {
                retry
            } else if let note = history.note, !trace {
                Text(note).foregroundStyle(style.secondary).textSelection(.enabled)
            } else if history.rows.isEmpty && noticeDetail == nil && mode != .report {
                Text(lang("暂无记录", "No history")).foregroundStyle(style.muted).padding()
            }
            if let noticeDetail, !trace, mode != .report {
                VStack(alignment: .leading, spacing: 4) {
                    Text(notice?.kind == .failed
                         ? lang("执行失败", "Execution failed")
                         : lang("系统通知", "System notice"))
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(notice?.kind == .failed ? style.danger : style.muted)
                    Text(noticeDetail)
                        .foregroundStyle(notice?.kind == .failed ? style.primary : style.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(12)
                .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .strokeBorder(notice?.kind == .failed ? style.danger.opacity(0.35) : style.hairline, lineWidth: 0.5)
                )
            }
        }
        .frame(maxWidth: 680, alignment: .leading)
        .padding(mode == .transcript ? 16 : 0)
        .frame(maxWidth: .infinity)
    }

    private func read(older: Double? = nil) async {
        if mode == .report, !store.canAccessReport(nodeId: session.nodeId) {
            history.rows = store.viewedReports[session] ?? []
            history.loaded = true
            history.before = nil
            history.failure = nil
            return
        }
        let first = history.rows.first?.id
        await history.read(store: store, session: session.id, nodeId: session.nodeId, older: older)
        if let older, let first, history.before != older, mode != .report {
            position.scrollTo(id: first, anchor: .top)
        }
        if mode == .report, history.loaded {
            store.viewedReports[session] = history.rows
        }
    }
}

private struct DesktopEntryView: View {
    let row: RichEntry
    let highlight: Bool
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var thought = false
    @State private var steps = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let reason = row.reasoning, !reason.isEmpty {
                Button {
                    thought.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Text(lang("∴ 思考", "∴ Thought"))
                        Image(systemName: thought ? "chevron.down" : "chevron.right")
                    }.foregroundStyle(style.muted)
                }
                if thought {
                    Text(reason).font(.system(size: 13)).foregroundStyle(style.secondary).textSelection(.enabled)
                        .padding(.leading, 10).overlay(alignment: .leading) { style.edge.frame(width: 1) }
                }
            }
            if row.kind == .user {
                HStack(alignment: .top, spacing: 8) {
                    Text("❯").foregroundStyle(style.brand).font(.system(size: 14))
                    VStack(alignment: .leading) {
                        if let refs = row.refs, !refs.isEmpty {
                            ScrollView(.horizontal) {
                                HStack {
                                    ForEach(refs.indices, id: \.self) { i in
                                        let ref = refs[i]
                                        Text((ref.kind == "skill" ? "/" : "@") + ref.label)
                                            .foregroundStyle(style.ref)
                                            .padding(4).background(style.badge, in: RoundedRectangle(cornerRadius: 4))
                                    }
                                }
                            }
                        }
                        RichBlockView(blocks: row.blocks)
                    }
                }.padding(10).frame(maxWidth: .infinity, alignment: .leading).background(style.user)
            } else {
                if let activity = row.activity { activityView(activity) }
                if let heading {
                    Text(heading).fontWeight(.medium).foregroundStyle(style.muted)
                }
                if !row.blocks.isEmpty { RichBlockView(blocks: row.blocks) }
            }
        }
        .buttonStyle(.plain)
        .background(highlight ? style.ref.opacity(0.12) : .clear)
    }

    private var heading: String? {
        switch row.kind {
        case .notice: lang("系统通知", "System notice")
        case .handoff: lang("交接", "Handoff")
        case .local: lang("本地命令", "Local command")
        case .summary: lang("会话摘要", "Summary")
        case .agentMessage: row.sender ?? lang("协作消息", "Agent message")
        default: nil
        }
    }

    @ViewBuilder
    private func activityView(_ activity: RichActivity) -> some View {
        let grouped = activity.inspections + activity.tests > 0
        if grouped {
            Button {
                steps.toggle()
            } label: {
                HStack {
                    Circle().fill(activity.failed ? style.danger : style.ok).frame(width: 6, height: 6)
                    if activity.inspections > 0 {
                        Text(lang("探查 \(Int(activity.inspections)) 项", "Explored \(Int(activity.inspections)) items"))
                    }
                    if activity.tests > 0 {
                        Text(lang("测试 \(Int(activity.tests)) 项", "Ran \(Int(activity.tests)) tests"))
                    }
                    if let ms = activity.elapsedMs { Text(String(format: "· %.1fs", ms / 1000)) }
                    Spacer()
                    Text(lang("步骤", "Steps")).foregroundStyle(style.muted)
                    Image(systemName: steps ? "chevron.down" : "chevron.right")
                }
                .lineLimit(1).padding(.horizontal, 12).frame(height: 34)
                .foregroundStyle(style.secondary)
                .background(style.elevated, in: RoundedRectangle(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(style.hairline, lineWidth: 0.5))
            }
        }
        ForEach(activity.steps, id: \.id) { step in
            if !grouped || steps { ToolStepView(step: step) }
        }
    }
}

private struct ToolStepView: View {
    let step: RichStep
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Circle().fill(step.ok == false ? style.danger : style.brand).frame(width: 6, height: 6)
                Text("\(step.name)(\(Text(step.detail).foregroundStyle(style.ref)))")
                    .lineLimit(expanded ? nil : 1).textSelection(.enabled)
                if step.output != nil || !step.detail.isEmpty {
                    Button { expanded.toggle() } label: {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    }.buttonStyle(.plain).accessibilityLabel(lang("展开步骤", "Expand step"))
                }
            }
            if let output = step.output {
                HStack(alignment: .top) {
                    Text("⎿")
                    Text(output).lineLimit(expanded ? nil : 2).textSelection(.enabled)
                    if let ms = step.elapsedMs { Text("(\(Int(ms))ms)") }
                }.foregroundStyle(step.ok == false ? style.danger : style.muted).padding(.leading, 14)
            } else if step.notExecuted == true {
                Text(lang("未执行", "Not executed")).foregroundStyle(style.muted)
            }
        }.font(.system(size: 12, design: .monospaced))
    }
}
#endif
