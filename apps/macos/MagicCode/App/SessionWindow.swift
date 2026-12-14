import SwiftUI
import AppKit

@MainActor final class SessionBrowserModel: ObservableObject {
    enum WorkbenchTab: String, CaseIterable, Identifiable {
        case conversation, workGraph, plan, memory
        var id: String { rawValue }
        var title: String {
            switch self {
            case .conversation: return "对话动态"
            case .workGraph: return "工作图与成员"
            case .plan: return "计划笔记"
            case .memory: return "记忆与知识"
            }
        }
    }

    enum CatalogFilter: String, CaseIterable, Identifiable {
        case active, all, archived
        var id: String { rawValue }
        var title: String {
            switch self {
            case .active: return "进行中"
            case .all: return "全部"
            case .archived: return "已归档"
            }
        }
    }

    @Published var archived = false
    @Published var catalogFilter: CatalogFilter = .all
    @Published var nodeFilter: String = ""
    @Published var selectedTab: WorkbenchTab = .conversation
    @Published var inspectorVisible = false
    @Published var search = ""
    @Published var workspace: [String] = []
    @Published private(set) var workspaces: [[String]] = []
    @Published var selection = Set<WorkKey>()
    @Published private(set) var compactDetail = false
    @Published private(set) var rows: [NativeSession] = []
    @Published private(set) var events: [HistoryEvent] = []
    @Published private(set) var entries: [HistoryEntry] = []
    @Published private(set) var loading = false
    @Published private(set) var reading = false
    @Published private(set) var busy = false
    @Published private(set) var online = false
    @Published private(set) var error: String?
    @Published private(set) var operationMessage: String?
    @Published private(set) var historyError: String?
    @Published private(set) var route: NoticeRoute?
    @Published private(set) var detailWork: NativeWork?
    @Published private(set) var done = false
    /// 历史自动续读的次数——防止一条超限/坏帧引发无限重拉（2026-11-21）。
    private var historyRetries = 0
    @Published var memoryFocus: String?
    @Published var memoryExpanded = false
    @Published private(set) var memory: NoteState?
    @Published private(set) var knowledge: [MemoryKnowledge] = []
    @Published private(set) var memoryReading = false
    @Published private(set) var memoryError: String?
    @Published private(set) var materialPages: [MaterialPage] = []
    @Published private(set) var knowledgeNext: Int?
    private var memoryRequest: String?
    private var noteQuery = NoteReadQuery()
    private var noteHistory: [(notes: NoteState?, query: NoteReadQuery, focus: String?)] = []
    @Published private(set) var canBackNote = false
    @Published var knowledgeExpanded = false
    @Published private(set) var knowledgeReading = false
    @Published private(set) var knowledgeError: String?
    private var knowledgeRequest: String?
    private var materialTarget: (source: MemorySource, path: String?, inputRef: String?, knowledge: String?)?
    @Published var historyExpanded = false
    @Published private(set) var memberSession: String?
    @Published var selectedWorkNodeId: String?
    @Published private(set) var governanceBusy = false
    @Published var rename: String?
    var send: ((NativeRequest) -> Void)?
    var copy: ((NativeSession) -> Void)?
    var openInTerminal: ((NativeSession) -> Void)?
    private var identity: ServiceIdentity?
    private var catalogRequest: String?
    private var historyRequest: String?
    private var refreshingCurrent = false
    private var inspectRequest: String?
    private var manageRequest: String?
    private var governanceRequest: String?
    private var next: Int?
    private var opened = false
    @Published private(set) var active = false
    private var visibleNotice: String?
    private var readNotice: String?
    private(set) var openedNodeId: String?
    private var worksByKey: [WorkKey: NativeWork] = [:]
    private var selectedByView: [Bool: Set<WorkKey>] = [:]
    private var selectionAfterRefresh: Set<WorkKey>?
    private var workspaceNodes: [[String]: [String]] = [:]
    private var onlinePeerIds: Set<String>?
    private var remoteNodeNames: [String: String] = [:]

    private func normalizedNodeId(_ nodeId: String?) -> String? {
        guard let nodeId, nodeId != identity?.nodeId else { return nil }
        return nodeId
    }

    private func normalizedKey(_ key: WorkKey) -> WorkKey {
        WorkKey(nodeId: normalizedNodeId(key.nodeId), session: key.session)
    }

    private func normalizedKeys(_ keys: Set<WorkKey>) -> Set<WorkKey> {
        Set(keys.map(normalizedKey))
    }

    private func normalizeLocalRoutingState() {
        guard identity?.nodeId != nil else { return }
        openedNodeId = normalizedNodeId(openedNodeId)
        let normalizedSelection = normalizedKeys(selection)
        if normalizedSelection != selection {
            selection = normalizedSelection
        }
        for (view, keys) in selectedByView {
            let normalized = normalizedKeys(keys)
            if normalized != keys {
                selectedByView[view] = normalized
            }
        }
        if let pending = selectionAfterRefresh {
            let normalized = normalizedKeys(pending)
            if normalized != pending {
                selectionAfterRefresh = normalized
            }
        }
    }

    func routeKey(for route: NoticeRoute) -> WorkKey {
        WorkKey(nodeId: normalizedNodeId(route.nodeId), session: route.session)
    }

    private var routeMatchesBase: Bool {
        guard let route else { return true }
        guard let identity else { return false }
        return URL(fileURLWithPath: route.base).resolvingSymlinksInPath().path == URL(fileURLWithPath: identity.base).resolvingSymlinksInPath().path
    }

    var activeNodeId: String? {
        if let route {
            return normalizedNodeId(route.nodeId)
        }
        if let selected {
            return selected.remoteNodeId
        }
        if let detailWork {
            return detailWork.remoteNodeId
        }
        if let openedNodeId {
            return normalizedNodeId(openedNodeId)
        }
        return selection.count == 1 ? selection.first?.nodeId : nil
    }

    var availableRemoteNodes: [(id: String, name: String)] {
        var seen = Set<String>()
        var result: [(id: String, name: String)] = []
        for row in rows {
            if let nodeId = row.remoteNodeId, let name = row.remoteNodeName,
               onlinePeerIds?.contains(nodeId) ?? true,
               seen.insert(nodeId).inserted {
                result.append((id: nodeId, name: name))
            }
        }
        for work in worksByKey.values {
            if let nodeId = work.remoteNodeId, let name = work.remoteNodeName,
               onlinePeerIds?.contains(nodeId) ?? true,
               seen.insert(nodeId).inserted {
                result.append((id: nodeId, name: name))
            }
        }
        return result
    }

    var hasRemoteSessions: Bool {
        !availableRemoteNodes.isEmpty
    }

    var showsNodePicker: Bool {
        hasRemoteSessions || !nodeFilter.isEmpty
    }

    func nodeFilterLabel(for nodeId: String) -> String {
        if let found = availableRemoteNodes.first(where: { $0.id == nodeId }) {
            return found.name
        }
        if let known = remoteNodeNames[nodeId], !known.isEmpty {
            return known
        }
        return "筛选节点（\(String(nodeId.prefix(8)))）"
    }

    var emptyStateText: String {
        if !search.isEmpty || !workspace.isEmpty || !nodeFilter.isEmpty {
            return "没有匹配的会话"
        }
        switch catalogFilter {
        case .active: return "当前没有进行中的会话"
        case .archived: return "这里还没有已归档的会话"
        case .all: return "这里还没有会话"
        }
    }

    func workspaceLabel(for roots: [String]) -> String {
        let base = roots.map { URL(fileURLWithPath: $0).lastPathComponent }.joined(separator: " · ")
        let colliding = workspaces.filter { other in
            other != roots && other.map { URL(fileURLWithPath: $0).lastPathComponent }.joined(separator: " · ") == base
        }
        guard !colliding.isEmpty else { return base }
        if let nodes = workspaceNodes[roots], !nodes.isEmpty {
            let nodeTag = nodes.joined(separator: "/")
            let sameNodeCollision = colliding.contains { other in
                (workspaceNodes[other] ?? []).joined(separator: "/") == nodeTag
            }
            if !sameNodeCollision {
                return "\(base) [\(nodeTag)]"
            }
            if let first = roots.first {
                let allFirsts = ([roots] + colliding).compactMap(\.first)
                return "\(WorkList.shortPath(first, among: allFirsts)) [\(nodeTag)]"
            }
        }
        if let first = roots.first {
            let allFirsts = ([roots] + colliding).compactMap(\.first)
            return WorkList.shortPath(first, among: allFirsts)
        }
        return base
    }

    private func reconcileNodeFilter(catalogFiltered: Bool) {
        guard !nodeFilter.isEmpty else { return }
        if nodeFilter == "local" {
            if let onlinePeerIds {
                if onlinePeerIds.isEmpty && !hasRemoteSessions {
                    nodeFilter = ""
                }
                return
            }
            if !(loading && rows.isEmpty) && !catalogFiltered && !hasRemoteSessions {
                nodeFilter = ""
            }
            return
        }
        if let onlinePeerIds {
            if !onlinePeerIds.contains(nodeFilter) {
                nodeFilter = ""
            }
            return
        }
        if !(loading && rows.isEmpty) && !catalogFiltered && (!hasRemoteSessions || !availableRemoteNodes.contains(where: { $0.id == nodeFilter })) {
            nodeFilter = ""
        }
    }

