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

@MainActor struct MagicCommands: Commands {
    let model: AppModel
    var lang: MagicLanguage { model.language }
    var body: some Commands {
        CommandGroup(replacing: .appSettings) {
            Button(lang("设置…", "Settings…")) { model.openSettings() }.keyboardShortcut(",")
        }
        CommandGroup(replacing: .newItem) {
            Button(lang("新会话", "New Session")) {
                model.workbench.createSession()
                model.openWorkbench()
            }.keyboardShortcut("n")
            Button(lang("在终端打开", "Open in Terminal")) { model.workbench.openTerminal() }.keyboardShortcut("o")
        }
        CommandMenu(lang("工作台", "Workbench")) {
            Button(lang("显示菜单栏面板", "Summon Sentinel Popover")) {
                func statusButton(in view: NSView) -> NSStatusBarButton? {
                    if let button = view as? NSStatusBarButton { return button }
                    return view.subviews.lazy.compactMap { statusButton(in: $0) }.first
                }
                NSApp.windows.lazy.compactMap(\.contentView).compactMap { statusButton(in: $0) }.first?.performClick(nil)
            }.keyboardShortcut("m", modifiers: [.option, .command])
            Button(lang("打开工作台", "Open Workbench")) { model.openWorkbench() }.keyboardShortcut("0")
            Button(lang("收件箱", "Inbox")) { model.workbench.showInbox(); model.openWorkbench() }.keyboardShortcut("1")
            Button(lang("会话", "Sessions")) { model.workbench.showSessions(); model.openWorkbench() }.keyboardShortcut("2")
            Button(lang("定时计划", "Schedules")) { model.workbench.showSchedules(); model.openWorkbench() }.keyboardShortcut("3")
            Button(lang("引擎", "Engines")) { model.workbench.showEngines(); model.openWorkbench() }.keyboardShortcut("4")
            Button(lang("检查器", "Inspector")) { model.workbench.toggleInspector() }.keyboardShortcut("i", modifiers: [.option, .command])
        }
    }
}

@MainActor final class AppDelegate: NSObject, NSApplicationDelegate {
    static var model: AppModel?
    private var windows = [String: NSWindow]()
    private var wake: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let model = Self.model else { return }
        LongLivedWindows.shared.settle()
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
            window.title = "Magic Code"
            window.titleVisibility = .hidden
            window.titlebarAppearsTransparent = true
            window.titlebarSeparatorStyle = .none
            window.minSize = settings ? size : CGSize(width: 940, height: 550)
            window.contentView = NSHostingView(rootView: WindowContent(model: model, content: content()))
            window.setContentSize(size)
            window.center()
            windows[key] = window
            LongLivedWindows.shared.register(window)
        }
        let window = windows[key]!
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        LongLivedWindows.shared.settle()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        Task { await Self.model?.notifications?.refreshAuthorization() }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task { await Self.model?.close(); sender.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        Self.model?.openWorkbench()
        return true
    }
}

private struct WindowContent<Content: View>: View {
    let model: AppModel
    let content: Content
    var body: some View {
        content.background(InitialContentFocus().frame(width: 0, height: 0))
            .ignoresSafeArea()
            .defaultAppStorage(model.defaults)
            .magicAppearance(theme: model.theme, language: model.language)
    }
}
