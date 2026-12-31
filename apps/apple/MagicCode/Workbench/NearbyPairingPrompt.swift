import AppKit
import MagicKit
import SwiftUI

struct NearbyPairingApprovalCard: View {
    let request: PendingNearbyPairRequest
    let busy: Bool
    let error: String?
    let approve: () -> Void
    let reject: () -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                Image(systemName: "iphone.radiowaves.left.and.right")
                    .foregroundStyle(style.brand)
                Text(lang("附近设备请求配对", "Nearby Device Pairing Request"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(style.primary)
            }

            Text(request.deviceName)
                .font(.headline)
                .fontWeight(.semibold)
                .foregroundStyle(style.primary)
                .lineLimit(2)

            Text(request.verificationCode)
                .font(.system(size: 28, weight: .semibold, design: .monospaced))
                .foregroundStyle(style.primary)
                .tracking(2)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(style.bg, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5))

            Text(lang("请核对手机屏幕上的 6 位数字一致后再允许",
                      "Confirm this 6-digit code matches your phone before allowing."))
                .font(.caption)
                .foregroundStyle(style.muted)
                .fixedSize(horizontal: false, vertical: true)

            if let error, !error.isEmpty {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(style.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            HStack(spacing: 8) {
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button(lang("拒绝", "Decline"), action: reject)
                    .buttonStyle(DesktopButtonStyle())
                    .keyboardShortcut(.cancelAction)
                    .disabled(busy)
                Button(action: approve) {
                    Text(lang("允许", "Allow"))
                        .fontWeight(.medium)
                        .padding(.horizontal, 14)
                        .frame(height: 28)
                        .foregroundStyle(style.onAccent)
                        .background(style.brand, in: RoundedRectangle(cornerRadius: 6))
                        .opacity(busy ? 0.6 : 1)
                }
                .buttonStyle(.plain)
                .keyboardShortcut(.defaultAction)
                .disabled(busy)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(style.elevated, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(style.hairline, lineWidth: 0.5))
    }
}

struct NearbyPairingPromptHostView: View {
    let model: AppModel

    var body: some View {
        NearbyPairingPromptBody(model: model)
            .magicAppearance(theme: model.theme, language: model.language)
    }
}

private struct NearbyPairingPromptBody: View {
    let model: AppModel
    @Environment(\.magicStyle) private var style

    var body: some View {
        Group {
            if let request = model.nearbyPairing.pendingRequest {
                NearbyPairingApprovalCard(
                    request: request,
                    busy: model.nearbyPairingBusy,
                    error: model.nearbyPairingError,
                    approve: model.approveNearbyPairing,
                    reject: model.rejectNearbyPairing
                )
            }
        }
        .padding(EdgeInsets(top: 28, leading: 12, bottom: 12, trailing: 12))
        .background(style.bg)
    }
}

/// 临时近场配对确认面板，不注册到 LongLivedWindows，避免影响 LSUIElement 应用的 Dock 策略。
@MainActor final class NearbyPairingPromptWindow: NSObject, NSWindowDelegate {
    private var panel: NSPanel?
    private var onUserClose: (() -> Void)?
    private var closingProgrammatically = false

    var isVisible: Bool { panel?.isVisible == true }

    func show<Content: View>(content: Content, onUserClose: (() -> Void)? = nil) {
        self.onUserClose = onUserClose
        let target: NSPanel
        if let existing = panel {
            target = existing
        } else {
            let created = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 344, height: 250),
                styleMask: [.titled, .closable, .fullSizeContentView, .nonactivatingPanel],
                backing: .buffered,
                defer: false
            )
            created.level = .floating
            created.isReleasedWhenClosed = false
            created.hidesOnDeactivate = false
            created.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            created.title = "Magic Code"
            created.titleVisibility = .hidden
            created.titlebarAppearsTransparent = true
            created.titlebarSeparatorStyle = .none
            created.isFloatingPanel = true
            created.becomesKeyOnlyIfNeeded = true
            created.isMovableByWindowBackground = true
            created.delegate = self
            panel = created
            target = created
        }

        let root = content
            .background(InitialContentFocus().frame(width: 0, height: 0))
            .frame(width: 344)
            .ignoresSafeArea()
        let hosting = NSHostingView(rootView: root)
        let fit = hosting.fittingSize
        let size = NSSize(width: 344, height: max(220, ceil(fit.height)))
        target.contentView = hosting
        target.setContentSize(size)

        if let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame {
            let margin: CGFloat = 20
            let origin = NSPoint(
                x: visible.maxX - target.frame.width - margin,
                y: visible.maxY - target.frame.height - margin
            )
            target.setFrameOrigin(origin)
        } else {
            target.center()
        }

        target.orderFrontRegardless()
    }

    func close() {
        onUserClose = nil
        guard let panel, panel.isVisible else { return }
        closingProgrammatically = true
        panel.close()
        closingProgrammatically = false
    }

    func windowWillClose(_ notification: Notification) {
        guard !closingProgrammatically else { return }
        let callback = onUserClose
        onUserClose = nil
        callback?()
    }
}