    var displayedRows: [NativeSession] {
        let nodeFiltered: [NativeSession]
        if nodeFilter == "local" {
            nodeFiltered = rows.filter { !$0.isRemote }
        } else if !nodeFilter.isEmpty {
            nodeFiltered = rows.filter { $0.remoteNodeId == nodeFilter }
        } else {
            nodeFiltered = rows
        }
        guard catalogFilter == .active else { return nodeFiltered }
        return nodeFiltered.filter { row in
            row.state == .running || row.state == .waiting || row.state == .stopping || row.terminalOpen || worksByKey[row.routingKey]?.affected == true
        }
    }

    var selected: NativeSession? {
        guard routeMatchesBase else { return nil }
        guard selection.count == 1, let key = selection.first else { return nil }
        if let row = rows.first(where: { $0.routingKey == key }) { return row }
        guard let work = detailWork, work.routingKey == key else { return nil }
        return NativeSession(background: work.background, id: work.session, title: work.title, at: work.since, workspace: work.workspace,
            archived: work.archived, canArchive: work.canArchive, terminalOpen: work.terminalOpen, state: work.state,
            reason: work.reason, recentInput: nil, recentProgress: nil, origin: work.origin)
    }

    var eligible: [NativeSession] { rows.filter { selection.contains($0.routingKey) && (archived || $0.canArchive) } }
    var readingNotice: AttentionItem? { route?.notice ?? detailWork?.currentNotice }
    var readingKey: WorkKey? {
        if let route { return routeKey(for: route) }
        return selected?.routingKey
    }
    var readingSession: String? { readingKey?.session }
    var routeIsCurrent: Bool { route?.notice.id == detailWork?.currentNotice?.id && detailWork?.archived == false }

    func work(for sessionId: String, nodeId: String? = nil) -> NativeWork? {
        let key = WorkKey(nodeId: normalizedNodeId(nodeId), session: sessionId)
        if let hit = worksByKey[key] {
            return hit
        }
        guard let detailWork, detailWork.routingKey == key else { return nil }
        return detailWork
    }

    var selectedWorkNode: NativeWorkNode? {
        guard let selectedWorkNodeId else { return nil }
        return detailWork?.workGraph?.nodes.first(where: { $0.nodeId == selectedWorkNodeId })
    }

    func selectWorkNode(_ nodeId: String?) {
        selectedWorkNodeId = nodeId
        if nodeId != nil {
            inspectorVisible = true
        }
    }

    func connect(identity: ServiceIdentity?, current: Bool, works: [NativeWork], onlinePeerIds: Set<String>? = nil, onlinePeerNames: [String: String]? = nil) {
        let wasRouteMatchingBase = routeMatchesBase
        if self.identity?.serviceInstance != identity?.serviceInstance {
            disconnect()
            remoteNodeNames = [:]
        }
        let previousWorksByKey = worksByKey
        let previousRemoteNodeIds = Set(previousWorksByKey.values.compactMap(\.remoteNodeId))
        self.identity = identity; online = current
        normalizeLocalRoutingState()
        if let onlinePeerNames {
            for (nodeId, name) in onlinePeerNames {
                remoteNodeNames[nodeId] = name
            }
        }
        for work in works {
            if let nodeId = work.remoteNodeId, let name = work.remoteNodeName {
                remoteNodeNames[nodeId] = name
            }
        }
        if let onlinePeerIds {
            self.onlinePeerIds = onlinePeerIds
        } else if !current {
            self.onlinePeerIds = nil
        }
        self.worksByKey = Dictionary(works.map { ($0.routingKey, $0) }, uniquingKeysWith: { _, last in last })
        if let currentDetail = detailWork {
            if let remoteId = currentDetail.remoteNodeId {
                let peerOfflineByCluster = self.onlinePeerIds.map { !$0.contains(remoteId) } ?? false
                let peerVanishedWithoutCluster = self.onlinePeerIds == nil &&
                    previousRemoteNodeIds.contains(remoteId) &&
                    !worksByKey.values.contains(where: { $0.remoteNodeId == remoteId }) &&
                    !rows.contains(where: { $0.remoteNodeId == remoteId })
                if peerOfflineByCluster || peerVanishedWithoutCluster {
                    detailWork = nil
                }
            }
            if detailWork != nil, route == nil,
               previousWorksByKey[currentDetail.routingKey] != nil,
               worksByKey[currentDetail.routingKey] == nil {
                detailWork = nil
            }
        }
        if !routeMatchesBase {
            detailWork = nil
            selectionAfterRefresh = nil
            if route != nil && !selection.isEmpty {
                selection = []
            }
        } else {
            if let route, !wasRouteMatchingBase {
                let key = routeKey(for: route)
                if selection.isEmpty {
                    selection = [key]
                }
            }
            if let key = readingKey, let fresh = worksByKey[key] {
                detailWork = fresh
            }
        }
        reconcileNodeFilter(catalogFiltered: !search.isEmpty || !workspace.isEmpty)
        if opened && current {
            refresh(); if route != nil && inspectRequest == nil { locate() }
            if historyExpanded && !entries.isEmpty && routeMatchesBase { history(refreshCurrent: true) }
        }
    }

    func updateCluster(identity: ServiceIdentity?, onlinePeerIds: Set<String>?, onlinePeerNames: [String: String]? = nil) {
        if let identity, self.identity?.serviceInstance == identity.serviceInstance {
            let wasRouteMatchingBase = routeMatchesBase
            self.identity = identity
            normalizeLocalRoutingState()
            if !routeMatchesBase {
                detailWork = nil
                selectionAfterRefresh = nil
                if route != nil && !selection.isEmpty {
                    selection = []
                }
            } else {
                if let route, !wasRouteMatchingBase {
                    let key = routeKey(for: route)
                    if selection.isEmpty {
                        selection = [key]
                    }
                }
                if detailWork == nil, let key = readingKey, let fresh = worksByKey[key] {
                    detailWork = fresh
                }
            }
        }
        if let onlinePeerNames {
            for (nodeId, name) in onlinePeerNames {
                remoteNodeNames[nodeId] = name
            }
        }
        if let onlinePeerIds {
            self.onlinePeerIds = onlinePeerIds
            if let remoteId = detailWork?.remoteNodeId, !onlinePeerIds.contains(remoteId) {
                detailWork = nil
            }
            reconcileNodeFilter(catalogFiltered: !search.isEmpty || !workspace.isEmpty)
        }
    }

    func disconnect() {
        online = false; loading = false; reading = false; busy = false; governanceBusy = false
        memoryRequest = nil; memoryReading = false; knowledgeRequest = nil; knowledgeReading = false
        catalogRequest = nil; historyRequest = nil; inspectRequest = nil; manageRequest = nil; governanceRequest = nil
        selectionAfterRefresh = nil
        visibleNotice = nil
    }

    func open(route: NoticeRoute? = nil) {
        opened = true
        if let route {
            resetMemory()
            compactDetail = true
            selectedTab = .conversation
            let targetNodeId = normalizedNodeId(route.nodeId)
            let targetKey = WorkKey(nodeId: targetNodeId, session: route.session)
            openedNodeId = targetNodeId
            self.route = route; readNotice = nil; visibleNotice = nil; historyExpanded = true
            search = ""; workspace = []; nodeFilter = ""; selection = routeMatchesBase ? [targetKey] : []; selectionAfterRefresh = nil
            entries = []; events = []; detailWork = routeMatchesBase ? work(for: targetKey.session, nodeId: targetKey.nodeId) : nil; rename = nil; memberSession = nil; selectedWorkNodeId = nil
            historyRequest = nil; inspectRequest = nil; reading = false; next = nil; done = false; historyError = nil
            locate()
        } else {
            openedNodeId = nil
            refresh()
        }
    }

    func open(session sessionId: String, nodeId: String? = nil) {
        opened = true
        resetMemory()
        route = nil
        let targetNodeId = normalizedNodeId(nodeId)
        let targetKey = WorkKey(nodeId: targetNodeId, session: sessionId)
        openedNodeId = targetNodeId
        search = ""
        workspace = []
        nodeFilter = ""
        archived = false
        catalogFilter = .all
        selectedTab = .conversation
        selectedWorkNodeId = nil
        compactDetail = true
        selectionAfterRefresh = nil
        selection = [targetKey]
        choose()
        refresh()
    }

    func close() { opened = false; visibleNotice = nil; windowActive(false) }
    func windowActive(_ value: Bool) { active = value; acknowledgeViewedNotice() }

    func showDetail(_ key: WorkKey? = nil) {
        if let key { selection = [key] }
        guard !selection.isEmpty else { return }
        compactDetail = true
    }

    func showCatalog() { compactDetail = false; visibleNotice = nil }

    func setCatalogFilter(_ filter: CatalogFilter) {
        catalogFilter = filter
        let wantArchived = filter == .archived
        if archived != wantArchived {
            switchView(wantArchived)
        }
    }

    func switchView(_ value: Bool) {
        showCatalog()
        selectedByView[archived] = selection
        archived = value
        catalogFilter = value ? .archived : (catalogFilter == .archived ? .all : catalogFilter)
        route = nil; selection = selectedByView[value] ?? []
        rows = []; choose(); refresh()
    }

    func refresh() {
        guard opened, online else { return }
        let request = UUID().uuidString; catalogRequest = request; loading = true; error = nil
        send?(.sessions(request: request, archived: archived, workspace: workspace.isEmpty ? nil : workspace, search: search.isEmpty ? nil : search))
        expire(request)
    }

