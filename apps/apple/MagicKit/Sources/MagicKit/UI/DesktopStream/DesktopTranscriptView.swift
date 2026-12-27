#if os(macOS)
import SwiftUI

public struct DesktopTranscriptView: View {
    public enum Mode { case transcript, report, trace, diffs }

    let store: CompanionStore
    let session: DesktopTarget
    let mode: Mode
    let entry: Double?
    let notice: AttentionItem?
    let onEvidence: (EntryReference) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var rows: [RichEntry] = []
    @State private var before: Double?
    @State private var failure: String?
    @State private var loaded = false
    @State private var anchor: Double?

    public init(store: CompanionStore, session: DesktopTarget, mode: Mode = .transcript,
                entry: Double? = nil, notice: AttentionItem? = nil, onEvidence: @escaping (EntryReference) -> Void) {
        self.store = store
        self.session = session
        self.mode = mode
        self.entry = entry
        self.notice = notice
        self.onEvidence = onEvidence
    }

    private var trace: Bool { mode == .trace || mode == .diffs }

    public var body: some View {
        VStack(spacing: 0) {
            if let failure {
                HStack {
                    Text(failure).foregroundStyle(style.danger).textSelection(.enabled)
                    Button(lang("重试", "Retry")) { Task { await read() } }
                }.padding(10)
            }
            if loaded {
                if mode == .report { stream }
                else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            stream
                        }
                        .defaultScrollAnchor(.bottom, for: .initialOffset)
                        .defaultScrollAnchor(.top, for: .alignment)
                        .onChange(of: anchor, initial: true) { _, target in
                            if let target { proxy.scrollTo(target, anchor: .center) }
                        }
                    }
                }
            } else if failure == nil {
                ProgressView().controlSize(.small).padding()
            }
        }
        .task(id: mode == .report ? store.identity?.serviceInstance : store.projection?.revision.description) {
            await read()
        }
    }

    private var stream: some View {
        LazyVStack(alignment: .leading, spacing: trace ? 0 : 14) {
            if let before, failure == nil {
                Color.clear.frame(height: 1)
                    .task(id: before) { await read(older: before) }
            }
            ForEach(rows, id: \.id) { row in
                Group {
                    if trace {
                        ForEach(row.activity?.steps ?? [], id: \.id) { step in
                            if mode == .trace {
                                ToolStepView(step: step).padding(12).desktopRule(style.hairline)
                            } else if let patch = step.patch {
                                UnifiedAndSplitDiffView(patch: patch).padding(8)
                            }
                        }
                        if mode == .diffs {
                            ForEach(row.blocks.indices, id: \.self) { index in
                                if case .diff(let diff) = row.blocks[index] {
                                    UnifiedAndSplitDiffView(patch: diff.patch).padding(8)
                                }
                            }
                        }
                    } else {
                        DesktopEntryView(row: row, highlight: row.id == anchor, onEvidence: onEvidence)
                            .background {
                                if let notice, notice.unread, let entry = notice.source?.entry,
                                   row.id == entry || row.activity?.steps.contains(where: { $0.id == entry || $0.resultId == entry }) == true {
                                    NoticeVisibility(store: store, session: session, notice: notice)
                                }
                            }
                    }
                }
                .id(row.id)
            }
            if rows.isEmpty && mode != .report {
                Text(lang("暂无记录", "No history")).foregroundStyle(style.muted).padding()
            }
        }
        .frame(maxWidth: 680, alignment: .leading)
        .padding(mode == .transcript ? 16 : 0)
        .frame(maxWidth: .infinity)
    }

    private func read(older: Double? = nil) async {
        if mode == .report, !store.canAccessReport(nodeId: session.nodeId) {
            rows = store.viewedReports[session.nodeId]?[session.id] ?? []
            loaded = true
            before = nil
            failure = nil
            return
        }
        do {
            var cursor = older
            var batch: [RichEntry] = []
            var match: Double?
            repeat {
                let result = try await store.rpc(.companionHistory(.init(
                    request: UUID().uuidString, nodeId: session.nodeId, session: session.id, before: cursor)))
                try Task.checkCancellation()
                let entries = result.rich ?? []
                batch.insert(contentsOf: entries, at: 0)
                cursor = result.before
                if let entry, !loaded {
                    match = entries.first { row in
                        row.id == entry || row.activity?.steps.contains { $0.id == entry || $0.resultId == entry } == true
                    }?.id
                }
                guard let cursor, let entry, !loaded, match == nil, cursor > entry else { break }
            } while true
            if let older {
                guard before == older else { return }
                rows.insert(contentsOf: batch, at: 0)
                before = cursor
            } else if let first = batch.first, rows.contains(where: { $0.id == first.id }) {
                rows = rows.prefix { $0.id < first.id } + batch
            } else {
                rows = batch
                before = cursor
            }
            if mode == .report {
                store.viewedReports[session.nodeId, default: [:]][session.id] = rows
            }
            if !loaded { anchor = match }
            loaded = true
            failure = entry != nil && anchor == nil ? lang("找不到引用的记录", "Referenced entry unavailable") : nil
        } catch {
            if !Task.isCancelled { failure = error.localizedDescription }
        }
    }
}

private struct NoticeVisibility: View {
    let store: CompanionStore
    let session: DesktopTarget
    let notice: AttentionItem
    @Environment(\.controlActiveState) private var active
    @State private var visible = false

    var body: some View {
        Color.clear
            .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
            .onChange(of: visible && active == .key ? notice.id : nil) { _, id in
                guard let id, let identity = store.identity,
                      session.id == notice.session || session.id == notice.source?.session,
                      store.projection?.works.contains(where: {
                          $0.currentNotice == notice && ($0.origin?.nodeId ?? identity.nodeId) == (session.nodeId ?? identity.nodeId)
                      }) == true else { return }
                store.send(.nativeRead(.init(serviceInstance: identity.serviceInstance, nodeId: session.nodeId, ids: [id])))
            }
    }
}

private struct DesktopEntryView: View {
    let row: RichEntry
    let highlight: Bool
    let onEvidence: (EntryReference) -> Void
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
            if let activity = row.activity {
                activityView(activity)
            } else if row.kind == .user {
                HStack(alignment: .top, spacing: 8) {
                    Text("❯").foregroundStyle(style.brand).font(.system(size: 14))
                    VStack(alignment: .leading) {
                        if let refs = row.refs, !refs.isEmpty {
                            ScrollView(.horizontal) {
                                HStack {
                                    ForEach(refs.indices, id: \.self) { i in
                                        let ref = refs[i]
                                        Text((ref.kind == "skill" ? "/" : "@") + ref.label)
                                            .foregroundStyle(style.ref).help(ref.source)
                                            .padding(4).background(style.badge, in: RoundedRectangle(cornerRadius: 4))
                                    }
                                }
                            }
                        }
                        RichBlockView(blocks: row.blocks, onEvidence: onEvidence)
                    }
                }.padding(10).frame(maxWidth: .infinity, alignment: .leading).background(style.user)
            } else {
                if let heading {
                    Text(heading).fontWeight(.medium).foregroundStyle(style.muted)
                }
                RichBlockView(blocks: row.blocks, onEvidence: onEvidence)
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
            if let patch = step.patch { UnifiedAndSplitDiffView(patch: patch) }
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
