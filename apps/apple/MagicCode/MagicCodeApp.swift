import SwiftUI
import AppKit
import MagicKit

@main struct MagicCodeApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model: AppModel
    init() {
        let args = CommandLine.arguments
        if args.contains("--help") || args.contains("-h") {
            print("Magic Code\n选项：--debug / --no-debug；--log-level <error|warn|info|debug|trace>\n显式设置保存到 config.json；无参数采用已保存设置。")
            exit(0)
        }
        #if DEBUG
        let fixedRoot = AppModel.systemTestRoot(bundle: .main)
        let root = fixedRoot ?? args.firstIndex(of: "--validation-root").flatMap { args.indices.contains($0 + 1) ? URL(fileURLWithPath: args[$0 + 1]) : nil }
        #else
        let root: URL? = nil
        #endif
        if Bundle.main.bundleIdentifier?.hasPrefix("com.magiccode.validation.") == true, root == nil {
            FileHandle.standardError.write(Data("系统验收隔离根无效，拒绝启动\n".utf8)); exit(78)
        }
        let diagnosticArgs: [String]
        do { diagnosticArgs = try Diagnostics.arguments(args) }
        catch { FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8)); exit(64) }
        let model = AppModel(validationRoot: root)
        model.diagnosticsArguments = diagnosticArgs
        _model = State(initialValue: model)
        AppDelegate.model = model
    }
    var body: some Scene {
        MenuBarExtra {
            StatusSentinelPanel(model: model)
                .magicAppearance(theme: model.theme, language: model.language)
        } label: {
            Image(nsImage: model.mark.image).accessibilityLabel("Magic Code")
        }
        .menuBarExtraStyle(.window)
        .commands { MagicCommands(model: model) }
    }
}

private enum MagicCommand: String {
    case settings = ",", newSession = "n", resume = "o", sentinel = "m", workbench = "0"
    case inbox = "1", sessions = "2", schedules = "3", engines = "4", inspector = "i"

    var option: Bool { self == .sentinel || self == .inspector }

    @MainActor func title(_ model: AppModel) -> String {
        let lang = model.language
        switch self {
        case .settings: return lang("设置…", "Settings…")
        case .newSession: return lang("新建会话", "New Session")
        case .resume: return model.terminalActionTitle
        case .sentinel: return lang("显示菜单栏面板", "Show Menu Bar Panel")
        case .workbench: return lang("打开工作台（数字 0）", "Open Workbench (zero)")
        case .inbox: return lang("收件箱", "Inbox")
        case .sessions: return lang("会话", "Sessions")
        case .schedules: return lang("定时计划", "Schedules")
        case .engines: return lang.enginesTitle
        case .inspector: return lang("检查器", "Inspector")
        }
    }

    @MainActor func perform(_ model: AppModel) {
        switch self {
        case .settings: return model.openSettings()
        case .resume: return model.workbench.openTerminal()
        case .inspector: return model.workbench.toggleInspector()
        case .sentinel:
            func statusButton(in view: NSView) -> NSStatusBarButton? {
                if let button = view as? NSStatusBarButton { return button }
                return view.subviews.lazy.compactMap { statusButton(in: $0) }.first
            }
            NSApp.windows.lazy.compactMap(\.contentView).compactMap { statusButton(in: $0) }.first?.performClick(nil)
            return
        case .newSession: model.workbench.createSession()
        case .inbox: model.workbench.showInbox()
        case .sessions: model.workbench.showSessions()
        case .schedules: model.workbench.showSchedules()
        case .engines: model.workbench.showEngines()
        case .workbench: break
        }
        model.openWorkbench()
    }
}

@MainActor struct MagicCommands: Commands {
    let model: AppModel

    private func item(_ command: MagicCommand) -> some View {
        Button(command.title(model)) { command.perform(model) }
            .keyboardShortcut(KeyEquivalent(Character(command.rawValue)), modifiers: command.option ? [.option, .command] : .command)
    }

    var body: some Commands {
        CommandGroup(replacing: .appSettings) { item(.settings) }
        CommandGroup(replacing: .newItem) { item(.newSession); item(.resume) }
        CommandMenu(model.language("工作台", "Workbench")) {
            item(.sentinel)
            item(.workbench)
            item(.inbox)
            item(.sessions)
            item(.schedules)
            item(.engines)
            item(.inspector)
        }
    }
}

