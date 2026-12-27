#if os(macOS)
import SwiftUI

extension NativeBoard {
    public var stages: [[NativeBoardTask]] {
        var remaining = tasks
        var layers: [[NativeBoardTask]] = []
        while !remaining.isEmpty {
            let pending = Set(remaining.map(\.id))
            let next = remaining.filter { pending.isDisjoint(with: $0.dependsOn) }
            guard !next.isEmpty else { layers.append(remaining); break }
            layers.append(next)
            let ids = Set(next.map(\.id))
            remaining.removeAll { ids.contains($0.id) }
        }
        return layers
    }

    public var progress: String {
        "\(tasks.count(where: { $0.status == .done }))/\(tasks.count)"
    }
}

public struct SwarmExecutionTreeView: View {
    let work: NativeWork
    @Binding var selected: String?
    @Binding var inspector: Bool
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var board = false
    @State private var detail: NativeBoardTask?
    private var workers: [NativeMember] { (work.members ?? []).filter { $0.session != work.session } }

    public init(work: NativeWork, selected: Binding<String?>, inspector: Binding<Bool>) {
        self.work = work
        _selected = selected
        _inspector = inspector
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                if let board = work.board {
                    ScrollView(.horizontal) {
                        HStack(spacing: 5) {
                            ForEach(Array(board.stages.enumerated()), id: \.offset) { index, tasks in
                                let done = tasks.count(where: { $0.status == .done })
                                let running = tasks.contains { $0.status == .inProgress }
                                if index > 0 { Image(systemName: "chevron.right").foregroundStyle(style.subtle) }
                                Text("S\(index + 1) \(done)/\(tasks.count)")
                                    .foregroundStyle(done == tasks.count ? style.ok : running ? style.brand : style.muted)
                            }
                        }.font(.system(size: 11, design: .monospaced))
                    }.scrollIndicators(.hidden)
                    Spacer(minLength: 0)
                    let count = workers.count + 1
                    DesktopTabs([(false, lang("成员 (\(count))", "Workers (\(count))")),
                                 (true, lang("看板", "Board"))], selection: $board)
                }
            }.padding(.horizontal, 12).frame(height: 42).desktopRule(style.hairline)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if board, let data = work.board {
                        boardView(data)
                    } else {
                        worker(work.members?.first { $0.session == work.session })
                        ForEach(workers, id: \.session) { member in worker(member) }
                    }
                }
            }
        }
    }

    private func worker(_ member: NativeMember?) -> some View {
        let session = member?.session ?? work.session
        let root = session == work.session
        let state = root ? work.state : member?.state ?? work.state
        let task = work.board?.tasks.first { $0.id == member?.taskId }
        return Button {
            selected = member?.session
            inspector = true
        } label: {
            HStack(spacing: 8) {
                if !root { Text("⎿").foregroundStyle(style.subtle) }
                if task?.status == .done {
                    Image(systemName: "checkmark").foregroundStyle(style.ok)
                } else if task?.blocked == true {
                    Image(systemName: "lock").foregroundStyle(style.muted)
                } else if member?.lastError != nil {
                    Image(systemName: "exclamationmark").foregroundStyle(style.danger)
                } else if state == .running {
                    if root { MagicProgressArc() }
                    else { Circle().stroke(style.brand, lineWidth: 1).frame(width: 12, height: 12) }
                } else {
                    Image(systemName: "circle").foregroundStyle(state == .waiting ? style.warn : style.subtle)
                }
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 6) {
                        Text(member?.name ?? lang("协调者", "coordinator"))
                            .font(.system(size: 12, weight: .semibold, design: .monospaced)).layoutPriority(1)
                        if member?.workspaceMode == .worktree { Text("⑂ worktree").foregroundStyle(style.purple) }
                        if member?.readonly == true { Text(lang("只读", "readonly")).foregroundStyle(style.muted) }
                        if let model = member?.model { Text(model).foregroundStyle(style.brand) }
                    }
                    if let task {
                        let status = task.blocked ? lang("等待 ", "Blocked on ") + task.dependsOn.joined(separator: " & ") : task.title
                        Text("\(task.id) · \(status)").foregroundStyle(style.secondary)
                    } else if let action = member?.lastError ?? member?.action ?? member?.reason ?? (member == nil ? work.action : nil) {
                        Text(action).foregroundStyle(style.secondary)
                    }
                }.font(.system(size: 11))
                Spacer(minLength: 0)
                Group {
                    if let elapsed = member?.elapsedMs {
                        if let since = member?.activeSince {
                            Text(Date(timeIntervalSince1970: (since - elapsed) / 1000), style: .timer)
                        } else {
                            Text(Duration.milliseconds(elapsed).formatted(.time(pattern: .minuteSecond)))
                        }
                    } else if root && state == .running {
                        Text(Date(timeIntervalSince1970: work.since / 1000), style: .timer)
                    }
                }
                .font(.system(size: 12, design: .monospaced)).monospacedDigit()
                .foregroundStyle(style.muted).fixedSize()
            }
            .lineLimit(1).padding(.horizontal, 16).frame(height: 36)
            .desktopSelection((selected ?? work.session) == session, style: style)
        }.buttonStyle(.plain)
    }

    @ViewBuilder
    private func boardView(_ data: NativeBoard) -> some View {
        if let diagram = data.diagram {
            RichBlockView(blocks: [.diagram(.init(diagram: diagram))]).padding(12)
        }
        ForEach(data.tasks, id: \.id) { task in
            Button {
                detail = detail?.id == task.id ? nil : task
                if let member = work.members?.first(where: { $0.taskId == task.id }) {
                    selected = member.session
                    inspector = true
                }
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Image(systemName: task.status == .done ? "checkmark" : task.blocked ? "lock" : "circle")
                            .foregroundStyle(task.status == .done ? style.ok : style.muted)
                        Text("\(task.id) · \(task.title)")
                        Spacer()
                        if let owner = task.owner { Text("@\(owner)").foregroundStyle(style.brand) }
                    }
                    if detail?.id == task.id {
                        if !task.dependsOn.isEmpty {
                            Text(lang("依赖 ", "Depends on ") + task.dependsOn.joined(separator: ", "))
                        }
                        if let note = task.note { Text(note).textSelection(.enabled) }
                    }
                }.padding(10).desktopRule(style.hairline)
            }.buttonStyle(.plain)
        }
        ForEach(data.messages.sorted { $0.seq < $1.seq }, id: \.seq) { message in
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("#\(Int(message.seq))").foregroundStyle(style.muted)
                    Text("@\(message.sender)").foregroundStyle(style.brand)
                    Spacer()
                    Text(Date(timeIntervalSince1970: message.createdAt / 1000), style: .time).foregroundStyle(style.muted)
                }
                Text(message.content).font(.system(size: 13)).textSelection(.enabled)
            }.padding(12).desktopRule(style.hairline)
        }
    }
}