    func choose() {
        if let route, !routeMatchesBase, selection.isEmpty { return }
        if selection.isEmpty { showCatalog() }
        if let route, routeMatchesBase, selection == Set([routeKey(for: route)]) { return }
        let selectedKey = selection.count == 1 ? selection.first : nil
        if let route, !routeMatchesBase || routeKey(for: route) != selectedKey {
            self.route = nil
            detailWork = nil
        }
        openedNodeId = normalizedNodeId(selectedKey?.nodeId)
        resetMemory()
        inspectRequest = nil; readNotice = nil; memberSession = nil; selectedWorkNodeId = nil
        entries = []; events = []; next = nil; done = false; historyError = nil; historyRequest = nil; reading = false; historyRetries = 0; rename = nil; visibleNotice = nil
        detailWork = selectedKey.flatMap { work(for: $0.session, nodeId: $0.nodeId) }
        inspectSelection()
        if historyExpanded, selected != nil { history() }
        if memoryExpanded || selectedTab == .memory { readMemory() }
    }

    func history(refreshCurrent: Bool = false) {
        guard online, !reading, routeMatchesBase, let session = readingSession else { return }
        historyRetries += 1
        let request = UUID().uuidString; historyRequest = request; refreshingCurrent = refreshCurrent; reading = true; historyError = nil
        send?(.history(request: request, session: session, after: refreshCurrent ? nil : next, source: route?.notice.source ?? memberSession.map { AttentionSource(session: $0) }, nodeId: activeNodeId))
        expire(request)
    }

    func chooseMember(_ session: String?) {
        let preservedNodeId = activeNodeId
        resetMemory()
        openedNodeId = preservedNodeId
        memberSession = session; route = nil; entries = []; events = []; next = nil; done = false
        historyRequest = nil; reading = false; visibleNotice = nil; readNotice = nil; historyExpanded = true
        selectedTab = .conversation
        history()
        if memoryExpanded || selectedTab == .memory { readMemory() }
    }

    var memorySession: String? { memberSession ?? route?.notice.source?.session ?? selected?.id ?? route?.session }

    private func resetMemory() {
        memoryRequest = nil; memoryReading = false; memory = nil; knowledge = []; knowledgeNext = nil
        materialPages = []; materialTarget = nil; memoryError = nil; memoryFocus = nil
        noteHistory = []; noteQuery = NoteReadQuery(); canBackNote = false
        knowledgeRequest = nil; knowledgeReading = false; knowledgeError = nil; knowledgeExpanded = false
    }

    func readMemory(query: NoteReadQuery? = nil) {
        guard online, !memoryReading, routeMatchesBase, let session = memorySession else { return }
        let input = query ?? NoteReadQuery(path: noteQuery.path)
        if (input.path ?? "MEMORY.md") != (memory?.page?.path ?? noteQuery.path ?? "MEMORY.md") { memory = nil }
        noteQuery = input
        let request = UUID().uuidString; memoryRequest = request; memoryReading = true; memoryError = nil
        materialPages = []; materialTarget = nil
        send?(.memory(request: request, session: session, query: input, nodeId: activeNodeId)); expire(request)
    }

    func openNote(_ path: String) {
        guard online, !memoryReading else { return }
        noteHistory.append((memory, noteQuery, memoryFocus)); canBackNote = true
        memoryFocus = nil
        readMemory(query: NoteReadQuery(path: path))
    }

    func nextNote() {
        guard let page = memory?.page, let offset = page.next, memoryError == nil else { return }
        noteHistory.append((memory, noteQuery, "next-note")); canBackNote = true
        memoryFocus = nil
        readMemory(query: NoteReadQuery(path: page.path, from: offset, cursor: page.cursor))
    }

    func backNote() {
        guard let previous = noteHistory.popLast() else { return }
        memoryRequest = nil; memoryReading = false; memoryError = nil
        memory = previous.notes; noteQuery = previous.query; memoryFocus = previous.focus
        canBackNote = !noteHistory.isEmpty
    }

    func followNoteLink(_ link: NoteLink, index: Int) {
        memoryFocus = "link:\(index)"
        switch link.kind {
        case "note": if let path = link.path { openNote(path) }
        case "source": if let source = link.source { readSource(source, path: link.inputRef == nil ? memory?.page?.path : nil, inputRef: link.inputRef) }
        default: memoryError = (link.target ?? link.label) + "：" + (link.reason ?? "此位置暂不能直接打开，可复制后查看。")
        }
    }

    func readKnowledge(offset: Int? = nil) {
        guard online, !knowledgeReading, routeMatchesBase, let session = memorySession else { return }
        let request = UUID().uuidString; knowledgeRequest = request; knowledgeReading = true; knowledgeError = nil
        send?(.knowledge(request: request, session: session, query: KnowledgeQuery(offset: offset), nodeId: activeNodeId)); expire(request)
    }

    func readSource(_ source: MemorySource, path: String? = nil, inputRef: String? = nil, knowledge: String? = nil, next: Bool = false) {
        guard online, !memoryReading, routeMatchesBase, let session = memorySession else { return }
        if !next { materialPages = [] }
        materialTarget = (source, path, inputRef, knowledge)
        inspectorVisible = true
        let request = UUID().uuidString; memoryRequest = request; memoryReading = true; memoryError = nil
        send?(.memorySource(request: request, session: session, source: source, path: path, inputRef: inputRef, knowledge: knowledge, nodeId: activeNodeId)); expire(request)
    }

    var showingSource: Bool { materialTarget != nil }

    func nextSource() {
        guard let target = materialTarget, let offset = materialPages.last?.next else { return }
        var source = target.source; source.offset = offset
        readSource(source, path: target.path, inputRef: target.inputRef, knowledge: target.knowledge, next: true)
    }

    func retrySource() {
        guard let target = materialTarget else { readMemory(); return }
        readSource(target.source, path: target.path, inputRef: target.inputRef, knowledge: target.knowledge, next: true)
    }

    func backSource() {
        memoryRequest = nil; memoryReading = false; memoryError = nil
        if materialPages.count > 1 { materialPages.removeLast() }
        else { materialPages = []; materialTarget = nil }
    }

    var noteStatus: String {
        guard let memory else { return memorySession == nil ? "尚无当前会话笔记" : "" }
        switch memory.status {
        case "empty": return "尚无笔记"
        case "entry-missing": return "尚无入口笔记，可选择已有主题"
        case "ready": return memory.page?.complete == true ? (memory.page?.from == 1 ? "本文件已读完整" : "已读至文件末尾，当前显示节选") : "当前为节选，可继续阅读"
        default: return ""
        }
    }

    private func inspectSelection() {
        guard route == nil, online, let selected, inspectRequest == nil else { return }
        let request = UUID().uuidString; inspectRequest = request
        send?(.inspect(request: request, session: selected.id, notice: nil, nodeId: selected.remoteNodeId)); expire(request)
    }

    func retryLocation() { locate() }

    private func locate() {
        guard let route else { return }
        guard online, let identity else { historyError = "Magic Engine 未连接；已保留通知目标，可连接后重新读取。"; return }
        guard routeMatchesBase else {
            historyError = "通知属于另一数据位置：\(route.base)。请在设置中明确切换后读取。"; return
        }
        // Old callbacks may read their source, but must never acknowledge a new Engine instance.
        historyError = nil
        let request = UUID().uuidString; inspectRequest = request
        let targetNodeId = normalizedNodeId(route.nodeId)
        send?(.inspect(request: request, session: route.session, notice: nil, nodeId: targetNodeId)); expire(request)
    }

    func manage(_ items: [SessionManagement], request: String = UUID().uuidString) {
        guard online, !busy, let identity, !items.isEmpty else { return }
        busy = true; manageRequest = request; operationMessage = nil
        send?(.manage(request: request, serviceInstance: identity.serviceInstance, items: items)); expire(request)
    }

    func answerQuestion(_ answer: NativeQuestionAnswer, request: String = UUID().uuidString) {
        let nodeId = activeNodeId
        sendGovernance(request: request) { service in
            .answerQuestion(request: request, serviceInstance: service, answer: answer, nodeId: nodeId)
        }
    }

    func toggleGoal(session: String, action: String, text: String? = nil, request: String = UUID().uuidString) {
        let nodeId = activeNodeId
        sendGovernance(request: request) { service in
            .toggleGoal(request: request, serviceInstance: service, session: session, action: action, text: text, nodeId: nodeId)
        }
    }

    func resolveCollaboration(session: String, delegation: Int, action: String, request: String = UUID().uuidString) {
        let nodeId = activeNodeId
        sendGovernance(request: request) { service in
            .resolveCollaboration(request: request, serviceInstance: service, session: session, delegation: delegation, action: action, nodeId: nodeId)
        }
    }

    private func sendGovernance(request: String, build: (String) -> NativeRequest) {
        guard online, !governanceBusy, let identity else { return }
        governanceBusy = true
        governanceRequest = request
        operationMessage = nil
        send?(build(identity.serviceInstance))
        expire(request)
    }

    func copyNote(_ text: String, label: String) {
        NSPasteboard.general.clearContents()
        operationMessage = NSPasteboard.general.setString(text, forType: .string) ? "已复制" + label : "复制失败，请重试。"
    }

    func copySelected() {
        if let selected, !selected.archived, online {
            copy?(selected)
            operationMessage = "已复制接回命令"
        }
    }

    func openSelectedInTerminal() {
        if let selected, !selected.archived {
            openInTerminal?(selected)
        }
    }

    func detailVisible(session: String, nodeId: String? = nil, visible: Bool) {
        let targetKey = WorkKey(nodeId: normalizedNodeId(nodeId), session: session)
        guard opened, readingKey == targetKey else { return }
        visibleNotice = visible ? readingNotice?.id : nil
        acknowledgeViewedNotice()
    }