@MainActor final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    static var model: AppModel?
    private var windows = [String: NSWindow]()
    private var wake: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let model = Self.model else { return }
        LongLivedWindows.shared.settle()
        // 菜单栏场景并不持有独立的 NSWindow。让 AppKit 在分发快捷键时按当前窗口校验命令。
        for item in NSApp.mainMenu?.items.flatMap({ $0.submenu?.items ?? [] }) ?? [] {
            guard let command = MagicCommand(rawValue: item.keyEquivalent),
                  item.keyEquivalentModifierMask == (command.option ? [.option, .command] : .command) else { continue }
            item.target = self
            item.action = #selector(performCommand)
            if command == .workbench {
                let menu = item.menu
                Task {
                    for await lang in Observations({ model.language }) {
                        menu?.title = lang("工作台", "Workbench")
                    }
                }
            }
        }
        model.showMainWindow = { [weak self, weak model] in
            guard let model else { return }
            self?.show(model, settings: false) { MacWorkbenchWindow(model: model) }
        }
        model.showSettingsWindow = { [weak self, weak model] in
            guard let model else { return }
            self?.show(model, settings: true) { MacSettingsWindow(model: model) }
        }
        wake = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in AppDelegate.model?.refreshAfterWake() }
        }
        #if DEBUG
        if model.isValidation { observeValidation(model) }
        #endif
        model.start()
        if CommandLine.arguments.contains("--settings") { model.openSettings() }
    }

    #if DEBUG
    private func observeValidation(_ model: AppModel) {
        let windows = LongLivedWindows.shared
        let apply = windows.apply
        var changes = [String]()
        windows.apply = { policy in
            apply(policy)
            let entry = "\(Int(Date().timeIntervalSince1970 * 1000)) \(policy == .regular ? "regular" : "accessory")"
            changes.append(entry)
            model.validationEvent(["event": "activation-policy", "detail": entry])
        }
        Task {
            var lastPhase: AppModel.Phase?
            repeat {
                if model.phase != lastPhase {
                    lastPhase = model.phase
                    switch model.phase {
                    case .ready:
                        let host = ComponentInstallation.directory(model.userHome).appendingPathComponent("runtime/host.json")
                        model.validationEvent(["event": "app.ready", "host": host.path])
                        if CommandLine.arguments.contains("--validation-show-status"), self.windows["validation"] == nil {
                            let panel = StatusSentinelPanel(model: model).magicAppearance(theme: model.theme, language: model.language)
                            let window = NSWindow(contentViewController: NSHostingController(rootView: panel))
                            window.title = "Magic Code 隔离界面验收"
                            window.isReleasedWhenClosed = false
                            window.center()
                            window.orderBack(nil)
                            self.windows["validation"] = window
                        }
                        if CommandLine.arguments.contains("--validation-quit") {
                            NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 1)
                        }
                    case .fault(let problem): model.validationEvent(["event": "app.error", "reason": problem])
                    default: break
                    }
                }
                await model.validationTick(changes: changes)
            } while (try? await Task.sleep(for: .milliseconds(500))) != nil
        }
    }
    #endif

    private func show<Content: View>(_ model: AppModel, settings: Bool, @ViewBuilder content: () -> Content) {
        let key = settings ? "settings" : "workbench"
        if windows[key] == nil {
            let size = settings ? CGSize(width: 760, height: 540) : CGSize(width: 1120, height: 720)
            let window = NSWindow(contentRect: CGRect(origin: .zero, size: size),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                                  backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.identifier = NSUserInterfaceItemIdentifier(key)
            window.title = "Magic Code"
            window.titleVisibility = .hidden
            window.titlebarAppearsTransparent = true
            window.titlebarSeparatorStyle = .none
            window.minSize = settings ? size : CGSize(width: 940, height: 550)
            window.contentView = NSHostingView(rootView: WindowContent(model: model, content: content()))
            window.setContentSize(size)
            window.center()
            windows[key] = window
        }
        LongLivedWindows.shared.show(windows[key]!)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func performCommand(_ item: NSMenuItem) {
        if let model = Self.model { MagicCommand(rawValue: item.keyEquivalent)?.perform(model) }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        guard let model = Self.model, let command = MagicCommand(rawValue: item.keyEquivalent) else { return false }
        item.title = command.title(model)
        let state = model.workbench
        let window = windows["workbench"]
        switch command {
        case .resume: return window?.isKeyWindow == true && state.terminal != nil
        case .inspector: return window?.isKeyWindow == true && state.page == .sessions && state.hasSwarm
        case .newSession, .inbox, .sessions, .schedules, .engines: return window?.attachedSheet == nil
        default: return true
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { await Self.model?.notifications?.refreshAuthorization() }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if let model = Self.model,
           !model.confirmDiscardingDrafts(title: model.language("退出并丢弃草稿？", "Quit and discard drafts?"),
                                          action: model.language("丢弃并退出", "Discard and Quit")) { return .terminateCancel }
        Task { await Self.model?.close(); sender.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        // 保留前台窗口和编辑表单的顺序。只有全部最小化时才挑选要还原的窗口。
        if LongLivedWindows.shared.hasUnminimizedWindow {
            sender.unhide(nil)
        } else if windows["settings"]?.isMiniaturized == true, windows["workbench"]?.isMiniaturized != true {
            Self.model?.openSettings()
        } else { Self.model?.openWorkbench() }
        return true
    }
}

private struct WindowContent<Content: View>: View {
    let model: AppModel
    let content: Content
    @State private var windowVisible = false

    var body: some View {
        content
            .background(InitialContentFocus().frame(width: 0, height: 0))
            .background(WindowVisibilityObserver { windowVisible = $0 }.frame(width: 0, height: 0))
            .environment(\.magicWindowVisible, windowVisible)
            .ignoresSafeArea()
            .defaultAppStorage(model.defaults)
            .magicAppearance(theme: model.theme, language: model.language)
    }
}
