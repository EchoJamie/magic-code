import MagicKit
import SwiftUI

struct WorkbenchSessions: View {
    let model: AppModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var notes: NoteState?
    @State private var showingNotes = false
    @State private var member: String?
    @State private var swarm = false
    @State private var inspected: NativeWork?
    @State private var catalog = SessionFilter()
    @State private var results: [NativeSession] = []
    @State private var rename: (target: DesktopTarget, title: String)?
    @State private var goalTarget: DesktopTarget?
    @State private var goalText = ""
    @State private var searching = false
    @State private var selection: Set<DesktopTarget> = []
    @FocusState private var searchFocused: Bool

    private var store: CompanionStore { model.store }
    private var state: WorkbenchState { model.workbench }
    private var rows: [NativeSession] {
        let list = catalog.queriesEngine ? results : store.sessions
        return list.filter { row in
            if catalog.active && ![.waiting, .running, .stopping].contains(row.state) { return false }
            return true
        }
    }
    private var target: DesktopTarget? { state.session ?? rows.first.map(key) }
    private var selected: NativeSession? {
        rows.first { key($0) == target } ?? store.sessions.first { key($0) == target }
    }
    private var work: NativeWork? {
        guard let target else { return nil }
        return store.work(target) ?? inspected.flatMap { store.target($0.session, nodeId: $0.origin?.nodeId) == target ? $0 : nil }
    }
    private var hasSwarm: Bool { work?.members?.isEmpty == false || work?.board != nil }
    private var inspecting: Bool { state.inspector && swarm && hasSwarm }
    private var activeMember: NativeMember? { work?.members?.first { $0.session == member } }
    private var memoryKey: DesktopTarget? {
        guard let target else { return nil }
        return DesktopTarget((inspecting ? activeMember?.session : nil) ?? state.source?.session ?? target.id, nodeId: target.nodeId)
    }

    private func key(_ row: NativeSession) -> DesktopTarget { store.target(row.id, nodeId: row.origin?.nodeId) }

