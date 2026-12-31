import AppKit
import MagicKit
import ServiceManagement
import SwiftUI

enum AppAppearance: String, CaseIterable {
    case system, light, dark
}

@MainActor @Observable final class AppModel {
    enum Phase: Equatable {
        case starting, ready, stopping, stopped, unreachable, fault(String)
    }

    let sentinel = CompanionStore()
    // 本机在线时，工作台直连不接管哨兵的 UDS 订阅。
    private var direct: CompanionStore? {
        didSet {
            oldValue?.disconnect()
            workbench.clearSession()
            workbench.report = nil
            workbench.schedule = nil
            workbench.terminal = nil
        }
    }
    var store: CompanionStore { direct ?? sentinel }
    let workbench = WorkbenchState()
    let userHome: URL
    let appURL: URL
    let defaults: UserDefaults
    let isValidation: Bool
    let notifications: NotificationCoordinator?
    private struct NearbyConfig: Equatable {
        let nodeId: String
        let hostName: String
        let port: Int
    }

    private let fileLog = DiagnosticFileLog()
    private var serviceTask: Task<Void, Never>?
    let nearbyPairing = NearbyPairingAdvertiser()
    var nearbyPairingBusy = false
    var nearbyPairingError: String?
    @ObservationIgnored private var activeNearbyConfig: NearbyConfig?
    @ObservationIgnored private var nearbyStartingSince: Date?
    @ObservationIgnored private var nearbyPromptWindow = NearbyPairingPromptWindow()
    @ObservationIgnored private var nearbyObserveTask: Task<Void, Never>?
    var base: URL
    var phase: Phase = .starting {
        didSet {
            if oldValue != phase { syncNearbyPairing() }
        }
    }
    var engineReady: Bool { phase == .ready }
    var canChangeData: Bool { localImpact.isEmpty && phase != .stopping }
    var debugMode = false
    var logDirectory: String { base.appendingPathComponent("logs").path }
    var logProblem: String?
    let integrationNote = TransientNotice()
    var showMainWindow: (() -> Void)?
    var showSettingsWindow: (() -> Void)?
    var diagnosticsArguments: [String] = []
    var cliDirectory: String { didSet { defaults.set(cliDirectory, forKey: "cliDirectory") } }
    var appearance: AppAppearance { didSet { defaults.set(appearance.rawValue, forKey: "appAppearance"); updateAppearance() } }
    var language: MagicLanguage { didSet { defaults.set(language.rawValue, forKey: "appLanguage"); notifications?.language = language } }
    var theme: MagicTheme { didSet { defaults.set(theme.rawValue, forKey: "appTheme") } }
    var preferredTerminal: PreferredTerminal { didSet { defaults.set(preferredTerminal.rawValue, forKey: "preferredTerminal") } }
    var openMode: TerminalOpenMode { didSet { defaults.set(openMode.rawValue, forKey: "terminalOpenMode") } }
    var terminalActionTitle: String {
        let target = TerminalLauncher.resolveTerminal(preferred: preferredTerminal)
        if target == .warp { return language("打开 Warp 并复制命令", "Open Warp and Copy Command") }
        let name = target.title(language)
        return target == .copyOnly ? name : language("在 \(name) 中接回", "Resume in \(name)")
    }
    var canChangeLogin: Bool { !isValidation || validationAllows("login") }
    var canChangeNotifications: Bool { !isValidation || validationAllows("notifications") }
    var launchAtLogin: Bool {
        get { SMAppService.mainApp.status == .enabled }
        set {
            guard canChangeLogin else { return }
            do {
                if newValue { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                integrationNote.show(language("登录设置已更新", "Login settings updated"))
            } catch { integrationNote.show(error.localizedDescription, isError: true) }
        }
    }
    var routineNotificationsEnabled: Bool {
        didSet {
            defaults.set(routineNotificationsEnabled, forKey: "routineNotificationsEnabled")
            notifications?.routinePreference = routineNotificationsEnabled
            if routineNotificationsEnabled && canChangeNotifications { Task { _ = await notifications?.enableExplicitly() } }
        }
    }
    var suppressWhenTerminalOpen: Bool {
        didSet { defaults.set(suppressWhenTerminalOpen, forKey: "suppressWhenTerminalOpen") }
    }
    var notificationsEnabled: Bool {
        didSet {
            defaults.set(notificationsEnabled, forKey: "notificationsEnabled")
            notifications?.preference = notificationsEnabled
            if notificationsEnabled && canChangeNotifications { Task { _ = await notifications?.enableExplicitly() } }
        }
    }
    var allowNearbyPairing: Bool {
        didSet {
            defaults.set(allowNearbyPairing, forKey: "allowNearbyPairing")
            syncNearbyPairing()
        }
    }

    init(appURL: URL = Bundle.main.bundleURL, validationRoot: URL? = nil) {
        self.appURL = appURL
        isValidation = validationRoot != nil
        let home = validationRoot ?? FileManager.default.homeDirectoryForCurrentUser
        userHome = home
        let prefs = validationRoot.map { UserDefaults(suiteName: "\($0.path)/MagicCode.Validation")! } ?? .standard
        defaults = prefs
        base = home.appendingPathComponent(".magic")
        cliDirectory = prefs.string(forKey: "cliDirectory") ?? home.appendingPathComponent(".local/bin").path
        language = MagicLanguage(rawValue: prefs.string(forKey: "appLanguage") ?? "") ?? .system
        appearance = AppAppearance(rawValue: prefs.string(forKey: "appAppearance") ?? "") ?? .system
        theme = MagicTheme(rawValue: prefs.string(forKey: "appTheme") ?? "") ?? .obsidian
        preferredTerminal = PreferredTerminal(rawValue: prefs.string(forKey: "preferredTerminal") ?? "") ?? .auto
        openMode = TerminalOpenMode(rawValue: prefs.string(forKey: "terminalOpenMode") ?? "") ?? .newTab
        routineNotificationsEnabled = prefs.bool(forKey: "routineNotificationsEnabled")
        suppressWhenTerminalOpen = prefs.object(forKey: "suppressWhenTerminalOpen") as? Bool ?? true
        notificationsEnabled = prefs.object(forKey: "notificationsEnabled") as? Bool ?? true
        allowNearbyPairing = prefs.object(forKey: "allowNearbyPairing") as? Bool ?? true
        #if DEBUG
        let systemTest = Bundle(url: appURL).flatMap { Self.systemTestRoot(bundle: $0) } != nil
        #else
        let systemTest = false
        #endif
        notifications = validationRoot == nil || systemTest ? NotificationCoordinator() : nil
        sentinel.configureLocal(executable: appURL.appendingPathComponent("Contents/Helpers/magic-engine"), home: home)
        configureNotifications()
        #if DEBUG
        if systemTest { setupValidation() }
        #endif
        sentinel.onSourceChange = workbench.clearSession
        sentinel.isReadingReports = { [weak self] source, status in
            guard let self, store === source, workbench.page == .inbox, LongLivedWindows.shared.workbenchOpen else { return false }
            return status == (workbench.archived ? .archived : .unread)
        }
        sentinel.onProjection = { [weak self] projection in self?.observe(projection) }
        sentinel.onDisconnect = { [weak self] in
            guard let self else { return }
            notifications?.disconnect()
            syncNearbyPairing()
            if !sentinel.isRemote && phase == .ready { control("status") }
        }
    }

    func updateAppearance() {
        NSApplication.shared.appearance = switch appearance {
        case .system: nil
        case .light: NSAppearance(named: .aqua)
        case .dark: NSAppearance(named: .darkAqua)
        }
    }

    func openSettings() { showSettingsWindow?() }
    func openWorkbench() { showMainWindow?() }

    // 通知和菜单栏都能切换工作台的节点；先让当前表单完成，避免切页销毁输入。
    func openFromSentinel(_ route: @escaping (WorkbenchState) -> Void) {
        Task {
            await LongLivedWindows.shared.finishEditing(in: "workbench")
            await returnToSentinel()
            route(workbench)
            openWorkbench()
        }
    }

    func confirmDiscardingDrafts(title: String, action: String, switchingBase: Bool = false) -> Bool {
        let hasDrafts = switchingBase ? workbench.hasLocalDrafts || sentinel.hasLocalFeedbackDraft
                                     : workbench.hasDrafts || sentinel.hasFeedbackDraft
        guard hasDrafts else { return true }
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = switchingBase
            ? language("将丢弃本机草稿及当前目录下的审批附言。远端会话的消息草稿会保留。", "Local drafts and approval notes in this directory will be discarded. Remote message drafts will be kept.")
            : language("本机和远端会话中尚未发送的内容将丢失。", "Unsent drafts in local and remote sessions will be lost.")
        alert.addButton(withTitle: language("取消", "Cancel"))
        alert.addButton(withTitle: action)
        return alert.runModal() == .alertSecondButtonReturn
    }

    private func configureNotifications() {
        guard let notifications else { return }
        let receiver = defaults.string(forKey: "notificationReceiverId") ?? "macos:\(UUID().uuidString)"
        defaults.set(receiver, forKey: "notificationReceiverId")
        notifications.receiverId = receiver
        notifications.preference = notificationsEnabled
        notifications.routinePreference = routineNotificationsEnabled
        notifications.maySend = { [weak self] in self?.canChangeNotifications == true }
        notifications.language = language
        notifications.openSchedule = { [weak self] id, node in
            self?.openFromSentinel {
                $0.schedule = DesktopTarget(id, nodeId: node)
                $0.showSchedules()
            }
        }
        notifications.openReport = { [weak self] id, node in
            guard let self else { return }
            openFromSentinel { state in
                let key = self.sentinel.target(id, nodeId: node)
                state.showReport(id, nodeId: key.nodeId)
                state.archived = self.sentinel.reports.first { $0.id == id && $0.nodeId == key.nodeId }?.inboxStatus == .archived
            }
        }
        sentinel.onSchedules = { [weak self] plans in
            self?.notifications?.observeSchedules(plans)
        }
        notifications.suppressWhenTerminalOpen = { [weak self] in
            guard let self else { return false }
            return suppressWhenTerminalOpen && !sentinel.isRemote
        }
        notifications.failure = { [weak self] message in self?.integrationNote.show(message, isError: true) }
        notifications.openRoute = { [weak self] route in
            guard let self else { return }
            openFromSentinel { workbench in
                if route.base == self.sentinel.identity?.base {
                    workbench.showSession(self.sentinel.target(route.session, nodeId: route.nodeId), source: route.notice.source)
                } else {
                    self.sentinel.error = self.language("通知来自另一个数据目录", "Notification belongs to another data directory")
                }
            }
        }
        notifications.currentWorksByKey = { [weak self] keys in
            guard let self else { return [] }
            var result = [NativeWork]()
            for key in keys {
                if case .nativeInspected(let response) = try? await sentinel.call(.nativeInspect(.init(request: UUID().uuidString, session: key.session, nodeId: key.nodeId))),
                   let work = response.work { result.append(work) }
            }
            return result
        }
        notifications.deliveredForKey = { [weak self] receiver, node, ids in
            guard let self, let identity = sentinel.identity else { return }
            sentinel.send(.nativeDelivered(.init(serviceInstance: identity.serviceInstance, nodeId: node, receiver: receiver, ids: ids)))
        }
    }

    func openNotificationSettings() {
        NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")!)
    }

    private func updateBadge() {
        if isValidation { return }
        NSApp.dockTile.badgeLabel = unreadCount > 0 ? String(unreadCount) : nil
    }

    private func observe(_ snapshot: NativeProjection) {
        guard let identity = sentinel.identity else { return }
        let fresh = notifications?.serviceInstance != identity.serviceInstance
        notifications?.observe(snapshot, identity: identity)
        if fresh { Task { await notifications?.reconcile() } }
        syncNearbyPairing()
        updateBadge()
    }

    func syncNearbyPairing() {
        guard !isValidation, engineReady, !sentinel.isRemote, allowNearbyPairing,
              let cluster = sentinel.projection?.cluster, cluster.listening,
              let nodeId = cluster.nodeId, !nodeId.isEmpty else {
            nearbyPairing.stop()
            activeNearbyConfig = nil
            nearbyStartingSince = nil
            nearbyPromptWindow.close()
            return
        }
        let hostName = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        let port = Int(cluster.listen.port)
        let config = NearbyConfig(nodeId: nodeId, hostName: hostName, port: port)
        let starting = activeNearbyConfig == config
            && !nearbyPairing.active
            && nearbyPairing.lastError == nil
            && nearbyStartingSince.map { Date().timeIntervalSince($0) < 2 } == true
        if activeNearbyConfig != config || (!nearbyPairing.active && !starting) {
            activeNearbyConfig = config
            nearbyStartingSince = Date()
            nearbyPairing.start(nodeId: nodeId, hostName: hostName, listenPort: port)
        }
    }

    func retryNearbyPairing() {
        activeNearbyConfig = nil
        nearbyStartingSince = nil
        syncNearbyPairing()
    }

    private func startNearbyObservation() {
        guard !isValidation, nearbyObserveTask == nil else { return }
        nearbyObserveTask = Task { [weak self] in
            let stream = Observations { [weak self] in
                self?.nearbyPairing.pendingRequest?.id
            }
            for await requestId in stream {
                guard !Task.isCancelled, let self else { break }
                if requestId != nil {
                    self.nearbyPairingError = nil
                    self.nearbyPromptWindow.show(
                        content: NearbyPairingPromptHostView(model: self),
                        onUserClose: { [weak self] in self?.rejectNearbyPairing() }
                    )
                } else {
                    self.nearbyPromptWindow.close()
                    self.nearbyPairingBusy = false
                }
            }
        }
    }

    func approveNearbyPairing() {
        guard !nearbyPairingBusy,
              let cluster = sentinel.projection?.cluster,
              let req = nearbyPairing.pendingRequest else { return }
        let requestId = req.id
        nearbyPairingBusy = true
        nearbyPairingError = nil
        let previousError = nearbyPairing.lastError
        Task { [weak self] in
            guard let self else { return }
            var grantError: String?
            await nearbyPairing.approve { [weak self] in
                guard let self else { throw NearbyPairingError.connectionClosed }
                do {
                    let port = Int(cluster.listen.port)
                    let candidates = LocalAddressCollector.candidates(port: port)
                    let primary = candidates.first ?? "127.0.0.1:\(port)"
                    let (_, encoded) = try await self.sentinel.localCluster(
                        .companionIssue(.init(name: req.deviceName, endpoint: primary))
                    )
                    guard let encoded else { throw NearbyPairingError.invalidMessage }
                    let invite = try JSONDecoder().decode(CompanionInvite.self, from: Data(encoded.utf8))
                    if !self.isValidation { try? PairingKeychain.saveIssued(encoded) }
                    let hostName = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
                    return PairGrantPayload(
                        invite: invite,
                        hostName: hostName,
                        endpoints: candidates.isEmpty ? [primary] : candidates,
                        serviceName: hostName
                    )
                } catch {
                    grantError = error.localizedDescription
                    throw error
                }
            }
            let failure = grantError ?? (nearbyPairing.lastError != previousError ? nearbyPairing.lastError : nil)
            if nearbyPairing.pendingRequest == nil || nearbyPairing.pendingRequest?.id == requestId {
                nearbyPairingBusy = false
                if let failure {
                    nearbyPairingError = failure
                }
            }
            if let failure {
                integrationNote.show(failure, isError: true)
            }
        }
    }

    func rejectNearbyPairing() {
        nearbyPairing.reject()
        nearbyPairingError = nil
        nearbyPairingBusy = false
    }

    var works: [NativeWork] { sentinel.projection?.works ?? [] }
    var localImpact: [NativeWork] { sentinel.isRemote ? [] : works.filter { !$0.isRemote && $0.affected } }
    var active: [NativeWork] { works.filter { $0.state == .running || $0.state == .stopping } }
    var unreadResults: [NativeWork] {
        works.filter { $0.currentNotice?.unread == true && ($0.currentNotice?.kind == .done || $0.currentNotice?.kind == .failed) }
    }
    var idleTerminals: [NativeWork] {
        works.filter { $0.terminalOpen && $0.state == .idle && $0.currentNotice?.unread != true }
    }
    var urgent: [NativeWork] { works.filter { $0.pendingQuestion != nil || $0.currentNotice?.kind == .needsYou || $0.state == .waiting } }
    var faults: [CompanionSchedule] { sentinel.schedules.filter { $0.status == .faulted } }
    var unread: [CompanionReport] { sentinel.reports.filter { $0.inboxStatus == .unread } }
    var unreadCount: Int { sentinel.unreadCount }
    var mark: MenuMark {
        if case .fault = phase { return .attention }
        if nearbyPairing.pendingRequest != nil || phase == .unreachable || !urgent.isEmpty || works.contains(where: { $0.goal?.verdicts.last?.cause == .needsYou && $0.goal?.status == .paused }) || (sentinel.projection?.scheduleSummary?.faultedCount ?? 0) > 0 ||
            sentinel.projection?.cluster?.peers.contains(where: { $0.state == .attention }) == true { return .attention }
        return active.isEmpty && (sentinel.projection?.scheduleSummary?.runningCount ?? 0) == 0 ? .idle : .active
    }

    func start() {
        updateAppearance()
        startNearbyObservation()
        control(CommandLine.arguments.contains("--settings") ? "status" : "start", startup: true)
        Task { await notifications?.refreshAuthorization() }
    }
    private func returnToSentinel() async {
        guard direct != nil else { return }
        await LongLivedWindows.shared.finishRemoteSettings()
        direct = nil
    }

    func connectLocal() async {
        if direct != nil { await returnToSentinel() }
        else { control("status") }
    }

    func forgetRemote() async throws {
        if store.isRemote { await LongLivedWindows.shared.finishRemoteSettings() }
        try PairingKeychain.remove()
        if direct != nil { direct = nil }
        let wasRemote = sentinel.isRemote
        sentinel.forgetPairing()
        if wasRemote { control("status") }
    }

    func connectDirect(_ connect: (CompanionStore) async throws -> Void) async rethrows {
        await LongLivedWindows.shared.finishRemoteSettings()
        if sentinel.connected && !sentinel.isRemote {
            let remote = CompanionStore(directFrom: sentinel)
            try await connect(remote)
            direct = remote
        } else {
            try await connect(sentinel)
        }
    }

    func connectRemote() async {
        guard !isValidation else { return }
        do {
            if let invite = try PairingKeychain.load() { await connectDirect { $0.connect(invite: invite) } }
        } catch { store.error = error.localizedDescription }
    }

    func refreshAfterWake() { control("status"); Task { await notifications?.refreshAuthorization() } }
    func startForReport() async throws {
        control("start")
        await serviceTask?.value
        if !sentinel.connected || sentinel.isRemote {
            if case .fault(let message) = phase { throw WireError.invalid(message) }
            throw URLError(.notConnectedToInternet)
        }
    }

    func startEngine() { control("start") }
    func changeBase(_ base: URL) { control("switch", parent: base) }
    func stop() {
        if localImpact.isEmpty { control("stop"); return }
        let alert = NSAlert()
        alert.messageText = language("停止本机引擎？", "Stop the local engine?")
        alert.informativeText = language("以下工作将被中断", "This will interrupt") + "\n\n" + localImpact.map(\.title).joined(separator: "\n")
        alert.addButton(withTitle: language("取消", "Cancel"))
        alert.addButton(withTitle: language("停止", "Stop"))
        if alert.runModal() == .alertSecondButtonReturn { control("stop") }
    }

    private func control(_ action: String, parent: URL? = nil, startup: Bool = false) {
        serviceTask?.cancel()
        serviceTask = Task {
            do {
                let components: InstalledComponents
                if startup && !FileManager.default.fileExists(atPath: ComponentInstallation.registry(userHome).path) {
                    components = try await ComponentInstallation.install(app: appURL, home: userHome, legacyParent: defaults.string(forKey: "baseDirectory"))
                    defaults.removeObject(forKey: "baseDirectory")
                } else {
                    components = try ComponentInstallation.read(userHome)
                }
                let engine = try components.engineURL
                if startup {
                    if let command = components.command {
                        cliDirectory = URL(fileURLWithPath: command).deletingLastPathComponent().path
                    } else if components.cli == nil && defaults.string(forKey: "cliDirectory") == nil {
                        // 仅装过 Engine 时独立补齐终端入口，不阻塞连接，也不重装用户已移除的 CLI。
                        installCLI()
                    }
                }
                if action == "start" { phase = .starting }
                if action == "stop" || action == "switch" { phase = .stopping }
                var result = try await EngineControl.run(engine: engine, action: action, home: userHome, parent: parent,
                                                         expected: phase == .stopping && !sentinel.isRemote ? sentinel.identity : nil)
                for _ in 0..<60 {
                    if result.state != "starting" && result.state != "stopping" { break }
                    try await Task.sleep(for: .milliseconds(500))
                    result = try await EngineControl.run(engine: engine, action: "status", home: userHome)
                }
                try Task.checkCancellation()
                if action == "switch" || result.state != "ready" { await returnToSentinel() }
                if let path = result.base, path != base.path {
                    base = URL(fileURLWithPath: path)
                    workbench.changeLocalBase()
                }
                sentinel.configureLocal(executable: appURL.appendingPathComponent("Contents/Helpers/magic-engine"), home: userHome,
                                     parent: base.deletingLastPathComponent())
                if result.state == "ready", let record = result.record {
                    if let error = result.error { integrationNote.show(error, isError: true) }
                    if sentinel.identity?.serviceInstance != record.serviceInstance { try await sentinel.connectAndWait(record: record) }
                    phase = .ready
                } else {
                    if !sentinel.isRemote { sentinel.disconnect() }
                    if result.state == "stopped" {
                        phase = .stopped
                    } else if ["unreachable", "starting", "stopping"].contains(result.state) { phase = .unreachable }
                    else { phase = .fault(result.error ?? result.state) }
                    if !sentinel.isRemote && (result.state == "stopped" || result.state == "failed") { await connectRemote() }
                }
                if startup || action == "switch" { await loadDiagnostics() }
            } catch {
                if !Task.isCancelled && !(error is CancellationError) { phase = .fault(error.localizedDescription); await connectRemote() }
            }
        }
    }

    private func loadDiagnostics() async {
        do {
            var result = try await sentinel.rpc(.companionSettingsRead(.init(request: UUID().uuidString)))
            if !diagnosticsArguments.isEmpty, let snapshot = result.snapshot {
                let args = diagnosticsArguments
                diagnosticsArguments = []
                let level = args.firstIndex(of: "--log-level").flatMap { SettingsActionDiagnosticsSetLogLevel(rawValue: args[$0 + 1]) }
                let change = SettingsActionDiagnosticsSet(source: .app, debugMode: args.contains("--debug") ? true : args.contains("--no-debug") ? false : nil, logLevel: level)
                result = try await sentinel.rpc(.companionSettingsApply(.init(request: UUID().uuidString, action: .diagnosticsSet(change), stamp: snapshot.stamp)))
            }
            if let snapshot = result.snapshot { applyDiagnostics(snapshot) }
            fileLog.write(.info, "app.started")
            if let error = result.error { integrationNote.show(error, isError: true) }
        } catch { integrationNote.show(error.localizedDescription, isError: true) }
    }

    func applyDiagnostics(_ snapshot: SettingsSnapshot) {
        debugMode = snapshot.configuration["debugMode"] == .bool(true)
        var level = LogLevel.info
        if case .string(let text) = snapshot.configuration["logLevel"] { level = LogLevel(rawValue: text) ?? .info }
        fileLog.configure(dataDir: base.path, level: level) { [weak self] error in Task { @MainActor in self?.logProblem = error } }
    }

    func installCLI(at directory: String? = nil, upgrade: Bool = false) {
        Task {
            do {
                let result = try await ComponentInstallation.install(app: appURL, home: userHome, bin: directory ?? cliDirectory, upgrade: upgrade)
                if let command = result.command {
                    cliDirectory = URL(fileURLWithPath: command).deletingLastPathComponent().path
                    integrationNote.show(language("安装完成 ", "Installed ") + command)
                }
                if upgrade { control("status") }
            } catch { integrationNote.show(error.localizedDescription, isError: true) }
        }
    }

    func uninstallIntegration() {
        guard canChangeLogin else { return }
        do {
            if [.enabled, .requiresApproval].contains(SMAppService.mainApp.status) { try SMAppService.mainApp.unregister() }
            NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0)
        } catch { integrationNote.show(error.localizedDescription, isError: true) }
    }

