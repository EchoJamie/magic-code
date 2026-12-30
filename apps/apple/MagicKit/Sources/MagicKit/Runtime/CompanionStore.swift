import Foundation
import Observation

/// Session, report and schedule IDs are only unique within their source node.
public struct DesktopTarget: Hashable, Sendable {
    public let id: String
    public let nodeId: String?

    public init(_ id: String, nodeId: String?) {
        self.id = id
        self.nodeId = nodeId
    }
}

extension NativeProjection {
    public var directoryNodes: Set<String> {
        guard let cluster else { return [] }
        var nodes = Set(cluster.peers.filter { $0.state == .online }.map(\.nodeId))
        if let id = cluster.nodeId { nodes.insert(id) }
        return nodes
    }
}

extension NativeWork {
    public var acceptsFollowUp: Bool {
        // 小组状态汇总所有成员，输入区的插入与停止只作用于协调者。
        if let coordinator = members?.first(where: { $0.session == session }) {
            return coordinator.state == .running
        }
        return state == .running || state == .waiting && pendingQuestion != nil
    }
}

extension ChoiceInputQuestion {
    var feedbackKey: DesktopTarget { DesktopTarget(requestId, nodeId: nodeId) }
}

// 本机引擎启停时，同一远端的审批会在菜单栏连接和工作台直连之间转移。
@Observable @MainActor
final class ApprovalDrafts {
    var entries: [DesktopTarget: String] = [:]
    private var source: String?
    var hasText: Bool { entries.values.contains { !$0.isEmpty } }

    func select(_ source: String?) {
        if self.source != source { entries.removeAll() }
        self.source = source
    }
}

@Observable @MainActor
public final class CompanionStore {
    public private(set) var identity: ServiceIdentity?
    public private(set) var projection: NativeProjection?
    public private(set) var sessions: [NativeSession] = []
    public private(set) var schedules: [CompanionSchedule] = []
    public private(set) var workspaces: [CompanionWorkspace] = []
    public private(set) var workspaceNote: String?
    public private(set) var scheduleNote: String?
    public private(set) var isRemote = false
    public var connected: Bool { identity != nil }
    private let pairedDrafts: ApprovalDrafts
    #if os(macOS)
    private let localDrafts = ApprovalDrafts()
    var feedback: ApprovalDrafts { isRemote ? pairedDrafts : localDrafts }
    public var hasPairedFeedbackDraft: Bool { pairedDrafts.hasText }
    public var hasLocalFeedbackDraft: Bool { localDrafts.hasText }
    public var hasFeedbackDraft: Bool { localDrafts.hasText || pairedDrafts.hasText }
    #else
    var feedback: ApprovalDrafts { pairedDrafts }
    public var hasFeedbackDraft: Bool { pairedDrafts.hasText }
    #endif
    public let notice = TransientNotice()
    public var error: String? {
        get { notice.isError ? notice.text : nil }
        set {
            if let newValue { notice.show(newValue, isError: true) }
            else { notice.clear() }
        }
    }

    @ObservationIgnored public var onDisconnect: (() -> Void)?
    @ObservationIgnored public var onProjection: ((NativeProjection) -> Void)?
    private var transport: CompanionTransport?
    public var connecting: Bool { transport != nil && !connected }
    public private(set) var pairingRejected = false
    public private(set) var cacheSource: String?
    @ObservationIgnored private var welcome: CheckedContinuation<Void, Error>?
    @ObservationIgnored private var handshake: Task<Void, Never>?
    @ObservationIgnored private var pending: [String: CheckedContinuation<CompanionResponse, Error>] = [:]

    public var needsAttention: [NativeWork] {
        projection?.works.filter {
            $0.pendingQuestion != nil || $0.currentNotice?.kind == .needsYou && $0.currentNotice?.unread == true
        } ?? []
    }

    public init() { pairedDrafts = ApprovalDrafts() }

    #if os(macOS)
    public init(directFrom sentinel: CompanionStore) {
        pairedDrafts = sentinel.pairedDrafts
        isReadingReports = sentinel.isReadingReports
    }