    var body: some View {
        VStack(spacing: 0) {
            let running = rows.count { $0.state == .running }
            let n = rows.count
            WorkbenchHeader(model: model, title: lang("会话", "Sessions"),
                            subtitle: lang("\(running) 进行中 · 显示 \(n) 项", "\(running) running · \(n) shown")) {
                if notes != nil {
                    Button("MEMORY.md") { showingNotes = true }.buttonStyle(DesktopButtonStyle())
                }
                TerminalButton(model: model)
                if hasSwarm {
                    Button { state.toggleInspector() } label: { Image(systemName: "sidebar.right") }
                        .buttonStyle(DesktopButtonStyle(selected: inspecting))
                        .help(lang("检查器 · ⌥⌘I", "Inspector · ⌥⌘I"))
                }
            }
            HStack(spacing: 0) {
                sessionList.frame(width: 236).desktopRule(style.hairline, edge: .trailing)
                if let target {
                    sessionBody(target)
                } else {
                    Text(lang("暂无会话", "No sessions")).foregroundStyle(style.muted).frame(maxWidth: .infinity)
                }
            }
        }
        .onChange(of: target, initial: true) { _, value in
            if state.session == nil { state.session = value }
            member = work?.members?.first { $0.session != value?.id && $0.state == .running }?.session
            swarm = state.inspector && hasSwarm && state.source == nil
            inspected = nil
            state.terminal = selected?.archived == true ? nil : value.map { ($0, selected?.workspace ?? work?.workspace ?? []) }
        }
        .onChange(of: state.source) { _, source in if source != nil { swarm = false } }
        .onChange(of: swarm) { _, value in if !value { state.inspector = false } }
        .onChange(of: state.inspector) { _, value in if value && hasSwarm { swarm = true } }
        .onChange(of: catalog) { _, _ in results = []; state.session = nil; state.source = nil; selection = [] }
        .projectionTask(store, query: catalog) { await refresh() }
        .task(id: target.flatMap { store.connected && store.work($0) == nil ? [$0, selected.map(key)] : nil }) {
            await inspect()
        }
        .task(id: memoryKey) { await readNotes() }
        .sheet(isPresented: $showingNotes) {
            if let target = memoryKey, let notes { MemoryReader(store: store, target: target, root: notes) }
        }
        .alert(lang("设置目标", "Set Goal"), isPresented: Binding(
            get: { goalTarget != nil }, set: { if !$0 { goalTarget = nil } }
        ), presenting: goalTarget) { key in
            TextField(lang("目标", "Goal"), text: $goalText)
            Button(lang("取消", "Cancel"), role: .cancel) {}
            Button(lang("设置", "Set")) { goal(.set, for: key, text: goalText) }
                .disabled(goalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func sessionBody(_ key: DesktopTarget) -> some View {
        @Bindable var state = state
        return GeometryReader { bounds in
            let narrow = bounds.size.width < 630
            HStack(spacing: 0) {
                if !inspecting || !narrow {
                    VStack(spacing: 0) {
                        sessionHeader(key)
                        if let work {
                            GoalAndPlanBars(update: { goal($0, for: key) }, work: work)
                        }
                        if let work, swarm && hasSwarm {
                            SwarmExecutionTreeView(work: work, selected: $member, inspector: $state.inspector)
                        } else {
                            let source = state.source
                            let history = DesktopTarget(source?.session ?? key.id, nodeId: key.nodeId)
                            let notice = source == nil || source?.session == work?.currentNotice?.source?.session ? work?.currentNotice : nil
                            if let notice, let work, notice.showsInlineDetail(alongside: work.pendingQuestion) {
                                Text(notice.detail ?? work.statusText).textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(12).background(style.elevated)
                            }
                            DesktopTranscriptView(store: store, session: history, noticeEntry: source?.entry, notice: notice)
                                .id(source)
                        }
                        Spacer(minLength: 0)
                        if let work, work.pendingQuestion != nil {
                            ApprovalView(work: work, store: store).id(work.pendingQuestion).padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading).background(style.elevated)
                        }
                        if selected?.archived != true && work?.archived != true {
                            WorkbenchComposer(model: model, target: key, report: false,
                                              running: (work?.state ?? selected?.state) == .running)
                                .padding(.horizontal, 14).frame(height: 52)
                                .background(style.sidebar).desktopRule(style.hairline, edge: .top)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .id(key)
                }
                if inspecting, let work {
                    SwarmInspector(store: store, work: work, member: activeMember, debug: model.debugMode)
                        .frame(maxWidth: narrow ? .infinity : 300)
                }
            }
        }
    }

    private func sessionHeader(_ target: DesktopTarget) -> some View {
        let row = selected
        let work = work
        let location = work?.origin ?? row?.origin
        let title = row?.title ?? work?.title ?? lang("未命名会话", "Untitled Session")
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(store.workspaceLabel(work?.workspace.first ?? row?.workspace?.first, nodeId: location?.nodeId, name: location?.nodeName))
                    .foregroundStyle(style.secondary)
                if let git = work?.git ?? row?.git, let name = git.branch ?? git.shortSha {
                    Text((git.isWorktree ? "⑂ " : "⎇ ") + name).foregroundStyle(style.purple)
                }
                if let model = row?.model { Text(model).foregroundStyle(style.muted) }
                Spacer(minLength: 0)
                if hasSwarm {
                    let progress = work?.board.map { " · " + $0.progress } ?? ""
                    DesktopTabs([(false, lang("对话", "Transcript")), (true, lang("协作", "Swarm") + progress)], selection: $swarm)
                }
            }.lineLimit(1)
            HStack {
                if rename?.target == target {
                    TextField(lang("会话标题", "Session title"), text: Binding(get: { rename?.title ?? "" }, set: { rename?.title = $0 }))
                        .onSubmit { manage([target], action: .rename, title: rename?.title) }
                        .onExitCommand { rename = nil }
                } else {
                    Text(title).font(.system(size: 15, weight: .semibold)).lineLimit(1).help(title)
                }
                Spacer()
                if let work, work.state == .running {
                    Text(Date(timeIntervalSince1970: work.since / 1000), style: .timer)
                        .foregroundStyle(style.muted).fixedSize()
                }
                if let row {
                    Menu { rowActions(row) } label: { Image(systemName: "ellipsis") }
                        .menuStyle(.borderlessButton).fixedSize()
                }
            }
        }
        .padding(.horizontal, 16).frame(height: 72).desktopRule(style.hairline)
    }

    private var sessionList: some View {
        VStack(spacing: 0) {
            HStack {
                Menu {
                    Button(lang("活跃与最近", "Active & Recent")) { catalog = SessionFilter() }
                    Button(lang("进行中", "Running")) { catalog = SessionFilter(active: true) }
                    Button(lang("已归档", "Archived")) { catalog = SessionFilter(archived: true) }
                    Divider()
                    Picker(lang("工作区", "Workspace"), selection: $catalog.roots) {
                        Text(lang("全部", "All")).tag([String]())
                        ForEach(Set((store.sessions + results).compactMap(\.workspace)).sorted { $0.lexicographicallyPrecedes($1) }, id: \.self) { roots in
                            Text(roots.joined(separator: " · ")).tag(roots)
                        }
                    }
                    Picker(lang("节点", "Node"), selection: $catalog.node) {
                        Text(lang("全部", "All")).tag(String?.none)
                        if let node = store.identity?.nodeId {
                            Text(store.isRemote ? lang("当前入口", "Connected engine") : lang("本机", "Local")).tag(Optional(node))
                        }
                        ForEach(store.projection?.cluster?.peers ?? [], id: \.nodeId) { peer in
                            Text(peer.name).tag(peer.nodeId)
                        }
                    }
                    Divider()
                    Button(lang("刷新", "Refresh")) { Task { await refresh() } }
                } label: {
                    Text(catalog.archived ? lang("已归档", "Archived") : catalog.active ? lang("进行中", "Running") : lang("活跃与最近", "Active & Recent"))
                }
                .menuStyle(.borderlessButton)
                Spacer(minLength: 0)
                Button {
                    searching.toggle()
                    if searching { searchFocused = true } else { catalog.search = "" }
                } label: { Image(systemName: "magnifyingglass") }.buttonStyle(.plain).keyboardShortcut("f")
                Button(lang("新建", "New"), systemImage: "plus", action: state.createSession)
                    .buttonStyle(DesktopButtonStyle(height: 24)).help(lang("新建委托 · ⌘N", "New Delegation · ⌘N"))
            }.padding(.horizontal, 12).frame(height: 40).desktopRule(style.hairline)
            if searching {
                TextField(lang("搜索会话…", "Search sessions…"), text: $catalog.search)
                    .focused($searchFocused).textFieldStyle(.plain).padding(10)
                    .onExitCommand { searching = false; catalog.search = "" }
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(rows, id: \.self) { row in
                            listRow(row).id(key(row))
                        }
                    }
                }.onChange(of: target, initial: true) { _, value in if let value { proxy.scrollTo(value) } }
            }
            if selection.count > 1 {
                Button(catalog.archived ? lang("恢复所选", "Restore Selection") : lang("归档所选", "Archive Selection")) {
                    manage(Array(selection), action: catalog.archived ? .restore : .archive)
                }.padding(10)
            }
        }
    }

