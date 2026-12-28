import AppKit

/// 工作台和设置从打开到关闭都保留 Dock 入口。⌘H、最小化和窗口排序都会暂时改变可见性。
@MainActor final class LongLivedWindows: NSObject, NSWindowDelegate {
    static let shared = LongLivedWindows()
    // 测试通过这两个闭包观察切换，避免改变测试进程的 Dock 策略。
    var current: () -> NSApplication.ActivationPolicy = { NSApp?.activationPolicy() ?? .accessory }
    var apply: (NSApplication.ActivationPolicy) -> Void = { NSApp?.setActivationPolicy($0) }
    private var openWindows = Set<NSWindow>()
    var presentCount: Int { openWindows.count }
    var workbenchOpen: Bool { openWindows.contains { $0.identifier?.rawValue == "workbench" } }
    var hasUnminimizedWindow: Bool { openWindows.contains { !$0.isMiniaturized } }

    var editingRemoteSettings = false

    func finishEditing(in identifier: String) async {
        guard let window = openWindows.first(where: { $0.identifier?.rawValue == identifier }),
              window.attachedSheet != nil else { return }
        window.makeKeyAndOrderFront(nil)
        let events = NotificationCenter.default.notifications(named: NSWindow.didEndSheetNotification, object: window)
        for await _ in events { break }
    }

    func finishRemoteSettings() async {
        if editingRemoteSettings { await finishEditing(in: "settings") }
    }

    func show(_ window: NSWindow) {
        window.delegate = self
        openWindows.insert(window)
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        settle()
    }

    func windowWillClose(_ notification: Notification) {
        guard let window = notification.object as? NSWindow else { return }
        openWindows.remove(window)
        settle()
    }

    func settle() {
        let wanted: NSApplication.ActivationPolicy = presentCount > 0 ? .regular : .accessory
        if current() != wanted { apply(wanted) }
    }
}