    public private(set) var reports: [CompanionReport] = []
    public private(set) var reportNotes: [ScheduleInboxStatus: String] = [:]
    public private(set) var nextReports: [ScheduleInboxStatus: CompanionRunCursor] = [:]
    @ObservationIgnored public var onSchedules: (([CompanionSchedule]) -> Void)?
    @ObservationIgnored public var isReadingReports: ((CompanionStore, ScheduleInboxStatus) -> Bool)?
    @ObservationIgnored private var refreshing: Task<Void, Never>?
    @ObservationIgnored public var onSourceChange: (() -> Void)?
    @ObservationIgnored private var local: LocalEngine?
    @ObservationIgnored private var localBase: String?
    @ObservationIgnored private var localNode: String?
    @ObservationIgnored public var viewedReports: [DesktopTarget: [RichBlock]] = [:]

    public func canAccessReport(nodeId: String?) -> Bool {
        connected && (!isRemote || nodeId != nil)
    }

    private func selectLocal(_ base: String) {
        guard localBase != base else { return }
        localDrafts.select(base)
        if !isRemote { selectSource(base) }
        localBase = base
        localNode = nil
        reports = []
        viewedReports.removeAll()
    }

    // 本机统一用 nil 寻址；即使两台机器分配了相同的 session / run ID 也不能混用。
    func replaceReports(_ rows: [CompanionReport], localNode: String?, directNode: String?, append: Bool = false) {
        var merged = append ? reports : reports.filter { directNode != nil && $0.nodeId == nil }
        for var row in rows {
            if let directNode {
                if let localNode, row.nodeId == localNode { continue }
                row.nodeId = row.nodeId ?? directNode
            } else if row.nodeId == localNode {
                row.nodeId = nil
            }
            merged.append(row)
        }
        reports = merged.sorted { $0.startedAt > $1.startedAt }
        let visible = Set(merged.map { DesktopTarget($0.id, nodeId: $0.nodeId) })
        viewedReports = viewedReports.filter { visible.contains($0.key) }
    }

    public func configureLocal(executable: URL, home: URL, parent: URL? = nil) {
        selectLocal((parent ?? home).appending(path: ".magic").standardizedFileURL.path)
        local = LocalEngine(executable: executable, home: home, parent: parent)
    }

    public func connect(record: HostDiscovery) {
        selectLocal(URL(fileURLWithPath: record.base).standardizedFileURL.path)
        connect(CompanionTransport(record: record), source: record.base, remote: false)
    }