    private func listRow(_ row: NativeSession) -> some View {
        let id = key(row)
        let work = store.work(id)
        let active = row.state == .running
        let tint = row.state == .waiting ? style.warn : active ? style.brand : style.subtle
        return Button {
            if NSEvent.modifierFlags.contains(.command) {
                if selection.isEmpty, let target { selection.insert(target) }
                if selection.contains(id) { selection.remove(id) } else { selection.insert(id) }
            } else {
                selection = []
                rename = nil
                state.showSession(id)
            }
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    Circle().fill(active || row.state == .waiting ? tint : .clear)
                        .overlay(Circle().strokeBorder(tint)).frame(width: 6, height: 6)
                    Text(row.title ?? work?.title ?? lang("未命名会话", "Untitled Session")).fontWeight(.medium)
                    Spacer(minLength: 0)
                    Text(Date(timeIntervalSince1970: row.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                        .foregroundStyle(style.muted).fixedSize()
                }
                HStack(spacing: 5) {
                    if let git = work?.git ?? row.git, let name = git.branch ?? git.shortSha {
                        Text((git.isWorktree ? "⑂ " : "⎇ ") + name).foregroundStyle(style.purple)
                    }
                    Text(store.workspaceLabel(row.workspace?.first, nodeId: row.origin?.nodeId, name: row.origin?.nodeName))
                    if let model = row.model { Text(model) }
                }.foregroundStyle(style.muted).padding(.leading, 12)
            }.lineLimit(1).padding(.horizontal, 12).frame(height: 56)
                .desktopSelection(selection.isEmpty ? target == id : selection.contains(id), style: style)
        }.buttonStyle(.plain).contextMenu { rowActions(row) }
    }

