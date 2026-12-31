import MagicKit
import Network
import SwiftUI

enum MobileLink: Equatable {
    case session(DesktopTarget), report(DesktopTarget), schedule(DesktopTarget)

    init?(_ url: URL) {
        guard url.scheme == "magiccode", let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              !url.lastPathComponent.isEmpty else { return nil }
        let target = DesktopTarget(url.lastPathComponent, nodeId: parts.queryItems?.first { $0.name == "node" }?.value)
        switch url.host {
        case "session": self = .session(target)
        case "report": self = .report(target)
        case "schedule": self = .schedule(target)
        default: return nil
        }
    }
}

extension NativeSession {
    var key: DesktopTarget { DesktopTarget(id, nodeId: origin?.nodeId) }
}

extension CompanionReport {
    var key: DesktopTarget { DesktopTarget(id, nodeId: nodeId) }
}

extension CompanionSchedule {
    var key: DesktopTarget { DesktopTarget(id, nodeId: nodeId) }
}

private extension CompanionWorkspace {
    var draftKey: DesktopTarget { DesktopTarget(path, nodeId: nodeId) }
}

enum MobileSheet: String, Identifiable {
    case settings, inbox, schedules, workspace
    var id: String { rawValue }
}

enum Artifact: Identifiable {
    case patch(FilePatch), log(RichStep)
    var id: String {
        switch self {
        case .patch(let patch): "diff:\(patch.path ?? "")"
        case .log(let step): "log:\(step.id)"
        }
    }
}

@Observable @MainActor final class MobileModel {
    @MainActor private struct EngineUIState {
        var session: DesktopTarget?
        var openedReport: CompanionReport?
        var workspace: CompanionWorkspace?
        var schedule: DesktopTarget?
        var draft: MobileDraft
        var drafts: [DesktopTarget: MobileDraft] = [:]
        var unsent: [DesktopTarget?: MobileDraft] = [:]
        var collapsedProjects = Set<DesktopTarget>()
        var searchResults = [NativeSession]()
        var selectedResult: NativeSession?
        var inspected: NativeWork?
    }

    let store = CompanionStore()
    @ObservationIgnored private let offlineCache: OfflineCacheStore?
    @ObservationIgnored private let loadCatalog: () throws -> PairedEngineCatalog
    @ObservationIgnored private let saveCatalog: (PairedEngineCatalog) throws -> Void
    @ObservationIgnored private let resolver: BonjourEngineResolver?
    @ObservationIgnored private var uiStates: [String: EngineUIState] = [:]
    @ObservationIgnored private var switchTask: Task<Void, Never>?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    @ObservationIgnored private var lastPathSignature: String?
    @ObservationIgnored private let monitorQueue = DispatchQueue(label: "com.magiccode.mobile-network-monitor")

    var engines: [PairedEngine] = []
    var activeNodeId: String?
    var activeEngine: PairedEngine? {
        engines.first { $0.nodeId == activeNodeId } ?? engines.first
    }
    var invite: CompanionInvite? {
        get { activeEngine?.invite }
        set {
            guard let newValue else {
                if let active = activeEngine { removeEngine(active.nodeId) }
                return
            }
            var catalog = PairedEngineCatalog(activeNodeId: activeNodeId, engines: engines)
            catalog.upsert(PairedEngine(invite: newValue), makeActive: true)
            engines = catalog.engines
            activeNodeId = catalog.activeNodeId
        }
    }
    var addingEngine = false
    var pendingAddEngine = false
    var preselectedNearbyHost: DiscoveredNearbyHost?
    var sheet: MobileSheet?
    var drawer = false
    var collapsedProjects = Set<DesktopTarget>()
    var artifact: Artifact?
    var draft = MobileDraft()
    private var drafts: [DesktopTarget: MobileDraft] = [:]
    // nil 对应选择工作区前输入的草稿。
    private var unsent: [DesktopTarget?: MobileDraft] = [:]
    var hasDraft: Bool { !draft.isEmpty || drafts.values.contains { !$0.isEmpty } || !unsent.isEmpty || store.hasFeedbackDraft }
    var hasUnassignedDraft: Bool { unsent[nil] != nil }

    func workspaceDraft(in space: CompanionWorkspace) -> MobileDraft? {
        if workspace?.draftKey == space.draftKey { return draft.isEmpty ? nil : draft }
        return unsent[space.draftKey]
    }