public struct SwarmInspector: View {
    let store: CompanionStore
    let work: NativeWork
    let member: NativeMember?
    let debug: Bool
    let onEvidence: (EntryReference) -> Void
    @State private var tab = 0
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    public init(store: CompanionStore, work: NativeWork, member: NativeMember?, debug: Bool,
                onEvidence: @escaping (EntryReference) -> Void) {
        self.store = store
        self.work = work
        self.member = member
        self.debug = debug
        self.onEvidence = onEvidence
    }

    private var session: DesktopTarget {
        DesktopTarget(member?.session ?? work.session, nodeId: work.origin?.nodeId)
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(member?.name ?? work.title).font(.system(size: 12, weight: .semibold, design: .monospaced))
                    if let action = member?.action ?? member?.reason ?? work.action {
                        Text(action).foregroundStyle(style.muted)
                    }
                }.lineLimit(1)
                Spacer()
                if let model = member?.model { Text(model).lineLimit(1).foregroundStyle(style.brand) }
            }.padding(.horizontal, 12).frame(height: 50).desktopRule(style.hairline)
            HStack {
                ForEach([lang("轨迹", "Trace"), lang("变更", "Diffs"), lang("信息", "Info")].enumerated(), id: \.offset) { i, title in
                    Button {
                        tab = i
                    } label: {
                        Text(title).frame(maxWidth: .infinity).frame(height: 24)
                            .foregroundStyle(i == tab ? style.primary : style.muted)
                            .background(i == tab ? style.selected : .clear, in: RoundedRectangle(cornerRadius: 4))
                    }.buttonStyle(.plain)
                }
            }.padding(.horizontal, 12).frame(height: 38).desktopRule(style.hairline)
            if tab == 2 {
                ScrollView { metadata.padding(12) }
            } else {
                DesktopTranscriptView(store: store, session: session, mode: tab == 0 ? .trace : .diffs,
                                      onEvidence: onEvidence).id(session)
            }
            Spacer(minLength: 0)
        }
        .frame(width: 300).background(style.sidebar).desktopRule(style.hairline, edge: .leading)
    }

    private var metadata: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(session.id).font(.system(size: 12, design: .monospaced))
            if let member {
                if let role = member.role { Text(role) }
                if let state = member.collabState {
                    switch state {
                    case .waiting: Text(lang("等待中", "Waiting"))
                    case .working: Text(lang("工作中", "Working"))
                    case .stopped: Text(lang("已停止", "Stopped"))
                    }
                }
                if let path = member.worktreePath { Text("⑂ \(path)").foregroundStyle(style.purple) }
                if let error = member.lastError { Text(error).foregroundStyle(style.danger) }
            }
            Text(work.workspace.joined(separator: "\n"))
            if let git = work.git { Text([git.branch, git.shortSha].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(style.purple) }
            if debug, let paths = store.projection?.evidencePaths { Text(paths.joined(separator: "\n")) }
        }.frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
    }
}
#endif