    @ViewBuilder
    private func rowActions(_ row: NativeSession) -> some View {
        let id = key(row)
        if !row.archived {
            if let work = store.work(id), work.affected, let gen = work.gen {
                Button(lang("停止整组工作…", "Stop Entire Group…"), role: .destructive) { stop(work, gen: gen) }
            }
            if let goal = (id == target ? work : store.work(id))?.goal, goal.status != .done {
                Button(lang("停止目标", "Stop Goal")) { self.goal(.stop, for: id) }
            } else {
                Button(lang("设置目标…", "Set Goal…")) { goalText = ""; goalTarget = id }
            }
            Button(lang("重命名…", "Rename…")) {
                state.showSession(id)
                rename = (id, row.title ?? "")
            }
            Button(lang("复制接回命令", "Copy Resume Command")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(TerminalCommand.copyCommand(session: row.id, nodeId: id.nodeId), forType: .string)
            }
        }
        Button(row.archived ? lang("恢复", "Restore") : lang("归档", "Archive")) {
            manage([id], action: row.archived ? .restore : .archive)
        }.disabled(!row.archived && !row.canArchive)
    }

    private func goal(_ action: CompanionRequestNativeGoalToggleAction, for key: DesktopTarget, text: String? = nil) {
        guard let identity = store.identity else { return }
        Task {
            do {
                let response = try await store.call(.nativeGoalToggle(.init(request: UUID().uuidString,
                    serviceInstance: identity.serviceInstance, session: key.id, nodeId: key.nodeId, action: action, text: text)))
                if case .nativeActionResult(let result) = response, !result.ok { store.error = result.error ?? result.note }
                else if key == target { await inspect() }
            } catch { store.error = error.localizedDescription }
        }
    }

    private func stop(_ work: NativeWork, gen: Double) {
        guard let identity = store.identity else { return }
        let alert = NSAlert()
        alert.messageText = lang("停止整组工作？", "Stop the entire group?")
        alert.informativeText = work.title
        alert.addButton(withTitle: lang("取消", "Cancel"))
        alert.addButton(withTitle: lang("停止", "Stop"))
        guard alert.runModal() == .alertSecondButtonReturn else { return }
        Task {
            do {
                let response = try await store.call(.nativeStop(.init(request: UUID().uuidString,
                    serviceInstance: identity.serviceInstance, targetServiceInstance: work.origin?.serviceInstance,
                    session: work.session, nodeId: work.origin?.nodeId, gen: gen)))
                if case .nativeStopped(let result) = response, result.phase == .unconfirmed {
                    store.error = result.note ?? lang("停止尚未确认", "Stop not confirmed")
                }
            } catch { store.error = error.localizedDescription }
        }
    }

    private func manage(_ keys: [DesktopTarget], action: SessionManagementAction, title: String? = nil) {
        guard let identity = store.identity else { return }
        let items = keys.map { SessionManagement(session: $0.id, action: action, title: title, nodeId: $0.nodeId) }
        Task {
            do {
                let request = CompanionRequestNativeSessionManage(request: UUID().uuidString, serviceInstance: identity.serviceInstance, items: items)
                guard case .nativeSessionManaged(let result) = try await store.call(.nativeSessionManage(request)) else { throw URLError(.badServerResponse) }
                if let error = result.results.compactMap(\.error).first { store.error = error }
                let done = result.results.filter(\.ok).map { store.target($0.session, nodeId: $0.nodeId) }
                selection.subtract(done)
                if action == .rename { if let id = rename?.target, done.contains(id) { rename = nil } }
                else if let target, done.contains(target) { state.clearSession() }
            } catch { store.error = error.localizedDescription }
        }
    }

    private func refresh() async {
        guard catalog.queriesEngine else { await store.refreshSessions(); return }
        guard store.connected else { return }
        do {
            let request = CompanionRequestNativeSessions(request: UUID().uuidString, nodeId: catalog.node, archived: catalog.archived,
                workspace: catalog.roots.isEmpty ? nil : catalog.roots, search: catalog.search.isEmpty ? nil : catalog.search)
            guard case .nativeSessionsResult(let response) = try await store.call(.nativeSessions(request)) else { throw URLError(.badServerResponse) }
            if let error = response.error { store.error = error }
            results = response.sessions ?? []
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }

    private func inspect() async {
        guard let target, store.work(target) == nil, store.connected else { return }
        do {
            inspected = try await store.inspect(target)
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }

    private func readNotes() async {
        notes = nil
        guard let target = memoryKey, store.connected else { return }
        do {
            let reply = try await store.call(.nativeMemory(.init(request: UUID().uuidString, session: target.id, nodeId: target.nodeId)))
            if case .nativeMemoryResult(let result) = reply, let note = result.notes,
               note.page?.text.isEmpty == false || note.files.contains(where: { $0 != note.path }) { notes = note }
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }
}

private struct SessionFilter: Equatable {
    var active = false
    var archived = false
    var search = ""
    var roots: [String] = []
    var node: String?
    var queriesEngine: Bool { node != nil || archived || !search.isEmpty || !roots.isEmpty }
}
