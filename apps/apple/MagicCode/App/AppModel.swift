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
    private let fileLog = DiagnosticFileLog()
    private var serviceTask: Task<Void, Never>?
    var base: URL
    var phase: Phase = .starting
    var engineReady: Bool { phase == .ready }
    var canChangeData: Bool { localImpact.isEmpty && phase != .stopping }
    var debugMode = false
    var logDirectory: String { base.appendingPathComponent("logs").path }
    var logProblem: String?
    var integrationNote: String?
    var terminalLaunchNotice: String?
    var showMainWindow: (() -> Void)?
    var showSettingsWindow: (() -> Void)?
    var diagnosticsArguments: [String] = []
    var cliDirectory: String
    var appearance: AppAppearance { didSet { defaults.set(appearance.rawValue, forKey: "appAppearance"); updateAppearance() } }
    var language: MagicLanguage { didSet { defaults.set(language.rawValue, forKey: "appLanguage"); notifications?.language = language } }
    var theme: MagicTheme { didSet { defaults.set(theme.rawValue, forKey: "appTheme") } }
    var preferredTerminal: PreferredTerminal { didSet { defaults.set(preferredTerminal.rawValue, forKey: "preferredTerminal") } }
    var openMode: TerminalOpenMode { didSet { defaults.set(openMode.rawValue, forKey: "terminalOpenMode") } }
    var terminalActionTitle: String {
        let target = TerminalLauncher.resolveTerminal(preferred: preferredTerminal)
        let name = target.title(language)
        return target == .copyOnly ? name : language("用 \(name) 打开", "Open in \(name)")
    }
    var canChangeLogin: Bool { !isValidation || validationAllows("login") }
    var canChangeNotifications: Bool { !isValidation || validationAllows("notifications") }
    var launchAtLogin: Bool {
        get { SMAppService.mainApp.status == .enabled }
        set {
            guard canChangeLogin else { return }
            do {
                if newValue { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                integrationNote = language("登录设置已更新", "Login settings updated")
            } catch { integrationNote = error.localizedDescription }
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
        sentinel.onProjection = { [weak self] projection in self?.observe(projection) }
        sentinel.onDisconnect = { [weak self] in
            guard let self else { return }
            notifications?.disconnect()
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
            guard let self else { return }
            returnToSentinel()
            workbench.schedule = DesktopTarget(id, nodeId: node)
            workbench.showSchedules()
            openWorkbench()
        }
        notifications.openReport = { [weak self] id, node in
            guard let self else { return }
            returnToSentinel()
            workbench.showReport(id, nodeId: sentinel.target(id, nodeId: node).nodeId)
            openWorkbench()
        }
        sentinel.onSchedules = { [weak self] plans in
            self?.notifications?.observeSchedules(plans)
        }
        notifications.suppressWhenTerminalOpen = { [weak self] in
            guard let self else { return false }
            return suppressWhenTerminalOpen && !sentinel.isRemote
        }
        notifications.failure = { [weak self] message in self?.integrationNote = message }
        notifications.openRoute = { [weak self] route in
            guard let self else { return }
            returnToSentinel()
            if route.base == sentinel.identity?.base {
                workbench.showSession(sentinel.target(route.session, nodeId: route.nodeId), source: route.notice.source)
            } else {
                sentinel.error = language("通知来自另一个数据目录", "Notification belongs to another data directory")
            }
            openWorkbench()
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
        updateBadge()
    }

    var works: [NativeWork] { sentinel.projection?.works ?? [] }
    var localImpact: [NativeWork] { sentinel.isRemote ? [] : works.filter { !$0.isRemote && $0.affected } }
    var active: [NativeWork] { works.filter { $0.state == .running || $0.state == .stopping } }
    var urgent: [NativeWork] { works.filter { $0.pendingQuestion != nil || $0.currentNotice?.kind == .needsYou || $0.state == .waiting } }
    var faults: [CompanionSchedule] { sentinel.schedules.filter { $0.status == .faulted } }
    var unread: [CompanionReport] { sentinel.reports.filter { $0.inboxStatus == .unread } }
    var unreadCount: Int { sentinel.unreadCount }
    var mark: MenuMark {
        if case .fault = phase { return .attention }
        if phase == .unreachable || !urgent.isEmpty || works.contains(where: { $0.goal?.verdicts.last?.cause == .needsYou && $0.goal?.status == .paused }) || (sentinel.projection?.scheduleSummary?.faultedCount ?? 0) > 0 ||
            sentinel.projection?.cluster?.peers.contains(where: { $0.state == .attention }) == true { return .attention }
        return active.isEmpty && (sentinel.projection?.scheduleSummary?.runningCount ?? 0) == 0 ? .idle : .active
    }

    func start() {
        updateAppearance()
        control(CommandLine.arguments.contains("--settings") ? "status" : "start", install: true)
        Task { await notifications?.refreshAuthorization() }
    }
    func returnToSentinel() {
        if direct != nil { direct = nil }
    }

    func connectLocal() {
        if direct != nil { returnToSentinel() }
        else { control("status") }
    }

    func connectDirect(_ connect: (CompanionStore) async throws -> Void) async rethrows {
        if sentinel.connected && !sentinel.isRemote {
            let remote = CompanionStore()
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
    func changeBase(_ base: URL?) { control("switch", parent: base ?? userHome) }
    func stop() {
        if localImpact.isEmpty { control("stop"); return }
        let alert = NSAlert()
        alert.messageText = language("停止本机引擎？", "Stop the local engine?")
        alert.informativeText = language("以下工作将被中断", "This will interrupt") + "\n\n" + localImpact.map(\.title).joined(separator: "\n")
        alert.addButton(withTitle: language("取消", "Cancel"))
        alert.addButton(withTitle: language("停止", "Stop"))
        if alert.runModal() == .alertSecondButtonReturn { control("stop") }
    }

    private func control(_ action: String, parent: URL? = nil, install: Bool = false) {
        serviceTask?.cancel()
        serviceTask = Task {
            do {
                if install && FileManager.default.isExecutableFile(atPath: appURL.appendingPathComponent("Contents/Helpers/magic-engine").path) {
                    let installed = try await ComponentInstallation.install(app: appURL, home: userHome, legacyParent: defaults.string(forKey: "baseDirectory"))
                    if let command = installed.command { cliDirectory = URL(fileURLWithPath: command).deletingLastPathComponent().path }
                    defaults.removeObject(forKey: "baseDirectory")
                }
                let engine = try ComponentInstallation.engine(userHome)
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
                if action == "switch" || result.state != "ready" { returnToSentinel() }
                if let path = result.base, path != base.path {
                    base = URL(fileURLWithPath: path)
                    workbench.drafts.removeAll()
                    workbench.terminal = nil
                    workbench.report = nil
                    workbench.schedule = nil
                }
                sentinel.configureLocal(executable: appURL.appendingPathComponent("Contents/Helpers/magic-engine"), home: userHome,
                                     parent: base.deletingLastPathComponent())
                if result.state == "ready", let record = result.record {
                    if let error = result.error { integrationNote = error }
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
                if install || action == "switch" { await loadDiagnostics() }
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
            integrationNote = result.error
        } catch { integrationNote = error.localizedDescription }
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
                    defaults.set(cliDirectory, forKey: "cliDirectory")
                    integrationNote = language("安装完成 ", "Installed ") + command
                }
                if upgrade { control("status") }
            } catch { integrationNote = error.localizedDescription }
        }
    }

    func uninstallIntegration() {
        guard canChangeLogin else { return }
        do {
            if [.enabled, .requiresApproval].contains(SMAppService.mainApp.status) { try SMAppService.mainApp.unregister() }
            NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0)
        } catch { integrationNote = error.localizedDescription }
    }

    func openTerminal(_ sessionId: String, nodeId: String?, workspace: [String]) {
        Task {
            let preferred = preferredTerminal
            let target = TerminalLauncher.resolveTerminal(preferred: preferred)
            if let nodeId, target != .copyOnly, store.isRemote || sentinel.isRemote {
                do {
                    let (cluster, _) = try await sentinel.localCluster()
                    guard cluster.peers.contains(where: { $0.nodeId == nodeId }) else {
                        terminalLaunchNotice = language("终端接回需要集群配对。请在引擎中添加此节点的集群邀请。",
                                                        "To resume in Terminal, add this node’s cluster invite in Engines.")
                        workbench.showEngines()
                        openWorkbench()
                        return
                    }
                } catch {
                    terminalLaunchNotice = error.localizedDescription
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
            terminalLaunchNotice = outcome.message
        }
    }

    func close() async {
        serviceTask?.cancel()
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
