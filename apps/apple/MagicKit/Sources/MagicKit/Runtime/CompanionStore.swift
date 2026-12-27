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

@Observable @MainActor
public final class CompanionStore {
    public private(set) var identity: ServiceIdentity?
    public private(set) var projection: NativeProjection?
    public private(set) var sessions: [NativeSession] = []
    public private(set) var reports: [CompanionReport] = []
    public private(set) var schedules: [CompanionSchedule] = []
    public private(set) var workspaces: [CompanionWorkspace] = []
    public private(set) var isRemote = false
    public var connected: Bool { identity != nil }
    public var error: String?

    @ObservationIgnored public var onDisconnect: (() -> Void)?
    @ObservationIgnored public var onProjection: ((NativeProjection) -> Void)?
    @ObservationIgnored public var onSchedules: (([CompanionSchedule]) -> Void)?
    @ObservationIgnored private var transport: CompanionTransport?
    @ObservationIgnored private var cacheSource: String?
    @ObservationIgnored private var welcome: CheckedContinuation<Void, Error>?
    @ObservationIgnored private var handshake: Task<Void, Never>?
    @ObservationIgnored private var refreshing: Task<Void, Never>?
    @ObservationIgnored private var pending: [String: CheckedContinuation<CompanionResponse, Error>] = [:]

    public init() {}

    #if os(macOS)
    @ObservationIgnored private var local: LocalEngine?
    @ObservationIgnored private var localBase: String?
    @ObservationIgnored private var localNode: String?
    @ObservationIgnored var viewedReports: [DesktopTarget: [RichEntry]] = [:]

    public func canAccessReport(nodeId: String?) -> Bool {
        connected && (!isRemote || nodeId != nil)
    }

    private func selectLocal(_ base: String) {
        guard localBase != base else { return }
        if !isRemote { selectSource(base) }
        localBase = base
        localNode = nil
        reports = []
        viewedReports.removeAll()
    }

    // 本机统一用 nil 寻址；即使两台机器分配了相同的 session / run ID 也不能混用。
    func replaceReports(_ rows: [CompanionReport], localNode: String?, directNode: String?) {
        var merged = directNode == nil ? [] : reports.filter { $0.nodeId == nil }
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
        let visible = Set(merged.map { DesktopTarget($0.sessionId, nodeId: $0.nodeId) })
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
    public func forgetPairing() {
        disconnect()
        selectSource(nil)
        error = nil
    }
    #endif

    private func selectSource(_ source: String?) {
        // 切换入口保留本机战报；直连机器的目录和会话不跨入口复用。
        guard source != cacheSource else { return }
        sessions = []
        schedules = []
        #if os(macOS)
        reports.removeAll { $0.nodeId != nil }
        viewedReports = viewedReports.filter { $0.key.nodeId == nil }
        #else
        reports = []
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
        selectSource(source)
        transport = link
        isRemote = remote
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
        refreshing?.cancel()
        refreshing = nil
        transport?.close()
        transport = nil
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
        error = failure.localizedDescription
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
        let reload = projection == nil || projection?.scheduleSummary != value.scheduleSummary || projection?.cluster != value.cluster
        projection = value
        onProjection?(value)
        if reload {
            #if os(macOS)
            refreshInbox()
            #else
            Task { await refresh() }
            #endif
        }
    }

    public func refresh() async {
        refreshInbox()
        await refreshDirectory()
        await refreshing?.value
    }

    public func refreshDirectory() async {
        guard let transport, connected else { return }
        do {
            async let directory = call(.nativeSessions(.init(request: UUID().uuidString)))
            async let workspace = rpc(.companionWorkspaceList(.init(request: UUID().uuidString)))
            let (page, roots) = try await (directory, workspace)
            guard !Task.isCancelled, self.transport === transport else { return }
            if case .nativeSessionsResult(let result) = page {
                if let rows = result.sessions { sessions = rows }
                if let failure = result.error { error = failure }
            }
            workspaces = roots.workspaces ?? []
            if let note = roots.note { error = note }
        } catch {
            if !Task.isCancelled && self.transport === transport { self.error = error.localizedDescription }
        }
    }

    public func refreshInbox() {
        guard let transport, connected else { return }
        refreshing?.cancel()
        refreshing = Task {
            do {
                async let catalog = schedule(.scheduleList(.init()))
                async let unread = schedule(.scheduleRuns(.init(inboxStatus: .unread)))
                async let archived = schedule(.scheduleRuns(.init(inboxStatus: .archived)))
                let (plans, inbox, archive) = try await (catalog, unread, archived)
                guard !Task.isCancelled, self.transport === transport else { return }
                schedules = plans.schedules ?? []
                onSchedules?(schedules)
                let rows = (inbox.runs ?? []) + (archive.runs ?? [])
                #if os(macOS)
                if !isRemote { localNode = identity?.nodeId }
                replaceReports(rows, localNode: localNode, directNode: isRemote ? identity?.nodeId : nil)
                #else
                reports = rows.sorted { $0.startedAt > $1.startedAt }
                #endif
                if let note = [plans, inbox, archive].compactMap(\.note).first { error = note }
            } catch {
                if !Task.isCancelled && self.transport === transport { self.error = error.localizedDescription }
            }
        }
    }

    private func schedule(_ command: ScheduleCommand) async throws -> CompanionResult {
        try await rpc(.companionSchedule(.init(request: UUID().uuidString, command: command)))
    }

    isolated deinit { transport?.close() }
}
