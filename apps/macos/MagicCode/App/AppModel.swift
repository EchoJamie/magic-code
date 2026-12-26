import AppKit
import Combine
import ServiceManagement
import SwiftUI

enum AppAppearance: String, CaseIterable {
    case system, light, dark
}

enum AppLanguage: String, CaseIterable {
    case system, zhHans = "zh-Hans", en
}

@MainActor final class AppModel: ObservableObject {
    enum Phase: Equatable {
        case starting, ready, stopping, stopped, unreachable, fault(String)
        var text: String {
            switch self { case .starting: return "正在启动"; case .ready: return "Magic Engine 运行中"
            case .stopping: return "Magic Engine 正在停止…"; case .stopped: return "Magic Engine 已停止"
            case .unreachable: return "Magic Engine 失联，尚未确认停止"; case .fault(let reason): return reason }
        }
    }
    @Published private(set) var settingsSnapshot: SettingsSnapshot?
    @Published private(set) var settingsBusy = false
    @Published private(set) var settingsError: String?
    @Published private(set) var settingsNote: String?
    @Published private(set) var settingsSavedKey: String?
    private var settingsErrorFromWrite = false
    @Published private(set) var settingsReadFailed = false
    @Published var settingsCategory = "general"
    /// Models.dev 检索（手动对位）：候选、说明、在途——与保存那一路分开（检索不改配置）。
    @Published private(set) var modelsDevMatches: [SettingsValue] = []
    @Published private(set) var modelsDevNote: String?
    @Published private(set) var modelsDevBusy = false
    private var queuedSettingsPreview: SettingsValue?
    @Published private(set) var runtimeMcp: [SettingsValue] = []
    @Published private(set) var runtimeSettingsError: String?
    @Published private(set) var canChangeData = false
    private var runtimeRequest: String?
    @Published var phase: Phase = .starting
    @Published private(set) var identity: ServiceIdentity?
    @Published private(set) var projection: NativeProjection?
    @Published private(set) var evidencePaths: [String] = []
    @Published private(set) var cluster: ClusterProjection?
    @Published private(set) var clusterBusy = false
    @Published private(set) var clusterError: String?
    @Published private(set) var clusterNote: String?
    @Published private(set) var clusterExportedInvite: String?
    @Published private(set) var clusterImportSuccessCount = 0
    private var clusterRequests = Set<String>()
    private var silentClusterRequests = Set<String>()
    private var resetPairingClusterRequests = Set<String>()
    private var pendingWakeClusterReconnect = false
    @Published var appearance: AppAppearance
    @Published var language: AppLanguage
    @Published var preferredTerminal: PreferredTerminal
    @Published var terminalOpenMode: TerminalOpenMode
    @Published var terminalLaunchNotice: String?
    @Published var terminalNeedsAutomationPermission = false
    @Published private(set) var list = WorkList()
    let sessions = SessionBrowserModel()
    @Published var actionMessage: String?
    struct StopTarget { let work: NativeWork; let identity: ServiceIdentity }
    @Published var stopTarget: StopTarget?
    @Published private(set) var governanceBusy = false
    private var governanceRequests = Set<String>()
    @Published private(set) var diagnostics = Diagnostics.defaults
    @Published private(set) var logDirectory = ""
    @Published private(set) var logProblem: String?
    var diagnosticsArguments: [String] = []
    private let fileLog = DiagnosticFileLog()
    @Published var configPath = ""
    @Published var runtimeBase = ""
    @Published var loginStatus: SMAppService.Status = .notRegistered
    /// **「提醒我」＝我们的偏好**（默认关）。与「系统里允许通知」那一格各说各的：
    /// 系统拒绝时它仍可以是开——那是用户的意图本身，不是需要藏起来的第二个真相。
    @Published var notificationsEnabled: Bool
    @Published var cliDirectory: String
    #if DEBUG
    @Published private(set) var systemTestAuthorization = Set<String>()
    #endif
    @Published private(set) var selectedBase: URL?
    var effectiveBase: URL { selectedBase ?? userHome }
    var customMagicHome: URL? {
        effectiveBase.resolvingSymlinksInPath() == userHome.resolvingSymlinksInPath() ? nil : effectiveBase
    }
    let appURL: URL
    var engineURL: URL { get throws { try ComponentInstallation.engine(userHome) } }
    var cliURL: URL { get throws { try ComponentInstallation.cli(userHome) } }
    let userHome: URL
    let isValidation: Bool
    var copyText: (String) -> Void = { text in NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string) }
    var terminalLaunchHandler: ((PreferredTerminal, TerminalOpenMode, URL, URL?, URL?, String, @escaping (String) -> Void) async -> TerminalLaunchOutcome)?
    var remoteTerminalLaunchHandler: ((PreferredTerminal, TerminalOpenMode, URL, URL?, URL?, String, String?, @escaping (String) -> Void) async -> TerminalLaunchOutcome)?
    let notifications: NotificationCoordinator
    private let defaults: UserDefaults
    @Published private(set) var engineBusy = false
    @Published var showEngineStopConfirmation = false
    private var observer: ObserverConnection?
    private var shutdownRequest: String?
    private var queuedSettingsRead = false
    private var settingsGeneration = 0
    private var settingsBusyGeneration: Int?
    private var isReadingCurrentSettings: Bool {
        (settingsBusy && settingsBusyGeneration == settingsGeneration) || queuedSettingsRead || queuedSettingsPreview != nil
    }
    var configurationStatus: String {
        guard isCurrent else { return "配置已保存在本机；Engine 未连接" }
        guard let adoption = projection?.configuration else { return "等待 Engine 确认配置采用状态" }
        if let error = adoption.error { return "Engine 采用失败：\(error)" }
        if settingsReadFailed {
            return isReadingCurrentSettings ? "正在读取本机配置状态" : "本机配置读取失败，无法确认采用状态"
        }
        guard let settingsSnapshot else {
            return isReadingCurrentSettings ? "正在读取本机配置状态" : "尚未读取本机配置状态"
        }
        return adoption.stamp == settingsSnapshot.stamp ? "Engine 已采用当前配置" : "配置已保存，等待 Engine 采用"
    }
    private var panelVisible = false
    private var noticeInspections: [String: (key: WorkKey, identity: ServiceIdentity, continuation: CheckedContinuation<NativeWork?, Never>)] = [:]
    private var stoppingRequests: [String: String] = [:]
    var engineStatusPollInterval: Duration = .milliseconds(500)
    var engineStatusPollLimit: Int = 60
    var engineReconnectDelay: Duration = .seconds(1)
    #if DEBUG
    var unregisterLoginItemForTesting: (() throws -> Void)?
    var settingsRunnerForTesting: ((URL, SettingsValue, [String: String]) async throws -> SettingsCallResult)?
    #endif
    private var reconnectTask: Task<Void, Never>?
    private var statusPollTask: Task<Void, Never>?
    private var statusPollCount = 0
    private var installTask: Task<Void, Never>?
    private var settingsTask: Task<Void, Never>?
    private var isQuitting = false
    private var cleanExitCompleted = false
    private var reconnectAttempts = 0
    private var notificationGeneration: String?
    private var cleanExit: (() -> Void)?
    private var removingIntegration = false
    private let expectedVersion: String
    private let expectedBuild: String
    private let expectedProtocol: Int
    private var tokens: [NSObjectProtocol] = []

    init(appURL: URL = Bundle.main.bundleURL, validationRoot: URL? = nil,
         notificationPort: NotificationCoordinator? = nil) {
        self.appURL = appURL
        let bundle = Bundle(url: appURL) ?? Bundle.main
        expectedVersion = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.3.0"
        expectedBuild = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"
        expectedProtocol = bundle.object(forInfoDictionaryKey: "MagicProtocolVersion") as? Int ?? 5
        isValidation = validationRoot != nil
        userHome = validationRoot ?? FileManager.default.homeDirectoryForCurrentUser
        // **验证身份的偏好必须落在它自己的临时根里。** `UserDefaults(suiteName:)` 的名字里带路径时，
        // plist 就落在那个路径下。原先只用房间名（`…magic-system-test-<UUID>`）⇒ 落到**真实**
        // `~/Library/Preferences/`；而 cfprefsd 是**异步**刷盘的，测试 teardown 删完它还会再刷回来
        // ——实测不按临时根隔离时，跑 `check.sh` 会残留并污染读取计数。
        defaults = validationRoot.map { UserDefaults(suiteName: "\($0.path)/MagicCode.Validation")! } ?? .standard
        appearance = AppAppearance(rawValue: defaults.string(forKey: "appAppearance") ?? "") ?? .system
        language = AppLanguage(rawValue: defaults.string(forKey: "appLanguage") ?? "") ?? .system
        preferredTerminal = PreferredTerminal(rawValue: defaults.string(forKey: "preferredTerminal") ?? "") ?? .auto
        terminalOpenMode = TerminalOpenMode(rawValue: defaults.string(forKey: "terminalOpenMode") ?? "") ?? .newTab
        selectedBase = try? ComponentInstallation.selectedParent(userHome, legacyParent: defaults.string(forKey: "baseDirectory"))
        settingsCategory = Self.normalizedSettingsCategory(defaults.string(forKey: "settingsCategory") ?? "general")
        cliDirectory = defaults.string(forKey: "cliDirectory") ?? userHome.appendingPathComponent(".local/bin").path
        // 「提醒我」默认开：没说不要，就是要（关掉它＝让 Magic 闭嘴）。
        notificationsEnabled = defaults.object(forKey: "notificationsEnabled") as? Bool ?? true
        let receiverId: String
        if let existingReceiver = defaults.string(forKey: "notificationReceiverId"), !existingReceiver.isEmpty {
            receiverId = existingReceiver
        } else {
            receiverId = "macos:\(UUID().uuidString)"
            defaults.set(receiverId, forKey: "notificationReceiverId")
        }
        notifications = notificationPort ?? NotificationCoordinator()
        fileLog.changed = { [weak self] problem in self?.logProblem = problem }
        notifications.preference = notificationsEnabled
        notifications.receiverId = receiverId
        sessions.send = { [weak self] request in self?.observer?.send(request) }
        sessions.copy = { [weak self] session in
            guard let self else { return }
            self.copyText(TerminalCommand.copyCommand(session: session.id, nodeId: session.remoteNodeId))
            self.actionMessage = "已复制"
        }
        sessions.openInTerminal = { [weak self] session in
            guard let self else { return }
            let workspace = session.workspace?.first.map { URL(fileURLWithPath: $0) } ?? self.userHome
            self.openInTerminal(workspace: workspace, session: session.id, nodeId: session.remoteNodeId)
        }
        notifications.userLooking = { [weak self] session, id in self?.sessions.isPresenting(session: session, notice: id) == true }
        notifications.userLookingByKey = { [weak self] key, id in self?.sessions.isPresenting(key: key, notice: id) == true }
        notifications.currentWorks = { [weak self] sessions in await self?.currentNoticeWorks(sessions.map { WorkKey(session: $0) }) ?? [] }
        notifications.currentWorksByKey = { [weak self] keys in await self?.currentNoticeWorks(keys) ?? [] }
        notifications.failure = { [weak self] text in self?.actionMessage = text }
        notifications.openRoute = { [weak self] route in self?.openNotification(route) }
        #if DEBUG
        if let root = systemTestRoot {
            refreshSystemTestAuthorization()
            notifications.deliveryAudit = { [weak self] delivery in
                guard let self else { return false }; self.refreshSystemTestAuthorization()
                guard self.systemTestAuthorization.contains("notifications") else { return false }
                let file = root.appendingPathComponent("system-notification-requests.json")
                var requests = (try? JSONSerialization.jsonObject(with: Data(contentsOf: file))) as? [[String: Any]] ?? []
                guard requests.count < 5 else { return false }
                requests.append(["identifier": delivery.identifier, "title": delivery.title, "body": delivery.body,
                                 "ids": delivery.ids, "at": Date().timeIntervalSince1970])
                do { try PrivateFiles.write(JSONSerialization.data(withJSONObject: requests, options: [.prettyPrinted, .sortedKeys]), to: file); return true }
                catch { self.actionMessage = error.localizedDescription; return false }
            }
            // Only the explicitly installed fixture substitutes the clipboard.
            if FileManager.default.fileExists(atPath: appURL.appendingPathComponent("Contents/Resources/controlled-helper.py").path) {
                copyText = { [weak self] text in self?.validationEvent("system-test.copy", detail: text) }
            }
        }
        #endif
    }
    var showMainWindow: (() -> Void)?
    var showSettingsWindow: (() -> Void)?
    var onUnconfirmedShutdown: (() -> Void)?
    var affected: [NativeWork] { projection?.works.filter(\.affected) ?? [] }
    var localAffected: [NativeWork] { affected.filter { !$0.isRemote } }
    var remoteAffected: [NativeWork] { affected.filter(\.isRemote) }
    var hasPendingStopRequests: Bool { !stoppingRequests.isEmpty }
    var works: [NativeWork] { projection?.works ?? [] }
    var isCurrent: Bool { phase == .ready && projection != nil }
    var appVersion: String { SoftwareVersionFormat.short(expectedVersion) }
    var appBuild: String { expectedBuild }
    var appVersionSummary: String { SoftwareVersionFormat.standard(version: expectedVersion, build: expectedBuild) }
    var appVersionDisplay: String { "Magic Code \(appVersionSummary)" }
    var colorScheme: ColorScheme? { appearance.colorScheme }
    var effectiveLocale: Locale { language.effectiveLocale }
    var summary: String {
        guard isCurrent else { return phase.text }
        if affected.isEmpty { return "当前没有进行中的工作" }
        let waiting = affected.filter { $0.state == .waiting }.count
        let unknown = affected.filter { $0.state == .unknown }.count
        let active = affected.count - waiting - unknown
        var parts: [String] = []
        if waiting > 0 { parts.append("\(waiting) 项需要你") }
        if unknown > 0 { parts.append("\(unknown) 项状态待确认") }
        if active > 0 { parts.append("\(active) 项进行中") }
        return parts.joined(separator: "，")
    }

    func start() {
        Task {
            do {
                if FileManager.default.isExecutableFile(atPath: appURL.appendingPathComponent("Contents/Helpers/magic-engine").path) {
                    let installed = try await ComponentInstallation.install(app: appURL, home: userHome, legacyParent: defaults.string(forKey: "baseDirectory"))
                    if let command = installed.command { cliDirectory = URL(fileURLWithPath: command).deletingLastPathComponent().path }
                    defaults.removeObject(forKey: "baseDirectory")
                }
            } catch { actionMessage = error.localizedDescription }
            engine(CommandLine.arguments.contains("--settings") ? "status" : "start")
            readSettings()
        }
            if !isValidation {
                refreshLogin()
                tokens.append(NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
                    Task { @MainActor in self?.refreshAfterWake() }
                })
            }
            // 启动时就按系统实际状态对齐一次投递门（App 不再存自己的「开没开」）。
            Task { @MainActor in await self.refreshNotifications() }
            // 回到前台：重读系统授权——用户在系统设置里改了，这边自己就变，不用他回来再点一次。
            // 验收身份下也要跑（不在 !isValidation 里），否则验收环境无法覆盖这条路径。
            tokens.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    if !self.isValidation { self.refreshLogin() }
                    await self.refreshNotifications()
                }
            })
    }
    private func engine(_ action: String, parent: URL? = nil, fromReconnect: Bool = false, fromStatusPoll: Bool = false) {
        guard !engineBusy else { return }
        reconnectTask?.cancel(); reconnectTask = nil
        if !fromStatusPoll {
            statusPollTask?.cancel(); statusPollTask = nil
            statusPollCount = 0
        }
        if action != "status" {
            reconnectAttempts = 0
        }
        engineBusy = true
        if action == "start" { phase = .starting }
        if action == "stop" || action == "switch" { phase = .stopping }
        let target = (action == "stop" || action == "switch" || action == "remove") ? identity : nil
        let request = shutdownRequest ?? UUID().uuidString
        if action == "stop" { shutdownRequest = request }
        Task {
            defer { engineBusy = false }
            do {
                let result = try await EngineControl.run(engine: try engineURL, action: action, home: userHome,
                                                         parent: parent, expected: target, request: request)
                if action == "switch", let parent, result.base.map({ URL(fileURLWithPath: $0).resolvingSymlinksInPath() }) == parent.appendingPathComponent(".magic").resolvingSymlinksInPath() { resetSettingsForBaseChange(parent); readSettings() }
                if let base = result.base { runtimeBase = base; configPath = URL(fileURLWithPath: base).appendingPathComponent("config.json").path }
                if let found = result.record {
                    guard found.identity.protocol == expectedProtocol,
                          URL(fileURLWithPath: found.source).resolvingSymlinksInPath() == (try engineURL) else { throw WireError.invalid("Engine 来源或协议不兼容") }
                    identity = found.identity
                }
                if action == "switch", result.state == "failed", let found = result.record, found.state == "ready" {
                    statusPollCount = 0
                    actionMessage = result.error
                    connectObserver(socket: found.socket, identity: found.identity)
                    return
                }
                switch result.state {
                case "ready":
                    shutdownRequest = nil
                    statusPollCount = 0
                    if let found = result.record { connectObserver(socket: found.socket, identity: found.identity) }
                case "stopped":
                    shutdownRequest = nil; reconnectAttempts = 0; statusPollCount = 0
                    disconnectEngine(); phase = .stopped; canChangeData = true
                    if settingsCategory == "cluster" { readOfflineCluster() }
                case "stopping":
                    phase = .stopping
                    scheduleStatusPoll(fromReconnect: fromReconnect)
                case "starting":
                    phase = .starting
                    scheduleStatusPoll(fromReconnect: fromReconnect)
                case "unreachable":
                    shutdownRequest = nil; statusPollCount = 0
                    disconnectEngine(); phase = .unreachable
                    if settingsCategory == "cluster" { readOfflineCluster() }
                    if fromReconnect { scheduleReconnect() }
                default:
                    shutdownRequest = nil; statusPollCount = 0
                    disconnectEngine(); phase = .fault(result.error ?? "Magic Engine 启动失败")
                    if settingsCategory == "cluster" { readOfflineCluster() }
                }
            } catch {
                shutdownRequest = nil
                statusPollCount = 0
                disconnectEngine()
                phase = .fault(error.localizedDescription)
                actionMessage = error.localizedDescription
                if fromReconnect { scheduleReconnect() }
            }
        }
    }
    private func scheduleStatusPoll(fromReconnect: Bool) {
        statusPollTask?.cancel()
        guard !isQuitting else { statusPollTask = nil; return }
        guard statusPollCount < engineStatusPollLimit else {
            statusPollTask = nil
            statusPollCount = 0
            shutdownRequest = nil
            disconnectEngine()
            phase = .unreachable
            if settingsCategory == "cluster" { readOfflineCluster() }
            return
        }
        statusPollCount += 1
        let interval = engineStatusPollInterval
        statusPollTask = Task { [weak self] in
            do { try await Task.sleep(for: interval) } catch { return }
            guard let self, !Task.isCancelled, !self.isQuitting else { return }
            self.statusPollTask = nil
            self.engine("status", fromReconnect: fromReconnect, fromStatusPoll: true)
        }
    }
    private func scheduleReconnect() {
        guard !isQuitting, shutdownRequest == nil, reconnectAttempts < 3 else { return }
        reconnectTask?.cancel()
        reconnectAttempts += 1
        let delay = engineReconnectDelay
        reconnectTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            guard let self, !Task.isCancelled, !self.isQuitting, self.shutdownRequest == nil else { return }
            self.reconnectTask = nil
            self.engine("status", fromReconnect: true)
        }
    }
    private func disconnectEngine() {
        statusPollTask?.cancel(); statusPollTask = nil; statusPollCount = 0
        notifications.disconnect(); notificationGeneration = nil
        governanceRequests.removeAll(); governanceBusy = false
        stoppingRequests.removeAll()
        pendingWakeClusterReconnect = false
        clusterRequests.removeAll(); silentClusterRequests.removeAll(); resetPairingClusterRequests.removeAll(); clusterBusy = false; cluster = nil; clusterError = nil; clusterNote = nil; clusterExportedInvite = nil
        let prior = observer; observer = nil; prior?.close()
        evidencePaths = []
        disconnectSettings(); disconnectInspection()
    }
    func startEngine() { engine("start") }
    func confirmEngineStop() { showEngineStopConfirmation = false; engine("stop") }
    private func connectObserver(socket: String, identity: ServiceIdentity) {
        disconnectSettings(); disconnectInspection()
        notifications.disconnect(); notificationGeneration = nil
        let prior = observer; observer = nil; prior?.close()
        let connection = ObserverConnection(); observer = connection
        connection.receive = { [weak self, weak connection] response in
            guard let self, self.observer === connection else { return }; self.receive(response)
        }
        connection.disconnected = { [weak self, weak connection] reason in
            guard let self, self.observer === connection, self.shutdownRequest == nil else { return }
            self.disconnectSettings(); self.disconnectInspection()
            self.notifications.disconnect(); self.notificationGeneration = nil
            self.phase = .unreachable
            self.scheduleReconnect()
        }
        connection.connect(path: socket, identity: identity)
    }
    private func receive(_ response: NativeResponse) {
        fileLog.write(.trace, "native.received")
        switch response {
        case .welcome(let received, let projection):
            let matchedBase = identity.map { $0.sameEngineInstance(as: received) } ?? false
            guard matchedBase, projection.serviceInstance == received.serviceInstance else {
                cancelNoticeInspections(); phase = .fault("连接的核心身份已改变"); observer?.close(); return
            }
            if let receivedNodeId = received.nodeId, identity?.nodeId != receivedNodeId {
                identity = received
            }
            reconnectTask?.cancel(); reconnectTask = nil
            reconnectAttempts = 0
            apply(projection)
            // A valid handshake restores the connection even when its snapshot is unchanged.
            if shutdownRequest == nil, let current = self.projection { phase = current.accepting ? .ready : .stopping }
            let effectiveIdentity = self.identity ?? received
            sessions.connect(
                identity: effectiveIdentity,
                current: isCurrent,
                works: self.projection?.works ?? [],
                onlinePeerIds: onlinePeerIds(from: self.projection?.cluster),
                onlinePeerNames: onlinePeerNames(from: self.projection?.cluster)
            )
            if pendingWakeClusterReconnect {
                pendingWakeClusterReconnect = false
                triggerWakeClusterReconnect()
            }
            notifications.deliveredForKey = { [weak self] receiver, nodeId, ids in
                guard let self, self.identity?.serviceInstance == received.serviceInstance else { return }
                self.observer?.send(.delivered(serviceInstance: received.serviceInstance, receiver: receiver, ids: ids, nodeId: nodeId))
            }
            notifications.delivered = { [weak self] receiver, ids in
                guard let self, self.identity?.serviceInstance == received.serviceInstance else { return }
                self.observer?.send(.delivered(serviceInstance: received.serviceInstance, receiver: receiver, ids: ids))
            }
            notifications.beginConnection(projection, identity: effectiveIdentity)
            notificationGeneration = received.serviceInstance
            Task {
                await notifications.reconcile()
                guard self.identity?.serviceInstance == received.serviceInstance else { return }

            }
        case .runtimeResult(let request, let service, let mcp, let canChange, let error, let note):
            guard runtimeRequest == request, service == identity?.serviceInstance else { return }
            runtimeRequest = nil; runtimeSettingsError = error
            if let mcp { runtimeMcp = mcp }
            if let canChange { canChangeData = canChange }
            if let note { actionMessage = note }
        case .projection(let projection): apply(projection)
        case .inspected(let request, let work, _):
            if let pending = noticeInspections.removeValue(forKey: request) {
                let matched = isCurrent && pending.identity.serviceInstance == identity?.serviceInstance && work?.routingKey == pending.key
                pending.continuation.resume(returning: matched ? work : nil)
                return
            }
            sessions.receive(response)
        case .sessionsResult, .historyResult, .memoryResult: sessions.receive(response)
        case .managed:
            sessions.receive(response); actionMessage = sessions.operationMessage; observer?.send(.refresh)
        case .stopped(let request, let session, let phase, let note):
            guard stoppingRequests[request] == session else { return }
            actionMessage = note ?? (phase == .accepted ? "正在停止任务…" : phase == .done ? "任务已停止" : "尚未确认停止，请查看当前状态")
            if phase != .accepted { stoppingRequests.removeValue(forKey: request) }
            observer?.send(.refresh)
        case .engineResult: break
        case .actionResult(let request, let service, let ok, let note, let error):
            guard service == identity?.serviceInstance else { return }
            governanceRequests.remove(request)
            governanceBusy = !governanceRequests.isEmpty
            actionMessage = ok ? (note ?? "操作完成") : (error ?? "操作失败")
            sessions.receive(response)
            if ok { observer?.send(.refresh) }
        case .clusterResult(let request, let service, let ok, let projection, let encodedInvite, let nodeId, let error):
            guard service == identity?.serviceInstance else { return }
            let isExplicit = clusterRequests.remove(request) != nil
            let isSilent = silentClusterRequests.remove(request) != nil
            let isPairingReset = resetPairingClusterRequests.remove(request) != nil
            guard isExplicit || isSilent else { return }
            clusterBusy = !clusterRequests.isEmpty
            cluster = projection
            adoptClusterNodeId(projection.nodeId)
            sessions.updateCluster(
                identity: identity,
                onlinePeerIds: onlinePeerIds(from: projection),
                onlinePeerNames: onlinePeerNames(from: projection)
            )
            if ok {
                clusterError = nil
                if isPairingReset {
                    clusterExportedInvite = nil
                }
                if let encodedInvite {
                    clusterExportedInvite = encodedInvite
                    copyText(encodedInvite)
                    if !isSilent { clusterNote = "已生成并复制本机邀请码" }
                } else if let nodeId {
                    clusterImportSuccessCount += 1
                    if !isSilent { clusterNote = "已添加节点 \(String(nodeId.prefix(12)))" }
                } else if !isSilent {
                    clusterNote = "集群操作已完成"
                }
                observer?.send(.refresh)
            } else if !isSilent {
                clusterNote = nil
                clusterError = error ?? "集群操作失败"
            }
        case .error(let reason): disconnectInspection(); phase = .fault(reason)
        }
    }
    static func normalizedSettingsCategory(_ raw: String) -> String {
        switch raw {
        case "app": return "general"
        case "roles": return "materials"
        case "general", "models", "tools", "materials", "terminal", "cluster", "advanced": return raw
        default: return "general"
        }
    }
    func rememberSettingsCategory(_ category: String) {
        let normalized = Self.normalizedSettingsCategory(category)
        settingsCategory = normalized
        defaults.set(normalized, forKey: "settingsCategory")
    }
    func setAppearance(_ value: AppAppearance) { appearance = value; defaults.set(value.rawValue, forKey: "appAppearance") }
    func setLanguage(_ value: AppLanguage) { language = value; defaults.set(value.rawValue, forKey: "appLanguage") }
    private func resetSettingsForBaseChange(_ parent: URL) {
        selectedBase = parent
        settingsGeneration += 1
        settingsSnapshot = nil
        settingsError = nil
        settingsErrorFromWrite = false
        settingsReadFailed = false
        settingsNote = nil
        settingsSavedKey = nil
        queuedSettingsPreview = nil
    }
    private func recordSelectionRefreshFailure(_ error: Error) {
        settingsGeneration += 1
        settingsError = error.localizedDescription
        settingsErrorFromWrite = false
        settingsReadFailed = true
        settingsNote = nil
        settingsSavedKey = nil
        queuedSettingsRead = false
        queuedSettingsPreview = nil
    }
    private func refreshSelection() throws {
        let parent = try ComponentInstallation.selectedParent(userHome, legacyParent: defaults.string(forKey: "baseDirectory"))
        if parent.resolvingSymlinksInPath() != effectiveBase.resolvingSymlinksInPath() {
            resetSettingsForBaseChange(parent)
        }
    }
    func readSettings(preview: SettingsValue? = nil) {
        let previousBase = effectiveBase.resolvingSymlinksInPath()
        do { try refreshSelection() } catch { recordSelectionRefreshFailure(error); return }
        let effectivePreview = effectiveBase.resolvingSymlinksInPath() == previousBase ? preview : nil
        if settingsBusy { queuedSettingsRead = true; if let effectivePreview { queuedSettingsPreview = effectivePreview }; return }
        callSettings(action: nil, stamp: nil, key: nil, preview: effectivePreview)
        readRuntimeSettings()
    }
    func applySettings(_ action: SettingsValue, stamp: String?, key: String) {
        guard !settingsBusy else { return }
        do { try refreshSelection() } catch { recordSelectionRefreshFailure(error); return }
        settingsError = nil; settingsErrorFromWrite = false; settingsNote = nil; settingsSavedKey = nil
        guard let snapshot = settingsSnapshot,
              URL(fileURLWithPath: snapshot.base).resolvingSymlinksInPath() == effectiveBase.appendingPathComponent(".magic").resolvingSymlinksInPath() else {
            settingsErrorFromWrite = true
            settingsError = "所选数据位置已改变，请重新读取；输入已保留"; return
        }
        callSettings(action: action, stamp: stamp, key: key, preview: nil)
    }
    /// **检索 Models.dev 的型号**（手动对位）——只读本地那份资料，不改配置、不联网兜底。
    func searchModelsDev(_ query: String) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { modelsDevMatches = []; modelsDevNote = "请输入型号名或供应商"; return }
        guard !modelsDevBusy, settingsSnapshot != nil else { return }
        let base = effectiveBase.appendingPathComponent(".magic").path
        let path = URL(fileURLWithPath: base).appendingPathComponent("config.json").path
        let request = UUID().uuidString
        let fields: [String: SettingsValue] = [
            "request": .string(request), "home": .string(userHome.path), "base": .string(base), "configPath": .string(path),
            "modelsDevSearch": .object(["query": .string(trimmed), "limit": .number(20)]),
        ]
        modelsDevBusy = true; modelsDevNote = nil
        var environment = ProcessInfo.processInfo.environment
        if isValidation { environment = ["HOME": userHome.path, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"] }
        Task {
            defer { modelsDevBusy = false }
            do {
                let result = try await SettingsCall.run(metadataURL: appURL.appendingPathComponent("Contents/Resources/settings-data.json"), request: .object(fields), environment: environment)
                guard result.request == request, result.base == base else { return }
                modelsDevMatches = result.modelsDev?["matches"].array ?? []
                let note = result.modelsDev?["note"].text ?? ""
                modelsDevNote = note.isEmpty ? nil : note
            } catch {
                modelsDevMatches = []
                modelsDevNote = error.localizedDescription
            }
        }
    }
    func clearModelsDevSearch() { modelsDevMatches = []; modelsDevNote = nil }
    private func callSettings(action: SettingsValue?, stamp: String?, key: String?, preview: SettingsValue?) {
        guard !isQuitting else { return }
        let request = UUID().uuidString
        let base = effectiveBase.appendingPathComponent(".magic").path
        let path = URL(fileURLWithPath: base).appendingPathComponent("config.json").path
        var fields: [String: SettingsValue] = ["request": .string(request), "home": .string(userHome.path), "base": .string(base), "configPath": .string(path)]
        if let action { fields["action"] = action; fields["stamp"] = stamp.map(SettingsValue.string) ?? .null }
        if let preview { fields["preview"] = preview }
        settingsBusy = true
        let generation = settingsGeneration
        settingsBusyGeneration = generation
        var environment = ProcessInfo.processInfo.environment
        if isValidation { environment = ["HOME": userHome.path, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"] }
        settingsTask = Task {
            defer {
                settingsTask = nil
                settingsBusy = false
                settingsBusyGeneration = nil
                if !isQuitting, !Task.isCancelled, queuedSettingsRead || queuedSettingsPreview != nil {
                    let preview = queuedSettingsPreview; queuedSettingsPreview = nil; queuedSettingsRead = false
                    readSettings(preview: preview)
                }
            }
            do {
                let metadataURL = appURL.appendingPathComponent("Contents/Resources/settings-data.json")
                #if DEBUG
                let result: SettingsCallResult
                if let runner = settingsRunnerForTesting {
                    result = try await runner(metadataURL, .object(fields), environment)
                } else {
                    result = try await SettingsCall.run(metadataURL: metadataURL, request: .object(fields), environment: environment)
                }
                #else
                let result = try await SettingsCall.run(metadataURL: metadataURL, request: .object(fields), environment: environment)
                #endif
                guard !isQuitting, !Task.isCancelled else { return }
                guard settingsGeneration == generation, effectiveBase.appendingPathComponent(".magic").path == base else { return }
                guard result.request == request, result.base == base, result.configPath == path else { throw WireError.invalid(result.error ?? "设置返回的目标不一致") }
                let actionSucceeded = result.saved || result.note != nil
                let postReadFailed = result.snapshot == nil && (result.readFailed == true || action == nil || actionSucceeded)
                // 刷新成功时保留尚需用户处理的写失败，但刷新自身读失败或写入动作必须更新错误状态。
                if action != nil || result.error != nil || settingsError == nil || !settingsErrorFromWrite {
                    settingsError = result.error
                    settingsErrorFromWrite = action != nil && !actionSucceeded && result.readFailed != true && result.error != nil
                }
                if action != nil {
                    settingsNote = result.note
                    settingsSavedKey = result.saved ? key : nil
                }
                if let snapshot = result.snapshot {
                    settingsReadFailed = false
                    settingsSnapshot = snapshot; configPath = snapshot.configPath
                    applyDiagnostics(snapshot)
                    if !diagnosticsArguments.isEmpty {
                        let args = diagnosticsArguments; diagnosticsArguments = []
                        var action: [String: SettingsValue] = ["type": .string("diagnostics.set"), "source": .string("app")]
                        if args.contains("--debug") { action["debugMode"] = .bool(true) }
                        if args.contains("--no-debug") { action["debugMode"] = .bool(false) }
                        if let at = args.firstIndex(of: "--log-level"), args.indices.contains(at + 1) { action["logLevel"] = .string(args[at + 1]) }
                        Task { @MainActor in
                            guard !self.isQuitting else { return }
                            self.applySettings(.object(action), stamp: snapshot.stamp, key: "diagnostics")
                        }
                    }
                } else if postReadFailed {
                    settingsReadFailed = true
                }
            } catch {
                guard !isQuitting, !Task.isCancelled else { return }
                guard settingsGeneration == generation, effectiveBase.appendingPathComponent(".magic").path == base else { return }
                settingsReadFailed = true
                settingsError = error.localizedDescription
                settingsErrorFromWrite = false
            }
        }
    }
    private func applyDiagnostics(_ snapshot: SettingsSnapshot) {
        let value = Diagnostics(debugMode: snapshot.configuration["debugMode"].flag, logLevel: LogLevel(rawValue: snapshot.configuration["logLevel"].text) ?? .info)
        diagnostics = value; logDirectory = URL(fileURLWithPath: snapshot.base).appendingPathComponent("logs").path
        fileLog.configure(dataDir: snapshot.base, level: value.logLevel) { [weak self] problem in self?.logProblem = problem }
    }
    func readRuntimeSettings() {
        guard isCurrent else { runtimeSettingsError = "Magic Engine 未连接，运行状态不可用"; return }
        let request = UUID().uuidString; runtimeRequest = request
        observer?.send(.runtimeRead(request: request))
    }
    func reconnectMcp(session: String, gen: Int, name: String) {
        guard isCurrent, let identity else { runtimeSettingsError = "Magic Engine 未连接，无法重连工作"; return }
        let request = UUID().uuidString; runtimeRequest = request
        observer?.send(.runtimeReconnect(request: request, serviceInstance: identity.serviceInstance, session: session, gen: gen, name: name))
    }
    private func disconnectSettings() {
        runtimeRequest = nil; runtimeMcp = []; canChangeData = false
        runtimeSettingsError = "Magic Engine 未连接，运行状态不可用"
    }
    private func onlinePeerIds(from cluster: ClusterProjection?) -> Set<String>? {
        cluster.map { Set($0.peers.filter { $0.state == .online }.map(\.nodeId)) }
    }
    private func onlinePeerNames(from cluster: ClusterProjection?) -> [String: String]? {
        cluster.map {
            Dictionary(
                $0.peers.filter { $0.state == .online }.map { peer in
                    let label = peer.label?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let display = (label?.isEmpty == false) ? label! : peer.name
                    return (peer.nodeId, display)
                },
                uniquingKeysWith: { _, last in last }
            )
        }
    }
    private func adoptClusterNodeId(_ clusterNodeId: String?) {
        guard let existing = identity, let clusterNodeId, existing.nodeId != clusterNodeId else { return }
        identity = ServiceIdentity(
            protocol: existing.protocol, version: existing.version, source: existing.source,
            serviceInstance: existing.serviceInstance, base: existing.base, nodeId: clusterNodeId
        )
        notifications.updateNodeId(clusterNodeId)
    }
    private func apply(_ value: NativeProjection) {
        guard value.serviceInstance == identity?.serviceInstance else { return }
        if let old = projection, old.serviceInstance == value.serviceInstance, old.revision >= value.revision { return }
        let configurationChanged = projection?.configuration != value.configuration
        projection = value
        evidencePaths = value.evidencePaths ?? []
        cluster = value.cluster
        adoptClusterNodeId(value.cluster?.nodeId)
        if configurationChanged { readSettings() }
        list.update(value.works, interacting: panelVisible)
        sessions.connect(
            identity: identity,
            current: value.accepting,
            works: value.works,
            onlinePeerIds: onlinePeerIds(from: value.cluster),
            onlinePeerNames: onlinePeerNames(from: value.cluster)
        )
        if shutdownRequest == nil { phase = value.accepting ? .ready : .stopping }
        if let identity, notificationGeneration == identity.serviceInstance { notifications.observe(value, identity: identity) }
    }
    func retry() { if removingIntegration { finishQuit() } else { refreshAfterWake() } }
    func refreshAfterWake() {
        pendingWakeClusterReconnect = true
        engine("status")
    }
    private func triggerWakeClusterReconnect() {
        if isCurrent,
           let service = identity?.serviceInstance,
           let observer,
           let cluster,
           cluster.peers.contains(where: { $0.enabled && $0.state != .attention }) {
            let request = UUID().uuidString
            silentClusterRequests.insert(request)
            observer.send(.clusterAction(request: request, serviceInstance: service, action: .reconnect(nodeId: nil)))
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(10))
                self?.silentClusterRequests.remove(request)
            }
        }
    }
    func requestQuit(onClean: @escaping () -> Void) {
        cleanExit = onClean; confirmQuit()
    }
    func confirmQuit() {
        isQuitting = true
        reconnectTask?.cancel(); reconnectTask = nil
        settingsTask?.cancel(); settingsTask = nil
        disconnectEngine(); finishQuit()
    }
    func systemQuit(onClean: @escaping () -> Void) { requestQuit(onClean: onClean) }
    func stopConfirmationTitle(for work: NativeWork) -> String {
        if let nodeName = work.remoteNodeName {
            return "停止 [\(nodeName)] “\(work.title)”？"
        }
        return "停止“\(work.title)”？"
    }
    func stopConfirmationMessage(for work: NativeWork) -> String {
        let scope = work.members == nil ? "只停止这项工作。" : "停止整件工作，包括其成员与在途执行。"
        if let nodeName = work.remoteNodeName {
            return "[\(nodeName)] \(work.project) · \(work.statusText)\n\(scope)"
        }
        return "\(work.project) · \(work.statusText)\n\(scope)"
    }
    func prepareStop(_ work: NativeWork) {
        guard isCurrent, let identity, work.affected, work.gen != nil else { return }
        stopTarget = StopTarget(work: work, identity: identity)
    }
    func confirmStop() {
        guard let target = stopTarget else { return }
        stopTarget = nil
        guard target.identity.serviceInstance == identity?.serviceInstance else { actionMessage = "服务已改变，请重新核对工作。"; return }
        stop(target.work)
    }
    func stop(_ work: NativeWork) {
        guard isCurrent, let gen = work.gen, let service = identity?.serviceInstance,
              let current = works.first(where: { $0.routingKey == work.routingKey }),
              current.gen == gen, current.affected,
              (!work.isRemote || current.origin?.serviceInstance == work.origin?.serviceInstance) else {
            actionMessage = "工作已结束或状态已改变，请重新核对。"; return
        }
        let request = UUID().uuidString; stoppingRequests[request] = work.session
        actionMessage = "正在停止任务…"
        observer?.send(.stop(
            request: request,
            serviceInstance: service,
            session: work.session,
            gen: gen,
            nodeId: work.remoteNodeId,
            targetServiceInstance: work.isRemote ? work.origin?.serviceInstance : nil
        ))
    }
    func panelVisibility(_ visible: Bool) {
        panelVisible = visible; list.update(works, interacting: visible)
        if !visible { actionMessage = nil; stopTarget = nil }
    }
    private func cancelNoticeInspections() {
        let pending = noticeInspections.values
        noticeInspections.removeAll()
        for request in pending { request.continuation.resume(returning: nil) }
    }
    private func currentNoticeWorks(_ keys: [WorkKey]) async -> [NativeWork] {
        guard isCurrent, let identity, let connection = observer else { return [] }
        var seenKeys = Set<WorkKey>()
        let uniqueKeys = keys.filter { seenKeys.insert($0).inserted }
        var works: [NativeWork] = []
        for key in uniqueKeys {
            guard isCurrent, self.identity?.serviceInstance == identity.serviceInstance, observer === connection else { return [] }
            let work: NativeWork? = await withCheckedContinuation { continuation in
                let request = UUID().uuidString
                noticeInspections[request] = (key, identity, continuation)
                connection.send(.inspect(request: request, session: key.session, notice: nil, nodeId: key.nodeId))
                Task { [weak self] in
                    try? await Task.sleep(for: .seconds(3))
                    self?.noticeInspections.removeValue(forKey: request)?.continuation.resume(returning: nil)
                }
            }
            guard isCurrent, self.identity?.serviceInstance == identity.serviceInstance, observer === connection else { return [] }
            guard let work else { continue }
            works.append(work)
        }
        return works
    }
    private func disconnectInspection() {
        cancelNoticeInspections()
        stoppingRequests.removeAll()
        sessions.disconnect(); stopTarget = nil
    }
    func manageSessions() { sessions.open(); showMainWindow?() }
    func manageSettings() { showSettingsWindow?() }
    func openWorkInWorkbench(_ work: NativeWork) {
        if let notice = work.currentNotice, notice.unread, let identity {
            openNotification(NoticeRoute(nodeId: work.remoteNodeId ?? identity.nodeId, base: identity.base, serviceInstance: identity.serviceInstance, session: work.session, notice: notice))
        } else {
            sessions.open(session: work.session, nodeId: work.remoteNodeId)
            showMainWindow?()
        }
    }
    func viewReason(_ work: NativeWork) {
        guard let identity, let notice = work.currentNotice else { return }
        openNotification(NoticeRoute(nodeId: work.remoteNodeId ?? identity.nodeId, base: identity.base, serviceInstance: identity.serviceInstance, session: work.session, notice: notice))
    }
    func archive(_ work: NativeWork) {
        guard isCurrent, work.canArchive, identity != nil else { return }
        let request = UUID().uuidString
        sessions.manage([SessionManagement(session: work.session, action: "archive", nodeId: work.remoteNodeId)], request: request)
    }
    private func sendGovernanceRequest(_ build: (String, String) -> NativeRequest) {
        guard isCurrent, !governanceBusy, let service = identity?.serviceInstance else { return }
        let request = UUID().uuidString
        governanceRequests.insert(request)
        governanceBusy = true
        observer?.send(build(request, service))
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard let self else { return }
            if self.governanceRequests.remove(request) != nil {
                self.governanceBusy = !self.governanceRequests.isEmpty
                self.actionMessage = "操作响应超时，请刷新核对当前状态。"
            }
        }
    }
    func answerQuestion(_ answer: NativeQuestionAnswer, nodeId: String? = nil) {
        sendGovernanceRequest { request, service in
            .answerQuestion(request: request, serviceInstance: service, answer: answer, nodeId: nodeId)
        }
    }
    func toggleGoal(session: String, action: String, text: String? = nil, nodeId: String? = nil) {
        sendGovernanceRequest { request, service in
            .toggleGoal(request: request, serviceInstance: service, session: session, action: action, text: text, nodeId: nodeId)
        }
    }
    func readOfflineCluster() {
        guard !isCurrent else { return }
        let url: URL
        do {
            url = try engineURL
        } catch {
            if !isValidation {
                cluster = nil
                clusterError = error.localizedDescription
            }
            return
        }
        guard !clusterBusy else { return }
        clusterBusy = true
        clusterError = nil
        let home = userHome
        let parent = customMagicHome
        Task {
            defer { self.clusterBusy = false }
            do {
                let result = try await EngineControl.runCluster(engine: url, subcommand: "status", home: home, parent: parent)
                guard !self.isCurrent else { return }
                self.cluster = result.cluster
                self.clusterError = result.ok ? nil : (result.error ?? "无法读取本机集群配置")
            } catch {
                guard !self.isCurrent else { return }
                self.cluster = nil
                self.clusterError = error.localizedDescription
            }
        }
    }
    func performClusterAction(_ action: ClusterAction) {
        if isCurrent, let service = identity?.serviceInstance, let observer {
            let request = UUID().uuidString
            clusterRequests.insert(request)
            if case .pairingReset = action {
                resetPairingClusterRequests.insert(request)
            }
            clusterBusy = true
            clusterError = nil
            clusterNote = nil
            observer.send(.clusterAction(request: request, serviceInstance: service, action: action))
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(10))
                guard let self else { return }
                self.resetPairingClusterRequests.remove(request)
                if self.clusterRequests.remove(request) != nil {
                    self.clusterBusy = !self.clusterRequests.isEmpty
                    self.clusterError = "集群操作响应超时，请刷新状态核对"
                }
            }
            return
        }

        if case .reconnect = action {
            clusterNote = nil
            clusterError = "本机 Engine 未运行，无法立即重连；启动后将自动连接已启用节点"
            return
        }

        guard !clusterBusy else { return }
        let url: URL
        do {
            url = try engineURL
        } catch {
            clusterError = error.localizedDescription
            return
        }

        let subcommand: String
        var args: [String] = []
        var stdinData: Data? = nil
        switch action {
        case let .listenSet(enabled, host, port):
            subcommand = enabled ? "enable" : "disable"
            if let host { args += ["--host", host] }
            if let port { args += ["--port", String(port)] }
        case let .inviteExport(suggestedEndpoint):
            subcommand = "export"
            if let suggestedEndpoint { args += ["--endpoint", suggestedEndpoint] }
        case let .inviteImport(invite, endpoint, label):
            subcommand = "add"
            args.append("--stdin")
            if let endpoint { args += ["--endpoint", endpoint] }
            if let label { args += ["--label", label] }
            stdinData = Data(invite.utf8)
        case let .peerEndpoint(nodeId, endpoint, label):
            subcommand = "edit"
            args = [nodeId, "--endpoint", endpoint]
            if let label { args += ["--label", label] }
        case let .peerEnabled(nodeId, enabled):
            subcommand = enabled ? "resume" : "pause"
            args = [nodeId]
        case let .peerRemove(nodeId):
            subcommand = "remove"
            args = [nodeId]
        case .pairingReset:
            subcommand = "reset-pairing"
        case .reconnect:
            return
        }

        clusterBusy = true
        clusterError = nil
        clusterNote = nil
        let home = userHome
        let parent = customMagicHome
        Task {
            defer { self.clusterBusy = false }
            do {
                let result = try await EngineControl.runCluster(
                    engine: url,
                    subcommand: subcommand,
                    arguments: args,
                    home: home,
                    parent: parent,
                    input: stdinData
                )
                guard !self.isCurrent else { return }
                if let projection = result.cluster {
                    self.cluster = projection
                }
                if result.ok {
                    self.clusterError = nil
                    if case .pairingReset = action {
                        self.clusterExportedInvite = nil
                    }
                    if let encodedInvite = result.invite {
                        self.clusterExportedInvite = encodedInvite
                        self.copyText(encodedInvite)
                        self.clusterNote = "已生成并复制本机邀请码（离线写入）"
                    } else if let nodeId = result.nodeId {
                        self.clusterImportSuccessCount += 1
                        self.clusterNote = "已添加节点 \(String(nodeId.prefix(12)))（启动 Engine 后自动连接）"
                    } else {
                        self.clusterNote = "离线集群配置已更新"
                    }
                } else {
                    self.clusterNote = nil
                    self.clusterError = result.error ?? "离线集群操作失败"
                }
            } catch {
                guard !self.isCurrent else { return }
                self.clusterNote = nil
                self.clusterError = error.localizedDescription
            }
        }
    }
    func resumeCommand(_ work: NativeWork) -> String {
        TerminalCommand.copyCommand(session: work.session, nodeId: work.remoteNodeId)
    }
    func copyCommand(_ work: NativeWork) {
        copyText(resumeCommand(work))
        actionMessage = "已复制"
    }
    var resolvedPreferredTerminal: PreferredTerminal {
        TerminalLauncher.resolveTerminal(preferred: preferredTerminal)
    }
    func setPreferredTerminal(_ terminal: PreferredTerminal) {
        preferredTerminal = terminal
        defaults.set(terminal.rawValue, forKey: "preferredTerminal")
    }
    func setTerminalOpenMode(_ mode: TerminalOpenMode) {
        terminalOpenMode = mode
        defaults.set(mode.rawValue, forKey: "terminalOpenMode")
    }
    func openInTerminal(_ work: NativeWork) {
        let workspace = work.workspace.first.map { URL(fileURLWithPath: $0) } ?? userHome
        openInTerminal(workspace: workspace, session: work.session, nodeId: work.remoteNodeId)
    }
    func openInTerminal(workspace: URL, session: String, nodeId: String? = nil) {
        let preferred = preferredTerminal
        let openMode = terminalOpenMode
        let customBase = customMagicHome
        let executable = try? cliURL
        Task { @MainActor [weak self] in
            guard let self else { return }
            let outcome: TerminalLaunchOutcome
            if let remoteHandler = self.remoteTerminalLaunchHandler {
                outcome = await remoteHandler(preferred, openMode, workspace, customBase, executable, session, nodeId, self.copyText)
            } else if nodeId == nil, let handler = self.terminalLaunchHandler {
                outcome = await handler(preferred, openMode, workspace, customBase, executable, session, self.copyText)
            } else {
                outcome = await TerminalLauncher.launch(
                    preferred: preferred,
                    openMode: openMode,
                    workspace: workspace,
                    customMagicHome: customBase,
                    executable: executable,
                    session: session,
                    nodeId: nodeId,
                    copyText: self.copyText
                )
            }
            self.terminalNeedsAutomationPermission = outcome.needsAutomationPermission
            self.terminalLaunchNotice = outcome.message
            self.actionMessage = outcome.message
        }
    }
    func openNotification(_ route: NoticeRoute) {
        sessions.open(route: route); showMainWindow?()
    }
    func changeBase(_ base: URL?) { engine("switch", parent: base ?? userHome) }
    /// 「提醒我」这一下：存的**是我们的偏好**（系统拒绝也照存，那是用户的意图本身）。
    /// 拨开而系统还没问过 ⇒ **就地请求**（Apple 也把「从功能开关里请求」列为正解）；首次打开不弹框。
    ///
    /// 上面这句依赖实际触发：函数体只 `refreshAuthorization()`（读状态）不够，
    /// 还需调用 `requester()` 在「偏好开而系统未问过」时就地请求；
    /// 系统已经问过时 `enableExplicitly` 只读状态、不会重复弹框。
    func setNotifications(_ value: Bool) async {
        guard canChangeNotifications else { return }
        notificationsEnabled = value
        notifications.preference = value
        defaults.set(value, forKey: "notificationsEnabled")
        if value { _ = await notifications.enableExplicitly() }
        await notifications.refreshAuthorization()
    }
    /// 回到前台／设置页出现时重读系统状态：用户在系统设置里改了，这边自己跟上。
    func refreshNotifications() async { await notifications.refreshAuthorization() }
    /// 「去系统设置允许」：把用户送到系统的通知设置面板。
    func openNotificationSettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") else { return }
        NSWorkspace.shared.open(url)
    }
    var canChangeNotifications: Bool {
        #if DEBUG
        if isValidation { return systemTestRoot != nil && systemTestAuthorization.contains("notifications") }
        #endif
        return !isValidation
    }
    var canChangeLogin: Bool {
        #if DEBUG
        if isValidation { return systemTestRoot != nil && systemTestAuthorization.contains("login") }
        #endif
        return !isValidation
    }
    func refreshLogin() {
        #if DEBUG
        if systemTestRoot != nil { loginStatus = SMAppService.mainApp.status; return }
        #endif
        if !isValidation { loginStatus = SMAppService.mainApp.status }
    }
    func setLogin(_ value: Bool) {
        guard canChangeLogin else { return }
        do { if value { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }; refreshLogin() }
        catch { actionMessage = error.localizedDescription; refreshLogin() }
    }
    @discardableResult
    func installCLI(at directory: String? = nil, upgrade: Bool = false) -> Task<Void, Never>? {
        guard !engineBusy, !isQuitting else { return installTask }
        let candidate = directory ?? cliDirectory
        if upgrade {
            reconnectTask?.cancel(); reconnectTask = nil
            reconnectAttempts = 0
            shutdownRequest = nil
            disconnectEngine()
            phase = .stopping
        }
        engineBusy = true
        let task = Task {
            defer {
                engineBusy = false
                installTask = nil
                if upgrade, !Task.isCancelled, !isQuitting {
                    engine("status")
                }
            }
            do {
                let installed = try await ComponentInstallation.install(app: appURL, home: userHome, bin: candidate,
                    legacyParent: defaults.string(forKey: "baseDirectory"), upgrade: upgrade)
                guard !Task.isCancelled, !isQuitting else { return }
                guard let command = installed.command else { throw WireError.invalid("终端组件安装未完成") }
                cliDirectory = URL(fileURLWithPath: command).deletingLastPathComponent().path
                defaults.set(cliDirectory, forKey: "cliDirectory"); defaults.removeObject(forKey: "baseDirectory")
                actionMessage = "组件安装已完成：\(command)"
                readSettings()
            } catch {
                guard !Task.isCancelled, !isQuitting else { return }
                actionMessage = error.localizedDescription
            }
        }
        installTask = task
        return task
    }
    func uninstallIntegration(onQuitRequest: @escaping @MainActor () -> Void = { NSApp.terminate(nil) }) {
        removingIntegration = true
        onQuitRequest()
    }
    private func unregisterIntegrationIfNeeded() throws {
        #if DEBUG
        if let override = unregisterLoginItemForTesting { try override(); return }
        #endif
        if !isValidation, [.enabled, .requiresApproval].contains(SMAppService.mainApp.status) {
            try SMAppService.mainApp.unregister()
        }
    }
    private func finishQuit() {
        do {
            if removingIntegration {
                try unregisterIntegrationIfNeeded()
            }
            validationEvent("app.clean-exit", detail: "")
            fileLog.write(.info, "app.stopped")
            fileLog.close { [weak self] in
                self?.cleanExitCompleted = true
                self?.cleanExit?()
            }
        } catch {
            isQuitting = false
            removingIntegration = false
            phase = .fault("App 系统集成移除失败：\(error.localizedDescription)")
            onUnconfirmedShutdown?()
        }
    }
    private func recordDiagnostic(_ text: String) {
        // stderr may be routine output and may contain credentials. Keep only its occurrence.
        fileLog.write(.debug, "host.stderr")
    }
    func validationEvent(_ event: String, detail: String) {
        fileLog.write(.debug, event)
        #if DEBUG
        guard isValidation else { return }
        if let data = try? JSONSerialization.data(withJSONObject: ["event": event, "detail": detail]) {
            FileHandle.standardOutput.write(data + Data([10]))
        }
        #endif
    }
}