    public func connectAndWait(record: HostDiscovery) async throws {
        try Task.checkCancellation()
        connect(record: record)
        let link = transport
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { welcome = $0 }
        } onCancel: {
            Task { @MainActor in
                if self.transport === link && self.welcome != nil { self.disconnect() }
            }
        }
    }

    public func localCluster(_ action: ClusterAction? = nil) async throws -> (ClusterProjection, String?) {
        if !isRemote, let identity {
            guard let action else {
                guard let cluster = projection?.cluster else { throw URLError(.badServerResponse) }
                return (cluster, nil)
            }
            let request = CompanionRequest.nativeClusterAction(.init(
                request: UUID().uuidString, serviceInstance: identity.serviceInstance, action: action
            ))
            guard case .nativeClusterResult(let result) = try await call(request) else { throw URLError(.badServerResponse) }
            if let error = result.error { throw CompanionFailure(error) }
            return (result.projection, result.encodedInvite)
        }
        guard let local else { throw URLError(.notConnectedToInternet) }
        return try await local.cluster(action)
    }
    #endif

    public func pair(_ invite: CompanionInvite) async throws {
        try await pair(invite, save: PairingKeychain.save)
    }

    func pair(_ invite: CompanionInvite, save: (CompanionInvite) throws -> Void) async throws {
        let link = try CompanionTransport(invite: invite)
        do {
            let timeout = handshakeTimeout(link)
            defer { timeout.cancel() }
            let welcome = try await link.openInvite()
            try Task.checkCancellation()
            try save(invite)
            #if os(iOS)
            if identity?.nodeId != invite.nodeId { unregisterPush() }
            #endif
            connect(link, source: invite.nodeId, remote: true, established: welcome)
        } catch {
            link.close()
            throw error
        }
    }

    public func connect(invite: CompanionInvite) {
        do { connect(try CompanionTransport(invite: invite), source: invite.nodeId, remote: true) }
        catch { self.error = error.localizedDescription }
    }

    #if os(iOS)
    // 解绑立即生效。推送注销只发给即将关闭的旧连接，不等待它返回后再改当前配对。
    private func unregisterPush() {
        guard connected, let previous = transport else { return }
        transport = nil
        Task {
            try? await previous.send(.companionPushRegister(.init(request: UUID().uuidString)))
            previous.close()
        }
    }
    #endif

    public func forgetPairing() {
        pairedDrafts.select(nil)
        #if os(iOS)
        unregisterPush()
        #else
        if !isRemote { return }
        #endif
        disconnect()
        selectSource(nil)
        error = nil
    }

    func selectSource(_ source: String?, remote: Bool = false) {
        isRemote = remote
        if remote { pairedDrafts.select(source) }
        // 切换入口保留本机战报；直连机器的目录和会话不跨入口复用。
        guard source != cacheSource else { return }
        sessions = []
        schedules = []
        scheduleNote = nil
        workspaceNote = nil
        #if os(macOS)
        nextReports = [:]
        reportNotes = [:]
        onSourceChange?()
        reports.removeAll { $0.nodeId != nil }
        viewedReports = viewedReports.filter { $0.key.nodeId == nil }
        #endif
        workspaces = []
        cacheSource = source
    }

    private func handshakeTimeout(_ link: CompanionTransport) -> Task<Void, Never> {
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled else { return }
            if self?.transport === link { self?.lost(link, URLError(.timedOut)) }
            else { link.close() }
        }
    }

    private func connect(_ link: CompanionTransport, source: String, remote: Bool, established: CompanionResponseNativeWelcome? = nil) {
        disconnect()
        notice.clear()
        selectSource(source, remote: remote)
        transport = link
        if let established {
            accept(established)
        } else {
            handshake = handshakeTimeout(link)
        }
        Task { [weak self] in
            do {
                try await link.listen { [weak self] message in self?.receive(message, from: link) }
                self?.lost(link, URLError(.networkConnectionLost))
            } catch { self?.lost(link, error) }
        }
    }

    public func disconnect() {
        welcome?.resume(throwing: CancellationError())
        welcome = nil
        handshake?.cancel()
        #if os(macOS)
        refreshing?.cancel()
        refreshing = nil
        #endif
        transport?.close()
        transport = nil
        pairingRejected = false
        identity = nil
        projection = nil
        for waiter in pending.values { waiter.resume(throwing: URLError(.networkConnectionLost)) }
        pending.removeAll()
    }

    private func lost(_ link: CompanionTransport, _ failure: Error) {
        guard transport === link else { return }
        welcome?.resume(throwing: failure)
        welcome = nil
        disconnect()
        pairingRejected = (failure as? URLError)?.code == .userAuthenticationRequired
        if !pairingRejected { error = failure.localizedDescription }
        onDisconnect?()
    }

    private func accept(_ welcome: CompanionResponseNativeWelcome) {
        handshake?.cancel()
        error = nil
        identity = welcome.identity
        self.welcome?.resume()
        self.welcome = nil
        update(welcome.projection)
    }

    private func receive(_ message: CompanionResponse, from link: CompanionTransport) {
        guard transport === link else { return }
        switch message {
        case .nativeWelcome(let welcome):
            do { try link.check(welcome); accept(welcome) }
            catch { lost(link, error) }
        case .nativeProjection(let value):
            guard value.projection.serviceInstance == identity?.serviceInstance,
                  value.projection.revision > (projection?.revision ?? -1) else { return }
            update(value.projection)
        case .nativeError(let failure):
            if connected { error = failure.reason } else { lost(link, CompanionFailure(failure.reason)) }
        case .nativeStopped(let state) where state.phase == .accepted: break
        case .nativeEngineResult(let state) where state.phase == .accepted: break
        default:
            if let id = message.request { pending.removeValue(forKey: id)?.resume(returning: message) }
        }
    }

    public func send(_ request: CompanionRequest) {
        guard request.request == nil else { return }
        dispatch(request)
    }

    private func dispatch(_ request: CompanionRequest) {
        guard let transport, connected else { return }
        Task {
            do { try await transport.send(request) }
            catch { lost(transport, error) }
        }
    }

    public func call(_ request: CompanionRequest) async throws -> CompanionResponse {
        #if os(macOS)
        if isRemote {
            switch request {
            case .companionSchedule(let value) where value.nodeId == nil:
                if case .scheduleInboxSetStatus = value.command { throw URLError(.notConnectedToInternet) }
            case .companionSessionSubmit(let value) where value.nodeId == nil:
                throw URLError(.notConnectedToInternet)
            default: break
            }
        }
        #endif
        guard connected, let transport else { throw URLError(.notConnectedToInternet) }
        guard let id = request.request, pending[id] == nil else {
            throw CompanionFailure(MagicLanguage.system("请求标识缺失或正在使用", "Missing or duplicate request ID"))
        }
        if case .nativeQuestionAnswer(let value) = request, case .secretAuth = value.answer,
           isRemote || (value.nodeId != nil && value.nodeId != identity?.nodeId) {
            throw CompanionFailure(MagicLanguage.system("请在引擎所在的 Mac 上完成认证", "Authenticate on the Mac running the engine"))
        }
        if case .companionSettingsApply(let value) = request, case .prefsSet = value.action {
            throw CompanionFailure(MagicLanguage.system("客户端偏好仅在本机修改", "Client preferences are local to this device"))
        }
        try Task.checkCancellation()
        let timeout = Task {
            try await Task.sleep(for: .seconds(30))
            pending.removeValue(forKey: id)?.resume(throwing: URLError(.timedOut))
        }
        defer { timeout.cancel() }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { result in
                pending[id] = result
                dispatch(request)
            }
        } onCancel: {
            Task { @MainActor in
                if self.transport === transport {
                    self.pending.removeValue(forKey: id)?.resume(throwing: CancellationError())
                }
            }
        }
    }

    public func rpc(_ request: CompanionRequest, preferences: Bool = false) async throws -> CompanionResult {
        let localRequest: Bool?
        switch request {
        case .companionSettingsRead(let value): localRequest = value.nodeId == nil
        case .companionSettingsApply(let value): localRequest = value.nodeId == nil
        case .companionSettingsSearch(let value): localRequest = value.nodeId == nil
        default: localRequest = nil
        }
        #if os(macOS)
        if localRequest == true, preferences || !connected || isRemote {
            guard let local else { throw URLError(.notConnectedToInternet) }
            return try await local.call(request, preferences: preferences)
        }
        #endif
        guard !preferences else { throw URLError(.unsupportedURL) }
        guard case .companionResult(let result) = try await call(request) else { throw URLError(.badServerResponse) }
        // 设置错误可能同时附带可修复的快照，交给编辑页呈现。
        if case .companionSessionCreate = request, result.session != nil { return result }
        if let failure = result.error, localRequest == nil { throw CompanionFailure(failure) }
        return result
    }

    private func update(_ value: NativeProjection) {
        // 首次启用监听或签发邀请时，运行中的 Engine 才会生成节点身份。
        if let nodeId = value.cluster?.nodeId, identity?.nodeId != nodeId { identity?.nodeId = nodeId }
        let previous = projection
        let sourceChanged = previous?.directoryNodes != value.directoryNodes
        projection = value
        if !feedback.entries.isEmpty { reconcileFeedback(with: value) }
        onProjection?(value)
        #if os(macOS)
        if sourceChanged || previous?.scheduleSummary != value.scheduleSummary { refreshInbox() }
        #else
        if sourceChanged { Task { await refreshWorkspaces() } }
        #endif
    }

    func reconcileFeedback(with projection: NativeProjection) {
        feedback.entries = feedback.entries.filter { key, text in
            if projection.works.contains(where: { work in
                guard case .choiceInput(let question) = work.pendingQuestion else { return false }
                return question.feedbackKey == key
            }) { return true }
            // 对端重新上线早于它的工作列表抵达。此时还不知道审批是否已经结束。
            guard !text.isEmpty, let node = key.nodeId,
                  projection.cluster?.peers.contains(where: { $0.nodeId == node && $0.paired }) == true else { return false }
            return !projection.works.contains { $0.origin?.nodeId == node }
        }
    }

    public func refresh() async {
        #if os(macOS)
        refreshInbox()
        #endif
        async let directory: Void = refreshSessions()
        await refreshWorkspaces()
        await directory
        #if os(macOS)
        await refreshing?.value
        #endif
    }

    public func refreshSchedules() async {
        guard connected else { return }
        do {
            let result = try await rpc(.companionSchedule(.init(request: UUID().uuidString, command: .scheduleList(.init()))))
            try Task.checkCancellation()
            schedules = result.schedules ?? []
            scheduleNote = result.note
            #if os(macOS)
            onSchedules?(schedules)
            #endif
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    public func refreshSessions() async {
        guard let transport, connected else { return }
        do {
            let page = try await call(.nativeSessions(.init(request: UUID().uuidString)))
            guard !Task.isCancelled, self.transport === transport else { return }
            if case .nativeSessionsResult(let result) = page {
                if let rows = result.sessions { sessions = rows }
                if let failure = result.error { error = failure }
            }
        } catch {
            if !Task.isCancelled && self.transport === transport { self.error = error.localizedDescription }
        }
    }

    public func refreshWorkspaces() async {
        guard let transport, connected else { return }
        do {
            let roots = try await rpc(.companionWorkspaceList(.init(request: UUID().uuidString)))
            guard !Task.isCancelled, self.transport === transport else { return }
            workspaces = roots.workspaces ?? []
            workspaceNote = roots.note
        } catch {
            if !Task.isCancelled && self.transport === transport { workspaceNote = error.localizedDescription }
        }
    }

    #if os(macOS)
    public func refreshInbox() {
        guard let transport, connected else { return }
        refreshing?.cancel()
        refreshing = Task {
            async let catalog: Void = refreshSchedules()
            do {
                async let unread = refreshReports(.unread)
                async let archived = refreshReports(.archived)
                let (inbox, archive) = try await (unread, archived)
                guard !Task.isCancelled, self.transport === transport else { return }
                reportNotes[.unread] = inbox.note
                reportNotes[.archived] = archive.note
                nextReports[.unread] = inbox.nextRun
                nextReports[.archived] = archive.nextRun
                let rows = (inbox.runs ?? []) + (archive.runs ?? [])
                if !isRemote { localNode = identity?.nodeId }
                replaceReports(rows, localNode: localNode, directNode: isRemote ? identity?.nodeId : nil)
            } catch {
                if !Task.isCancelled && self.transport === transport { self.error = error.localizedDescription }
            }
            await catalog
        }
    }

    private func refreshReports(_ status: ScheduleInboxStatus) async throws -> CompanionResult {
        if isReadingReports?(self, status) == false { return try await scheduleRuns(status: status) }
        let count = reports.count { $0.inboxStatus == status && canAccessReport(nodeId: $0.nodeId) }
        return try await scheduleRuns(status: status, preserving: count)
    }
    #endif

    // 刷新仅重读已浏览的范围，滚动到底部时再取一页。
    func scheduleRuns(plan: CompanionSchedule? = nil, status: ScheduleInboxStatus? = nil,
                      after: CompanionRunCursor? = nil, preserving count: Int = 0) async throws -> CompanionResult {
        var query = CompanionRequestCompanionSchedule(request: UUID().uuidString, nodeId: plan?.nodeId,
            command: .scheduleRuns(.init(scheduleId: plan?.id, inboxStatus: status)), after: after)
        var result = try await rpc(.companionSchedule(query))
        while let next = result.nextRun, (result.runs?.count ?? 0) < count {
            query.request = UUID().uuidString
            query.after = next
            let page = try await rpc(.companionSchedule(query))
            result.runs?.append(contentsOf: page.runs ?? [])
            result.nextRun = page.nextRun
            result.note = result.note ?? page.note
        }
        return result
    }

    #if os(macOS)
    public func moreReports(_ status: ScheduleInboxStatus) async {
        await refreshing?.value
        guard let cursor = nextReports[status], connected else { return }
        do {
            let page = try await scheduleRuns(status: status, after: cursor)
            guard !Task.isCancelled, cursor == nextReports[status] else { return }
            nextReports[status] = page.nextRun
            reportNotes[status] = page.note
            replaceReports(page.runs ?? [], localNode: localNode, directNode: isRemote ? identity?.nodeId : nil, append: true)
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
    #endif

    isolated deinit { transport?.close() }
}