    var session: DesktopTarget?
    private var openedReport: CompanionReport?
    var report: CompanionReport? {
        // 转正后才会进入会话目录。单计划记录可能不在收件箱最近一页。
        row == nil ? openedReport : nil
    }
    var workspace: CompanionWorkspace?
    private(set) var streamJump = 0
    var schedule: DesktopTarget?
    var undo: CompanionReport?
    var linkedReport: DesktopTarget?
    private var inspected: NativeWork?
    private var expiry: Task<Void, Never>?

    var searchResults = [NativeSession]()
    private var selectedResult: NativeSession?
    var row: NativeSession? {
        searchResults.first { $0.key == session } ?? selectedResult ?? store.sessions.first { $0.key == session }
    }
    func title(_ lang: MagicLanguage) -> String? { report?.title ?? row?.displayTitle(lang) ?? work?.title }
    var work: NativeWork? {
        guard let session else { return nil }
        return work(for: session) ?? inspected
    }
    func work(for key: DesktopTarget) -> NativeWork? {
        store.projection?.works.first {
            $0.session == key.id && ($0.origin?.nodeId ?? store.identity?.nodeId) == (key.nodeId ?? store.identity?.nodeId)
        }
    }

    var node: String? { session?.nodeId ?? workspace?.nodeId }
    var roots: [String] {
        if let report { return [report.workspace] }
        return work?.workspace ?? row?.workspace ?? workspace.map { [$0.path] } ?? []
    }
    var location: String {
        let origin = work?.origin ?? row?.origin
        let name = report?.nodeName ?? (origin?.isRemote == true ? origin?.nodeName : nil) ?? workspace?.nodeName
        return store.workspaceLabel(roots.first, nodeId: node, name: name)
    }
    var pending: [NativeWork] { store.needsAttention }
    var hasFault: Bool { (store.projection?.scheduleSummary?.faultedCount ?? 0) > 0 }
    var unreadCount: Int { Int(store.projection?.scheduleSummary?.unreadCount ?? 0) + pending.count }

    init(offlineCache: OfflineCacheStore? = OfflineCacheStore(),
         loadCatalog: @escaping () throws -> PairedEngineCatalog = PairingKeychain.loadCatalog,
         saveCatalog: @escaping (PairedEngineCatalog) throws -> Void = PairingKeychain.saveCatalog,
         resolver: BonjourEngineResolver? = BonjourEngineResolver()) {
        self.offlineCache = offlineCache
        self.loadCatalog = loadCatalog
        self.saveCatalog = saveCatalog
        self.resolver = resolver
        store.offlineCache = offlineCache
        store.onEndpointResolved = { [weak self] nodeId, endpoint, name in
            Task { @MainActor [weak self] in
                self?.handleEndpointResolved(nodeId: nodeId, endpoint: endpoint, name: name)
            }
        }
    }

    isolated deinit {
        pathMonitor?.cancel()
        switchTask?.cancel()
        expiry?.cancel()
    }

    func loadInitialEngines() async {
        do {
            let catalog = try loadCatalog()
            engines = catalog.engines
            activeNodeId = catalog.activeNodeId ?? catalog.engines.first?.nodeId
        } catch {
            store.error = error.localizedDescription
            return
        }
        guard let active = activeEngine else { return }
        activeNodeId = active.nodeId
        let targetId = active.nodeId
        await store.hydrateOfflineCache(for: targetId)
        guard activeNodeId == targetId else { return }
        connectActiveEngine()
    }

    func connectActiveEngine() {
        guard let active = activeEngine else { return }
        store.connect(engine: active, resolver: resolver)
    }

    func switchEngine(to nodeId: String) {
        guard let targetId = prepareEngineSwitch(to: nodeId) else { return }
        switchTask = Task {
            await store.hydrateOfflineCache(for: targetId)
            guard !Task.isCancelled, self.activeNodeId == targetId else { return }
            self.connectActiveEngine()
        }
    }

    func switchEngineNow(to nodeId: String) async {
        guard let targetId = prepareEngineSwitch(to: nodeId) else { return }
        await store.hydrateOfflineCache(for: targetId)
        guard activeNodeId == targetId else { return }
        connectActiveEngine()
    }

