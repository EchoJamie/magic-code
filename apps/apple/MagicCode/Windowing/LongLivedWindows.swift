import SwiftUI
import AppKit
import Combine

/// 「长期窗口」＝主工作台窗口与独立设置窗口。它们**在前台存在**时 App 才是 `.regular`：
/// Dock 里有图标、Cmd+Tab 切得到，窗口被别的窗口盖住也找得回来；**全部关掉**就回 `.accessory`（菜单栏形态）。
/// 菜单栏那块**瞬时面板不登记在这里**——它不是长期窗口，为它切策略会让 Dock 图标每点一次菜单栏就闪一下。
@MainActor final class LongLivedWindows {
    static let shared = LongLivedWindows()
    /// 注入点：测试里换掉这两个闭包，就能只判「该不该切、真切了几次」，不去动真实进程的策略。
    var current: () -> NSApplication.ActivationPolicy = { NSApp?.activationPolicy() ?? .accessory }
    var apply: (NSApplication.ActivationPolicy) -> Void = { NSApp?.setActivationPolicy($0) }
    private var registered: [ObjectIdentifier: NSWindow] = [:]
    private var watching: [ObjectIdentifier: [NSKeyValueObservation]] = [:]
    private let observing: Bool

    /// `observing: false` 给测试：只要结算逻辑，不去盯真窗口。
    init(observing: Bool = true) { self.observing = observing }

    /// 窗口还在（可见）就算「在前台存在」。
    static func present(_ window: NSWindow) -> Bool { window.isVisible || window.isMiniaturized }
    var presentCount: Int { registered.values.filter(Self.present).count }

    func register(_ window: NSWindow) {
        let key = ObjectIdentifier(window)
        guard registered[key] == nil else { return }
        registered[key] = window
        if observing {
            // 可见性同时覆盖 close 和 orderOut，不能只靠焦点变化结算 Dock 策略。
            watching[key] = [window.observe(\.isVisible, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { _ = self?.settle() }
            }]
        }
        settle()
    }

    /// 结算一次：还有一条「在前台存在」的长期窗口 ⇒ `.regular`，否则 `.accessory`。
    /// 幂等——策略没变就不调 `setActivationPolicy`，也不记一条（面板开合走的正是这条无声路）。
    @discardableResult
    func settle() -> NSApplication.ActivationPolicy {
        let wanted: NSApplication.ActivationPolicy = presentCount > 0 ? .regular : .accessory
        guard current() != wanted else { return wanted }
        apply(wanted)
        return wanted
    }
}