    func isPresenting(session: String, notice: String, nodeId: String? = nil) -> Bool {
        let targetKey = WorkKey(nodeId: normalizedNodeId(nodeId), session: session)
        return opened && online && active && visibleNotice == notice && readingKey == targetKey && readingNotice?.id == notice
    }

    func isPresenting(key: WorkKey, notice: String) -> Bool {
        isPresenting(session: key.session, notice: notice, nodeId: key.nodeId)
    }

    private func acknowledgeViewedNotice() {
        guard opened, online, active, routeMatchesBase, let notice = readingNotice, notice.unread, visibleNotice == notice.id, let identity,
              route == nil || route?.serviceInstance == identity.serviceInstance, readNotice != notice.id else { return }
        readNotice = notice.id
        send?(.read(serviceInstance: identity.serviceInstance, ids: [notice.id], nodeId: activeNodeId))
    }

    private func expire(_ request: String) {
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard let self else { return }
            if self.knowledgeRequest == request { self.knowledgeRequest = nil; self.knowledgeReading = false; self.knowledgeError = "知识读取超时，已读内容保留，请重试。" }
            if self.memoryRequest == request { self.memoryRequest = nil; self.memoryReading = false; self.memoryError = "读取超时，已读内容保留，请重试。" }
            if self.catalogRequest == request { self.catalogRequest = nil; self.loading = false; self.error = "目录读取超时，请重试。" }
            if self.historyRequest == request || self.inspectRequest == request {
                self.historyRequest = nil; self.inspectRequest = nil; self.reading = false; self.historyError = "内容读取超时，目标已保留，请重试。"
            }
            if self.manageRequest == request { self.manageRequest = nil; self.busy = false; self.operationMessage = "未收到操作结果；请刷新核对当前状态后重试。"; self.refresh() }
            if self.governanceRequest == request { self.governanceRequest = nil; self.governanceBusy = false; self.operationMessage = "操作响应超时，请刷新核对当前状态。"; self.refresh() }
        }
    }

    func receive(_ response: NativeResponse) {
        switch response {
        case let .memoryResult(request, service, session, notes, material, error):
            guard request == memoryRequest, service == identity?.serviceInstance, session == memorySession, online else { return }
            memoryRequest = nil; memoryReading = false; memoryError = error
            if let notes {
                if notes.status == "changed" { memoryError = "内容已变化；此前已读内容不再代表当前全文，请重新读取。" }
                else if notes.status == "missing" { memoryError = "文件已不存在：" + notes.path + "。此前已读内容保留。" }
                else if notes.page == nil, memory?.page != nil, notes.path == memory?.path { memoryError = "入口笔记已不存在；此前已读内容保留，可能已过期。" }
                else { memory = notes }
            }
            if let material {
                if materialPages.last?.source == material.source { materialPages[materialPages.count - 1] = material }
                else { materialPages.append(material) }
            }
        case let .knowledgeResult(request, service, session, knowledge, error):
            guard request == knowledgeRequest, service == identity?.serviceInstance, session == memorySession, online else { return }
            knowledgeRequest = nil; knowledgeReading = false; knowledgeError = error
            if let knowledge { self.knowledge = knowledge.items; knowledgeNext = knowledge.next }
        case let .sessionsResult(request, service, sessions, _, _, error):
            guard request == catalogRequest, service == identity?.serviceInstance, online else { return }
            catalogRequest = nil; loading = false; self.error = error
            guard let sessions else { return }
            // Preserve identity order while interacting. Newly encountered rows keep Engine order.
            let byKey = Dictionary(sessions.map { ($0.routingKey, $0) }, uniquingKeysWith: { _, last in last })
            let kept = rows.compactMap { byKey[$0.routingKey] }
            let keptKeys = Set(kept.map(\.routingKey))
            var seenNew = Set<WorkKey>()
            let added = sessions.filter { row in
                !keptKeys.contains(row.routingKey) && seenNew.insert(row.routingKey).inserted
            }
            rows = kept + added
            for row in sessions {
                if let nodeId = row.remoteNodeId, let name = row.remoteNodeName {
                    remoteNodeNames[nodeId] = name
                }
                guard let roots = row.workspace, !roots.isEmpty else { continue }
                if !workspaces.contains(roots) { workspaces.append(roots) }
                let label = row.remoteNodeName ?? "本机"
                var nodes = workspaceNodes[roots] ?? []
                if !nodes.contains(label) {
                    nodes.append(label)
                    workspaceNodes[roots] = nodes
                }
            }
            if route != nil && !routeMatchesBase {
                selectionAfterRefresh = nil
            } else if let pending = selectionAfterRefresh {
                selection = normalizedKeys(pending)
                selectionAfterRefresh = nil
                openedNodeId = selection.count == 1 ? selection.first?.nodeId : nil
            }
            let catalogFiltered = !search.isEmpty || !workspace.isEmpty
            reconcileNodeFilter(catalogFiltered: catalogFiltered)
            if route == nil {
                selection.formIntersection(Set(rows.map(\.routingKey)))
                openedNodeId = selected?.remoteNodeId
                detailWork = selected.flatMap { work(for: $0.id, nodeId: $0.remoteNodeId) }
                inspectSelection()
                if historyExpanded && selected != nil && entries.isEmpty && !done && !reading && historyRetries < 3 && historyError == nil { history() }
            } else if let remoteId = detailWork?.remoteNodeId {
                let peerOfflineByCluster = onlinePeerIds.map { !$0.contains(remoteId) } ?? false
                if peerOfflineByCluster || (onlinePeerIds == nil && !catalogFiltered && !availableRemoteNodes.contains(where: { $0.id == remoteId }) && !rows.contains(where: { $0.remoteNodeId == remoteId })) {
                    detailWork = nil
                }
            }
        case let .inspected(request, work, error):
            guard request == inspectRequest, online else { return }; inspectRequest = nil
            guard let work, work.routingKey == readingKey else { historyError = error ?? "来源会话暂不可达"; return }
            detailWork = work
            openedNodeId = normalizedNodeId(work.remoteNodeId)
            if route != nil {
                archived = work.archived; catalogFilter = work.archived ? .archived : .all
                selection = [work.routingKey]; selectionAfterRefresh = selection
                refresh(); if entries.isEmpty && events.isEmpty && historyRetries < 3 && historyError == nil { next = nil; done = false; history() }
            }
        case let .historyResult(request, service, session, entries, events, next, done, _, error):
            guard request == historyRequest, service == identity?.serviceInstance,
                  session == readingSession, online else { return }
            historyRequest = nil; reading = false; historyError = error
            guard let entries else { return }
            if !entries.isEmpty || done { historyRetries = 0 }
            if let events { self.events = events }
            self.entries += entries.filter { row in !self.entries.contains { $0.id == row.id } }
            if !refreshingCurrent { self.next = next; self.done = done }
        case let .managed(request, service, results):
            guard request == manageRequest, service == identity?.serviceInstance, online else { return }
            manageRequest = nil; busy = false
            let failures = results.filter { !$0.ok }, successes = results.filter(\.ok)
            operationMessage = failures.isEmpty ? "已完成 \(successes.count) 项" : failures.map { result in
                let resultKey = WorkKey(nodeId: normalizedNodeId(result.nodeId), session: result.session)
                return "\(rows.first { $0.routingKey == resultKey }?.displayTitle ?? result.session)：\(result.error ?? "操作失败")"
            }.joined(separator: "\n")
            if results.contains(where: { $0.action == "rename" && $0.ok }) { rename = nil }
            if failures.isEmpty, successes.contains(where: { $0.action == "restore" }) {
                archived = false; catalogFilter = .all; selectionAfterRefresh = Set(successes.map { WorkKey(nodeId: normalizedNodeId($0.nodeId), session: $0.session) })
            } else if !failures.isEmpty { selectionAfterRefresh = Set(failures.map { WorkKey(nodeId: normalizedNodeId($0.nodeId), session: $0.session) }) }
            refresh()
            if route != nil { locate() }
        case let .actionResult(request, service, ok, note, error):
            guard service == identity?.serviceInstance, online else { return }
            guard governanceRequest == nil || governanceRequest == request else { return }
            governanceRequest = nil
            governanceBusy = false
            operationMessage = ok ? (note ?? "操作完成") : (error ?? "操作失败")
            inspectSelection()
            refresh()
        default: break
        }
    }
}

struct SessionWindow: View {
    @ObservedObject var model: SessionBrowserModel
    var appModel: AppModel?
    @FocusState private var searchFocused: Bool
    @State private var ordinaryPosition = ScrollPosition(idType: WorkKey.self)
    @State private var archivedPosition = ScrollPosition(idType: WorkKey.self)
    @State private var selectedKnowledgeId: String?

    var body: some View {
        GeometryReader { geometry in
            VStack(spacing: 0) {
                if !model.online || model.error != nil || (appModel?.terminalLaunchNotice ?? model.operationMessage) != nil {
                    statusBanner
                }

                if geometry.size.width < 700 {
                    compactLayout(width: geometry.size.width)
                } else {
                    threeColumnLayout(totalWidth: geometry.size.width)
                }
            }
        }
        .frame(minWidth: 460, minHeight: 420)
        .background(MagicStyle.canvas)
        .tint(MagicStyle.accent)
        .background(InitialContentFocus())
        .toolbar { toolbarItems }
        .onChange(of: model.workspace) { _, _ in model.refresh() }
        .onChange(of: model.search) { _, _ in model.refresh() }
        .onChange(of: model.selection) { _, _ in model.choose() }
        .onChange(of: model.selectedTab) { _, tab in
            if tab == .memory {
                if model.memory == nil { model.readMemory() }
                if model.knowledge.isEmpty { model.readKnowledge() }
            }
        }
        .onChange(of: model.memoryExpanded) { _, expanded in if expanded, model.memory == nil { model.readMemory() } }
        .onChange(of: model.historyExpanded) { _, expanded in if expanded, model.entries.isEmpty { model.history() } }
        .background(Button("") { model.showCatalog(); searchFocused = true }.keyboardShortcut("f", modifiers: .command).hidden())
        .background(Button("") { model.inspectorVisible.toggle() }.keyboardShortcut("i", modifiers: [.command, .option]).hidden())
    }