    func openAddEngine(preselected: DiscoveredNearbyHost? = nil) {
        preselectedNearbyHost = preselected
        drawer = false
        if sheet != nil {
            pendingAddEngine = true
            sheet = nil
        } else {
            addingEngine = true
        }
    }

    func addOrUpdateEngineThrowing(_ engine: PairedEngine, alreadyConnected: Bool = false) throws {
        let previousNodeId = activeEngine?.nodeId
        var catalog = PairedEngineCatalog(activeNodeId: activeNodeId, engines: engines)
        catalog.upsert(engine, makeActive: true)
        try saveCatalog(catalog)
        if let previousNodeId, previousNodeId != engine.nodeId {
            saveUIState(for: previousNodeId)
        }
        engines = catalog.engines
        activeNodeId = catalog.activeNodeId
        if previousNodeId != engine.nodeId {
            switchTask?.cancel()
            switchTask = nil
            clearTransientState()
            restoreUIState(for: engine.nodeId)
        }
        if !alreadyConnected {
            let targetId = engine.nodeId
            switchTask = Task {
                await store.hydrateOfflineCache(for: targetId)
                guard !Task.isCancelled, self.activeNodeId == targetId else { return }
                self.connectActiveEngine()
            }
        }
    }

    func addOrUpdateEngine(_ engine: PairedEngine, alreadyConnected: Bool = false) {
        do {
            try addOrUpdateEngineThrowing(engine, alreadyConnected: alreadyConnected)
        } catch {
            store.error = error.localizedDescription
        }
    }

    func removeEngine(_ nodeId: String) {
        guard performRemoveEngine(nodeId, startNext: true) != nil else { return }
        if let offlineCache {
            Task { await offlineCache.removeGateway(nodeId) }
        }
    }

    func removeEngineNow(_ nodeId: String) async {
        guard let removedActive = performRemoveEngine(nodeId, startNext: false) else { return }
        if let offlineCache {
            await offlineCache.removeGateway(nodeId)
        }
        if removedActive, let active = activeEngine {
            let targetId = active.nodeId
            await store.hydrateOfflineCache(for: targetId)
            guard activeNodeId == targetId else { return }
            connectActiveEngine()
        }
    }