    func openTerminal(_ sessionId: String, nodeId: String?, workspace: [String], notice: TransientNotice) {
        Task {
            let preferred = preferredTerminal
            let target = TerminalLauncher.resolveTerminal(preferred: preferred)
            if let nodeId, target != .copyOnly, store.isRemote || sentinel.isRemote {
                do {
                    let (cluster, _) = try await sentinel.localCluster()
                    guard cluster.peers.contains(where: { $0.nodeId == nodeId }) else {
                        store.error = language("终端接回需要集群配对。请在引擎中添加此节点的集群邀请。",
                                               "To resume in Terminal, add this node’s cluster invite in Engines.")
                        workbench.showEngines()
                        openWorkbench()
                        return
                    }
                } catch {
                    notice.show(error.localizedDescription, isError: true)
                    return
                }
            }
            let parent = base.deletingLastPathComponent()
            let outcome = await TerminalLauncher.launch(preferred: preferred, target: target, openMode: openMode,
                workspace: workspace.first.map { URL(fileURLWithPath: $0) } ?? userHome,
                customMagicHome: parent.path == userHome.path ? nil : parent,
                executable: try? ComponentInstallation.cli(userHome), session: sessionId, nodeId: nodeId, lang: language) { text in
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(text, forType: .string)
                }
            switch outcome {
            case .launched: break
            case .copied(let message): notice.show(message)
            case .fallbackCopied(let message): notice.show(message, isError: true)
            }
        }
    }

    func close() async {
        serviceTask?.cancel()
        nearbyObserveTask?.cancel()
        nearbyObserveTask = nil
        nearbyPairing.stop()
        activeNearbyConfig = nil
        nearbyStartingSince = nil
        nearbyPairingError = nil
        nearbyPairingBusy = false
        nearbyPromptWindow.close()
        direct?.disconnect()
        sentinel.disconnect()
        notifications?.disconnect()
        await withCheckedContinuation { continuation in fileLog.close { continuation.resume() } }
    }
}

#if DEBUG
extension AppModel {
    nonisolated static func systemTestRoot(bundle: Bundle) -> URL? {
        guard let id = bundle.bundleIdentifier, id.hasPrefix("com.magiccode.validation."), id.hasSuffix(".dev"),
              let path = bundle.object(forInfoDictionaryKey: "MagicSystemTestRoot") as? String else { return nil }
        let root = URL(fileURLWithPath: path)
        let resolved = root.resolvingSymlinksInPath()
        guard ["/tmp", "/private/tmp"].contains(resolved.deletingLastPathComponent().path), resolved.lastPathComponent.hasPrefix("magic-system-test-") else { return nil }
        return root
    }
}
#endif