    @ToolbarContentBuilder
    private var toolbarItems: some ToolbarContent {
        ToolbarItemGroup(placement: .navigation) {
            Picker("工作区", selection: $model.workspace) {
                Text("全部工作区").tag([String]())
                ForEach(model.workspaces, id: \.self) { roots in
                    Text(model.workspaceLabel(for: roots)).tag(roots)
                }
            }
            .frame(maxWidth: 180)
            if model.showsNodePicker {
                Picker("节点", selection: $model.nodeFilter) {
                    Text("全部节点").tag("")
                    Text("本机").tag("local")
                    ForEach(model.availableRemoteNodes, id: \.id) { node in
                        Text(node.name).tag(node.id)
                    }
                    if !model.nodeFilter.isEmpty && model.nodeFilter != "local" &&
                        !model.availableRemoteNodes.contains(where: { $0.id == model.nodeFilter }) {
                        Text(model.nodeFilterLabel(for: model.nodeFilter)).tag(model.nodeFilter)
                    }
                }
                .frame(maxWidth: 120)
            }
        }

        ToolbarItemGroup(placement: .primaryAction) {
            searchField.frame(width: 170)

            Button("刷新", systemImage: "arrow.clockwise") { model.refresh() }
                .disabled(!model.online)
                .help("刷新会话目录")

            if let selected = model.selected, !selected.archived {
                Menu {
                    Button("在首选终端接回") { model.openSelectedInTerminal() }
                    Button(selected.isRemote ? "复制跨节点恢复命令" : "复制 magic resume \(selected.id.prefix(8))…") { model.copySelected() }
                    if appModel != nil {
                        Divider()
                        Button("终端偏好设置…") { appModel?.rememberSettingsCategory("general"); appModel?.manageSettings() }
                    }
                } label: {
                    Label("终端接回", systemImage: "terminal")
                } primaryAction: {
                    model.openSelectedInTerminal()
                }
                .disabled(!model.online && appModel == nil)
                .help("在首选终端直接接回，或下拉复制纯命令")
                .accessibilityIdentifier("toolbar-terminal-resume")
            }

            Button {
                model.inspectorVisible.toggle()
            } label: {
                Label("检查器", systemImage: "sidebar.right")
            }
            .help("显示或隐藏右侧检查器（⌘⌥I）")
            .accessibilityIdentifier("toggle-inspector")

            if let appModel {
                Button("设置", systemImage: "gearshape") { appModel.manageSettings() }
                    .help("设置（⌘,）")
                    .accessibilityIdentifier("main-open-settings")
            }
        }
    }