    func startNetworkMonitor() {
        guard pathMonitor == nil else { return }
        lastPathSignature = nil
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces
                .map { "\($0.type):\($0.name)" }
                .sorted()
                .joined(separator: ",")
            let signature = "\(path.status)|\(interfaces)|\(path.isExpensive)|\(path.isConstrained)"
            let satisfied = (path.status == .satisfied)
            Task { @MainActor [weak self] in
                guard let self, self.pathMonitor === monitor else { return }
                guard let previous = self.lastPathSignature else {
                    self.lastPathSignature = signature
                    return
                }
                guard signature != previous else { return }
                self.lastPathSignature = signature
                guard satisfied, self.activeEngine != nil, !self.store.pairingRejected else { return }
                if !self.store.connected {
                    self.connectActiveEngine()
                } else {
                    Task { await self.store.refreshSessions() }
                }
            }
        }
        monitor.start(queue: monitorQueue)
    }

    func stopNetworkMonitor() {
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPathSignature = nil
    }

    private func prepareEngineSwitch(to nodeId: String) -> String? {
        if nodeId == activeNodeId {
            drawer = false
            return nil
        }
        guard let target = engines.first(where: { $0.nodeId == nodeId }) else { return nil }
        if let previous = activeEngine?.nodeId {
            saveUIState(for: previous)
        }
        var catalog = PairedEngineCatalog(activeNodeId: activeNodeId, engines: engines)
        catalog.setActive(target.nodeId)
        engines = catalog.engines
        activeNodeId = catalog.activeNodeId
        persistCatalog(catalog)
        restoreUIState(for: target.nodeId)
        drawer = false
        clearTransientState()
        switchTask?.cancel()
        switchTask = nil
        store.disconnect()
        return target.nodeId
    }

    private func performRemoveEngine(_ nodeId: String, startNext: Bool) -> Bool? {
        guard engines.contains(where: { $0.nodeId == nodeId }) else { return nil }
        let removingActive = (activeEngine?.nodeId == nodeId)
        if removingActive {
            switchTask?.cancel()
            switchTask = nil
            store.forgetPairing()
        }
        uiStates.removeValue(forKey: nodeId)
        var catalog = PairedEngineCatalog(activeNodeId: activeNodeId, engines: engines)
        catalog.remove(nodeId: nodeId)
        engines = catalog.engines
        activeNodeId = catalog.activeNodeId
        persistCatalog(catalog)
        if removingActive {
            clearTransientState()
            if let next = activeEngine {
                restoreUIState(for: next.nodeId)
                if startNext {
                    let targetId = next.nodeId
                    switchTask = Task {
                        await store.hydrateOfflineCache(for: targetId)
                        guard !Task.isCancelled, self.activeNodeId == targetId else { return }
                        self.connectActiveEngine()
                    }
                }
            } else {
                sheet = nil
                resetCurrentUIState()
            }
        }
        return removingActive
    }

    private func handleEndpointResolved(nodeId: String, endpoint: String, name: String?) {
        var catalog = PairedEngineCatalog(activeNodeId: activeNodeId, engines: engines)
        guard catalog.engines.contains(where: { $0.nodeId == nodeId }) else { return }
        catalog.updateEndpoint(nodeId: nodeId, primary: endpoint, name: name,
                               connectedAt: Date.now.timeIntervalSince1970 * 1000)
        engines = catalog.engines
        activeNodeId = catalog.activeNodeId
        persistCatalog(catalog)
    }

    private func persistCatalog(_ catalog: PairedEngineCatalog) {
        do { try saveCatalog(catalog) }
        catch { store.error = error.localizedDescription }
    }

    private func saveUIState(for nodeId: String) {
        uiStates[nodeId] = EngineUIState(
            session: session,
            openedReport: openedReport,
            workspace: workspace,
            schedule: schedule,
            draft: draft,
            drafts: drafts,
            unsent: unsent,
            collapsedProjects: collapsedProjects,
            searchResults: searchResults,
            selectedResult: selectedResult,
            inspected: inspected
        )
    }

    private func restoreUIState(for nodeId: String) {
        guard let saved = uiStates[nodeId] else {
            resetCurrentUIState()
            return
        }
        session = saved.session
        openedReport = saved.openedReport
        workspace = saved.workspace
        schedule = saved.schedule
        draft = saved.draft
        drafts = saved.drafts
        unsent = saved.unsent
        collapsedProjects = saved.collapsedProjects
        searchResults = saved.searchResults
        selectedResult = saved.selectedResult
        inspected = saved.inspected
    }

    private func resetCurrentUIState() {
        session = nil
        openedReport = nil
        workspace = nil
        schedule = nil
        draft = MobileDraft()
        drafts.removeAll()
        unsent.removeAll()
        collapsedProjects.removeAll()
        searchResults = []
        selectedResult = nil
        inspected = nil
    }

    private func clearTransientState() {
        expiry?.cancel()
        expiry = nil
        undo = nil
        linkedReport = nil
        artifact = nil
    }

    func present(_ page: MobileSheet) {
        linkedReport = nil
        drawer = false
        sheet = page
    }

    private func saveDraft() {
        guard !draft.isEmpty || draft.switchingTier != nil else { return }
        if let session { drafts[session] = draft }
        else { unsent[workspace?.draftKey] = draft }
    }

    func open(_ key: DesktopTarget, report: CompanionReport? = nil) {
        drawer = false
        sheet = nil
        artifact = nil
        if key != session {
            saveDraft()
            draft = drafts.removeValue(forKey: key) ?? MobileDraft()
            inspected = nil
            selectedResult = nil
        }
        if let result = searchResults.first(where: { $0.key == key }) { selectedResult = result }
        session = key
        if let row { collapsedProjects.remove(row.projectKey) }
        workspace = nil
        openedReport = report
        linkedReport = nil
    }

    func submitted(_ key: DesktopTarget, draft: MobileDraft, accepted: Bool) {
        if self.draft !== draft {
            if let entry = unsent.first(where: { $0.value === draft }) {
                if !accepted {
                    // 新会话可能先于首条消息回执出现在侧栏。已有后续草稿时，首条原文仍留在工作区。
                    if session == key || drafts[key] != nil { return }
                    draft.tier = nil
                    drafts[key] = draft
                }
                unsent[entry.key] = nil
            } else if accepted, drafts[key] === draft { drafts[key] = nil }
            return
        }
        if session == nil {
            session = key
            if let workspace { collapsedProjects.remove(workspace.draftKey) }
            workspace = nil
            draft.tier = nil
        }
        guard accepted else { return }
        openedReport = nil
        streamJump += 1
        draft.text = ""
        draft.attachments = []
        draft.insert = false
    }

    func isCurrent(_ space: CompanionWorkspace?) -> Bool {
        space?.nodeId == node && space?.path == roots.first
    }

    func startNewChat() {
        guard session != nil, let path = roots.first, !path.isEmpty else { present(.workspace); return }
        if let current = store.workspaces.first(where: { isCurrent($0) }) {
            newSession(in: current)
        } else if let name = report?.nodeName ?? work?.origin?.nodeName ?? row?.origin?.nodeName {
            // 最近工作区列表有数量上限，也可能尚未包含刚从终端打开的项目。
            newSession(in: .init(path: path, label: URL(fileURLWithPath: path).lastPathComponent,
                                 source: .recent, nodeId: node, nodeName: name))
        } else { present(.workspace) }
    }

    func newSession(in space: CompanionWorkspace?, keepInput: Bool = false) {
        let saved = unsent.removeValue(forKey: space?.draftKey)
        if keepInput, saved == nil, isCurrent(space) {
            sheet = nil
            return
        }
        // 首次指定工作区时直接带入输入。若目标已有草稿，原输入仍可单独恢复。
        if session != nil || saved != nil || (keepInput && workspace != nil) { saveDraft() }
        if let saved {
            draft = saved
        } else {
            let next = MobileDraft()
            if keepInput && !draft.sending {
                next.text = draft.text
                if session == nil {
                    next.tier = draft.tier
                    next.attachments = draft.attachments.filter { if case .capability = $0 { return true }; return false }
                }
            }
            draft = next
        }
        selectedResult = nil
        inspected = nil
        session = nil
        openedReport = nil
        linkedReport = nil
        artifact = nil
        sheet = nil
        drawer = false
        workspace = space
    }

    func show(_ item: CompanionReport) {
        let key = DesktopTarget(item.sessionId, nodeId: item.nodeId)
        open(key, report: item.inboxStatus == .promoted || item.outcome == .running ? nil : item)
        streamJump += 1
    }

    func route(_ link: MobileLink) {
        switch link {
        case .session(let key):
            open(key)
            streamJump += 1
        case .report(let key):
            if let report, report.key == key { show(report) }
            else { linkedReport = key }
        case .schedule(let key):
            schedule = key
            present(.schedules)
        }
    }

    func updateDirectory(_ rows: [NativeSession], composing: Bool = false) {
        if let selectedResult, rows.contains(where: { $0.key == selectedResult.key }) {
            self.selectedResult = nil
        }
        if linkedReport == nil, workspace == nil, session == nil, sheet != .workspace,
           draft.isEmpty, draft.dictation == nil, !composing {
            session = rows.first?.key
        }
    }

    func resolveReport(_ key: DesktopTarget, language: MagicLanguage) async {
        do {
            let result = try await store.rpc(.companionReport(.init(request: UUID().uuidString,
                nodeId: key.nodeId, runId: key.id)))
            try Task.checkCancellation()
            if linkedReport != key {
                guard report?.key == key else { return }
                openedReport = result.report?.inboxStatus == .promoted ? nil : result.report
                return
            }
            linkedReport = nil
            if let item = result.report {
                show(item)
            } else { store.error = language("找不到这份战报", "Report not found") }
        } catch {
            if Task.isCancelled { return }
            if linkedReport == key { linkedReport = nil }
            store.error = error.localizedDescription
        }
    }

    func inspect() async {
        guard let session, report == nil, work(for: session) == nil else { return }
        do {
            let result = try await store.call(.nativeInspect(.init(request: UUID().uuidString, session: session.id, nodeId: session.nodeId)))
            if case .nativeInspected(let response) = result, self.session == session {
                inspected = response.work
                if let error = response.error { store.error = error }
            }
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }

    func archive(_ item: CompanionReport, restore: Bool = false) {
        Task {
            do {
                _ = try await store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: item.nodeId,
                    command: .scheduleInboxSetStatus(.init(runId: item.id, status: restore ? .unread : .archived)))))
                expiry?.cancel()
                undo = restore ? nil : item
                if !restore {
                    expiry = Task {
                        try? await Task.sleep(for: .seconds(4))
                        if !Task.isCancelled { undo = nil }
                    }
                }
            } catch { store.error = error.localizedDescription }
        }
    }
}