#if DEBUG
extension AppModel {
    func teardownForTesting(cancelInstall: Bool = false) async {
        if cleanExitCompleted { return }
        if cancelInstall {
            installTask?.cancel()
        }
        if let task = installTask {
            await task.value
        }
        isQuitting = true
        settingsTask?.cancel()
        if let task = settingsTask {
            await task.value
        }
        await withCheckedContinuation { continuation in
            requestQuit { continuation.resume() }
        }
    }

    nonisolated static func systemTestRoot(bundle: Bundle) -> URL? {
        guard let id = bundle.bundleIdentifier, id.hasPrefix("com.magiccode.validation."), id.hasSuffix(".dev"),
              let path = bundle.object(forInfoDictionaryKey: "MagicSystemTestRoot") as? String else { return nil }
        let root = URL(fileURLWithPath: path)
        let resolved = root.resolvingSymlinksInPath()
        guard ["/tmp", "/private/tmp"].contains(resolved.deletingLastPathComponent().path), resolved.lastPathComponent.hasPrefix("magic-system-test-") else { return nil }
        return root
    }
    var systemTestRoot: URL? { Bundle(url: appURL).flatMap { Self.systemTestRoot(bundle: $0) } }
    func refreshSystemTestAuthorization() {
        guard let root = systemTestRoot else { return }
        let json = (try? JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("system-authorization.json")))) as? [String: Any]
        let allowed = json?["bundle"] as? String == Bundle(url: appURL)?.bundleIdentifier ? Set(json?["allow"] as? [String] ?? []) : []
        if systemTestAuthorization != allowed { systemTestAuthorization = allowed }
    }
    func writeSystemTestState() async {
        guard let root = systemTestRoot else { return }
        refreshSystemTestAuthorization(); refreshLogin(); await notifications.refreshAuthorization()
        let value: [String: Any] = ["bundle": Bundle(url: appURL)?.bundleIdentifier ?? "", "root": root.path,
            "phase": String(describing: phase), "isCurrent": isCurrent,
            "serviceInstance": identity?.serviceInstance ?? "",
            "revision": projection?.revision ?? -1, "selectedSession": sessions.readingSession ?? "", "selectedNotice": sessions.route?.notice.id ?? "",
            "loginStatus": loginStatus.rawValue, "loginWritesAllowed": canChangeLogin,
            "notificationAuthorization": notifications.authorization, "notificationWritesAllowed": canChangeNotifications,
            "notificationAuthorizationStatus": notifications.authorizationStatus.rawValue,
            "notificationPreference": notificationsEnabled,
            // 把失败原因也交出来供诊断读取（原先 `actionMessage` 只进 UI）；空串＝此刻没有待报的失败。
            "actionMessage": actionMessage ?? "",
            // 判「横幅为什么没出来」的检查项之一：发送方 App 当时是否在前台
            //（macOS 前台默认不弹，须 willPresent 显式返回 .banner）。
            "appActive": NSApp?.isActive == true,
            // 长期窗口（设置/定位窗口）在 ⇒ regular：Dock 有图标、Cmd+Tab 切得到；关光 ⇒ accessory。
            // `activationPolicyChanges` 只记**真的切过**的几次：展开菜单栏面板时它不该多出一条。
            "activationPolicy": LongLivedWindows.shared.policyName,
            "activationPolicyChanges": LongLivedWindows.shared.transitions]
        try? PrivateFiles.write(JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]), to: root.appendingPathComponent("system-state.json"))
    }
    func restoreSystemTestNotifications() async {
        guard let root = systemTestRoot, canChangeNotifications else { return }
        // App 侧没有「偏好」可关：恢复只做一件事——把本轮发过的 request id 从系统里撤掉。
        let requests = (try? JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("system-notification-requests.json")))) as? [[String: Any]] ?? []
        notifications.removeNotifications(identifiers: requests.compactMap { $0["identifier"] as? String })
        await writeSystemTestState()
    }
}
#endif