    @ViewBuilder
    private var statusBanner: some View {
        VStack(alignment: .leading, spacing: 4) {
            if !model.online {
                HStack(spacing: 8) {
                    Image(systemName: "bolt.slash").foregroundStyle(MagicStyle.warning)
                    Text("Magic Engine 未连接 · 以下为上次快照").font(.caption).foregroundStyle(.secondary)
                    Spacer()
                }
            }
            if let error = model.error {
                HStack(spacing: 8) {
                    Text(error).font(.caption).foregroundStyle(MagicStyle.danger)
                    Spacer()
                    Button("重试") { model.refresh() }.controlSize(.small)
                }
            }
            if let message = appModel?.terminalLaunchNotice ?? model.operationMessage {
                HStack(spacing: 8) {
                    Text(message).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
                    Spacer()
                    if appModel?.terminalNeedsAutomationPermission == true {
                        Button("授权自动化") { TerminalLauncher.openAutomationPrivacySettings() }.controlSize(.small)
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(MagicStyle.subtle)
        Divider()
    }

    @ViewBuilder
    private func threeColumnLayout(totalWidth: CGFloat) -> some View {
        let sidebarWidth: CGFloat = min(260, max(220, totalWidth * 0.24))
        let inspectorWidth: CGFloat = 310
        HStack(spacing: 0) {
            catalog.frame(width: sidebarWidth)
            Divider()
            detail.frame(maxWidth: .infinity, maxHeight: .infinity)
            if model.inspectorVisible {
                Divider()
                inspectorPanel.frame(width: inspectorWidth)
            }
        }
    }

    @ViewBuilder
    private func compactLayout(width: CGFloat) -> some View {
        if model.compactDetail {
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Button("会话列表", systemImage: "chevron.left") { model.showCatalog() }
                    Spacer()
                    Button(model.inspectorVisible ? "关闭检查器" : "检查器", systemImage: "sidebar.right") {
                        model.inspectorVisible.toggle()
                    }
                    .controlSize(.small)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(MagicStyle.subtle)
                Divider()
                if model.inspectorVisible && width < 580 {
                    inspectorPanel
                } else {
                    detail
                }
            }
        } else {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Picker("工作区", selection: $model.workspace) {
                        Text("全部工作区").tag([String]())
                        ForEach(model.workspaces, id: \.self) { roots in
                            Text(model.workspaceLabel(for: roots)).tag(roots)
                        }
                    }.labelsHidden().frame(maxWidth: 150)
                    if model.showsNodePicker {
                        Picker("节点", selection: $model.nodeFilter) {
                            Text("全部节点").tag("")
                            Text("本机").tag("local")
                            ForEach(model.availableRemoteNodes, id: \.id) { node in
                                Text(node.name).tag(node.id)
                            }
                            if !model.nodeFilter.isEmpty && model.nodeFilter != "local" &&
                                !model.availableRemoteNodes.contains(where: { $0.id == model.nodeFilter }) {
                                Text(model.nodeFilterLabel(for: model.nodeFilter)).tag(model.nodeFilter)
                            }
                        }.labelsHidden().frame(maxWidth: 110)
                    }
                    searchField
                    Button("刷新", systemImage: "arrow.clockwise") { model.refresh() }
                        .labelStyle(.iconOnly).disabled(!model.online)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                Divider()
                catalog
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(.secondary)
            TextField("搜索会话名称", text: $model.search).textFieldStyle(.plain).focused($searchFocused)
            if !model.search.isEmpty {
                Button { model.search = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                    .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(MagicStyle.surface, in: RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(MagicStyle.border))
    }

    private var catalog: some View {
        VStack(spacing: 0) {
            Picker("筛选", selection: Binding(
                get: { model.catalogFilter },
                set: { model.setCatalogFilter($0) }
            )) {
                ForEach(SessionBrowserModel.CatalogFilter.allCases) { filter in
                    Text(filter.title).tag(filter)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            Divider()

            if model.loading && model.rows.isEmpty {
                VStack { ProgressView("正在读取会话…") }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if model.displayedRows.isEmpty {
                VStack(spacing: 6) {
                    Text(model.emptyStateText)
                        .font(.callout).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, maxHeight: .infinity).padding()
            } else {
                List(selection: $model.selection) {
                    ForEach(model.displayedRows, id: \.routingKey) { row in
                        let key = row.routingKey
                        let liveWork = model.work(for: row.id, nodeId: row.remoteNodeId)
                        let isSelected = model.selection.contains(key)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Image(systemName: row.archived ? "archivebox" : row.state.symbol)
                                    .font(.caption)
                                    .foregroundStyle(row.archived ? .secondary : row.state.color)
                                if let remoteNodeName = row.remoteNodeName {
                                    Text("[\(remoteNodeName)]")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(MagicStyle.accent)
                                        .lineLimit(1)
                                }
                                Text(row.displayTitle)
                                    .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                Text(Date(timeIntervalSince1970: row.at / 1000), style: .relative)
                                    .font(.caption2)
                                    .foregroundStyle(.tertiary)
                            }
                            HStack(spacing: 5) {
                                Text((row.workspace ?? []).map { URL(fileURLWithPath: $0).lastPathComponent }.joined(separator: " · "))
                                    .lineLimit(1)
                                if let gitLabel = liveWork?.git?.displayLabel {
                                    Text("· \(gitLabel)").lineLimit(1)
                                }
                                if let goal = liveWork?.goal {
                                    Text("· \(WorkGraphLayout.goalBadgeText(goal))")
                                        .foregroundStyle(MagicStyle.accent)
                                        .lineLimit(1)
                                }
                                if let graph = liveWork?.workGraph, let badge = WorkGraphLayout.progressBadgeText(graph) {
                                    Text("· \(badge)").lineLimit(1)
                                }
                                if row.terminalOpen {
                                    Text("· 终端已开").foregroundStyle(MagicStyle.accent)
                                }
                            }
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .background(isSelected ? MagicStyle.accent.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 7))
                        .contentShape(Rectangle())
                        .tag(key)
                        .listRowSeparator(.visible)
                        .simultaneousGesture(TapGesture().onEnded {
                            guard NSEvent.modifierFlags.intersection([.shift, .command, .control]).isEmpty else { return }
                            model.showDetail(key)
                        })
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .scrollPosition(model.archived ? $archivedPosition : $ordinaryPosition)
                .onKeyPress(.return) {
                    guard !model.selection.isEmpty else { return .ignored }
                    model.showDetail(); return .handled
                }
            }

            Divider()
            Label("归档保留记录，恢复后手动接回", systemImage: "archivebox")
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
        }
        .background(MagicStyle.canvas)
    }

    @ViewBuilder
    private var detail: some View {
        if model.selection.count > 1 {
            VStack(alignment: .leading, spacing: 16) {
                Text("已选择 \(model.selection.count) 项会话").font(.title2.weight(.semibold))
                if !model.eligible.isEmpty {
                    Button("\(model.archived ? "恢复" : "归档") \(model.eligible.count) 项") {
                        model.manage(model.eligible.map { SessionManagement(session: $0.id, action: model.archived ? "restore" : "archive", nodeId: $0.remoteNodeId) })
                    }.buttonStyle(.borderedProminent).disabled(model.busy || !model.online)
                }
                if model.eligible.count < model.selection.count {
                    Text("其余会话正在执行或状态尚未确认，未纳入本次操作。").foregroundStyle(.secondary)
                }
                Spacer()
            }
            .padding(24)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        } else if let row = model.selected {
            workbenchCanvas(row).id(row.routingKey)
        } else if model.route != nil {
            VStack(spacing: 12) {
                Text("正在定位通知来源").font(.headline)
                if let error = model.historyError { Text(error).font(.callout).foregroundStyle(.secondary).textSelection(.enabled) }
                Button("重新读取") { model.retryLocation() }.disabled(!model.online)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            VStack(spacing: 12) {
                MagicIcon(name: "text.bubble", size: 52)
                Text("选择一段会话").font(.title3.weight(.medium))
                Text("查看对话动态、协作图、计划笔记与工作记忆").font(.callout).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func workbenchCanvas(_ row: NativeSession) -> some View {
        let liveWork = model.work(for: row.id, nodeId: row.remoteNodeId)
        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 6) {
                        if model.rename != nil && !row.archived {
                            HStack(spacing: 8) {
                                TextField("会话名称", text: Binding(get: { model.rename ?? "" }, set: { model.rename = $0 }))
                                    .textFieldStyle(.roundedBorder)
                                    .onSubmit { model.manage([SessionManagement(session: row.id, action: "rename", title: model.rename, nodeId: row.remoteNodeId)]) }
                                    .onExitCommand { model.rename = nil }
                                Button("取消") { model.rename = nil }
                                Button("保存") { model.manage([SessionManagement(session: row.id, action: "rename", title: model.rename, nodeId: row.remoteNodeId)]) }
                                    .buttonStyle(.borderedProminent).disabled(model.busy || !model.online)
                            }
                        } else {
                            HStack(spacing: 8) {
                                if let remoteNodeName = row.remoteNodeName {
                                    Text("[\(remoteNodeName)]")
                                        .font(.caption.weight(.medium))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(MagicStyle.accent.opacity(0.14), in: Capsule())
                                        .foregroundStyle(MagicStyle.accent)
                                }
                                Text(row.displayTitle).font(.system(size: 22, weight: .semibold)).textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                                if !row.archived {
                                    Button { model.rename = row.displayTitle } label: {
                                        Image(systemName: "pencil").foregroundStyle(.secondary)
                                    }
                                    .buttonStyle(.plain)
                                    .help("重命名会话")
                                    .disabled(model.busy || !model.online)
                                }
                            }
                        }

                        HStack(spacing: 8) {
                            Label((row.workspace ?? []).joined(separator: " · "), systemImage: "folder")
                                .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                            if let gitLabel = liveWork?.git?.displayLabel {
                                MagicBadge(text: gitLabel, color: .secondary)
                            }
                            MagicBadge(text: row.archived ? "已归档" : row.state.title, color: row.archived ? .secondary : row.state.color)
                            if row.terminalOpen { MagicBadge(text: "终端已开", color: MagicStyle.accent) }
                        }
                    }

                    Spacer(minLength: 8)

                    HStack(spacing: 6) {
                        if row.archived {
                            Button("恢复会话", systemImage: "arrow.uturn.backward") {
                                model.manage([SessionManagement(session: row.id, action: "restore", nodeId: row.remoteNodeId)])
                            }
                            .buttonStyle(.borderedProminent)
                            .disabled(model.busy || !model.online)
                        } else {
                            if liveWork?.goal == nil {
                                GoalSetupButton(busy: model.governanceBusy, online: model.online) { text in
                                    model.toggleGoal(session: row.id, action: "set", text: text)
                                }
                            }
                            Button("终端接回", systemImage: "terminal") {
                                model.openSelectedInTerminal()
                            }
                            .buttonStyle(.borderedProminent)
                            Menu {
                                Button(row.isRemote ? "复制跨节点恢复命令" : "复制 magic resume 命令") { model.copySelected() }.disabled(!model.online)
                                Button("改名") { model.rename = row.displayTitle }.disabled(model.busy || !model.online)
                                if row.canArchive {
                                    Button("归档") { model.manage([SessionManagement(session: row.id, action: "archive", nodeId: row.remoteNodeId)]) }
                                        .disabled(model.busy || !model.online)
                                }
                            } label: { Image(systemName: "ellipsis.circle") }
                                .menuStyle(.borderlessButton).fixedSize()
                        }
                    }
                }

                Picker("工作台标签", selection: $model.selectedTab) {
                    ForEach(SessionBrowserModel.WorkbenchTab.allCases) { tab in
                        Text(tab.title).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()

                if let goal = liveWork?.goal {
                    GoalTopBarView(goal: goal, busy: model.governanceBusy, online: model.online) {
                        model.toggleGoal(session: row.id, action: "clear")
                    }
                }

                if let question = liveWork?.pendingQuestion {
                    PendingQuestionBannerView(question: question, busy: model.governanceBusy, online: model.online) { answer in
                        model.answerQuestion(answer)
                    }
                }
            }
            .padding(.horizontal, 24)
            .padding(.top, 16)
            .padding(.bottom, 12)
            .frame(maxWidth: model.selectedTab == .workGraph ? 960 : 768, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .center)

            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        switch model.selectedTab {
                        case .conversation:
                            conversationTab(row)
                        case .workGraph:
                            workGraphTab(row)
                        case .plan:
                            planTab
                        case .memory:
                            memoryTab
                        }
                    }
                    .padding(24)
                    .frame(maxWidth: model.selectedTab == .workGraph ? 960 : 720, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .onAppear { model.detailVisible(session: row.id, nodeId: row.remoteNodeId, visible: true) }
                .onDisappear { model.detailVisible(session: row.id, nodeId: row.remoteNodeId, visible: false) }
                .onChange(of: model.active) { _, active in if active { model.detailVisible(session: row.id, nodeId: row.remoteNodeId, visible: true) } }
                .onChange(of: model.readingNotice?.id) { _, _ in model.detailVisible(session: row.id, nodeId: row.remoteNodeId, visible: true) }
                .onChange(of: model.materialPages.count) { _, count in if count == 0, let focus = model.memoryFocus { proxy.scrollTo("memory:" + focus, anchor: .center) } }
                .onChange(of: model.memoryFocus) { _, focus in if let focus { proxy.scrollTo("memory:" + focus, anchor: .center) } }
                .onChange(of: model.entries.map(\.id)) { previous, ids in
                    if let target = model.route?.notice.source?.entry, !previous.contains(target), ids.contains(target) {
                        proxy.scrollTo(target, anchor: .center)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func conversationTab(_ row: NativeSession) -> some View {
        if let memberID = model.memberSession {
            let memberName = model.detailWork?.members?.first(where: { $0.session == memberID })?.name ?? memberID
            HStack(spacing: 6) {
                Button("主会话") { model.chooseMember(nil) }.buttonStyle(.borderless).foregroundStyle(MagicStyle.accent)
                Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                Text(memberName).font(.callout.weight(.medium))
                Spacer()
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 8))
        }

        if let reason = row.reason, reason != row.state.title {
            Text(reason).font(.callout).foregroundStyle(.secondary)
        }

        if row.archived {
            Text("恢复后保留全部记录；需要在终端手动接回才能继续。").font(.caption).foregroundStyle(.secondary)
        }

        if let route = model.route {
            SettingsCard(title: "原提醒") {
                if route.notice.source == nil {
                    Text("提醒未保存来源引用；以下可查看会话记录，无法确定对应条目。").font(.caption).foregroundStyle(.secondary)
                }
                Text(route.notice.detail ?? "此提醒没有保存正文；请查看来源记录。").textSelection(.enabled)
                ForEach(model.events) { event in
                    Text(event.text).textSelection(.enabled)
                }
                if let error = model.historyError {
                    Text(error).foregroundStyle(.secondary)
                    Button("重新读取") { model.retryLocation() }
                }
                Text(model.routeIsCurrent ? "对应当前关注原因" : "这是此前的来源；当前状态以本页会话状态为准。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        } else {
            if let input = row.recentInput {
                SettingsCard(title: "最近交代") {
                    MarkdownBlockView(text: input) { code in model.copyNote(code, label: "代码块") }
                }
            }
            if let progress = row.recentProgress {
                SettingsCard(title: "实际进展") {
                    MarkdownBlockView(text: progress) { code in model.copyNote(code, label: "代码块") }
                }
            }
        }

        if !model.historyExpanded {
            HStack {
                Text("对话历史按需加载，不主动挤占首屏。")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer()
                Button("加载历史记录", systemImage: "clock.arrow.circlepath") {
                    model.historyExpanded = true
                }
                .disabled(!model.online)
            }
            .padding(14)
            .background(MagicStyle.surface, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(MagicStyle.border))
        } else {
            LazyVStack(alignment: .leading, spacing: 14) {
                ForEach(model.entries) { entry in
                    let notice = model.readingNotice
                    HistoryRow(entry: entry, targeted: notice?.source?.entry == entry.id) { code in
                        model.copyNote(code, label: "代码块")
                    }.id(entry.id)
                }
                if model.reading { ProgressView("正在读取记录…") }
                else if !model.done { Button("继续读取") { model.history() }.disabled(!model.online) }
                if let error = model.historyError {
                    HStack {
                        Text(error).foregroundStyle(.secondary)
                        Button("重新读取") { model.history() }
                    }
                }
            }
        }

        let liveWork = model.work(for: row.id, nodeId: row.remoteNodeId)
        let queuedCount = liveWork?.queuedInputs ?? 0
        let bgCount = liveWork?.background ?? row.background ?? 0
        if queuedCount > 0 || bgCount > 0 {
            HStack(spacing: 12) {
                if queuedCount > 0 {
                    Label("排队待消费输入：\(queuedCount) 条", systemImage: "tray.full")
                }
                if bgCount > 0 {
                    Label("\(bgCount) 个后台命令运行中", systemImage: "terminal")
                }
                Spacer()
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 8))
            .accessibilityIdentifier("conversation-queue-status")
        }
    }

    @ViewBuilder
    private func workGraphTab(_ row: NativeSession) -> some View {
        let liveWork = model.work(for: row.id, nodeId: row.remoteNodeId)
        let graph = liveWork?.workGraph
        let deliveries = liveWork?.pendingDeliveries ?? []
        let members = liveWork?.members ?? []
        let retiredMembers = members.filter { $0.retired == true || ($0.retired == nil && $0.state != .running && $0.state != .waiting && $0.state != .stopping) }
        let retiredIds = Set(retiredMembers.map(\.id))
        let activeMembers = members.filter { !retiredIds.contains($0.id) }
        let queuedCount = liveWork?.queuedInputs ?? 0
        let bgValue = liveWork?.background ?? row.background

        if let graph, !graph.nodes.isEmpty {
            WorkGraphTopologyView(graph: graph, selectedNodeId: model.selectedWorkNodeId) { node in
                model.selectWorkNode(node.nodeId)
            }
        } else if members.isEmpty {
            SettingsCard(title: "工作图与协作成员") {
                Text("当前会话尚未建立工作图，也尚未派遣协作成员。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        }

        if !deliveries.isEmpty {
            SettingsCard(title: "待处理交付（\(deliveries.count)）") {
                ForEach(deliveries) { delivery in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(delivery.memberName).font(.callout.weight(.medium))
                            if let nodeId = delivery.nodeId {
                                MagicBadge(text: nodeId, color: MagicStyle.accent)
                            }
                            Spacer()
                            if let deliveredAt = delivery.deliveredAt {
                                Text(Date(timeIntervalSince1970: deliveredAt / 1000), style: .relative)
                                    .font(.caption2).foregroundStyle(.tertiary)
                            }
                        }
                        Text("职责: \(delivery.scope)")
                            .font(.caption).foregroundStyle(.secondary)
                        if let conclusion = delivery.conclusion, !conclusion.isEmpty {
                            Text(conclusion)
                                .font(.callout)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                        if let artifacts = delivery.artifacts, !artifacts.isEmpty {
                            Text("产物: \(artifacts.joined(separator: ", "))")
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        HStack(spacing: 8) {
                            Button("认收") {
                                model.resolveCollaboration(session: row.id, delegation: delivery.delegationId, action: "receive")
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(!model.online || model.governanceBusy)
                            .accessibilityIdentifier("delivery-receive-\(delivery.delegationId)")

                            Button("放弃", role: .destructive) {
                                model.resolveCollaboration(session: row.id, delegation: delivery.delegationId, action: "abandon")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(!model.online || model.governanceBusy)
                            .accessibilityIdentifier("delivery-abandon-\(delivery.delegationId)")

                            Spacer()
                        }
                        .padding(.top, 2)
                    }
                    .padding(.vertical, 4)
                    if delivery.id != deliveries.last?.id { Divider() }
                }
            }
        }

        if !activeMembers.isEmpty {
            SettingsCard(title: "活跃成员（\(activeMembers.count)）") {
                ForEach(activeMembers) { member in memberRow(member) }
            }
        }

        if !retiredMembers.isEmpty {
            SettingsCard(title: "已退役成员（\(retiredMembers.count)）") {
                ForEach(retiredMembers) { member in memberRow(member) }
            }
        }

        if bgValue != nil || queuedCount > 0 {
            SettingsCard(title: "后台命令与排队输入") {
                if let bg = liveWork?.backgroundText ?? row.backgroundText {
                    Label(bg, systemImage: "terminal").font(.callout)
                }
                if queuedCount > 0 {
                    Label("待消费排队输入：\(queuedCount) 条", systemImage: "tray.full").font(.callout)
                }
            }
        }
    }

    private func memberRow(_ member: NativeMember) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Text(member.state.mark).foregroundStyle(member.state.color)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(member.name).font(.callout.weight(.medium))
                    MagicBadge(text: member.retired == true ? "已退役" : member.state.title, color: member.retired == true ? .secondary : member.state.color)
                }
                if let action = member.action, action != member.state.title {
                    Text(action).font(.caption).foregroundStyle(.secondary)
                }
                if let reason = member.reason, reason != member.action, reason != member.state.title {
                    Text(reason).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button("查看对话") { model.chooseMember(member.session) }.controlSize(.small)
        }
        .padding(.vertical, 4)
    }

    private var planTab: some View {
        let liveWork = model.selected.flatMap { model.work(for: $0.id, nodeId: $0.remoteNodeId) } ?? model.detailWork
        return PlanNoteView(plan: liveWork?.plan, hasIndependentGoal: liveWork?.goal != nil) { code in
            model.copyNote(code, label: "代码块")
        }
    }

    @ViewBuilder
    private var memoryTab: some View {
        if !model.online {
            Text("当前离线；以下为此前已读内容，可能已过期。").font(.caption).foregroundStyle(.secondary)
        }
        HStack(spacing: 12) {
            Text(model.noteStatus).font(.caption).foregroundStyle(.secondary)
            Spacer()
            Button("刷新笔记") { model.readMemory() }.disabled(!model.online || model.memoryReading).controlSize(.small)
        }

        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 16) {
                memoryDirectoryColumn.frame(width: 220)
                Divider()
                memoryContentColumn.frame(minWidth: 360, maxWidth: .infinity, alignment: .leading)
            }
            VStack(alignment: .leading, spacing: 16) {
                memoryDirectoryColumn
                Divider()
                memoryContentColumn
            }
        }
    }

    private var memoryDirectoryColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("笔记文件").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            let files = orderedNoteFiles
            if files.isEmpty {
                Text("尚无笔记文件").font(.caption).foregroundStyle(.tertiary)
            } else {
                ForEach(files, id: \.self) { path in
                    let isCurrent = model.memory?.page?.path == path
                    Button {
                        model.memoryFocus = path
                        model.openNote(path)
                    } label: {
                        HStack {
                            Image(systemName: path == "MEMORY.md" ? "pin" : "doc.text").font(.caption)
                            Text(path).font(.callout).lineLimit(1).truncationMode(.middle)
                            Spacer()
                        }
                        .padding(.horizontal, 8).padding(.vertical, 5)
                        .background(isCurrent ? MagicStyle.accent.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                    .disabled(!model.online || model.memoryReading)
                    .id("memory:" + path)
                }
            }

            Divider()

            HStack {
                Text("适用知识").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Spacer()
                Button("刷新") { model.readKnowledge() }.controlSize(.mini).disabled(!model.online || model.knowledgeReading)
            }

            if model.knowledgeReading {
                ProgressView().controlSize(.small)
            } else if model.knowledge.isEmpty {
                Text(model.knowledgeError ?? "尚无适用知识").font(.caption).foregroundStyle(.tertiary)
            } else {
                ForEach(model.knowledge) { item in
                    Button {
                        selectedKnowledgeId = item.id
                        model.memoryFocus = item.id
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.topic).font(.callout.weight(.medium)).lineLimit(1)
                            Text(item.scope.label).font(.caption2).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8).padding(.vertical, 5)
                        .background(selectedKnowledgeId == item.id ? MagicStyle.accent.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                    .id("memory:" + item.id)
                }
                if let next = model.knowledgeNext {
                    Button("更多适用知识") { model.readKnowledge(offset: next) }.font(.caption).disabled(!model.online || model.knowledgeReading)
                }
            }
        }
    }

    private var orderedNoteFiles: [String] {
        var files = model.memory?.files ?? []
        if let current = model.memory?.page?.path, !files.contains(current) { files.insert(current, at: 0) }
        return files.sorted { lhs, rhs in
            if lhs == "MEMORY.md" { return true }
            if rhs == "MEMORY.md" { return false }
            return lhs < rhs
        }
    }

    @ViewBuilder
    private var memoryContentColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let knowledgeId = selectedKnowledgeId, let item = model.knowledge.first(where: { $0.id == knowledgeId }) {
                HStack {
                    Button("返回笔记", systemImage: "chevron.left") { selectedKnowledgeId = nil }.buttonStyle(.borderless)
                    Spacer()
                }
                Text(item.topic).font(.title3.weight(.semibold)).textSelection(.enabled)
                Text("\(item.scope.label) · \(memoryNature(item.evidence, item.status)) · 修订 \(item.revision)")
                    .font(.caption).foregroundStyle(.secondary)
                MarkdownBlockView(text: item.conclusion) { code in model.copyNote(code, label: "代码块") }
                Text("适用条件：" + item.conditions).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                if !item.sources.isEmpty {
                    Divider()
                    Text("来源引用（在右侧检查器查看原文）").font(.caption).foregroundStyle(.secondary)
                    ForEach(Array(item.sources.enumerated()), id: \.offset) { index, source in
                        Button("查看来源 \(index + 1) · 记录 \(source.entry)") {
                            model.readSource(source, knowledge: item.id)
                        }
                        .disabled(!model.online || model.memoryReading)
                    }
                }
            } else if let page = model.memory?.page {
                if model.canBackNote {
                    HStack(spacing: 6) {
                        Button("返回上一笔记", systemImage: "chevron.left") { model.backNote() }.buttonStyle(.borderless)
                        Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        Text(page.path).font(.caption.weight(.medium))
                    }
                }
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(page.path).font(.headline).textSelection(.enabled)
                        Text(page.absolute).font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
                    }
                    Spacer()
                    Button("复制正文") { model.copyNote(page.text, label: page.from == 1 && page.complete ? "笔记正文" : "当前笔记片段") }.controlSize(.small)
                    Button("复制路径") { model.copyNote(page.absolute, label: "文件位置") }.controlSize(.small)
                }

                Divider()
                MarkdownBlockView(text: page.text) { code in model.copyNote(code, label: "代码块") }

                if page.next != nil {
                    Button("继续阅读笔记") { model.nextNote() }
                        .disabled(!model.online || model.memoryReading || model.memoryError != nil)
                        .id("memory:next-note")
                }

                if !page.links.isEmpty {
                    Divider()
                    Text("文内跳转与来源").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    ForEach(Array(page.links.enumerated()), id: \.offset) { index, link in
                        VStack(alignment: .leading, spacing: 2) {
                            Button(link.kind == "source" ? "查看来源记录：\(link.label)" : link.label) {
                                model.followNoteLink(link, index: index)
                            }
                            .disabled(!model.online || model.memoryReading)
                            .id("memory:link:\(index)")
                            if link.kind == "unavailable" {
                                Text((link.target ?? "") + " · " + (link.reason ?? "")).font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            } else if model.memoryReading {
                ProgressView("正在读取笔记…")
            } else {
                Text("选择左侧笔记文件或适用知识查看正文；在终端使用 /memory 可编辑。").font(.callout).foregroundStyle(.secondary)
            }

            if let error = model.memoryError {
                Text(error).font(.caption).foregroundStyle(MagicStyle.danger)
            }
        }
    }

    private var inspectorPanel: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text("检查器").font(.headline)
                    Spacer()
                    Button { model.inspectorVisible = false } label: { Image(systemName: "xmark") }.buttonStyle(.plain)
                }

                if let node = model.selectedWorkNode {
                    WorkNodeInspectorCard(
                        node: node,
                        onClear: { model.selectWorkNode(nil) },
                        onOpenMemberSession: { session in model.chooseMember(session) }
                    )
                }

                if model.showingSource {
                    SettingsCard(title: "来源记录") {
                        HStack {
                            Button("收起当前片段") { model.backSource() }.controlSize(.small)
                            Spacer()
                            if let page = model.materialPages.last, page.next != nil {
                                Button("继续阅读") { model.nextSource() }.controlSize(.small).disabled(!model.online || model.memoryReading)
                            }
                        }
                        if let page = model.materialPages.last {
                            Text(memorySpeaker(page.speaker) == memoryKind(page.kind) ? memorySpeaker(page.speaker) : memorySpeaker(page.speaker) + " · " + memoryKind(page.kind))
                                .font(.caption.weight(.semibold)).foregroundStyle(MagicStyle.accent)
                            MarkdownBlockView(text: page.text) { code in model.copyNote(code, label: "代码块") }
                            Text(page.complete ? "已读至材料末尾" : "当前为节选").font(.caption2).foregroundStyle(.secondary)
                        } else if model.memoryReading {
                            ProgressView("正在读取来源…")
                        }
                        if let error = model.memoryError {
                            Text(error).font(.caption).foregroundStyle(MagicStyle.danger)
                            Button("重试") { model.retrySource() }.controlSize(.small)
                        }
                    }
                }

                if let row = model.selected {
                    SettingsCard(title: "会话信息") {
                        if let origin = row.origin ?? model.work(for: row.id, nodeId: row.remoteNodeId)?.origin, origin.isRemote {
                            LabeledContent("所在节点") {
                                Text(origin.nodeName)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(MagicStyle.accent)
                            }
                            if let nodeId = origin.nodeId {
                                LabeledContent("节点 ID") {
                                    Text(String(nodeId.prefix(12)) + "…")
                                        .font(.caption.monospaced())
                                        .textSelection(.enabled)
                                        .help(nodeId)
                                }
                            }
                            LabeledContent("远端数据位置") {
                                Text(origin.dataLocation)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                                    .truncationMode(.middle)
                                    .textSelection(.enabled)
                            }
                        } else {
                            LabeledContent("所在节点", value: "本机")
                        }
                        LabeledContent("会话 ID") {
                            Text(row.id).font(.caption.monospaced()).textSelection(.enabled)
                        }
                        if let gitLabel = model.work(for: row.id, nodeId: row.remoteNodeId)?.git?.displayLabel {
                            LabeledContent("Git 分支", value: gitLabel)
                        }
                        LabeledContent("纯净命令") {
                            Button(model.selected?.isRemote == true ? "复制跨节点恢复命令" : "复制 magic resume") { model.copySelected() }.controlSize(.small).disabled(!model.online)
                        }
                    }
                }

                if let evidencePaths = appModel?.evidencePaths, !evidencePaths.isEmpty {
                    SettingsCard(title: "本机 Entry 证据目录（evidencePaths）") {
                        if model.selected?.isRemote == true {
                            Text("以下路径属于本机 Entry Engine，不代表当前远端节点的磁盘路径。")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        ForEach(evidencePaths, id: \.self) { path in
                            HStack(alignment: .top, spacing: 6) {
                                Text(path).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle)
                                Spacer()
                                Button { appModel?.copyText(path) } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.borderless)
                                if model.selected?.isRemote != true {
                                    Button { revealSettingPath(path) } label: { Image(systemName: "folder") }.buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                }

                if let appModel, appModel.diagnostics.debugMode {
                    SettingsCard(title: "运行诊断（调试模式）") {
                        LabeledContent("连接阶段", value: appModel.phase.text)
                        if let identity = appModel.identity {
                            LabeledContent("服务实例", value: String(identity.serviceInstance.prefix(12)))
                        }
                        if let revision = appModel.projection?.revision {
                            LabeledContent("投影修订", value: "\(revision)")
                        }
                        if !appModel.logDirectory.isEmpty {
                            SettingsPath(label: "日志目录", path: appModel.logDirectory) { appModel.copyText(appModel.logDirectory) }
                        }
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(MagicStyle.canvas)
    }

    private func memoryKind(_ kind: String) -> String {
        ["user": "用户", "assistant": "助手", "tool-call": "工具调用", "tool-result": "工具结果", "agent-message": "协作消息", "summary": "会话摘要", "system-notice": "系统通知"][kind] ?? kind
    }

    private func memorySpeaker(_ speaker: String) -> String {
        speaker.hasPrefix("agent:") ? "协作成员 " + speaker.dropFirst(6) : memoryKind(speaker)
    }

    private func memoryNature(_ evidence: String, _ status: String) -> String {
        let nature = ["fact": "事实", "hypothesis": "假设", "unresolved": "未决"][evidence] ?? evidence
        let state = ["active": "有效", "resolved": "已解决", "invalid": "失效", "pending": "待确认", "forgotten": "已遗忘"][status] ?? status
        return nature + " · " + state
    }
}

private struct HistoryRow: View {
    let entry: HistoryEntry
    let targeted: Bool
    var copyCode: ((String) -> Void)?
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if entry.kind == "assistant" { MagicBrandIcon(size: 22) }
                else {
                    MagicIcon(
                        name: entry.kind == "user" ? "person" : entry.kind.hasPrefix("tool-") ? "wrench.and.screwdriver" : entry.kind == "agent-message" ? "person.2" : "text.alignleft",
                        size: 22
                    )
                }
                Text(["user": "你", "assistant": "Magic Code", "tool-call": "工具调用", "tool-result": "工具结果", "agent-message": "协作消息", "summary": "摘要"][entry.kind] ?? entry.kind)
                    .font(.callout.weight(.medium))
                if targeted { MagicBadge(text: "提醒来源") }
                Spacer()
                if entry.kind.hasPrefix("tool-") && !targeted {
                    Button(expanded ? "收起" : "展开") { expanded.toggle() }
                        .buttonStyle(.borderless)
                        .font(.caption)
                }
            }

            if entry.kind.hasPrefix("tool-") && !targeted && !expanded {
                Text(entry.text.replacingOccurrences(of: "\n", with: " "))
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .onTapGesture { expanded = true }
            } else if entry.kind == "assistant" || entry.kind == "summary" || entry.kind == "agent-message" {
                MarkdownBlockView(text: entry.text, copyAction: copyCode)
            } else {
                Text(entry.text).font(.callout).lineSpacing(4).textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(targeted ? MagicStyle.accent.opacity(0.08) : MagicStyle.surface, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(targeted ? MagicStyle.accent.opacity(0.4) : MagicStyle.border))
    }
}
