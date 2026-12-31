import AppKit
import SwiftUI

enum WindowVisibility {
    /// 统一判定常驻窗口与菜单栏面板是否真正可见（未隐藏、已显示、未最小化且未被完全遮挡）。
    @MainActor static func isVisible(_ window: NSWindow?, appHidden: Bool = NSApp?.isHidden ?? false) -> Bool {
        guard let window, !appHidden, window.isVisible, !window.isMiniaturized else { return false }
        return window.occlusionState.contains(.visible)
    }
}

/// 监听宿主 NSWindow 的遮挡、关闭、最小化与 App 隐藏事件，向 SwiftUI 环境汇报可见状态。
struct WindowVisibilityObserver: NSViewRepresentable {
    let onChange: @MainActor (Bool) -> Void

    final class ProbeView: NSView {
        var onChange: (@MainActor (Bool) -> Void)?
        private var lastReported: Bool?
        private var observedWindow: NSWindow?
        nonisolated(unsafe) private var tokens: [NSObjectProtocol] = []

        deinit {
            for token in tokens { NotificationCenter.default.removeObserver(token) }
        }

        private func detach() {
            for token in tokens { NotificationCenter.default.removeObserver(token) }
            tokens.removeAll()
            observedWindow = nil
        }

        private func report(_ visible: Bool, asyncDispatch: Bool = false) {
            guard lastReported != visible else { return }
            lastReported = visible
            if asyncDispatch {
                DispatchQueue.main.async { [weak self] in
                    guard let self, self.lastReported == visible else { return }
                    self.onChange?(visible)
                }
            } else {
                onChange?(visible)
            }
        }

        private func evaluate(asyncDispatch: Bool = false) {
            report(WindowVisibility.isVisible(window), asyncDispatch: asyncDispatch)
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window !== observedWindow else { return }
            detach()
            observedWindow = window
            guard let window else {
                report(false, asyncDispatch: true)
                return
            }
            let center = NotificationCenter.default
            let reevaluateNames: [Notification.Name] = [
                NSWindow.didChangeOcclusionStateNotification,
                NSWindow.didDeminiaturizeNotification,
                NSWindow.didBecomeKeyNotification,
                NSWindow.didResignKeyNotification,
                NSWindow.didBecomeMainNotification,
                NSWindow.didChangeScreenNotification,
            ]
            for name in reevaluateNames {
                tokens.append(center.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                    Task { @MainActor [weak self] in self?.evaluate() }
                })
            }
            tokens.append(center.addObserver(forName: NSWindow.willCloseNotification, object: window, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in self?.report(false) }
            })
            tokens.append(center.addObserver(forName: NSWindow.didMiniaturizeNotification, object: window, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in self?.report(false) }
            })
            tokens.append(center.addObserver(forName: NSApplication.didHideNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in self?.report(false) }
            })
            tokens.append(center.addObserver(forName: NSApplication.didUnhideNotification, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in self?.evaluate() }
            })
            evaluate(asyncDispatch: true)
        }
    }

    func makeNSView(context: Context) -> ProbeView {
        let view = ProbeView()
        view.onChange = onChange
        return view
    }

    func updateNSView(_ view: ProbeView, context: Context) {
        view.onChange = onChange
    }
}
