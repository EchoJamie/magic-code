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
    @State private var results: (filter: SessionFilter, rows: [NativeSession])?
    @State private var rename: (target: DesktopTarget, title: String)?
    @State private var goalTarget: DesktopTarget?
    @State private var goalText = ""
    @State private var searching = false
    private enum Field { case search, title }
    @FocusState private var focus: Field?

    private var store: CompanionStore { model.store }
    private var state: WorkbenchState { model.workbench }
    private var catalog: SessionFilter { state.filter }
    private var selection: Set<DesktopTarget> { waitingForResults ? [] : state.selection }
    private var waitingForResults: Bool { catalog.queriesEngine && results?.filter != catalog }
    private var matches: [NativeSession] { results?.filter == catalog ? results?.rows ?? [] : [] }
    private var rows: [NativeSession] {
        let list = catalog.queriesEngine ? matches : store.sessions
        return catalog.active ? list.filter(\.active) : list
    }
    private var target: DesktopTarget? { waitingForResults ? nil : state.session }
    private var selected: NativeSession? {
        guard let target else { return nil }
        return rows.first { key($0) == target } ?? store.sessions.first { key($0) == target }
    }
    private var work: NativeWork? {
        guard let target else { return nil }
        return store.work(target) ?? inspected.flatMap { store.target($0.session, origin: $0.origin) == target ? $0 : nil }
    }
    private var resumeRoots: [String]? {
        let row = selected, work = work
        guard row != nil || work != nil, row?.archived != true, work?.archived != true else { return nil }
        return work?.workspace ?? row?.workspace ?? []
    }
    private func updateTerminal() {
        state.terminal = target.flatMap { key in resumeRoots.map { (key, $0) } }
    }
    private var hasSwarm: Bool { work?.members?.isEmpty == false || work?.board != nil }
    private var inspecting: Bool { state.inspector && swarm && hasSwarm }
    private var activeMember: NativeMember? { work?.members?.first { $0.session == member } }
    private var memoryKey: DesktopTarget? {
        guard let target else { return nil }
        return DesktopTarget((inspecting ? activeMember?.session : nil) ?? state.source?.session ?? target.id, nodeId: target.nodeId)
    }

    private func key(_ row: NativeSession) -> DesktopTarget { store.target(row.id, origin: row.origin) }

    var body: some View {
        let projects = SessionProject.groups(rows, lang: lang)
        let visible = state.visibleSessions(in: projects).map(key)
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
                sessionList(projects, visible: visible).frame(width: 236).desktopRule(style.hairline, edge: .trailing)
                if let target {
                    sessionBody(target)
                } else {
                    Text(selection.count > 1 ? lang("已选择 \(selection.count) 个会话", "\(selection.count) sessions selected")
                        : lang("暂无会话", "No sessions")).foregroundStyle(style.muted).frame(maxWidth: .infinity)
                }
            }
        }
        .onChange(of: waitingForResults ? nil : rows.map(key), initial: true) { _, keys in
            if let keys { state.retainVisibleSelection(in: keys) }
        }
        .onChange(of: selection.count > 1 ? visible : nil, initial: true) { _, keys in
            if let keys { state.retainVisibleSelection(in: keys) }
        }
        .onChange(of: selection.isEmpty ? visible.first : nil, initial: true) { _, first in
            if let first { state.select(first) }
        }
        .onChange(of: target, initial: true) { _, value in
            if rename?.target != value { rename = nil }
            member = work?.members?.first { $0.session != value?.id && $0.state == .running }?.session
            swarm = state.inspector && hasSwarm && state.source == nil
            inspected = nil
            updateTerminal()
        }
        .onChange(of: resumeRoots) { updateTerminal() }
        .onChange(of: hasSwarm, initial: true) { _, value in state.hasSwarm = value }
        .onChange(of: state.source) { _, source in if source != nil { swarm = false } }
        .onChange(of: swarm) { _, value in if !value { state.inspector = false } }
        .onChange(of: state.inspector && hasSwarm) { _, value in if value { swarm = true } }
        .projectionTask(store, query: catalog) { await refresh() }
        .task(id: target.flatMap { store.connected && store.work($0) == nil ? [$0, selected.map(key)] : nil }) {
            await inspect()
        }
        .task(id: store.connected ? memoryKey : nil) { await readNotes() }
        .sheet(isPresented: $showingNotes) {
            if let target = memoryKey, let notes { MemoryReader(store: store, target: target, root: notes) }
        }
        .alert(lang("设置目标", "Set Goal"), isPresented: Binding(
            get: { goalTarget != nil }, set: { if !$0 { goalTarget = nil } }
        ), presenting: goalTarget) { key in
            TextField(lang("目标", "Goal"), text: $goalText)
            Button(lang("取消", "Cancel"), role: .cancel) {}
            Button(lang("设置", "Set")) { goal(.set, for: key, text: goalText) }
                .disabled(!store.connected || goalText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    private func sessionBody(_ key: DesktopTarget) -> some View {
        @Bindable var state = state
        return GeometryReader { bounds in
            let narrow = bounds.size.width < 630
            let showInspector = inspecting && (!narrow || rename?.target != key)
            HStack(spacing: 0) {
                if !showInspector || !narrow {
                    VStack(spacing: 0) {
                        sessionHeader(key)
                        if let work {
                            GoalAndPlanBars(update: { goal($0, for: key) }, work: work, connected: store.connected)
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
                        if resumeRoots != nil {
                            WorkbenchComposer(model: model, target: key, report: false,
                                              running: work?.acceptsFollowUp ?? (selected?.state == .running))
                                .padding(.horizontal, 14).frame(height: 52)
                                .background(style.sidebar).desktopRule(style.hairline, edge: .top)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .id(key)
                }
                if showInspector, let work {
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
        let title = row?.displayTitle(lang, work: work) ?? work?.title ?? lang("未命名会话", "Untitled Session")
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
                    TextField(lang("会话标题", "Session title"), text: Binding(
                        get: { rename?.title ?? "" },
                        set: { if rename?.target == target { rename?.title = $0 } }
                    ))
                        .focused($focus, equals: .title)
                        .onAppear { focus = .title }
                        .onSubmit {
                            if let rename, rename.target == target { manage([target], action: .rename, title: rename.title) }
                        }
                        .onExitCommand { rename = nil }
                        .disabled(!store.connected)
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

    private func sessionList(_ projects: [SessionProject], visible: [DesktopTarget]) -> some View {
        @Bindable var state = state
        return VStack(spacing: 0) {
            HStack {
                Menu {
                    Button(lang("活跃与最近", "Active & Recent")) { state.filter = SessionFilter() }
                    Button(lang("进行中", "Running")) { state.filter = SessionFilter(active: true) }
                    Button(lang("已归档", "Archived")) { state.filter = SessionFilter(archived: true) }
                    Divider()
                    Picker(lang("工作区", "Workspace"), selection: $state.filter.roots) {
                        Text(lang("全部", "All")).tag([String]())
                        ForEach(Set((store.sessions + matches).compactMap(\.workspace)).sorted { $0.lexicographicallyPrecedes($1) }, id: \.self) { roots in
                            Text(roots.joined(separator: " · ")).tag(roots)
                        }
                    }
                    Picker(lang("节点", "Node"), selection: $state.filter.node) {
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
                        .disabled(!store.connected)
                } label: {
                    Text(catalog.archived ? lang("已归档", "Archived") : catalog.active ? lang("进行中", "Running") : lang("活跃与最近", "Active & Recent"))
                }
                .menuStyle(.borderlessButton)
                Spacer(minLength: 0)
                Button {
                    searching = true
                    focus = .search
                } label: { Image(systemName: "magnifyingglass") }.buttonStyle(.plain).keyboardShortcut("f")
                    .help(lang("搜索会话 · ⌘F", "Search sessions · ⌘F"))
                Button(lang("新建", "New"), systemImage: "plus", action: state.createSession)
                    .buttonStyle(DesktopButtonStyle(height: 24)).help(lang("新建会话 · ⌘N", "New Session · ⌘N"))
            }.padding(.horizontal, 12).frame(height: 40).desktopRule(style.hairline)
            if searching || !catalog.search.isEmpty {
                TextField(lang("搜索会话…", "Search sessions…"), text: $state.filter.search)
                    .focused($focus, equals: .search).textFieldStyle(.plain).padding(10)
                    .onExitCommand { searching = false; state.filter.search = "" }
            }
            ScrollViewReader { proxy in
                ScrollView {
                    SessionProjectList(projects: projects, collapsed: $state.collapsedProjects,
                                       searching: !catalog.search.isEmpty) { project in
                        ForEach(project.sessions.map { (key: key($0), row: $0) }, id: \.key) { item in
                            listRow(item.row, in: project)
                        }
                    }
                }
                .onChange(of: selected.map(key), initial: true) { _, _ in
                    if let selected, catalog.search.isEmpty { state.collapsedProjects.remove(selected.projectKey) }
                }
                .onChange(of: visible.first { $0 == target }, initial: true) { _, value in
                    if let value { proxy.scrollTo(value) }
                }
            }
            if selection.count > 1 {
                Button(catalog.archived ? lang("恢复所选", "Restore Selection") : lang("归档所选", "Archive Selection")) {
                    manage(Array(selection), action: catalog.archived ? .restore : .archive)
                }.disabled(!store.connected).padding(10)
            }
        }
    }

    private func listRow(_ row: NativeSession, in project: SessionProject) -> some View {
        let id = key(row)
        let branch = project.branch == nil ? row.branchLabel : nil
        return Button {
            let extend = NSEvent.modifierFlags.contains(.command)
            state.select(id, extending: extend)
            if !catalog.search.isEmpty { state.collapsedProjects.remove(project.id) }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Circle().fill(row.state == .waiting ? style.warn : row.active ? style.brand : .clear)
                        .frame(width: 6, height: 6)
                    Text(row.displayTitle(lang, work: store.work(id))).fontWeight(.medium)
                    Spacer(minLength: 0)
                    Text(Date(timeIntervalSince1970: row.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                        .font(.system(size: 11)).foregroundStyle(style.muted).fixedSize()
                }
                if branch != nil || row.model != nil {
                    HStack(spacing: 5) {
                        if let branch { Text(branch).foregroundStyle(style.purple).truncationMode(.middle) }
                        if let model = row.model { Text(model) }
                    }.font(.system(size: 11)).foregroundStyle(style.muted).padding(.leading, 12)
                }
            }.lineLimit(1).padding(.leading, 22).padding(.trailing, 12).padding(.vertical, 6).frame(minHeight: 30)
                .desktopSelection(selection.contains(id), style: style)
        }.buttonStyle(.plain).contextMenu { rowActions(row) }
    }

    @ViewBuilder
    private func rowActions(_ row: NativeSession) -> some View {
        let id = key(row)
        if !row.archived {
            Group {
                if let work = store.work(id), work.affected, let gen = work.gen {
                    Button(lang("停止整组工作…", "Stop Entire Group…"), role: .destructive) { stop(work, gen: gen) }
                }
                let current = id == target ? work : store.work(id)
                if let goal = current?.goal, goal.status != .done {
                    Button(lang("停止目标", "Stop Goal")) { self.goal(.stop, for: id) }
                } else {
                    Button(lang("设置目标…", "Set Goal…")) { goalText = ""; goalTarget = id }
                }
                Button(lang("重命名…", "Rename…")) {
                    state.select(id)
                    if rename?.target != id { rename = (id, row.title ?? current?.title ?? "") }
                    else { focus = .title }
                }
            }.disabled(!store.connected)
            Button(lang("复制接回命令", "Copy Resume Command")) {
                NSPasteboard.general.clearContents()
                let copied = NSPasteboard.general.setString(TerminalCommand.copyCommand(session: row.id, nodeId: id.nodeId), forType: .string)
                store.notice.show(copied ? lang("已复制接回命令", "Resume command copied") : lang("复制失败", "Copy failed"), isError: !copied)
            }
        }
        Button(row.archived ? lang("恢复", "Restore") : lang("归档", "Archive")) {
            manage([id], action: row.archived ? .restore : .archive)
        }.disabled(!store.connected || !row.archived && !row.canArchive)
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
                if action == .rename {
                    if let edit = rename, done.contains(edit.target), edit.title == title { rename = nil }
                } else if !selection.isDisjoint(with: done) {
                    await refresh()
                    state.selection.subtract(done)
                }
            } catch { store.error = error.localizedDescription }
        }
    }

    private func refresh() async {
        let catalog = catalog
        guard catalog.queriesEngine else { await store.refreshSessions(); return }
        guard store.connected else { return }
        do {
            let request = CompanionRequestNativeSessions(request: UUID().uuidString, nodeId: catalog.node, archived: catalog.archived,
                workspace: catalog.roots.isEmpty ? nil : catalog.roots, search: catalog.search.isEmpty ? nil : catalog.search)
            guard case .nativeSessionsResult(let response) = try await store.call(.nativeSessions(request)) else { throw URLError(.badServerResponse) }
            guard self.catalog == catalog else { return }
            if let error = response.error { store.error = error }
            if let sessions = response.sessions { results = (catalog, sessions) }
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
            if case .nativeMemoryResult(let result) = reply {
                if let error = result.error { store.error = error }
                if let note = result.notes, note.page?.text.isEmpty == false || note.files.contains(where: { $0 != note.path }) {
                    notes = note
                }
            }
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }
}

struct SessionFilter: Equatable {
    var active = false
    var archived = false
    var search = ""
    var roots: [String] = []
    var node: String?
    var queriesEngine: Bool { node != nil || archived || !search.isEmpty || !roots.isEmpty }
}
