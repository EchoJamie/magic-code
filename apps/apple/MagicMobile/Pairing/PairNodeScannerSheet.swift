import AVFoundation
import MagicKit
import SwiftUI
import UIKit
import VisionKit

struct MobilePairingSection: View {
    let model: MobileModel
    var openAddEngine: (() -> Void)? = nil
    var requestRemoveEngine: ((PairedEngine) -> Void)? = nil

    var body: some View {
        if model.activeEngine == nil {
            WelcomePairingView(model: model)
        } else {
            settingsSection
        }
    }

    private var settingsSection: some View {
        SettingsEnginesSection(
            model: model,
            openAddEngine: {
                if let openAddEngine {
                    openAddEngine()
                } else {
                    model.preselectedNearbyHost = nil
                    model.addingEngine = true
                }
            },
            requestRemoveEngine: { engine in
                if let requestRemoveEngine {
                    requestRemoveEngine(engine)
                } else {
                    model.removeEngine(engine.nodeId)
                }
            }
        )
    }
}

private struct WelcomePairingView: View {
    let model: MobileModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        VStack(spacing: 20) {
            MagicBrandMark().fill(style.brand).frame(width: 40, height: 37)
            Text(lang("连接你的 Magic Engine", "Connect your Magic Engine"))
                .font(.title3.weight(.semibold))
            Text(lang("选择局域网内附近的 Mac，或扫码 / 粘贴设备邀请。",
                      "Choose a nearby Mac on your network, or scan / paste a device invite."))
                .foregroundStyle(style.secondary)
                .multilineTextAlignment(.center)
                .font(.subheadline)
            NearbyWelcomeList(paused: model.addingEngine) { host in
                model.preselectedNearbyHost = host
                model.addingEngine = true
            }
            Button {
                model.preselectedNearbyHost = nil
                model.addingEngine = true
            } label: {
                Label(lang("添加引擎或扫码", "Add Engine or Scan Code"), systemImage: "qrcode.viewfinder")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .tint(style.brand)
            .foregroundStyle(style.onAccent)
        }
        .frame(maxWidth: 360)
        .padding(24)
    }
}

private struct NearbyWelcomeList: View {
    let paused: Bool
    let select: (DiscoveredNearbyHost) -> Void
    @State private var nearby = NearbyPairingBrowser()
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    private var shouldBrowse: Bool { !paused && scenePhase == .active }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(lang("附近的 Mac", "Nearby Macs"))
                .font(.caption.weight(.semibold))
                .foregroundStyle(style.muted)
                .padding(.horizontal, 4)
            if nearby.hosts.isEmpty && (nearby.localNetworkDenied || nearby.browseError != nil) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "wifi.exclamationmark")
                            .foregroundStyle(style.warn)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(lang("无法搜索附近设备", "Cannot Search Nearby Devices"))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(style.primary)
                            if let error = nearby.browseError, !error.isEmpty {
                                Text(error)
                                    .font(.caption)
                                    .foregroundStyle(style.muted)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    HStack(spacing: 10) {
                        if nearby.localNetworkDenied,
                           let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                            Button(lang("前往设置", "Open Settings")) { openURL(settingsURL) }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                        Button(lang("重试", "Retry")) {
                            nearby.start(includePeerToPeer: true)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                .padding(12)
                .background(style.elevated, in: .rect(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
            } else if nearby.hosts.isEmpty {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(lang("正在搜索附近的 Mac…", "Searching for nearby Macs…"))
                            .font(.subheadline)
                            .foregroundStyle(style.secondary)
                        Text(lang("Mac 需开启监听并打开「允许附近设备配对」。",
                                  "Enable listening and “Allow nearby pairing” on your Mac."))
                            .font(.caption)
                            .foregroundStyle(style.muted)
                    }
                    Spacer(minLength: 0)
                }
                .padding(12)
                .background(style.elevated, in: .rect(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(nearby.hosts.enumerated()), id: \.element.id) { index, host in
                        if index > 0 { style.hairline.frame(height: 0.5).padding(.leading, 44) }
                        Button { select(host) } label: {
                            HStack(spacing: 12) {
                                Image(systemName: "laptopcomputer")
                                    .foregroundStyle(style.brand)
                                    .frame(width: 20)
                                Text(host.hostName)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(style.primary)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption)
                                    .foregroundStyle(style.muted)
                            }
                            .padding(.horizontal, 12)
                            .frame(minHeight: 48)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .background(style.elevated, in: .rect(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
            }
        }
        .task(id: shouldBrowse) {
            if shouldBrowse {
                nearby.start(includePeerToPeer: true)
            } else {
                nearby.stop()
            }
        }
        .onDisappear { nearby.stop() }
    }
}

private struct SettingsEnginesSection: View {
    let model: MobileModel
    let openAddEngine: () -> Void
    let requestRemoveEngine: (PairedEngine) -> Void
    private var store: CompanionStore { model.store }
    @EnvironmentObject private var push: MobilePushDeepLinkRouter
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.openURL) private var openURL

    var body: some View {
        let activeId = model.activeEngine?.nodeId
        let peers = store.projection?.cluster?.peers ?? store.cachedPeers
        Section(lang("引擎与配对", "Engines & Pairing")) {
            ForEach(model.engines) { engine in
                let isActive = engine.nodeId == activeId
                engineRow(engine, isActive: isActive)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button(lang("移除", "Remove"), role: .destructive) {
                            requestRemoveEngine(engine)
                        }
                    }
                if isActive {
                    LabeledContent(lang("授权 ID", "Grant ID")) {
                        Text(engine.shortDeviceId).fontDesign(.monospaced).textSelection(.enabled)
                    }
                }
            }
            ForEach(peers, id: \.nodeId) { peer in
                LabeledContent(peer.label ?? peer.name) {
                    switch peer.state {
                    case .online: Text(lang("在线", "Online")).foregroundStyle(style.ok)
                    case .attention: Text(peer.errorMessage(lang) ?? lang("需处理", "Needs attention")).foregroundStyle(style.warn)
                    case .connecting: Text(lang("连接中", "Connecting")).foregroundStyle(style.muted)
                    case .reconnecting, .offline: Text(lang("休眠", "Sleeping")).foregroundStyle(style.muted)
                    }
                }
            }
            Button(action: openAddEngine) {
                Label(lang("添加引擎（附近 Mac / 扫码）", "Add Engine (Nearby Mac / QR)"), systemImage: "plus.circle")
            }
            if store.connected {
                if push.authorization == .notDetermined {
                    Button(lang("启用锁屏通知", "Enable Lock Screen Alerts")) { Task { await push.enable(store: store) } }
                } else if push.registrationFailed && push.authorization != .denied {
                    Button { Task { await push.sync(store: store) } } label: {
                        LabeledContent(lang("锁屏通知注册失败", "Lock Screen Registration Failed")) {
                            Text(lang("重试", "Retry"))
                        }
                    }
                } else {
                    Button {
                        openURL(URL(string: UIApplication.openNotificationSettingsURLString)!)
                    } label: {
                        LabeledContent(lang("系统通知设置", "Notification Settings")) {
                            if push.authorization == .denied { Text(lang("已关闭", "Off")) }
                        }
                    }
                }
            }
            if let active = model.activeEngine {
                Button(lang("移除当前引擎", "Remove Current Engine"), role: .destructive) {
                    requestRemoveEngine(active)
                }
            }
        }
    }

    @ViewBuilder private func engineRow(_ engine: PairedEngine, isActive: Bool) -> some View {
        let displayName = engine.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? engine.endpoint : engine.name
        if isActive {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(displayName).foregroundStyle(style.primary)
                    Text(engine.endpoint).font(.caption).foregroundStyle(style.muted)
                }
                Spacer()
                if store.connected {
                    Text(lang("在线", "Online")).foregroundStyle(style.ok)
                } else if store.connecting {
                    Text(lang("连接中", "Connecting")).foregroundStyle(style.brand)
                } else if store.pairingRejected {
                    Text(lang("授权失效", "Access revoked")).foregroundStyle(style.warn)
                } else {
                    Button(lang("重新连接", "Reconnect")) { model.connectActiveEngine() }
                        .buttonStyle(.borderless)
                }
            }
        } else {
            Button { model.switchEngine(to: engine.nodeId) } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(displayName).foregroundStyle(style.primary)
                        Text(engine.endpoint).font(.caption).foregroundStyle(style.muted)
                    }
                    Spacer()
                    Text(lang("切换", "Switch")).font(.footnote).foregroundStyle(style.muted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }
}

struct AddEngineSheet: View {
    let model: MobileModel
    var initialHost: DiscoveredNearbyHost? = nil

    private enum Phase {
        case browsing
        case verifying(host: DiscoveredNearbyHost, hostName: String, code: String)
        case connecting(label: String)
        case failed(message: String, retryHost: DiscoveredNearbyHost?, retryInvite: CompanionInvite?)
        case rejected
    }

    private enum Camera {
        case waiting, ready, unavailable(String)
    }

    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL

    @State private var phase: Phase = .browsing
    @State private var nearby = NearbyPairingBrowser()
    @State private var pairingTask: Task<Void, Never>?
    @State private var handledInitialHost = false
    @State private var showScanner = false
    @State private var camera: Camera = .waiting
    @State private var scanNotice = TransientNotice()

    private var shouldBrowse: Bool {
        guard case .browsing = phase, scenePhase == .active else { return false }
        return initialHost == nil || handledInitialHost
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                content
                    .frame(maxWidth: 460)
                    .frame(maxWidth: .infinity)
                    .padding(20)
            }
            .background(style.bg)
            .navigationTitle(lang("添加引擎", "Add Engine"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(lang("关闭", "Close")) {
                        pairingTask?.cancel()
                        dismiss()
                    }
                }
            }
        }
        .onAppear {
            if let initialHost, !handledInitialHost {
                handledInitialHost = true
                startNearbyPairing(initialHost)
            }
        }
        .task(id: shouldBrowse) {
            if shouldBrowse {
                nearby.start(includePeerToPeer: true)
            } else {
                nearby.stop()
            }
        }
        .task(id: showScanner && shouldBrowse && scenePhase == .active) {
            guard showScanner, shouldBrowse, scenePhase == .active else { return }
            if !DataScannerViewController.isSupported {
                camera = .unavailable(lang("设备不支持扫码，请粘贴设备邀请。", "Scanning isn’t supported. Paste the device invite."))
            } else if await AVCaptureDevice.requestAccess(for: .video), DataScannerViewController.isAvailable {
                camera = .ready
            } else {
                camera = .unavailable(lang("请允许相机访问，或粘贴设备邀请。", "Allow camera access or paste the device invite."))
            }
        }
        .onDisappear {
            pairingTask?.cancel()
            pairingTask = nil
            nearby.stop()
        }
    }

    @ViewBuilder private var content: some View {
        switch phase {
        case .browsing:
            browsingView
        case .verifying(_, let hostName, let code):
            verifyingView(hostName: hostName, code: code)
        case .connecting(let label):
            connectingView(label: label)
        case .failed(let message, let retryHost, let retryInvite):
            failedView(message: message, retryHost: retryHost, retryInvite: retryInvite)
        case .rejected:
            rejectedView
        }
    }

    private var browsingView: some View {
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: 10) {
                Text(lang("附近的 Mac", "Nearby Macs"))
                    .font(.headline)
                if nearby.hosts.isEmpty && (nearby.localNetworkDenied || nearby.browseError != nil) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 12) {
                            Image(systemName: "wifi.exclamationmark")
                                .foregroundStyle(style.warn)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(lang("无法搜索附近设备", "Cannot Search Nearby Devices"))
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(style.primary)
                                if let error = nearby.browseError, !error.isEmpty {
                                    Text(error)
                                        .font(.caption)
                                        .foregroundStyle(style.muted)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        HStack(spacing: 10) {
                            if nearby.localNetworkDenied,
                               let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                                Button(lang("前往设置", "Open Settings")) { openURL(settingsURL) }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                            }
                            Button(lang("重试", "Retry")) {
                                nearby.start(includePeerToPeer: true)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                    .padding(14)
                    .background(style.elevated, in: .rect(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
                } else if nearby.hosts.isEmpty {
                    HStack(spacing: 12) {
                        ProgressView().controlSize(.small)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(lang("正在搜索附近的 Mac…", "Searching for nearby Macs…"))
                                .font(.subheadline)
                                .foregroundStyle(style.secondary)
                            Text(lang("Mac 需开启监听并打开「允许附近设备配对」。",
                                      "Make sure your Mac is listening and has “Allow nearby pairing” enabled."))
                                .font(.caption)
                                .foregroundStyle(style.muted)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(14)
                    .background(style.elevated, in: .rect(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
                } else {
                    VStack(spacing: 0) {
                        ForEach(Array(nearby.hosts.enumerated()), id: \.element.id) { index, host in
                            if index > 0 { style.hairline.frame(height: 0.5).padding(.leading, 46) }
                            nearbyRow(host)
                        }
                    }
                    .background(style.elevated, in: .rect(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
                }
            }

            VStack(alignment: .leading, spacing: 12) {
                Text(lang("扫码或粘贴邀请", "Scan Code or Paste Invite"))
                    .font(.headline)
                Text(lang("用于连接远程、Tailscale 或无界面 Engine。",
                          "Use for remote, Tailscale, or headless Engines."))
                    .font(.caption)
                    .foregroundStyle(style.muted)
                HStack(spacing: 12) {
                    Button {
                        withAnimation(.easeOut(duration: 0.18)) { showScanner.toggle() }
                    } label: {
                        Label(showScanner ? lang("收起相机", "Hide Camera") : lang("扫码配对", "Scan QR"),
                              systemImage: "qrcode.viewfinder")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(style.brand)
                    .foregroundStyle(style.onAccent)

                    PasteButton(payloadType: String.self) { values in
                        if let text = values.first { readInvite(text) }
                    }
                    .labelStyle(.titleAndIcon)
                }
                if showScanner {
                    scannerCard
                }
                if let message = scanNotice.text {
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(style.warn)
                }
            }
        }
    }

    private func nearbyRow(_ host: DiscoveredNearbyHost) -> some View {
        let alreadyPaired = !host.nodeId.isEmpty && model.engines.contains { $0.nodeId == host.nodeId }
        return Button { startNearbyPairing(host) } label: {
            HStack(spacing: 12) {
                Image(systemName: "laptopcomputer")
                    .foregroundStyle(style.brand)
                    .frame(width: 22)
                Text(host.hostName)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(style.primary)
                    .lineLimit(1)
                Spacer()
                if alreadyPaired {
                    Text(lang("已配对", "Paired"))
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(style.ok)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(style.ok.opacity(0.14), in: Capsule())
                }
                Image(systemName: "chevron.right")
                    .font(.caption)
                    .foregroundStyle(style.muted)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var scannerCard: some View {
        VStack(spacing: 12) {
            Group {
                switch camera {
                case .waiting:
                    ProgressView()
                case .ready:
                    CodeScanner(scanned: readInvite) { camera = .unavailable($0) }
                case .unavailable(let reason):
                    VStack(spacing: 12) {
                        Text(reason)
                            .font(.subheadline)
                            .foregroundStyle(style.muted)
                            .multilineTextAlignment(.center)
                        if AVCaptureDevice.authorizationStatus(for: .video) == .denied {
                            Button(lang("打开设置", "Open Settings")) {
                                openURL(URL(string: UIApplication.openSettingsURLString)!)
                            }
                        }
                    }
                    .padding()
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 240)
            .background(style.elevated, in: .rect(cornerRadius: 16))
            .clipShape(.rect(cornerRadius: 16))
            Text(lang("扫描 Mac 上「引擎与节点」中显示的配对码。",
                      "Scan the pairing code shown under Engines on your Mac."))
                .font(.caption)
                .foregroundStyle(style.muted)
                .multilineTextAlignment(.center)
        }
    }

    private func verifyingView(hostName: String, code: String) -> some View {
        VStack(spacing: 20) {
            Image(systemName: "laptopcomputer")
                .font(.largeTitle)
                .foregroundStyle(style.brand)
            Text(code)
                .font(.system(size: 38, weight: .semibold, design: .monospaced))
                .tracking(3)
                .padding(.horizontal, 24)
                .padding(.vertical, 16)
                .background(style.elevated, in: .rect(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(style.hairline, lineWidth: 0.5))
                .accessibilityLabel(lang("验证码 \(code)", "Verification code \(code)"))
            ProgressView()
            Text(lang("请在「\(hostName)」上核对 6 位码并点击「允许」",
                      "Check the 6-digit code on “\(hostName)” and tap Allow."))
                .font(.subheadline)
                .foregroundStyle(style.secondary)
                .multilineTextAlignment(.center)
            Button(lang("取消", "Cancel")) { cancelPairing() }
                .buttonStyle(.bordered)
        }
        .padding(.vertical, 32)
    }

    private func connectingView(label: String) -> some View {
        VStack(spacing: 16) {
            ProgressView()
            Text(lang("正在连接 \(label)…", "Connecting to \(label)…"))
                .font(.subheadline)
                .foregroundStyle(style.secondary)
                .multilineTextAlignment(.center)
            Button(lang("取消", "Cancel")) { cancelPairing() }
                .buttonStyle(.bordered)
        }
        .padding(.vertical, 48)
    }

    private func failedView(message: String, retryHost: DiscoveredNearbyHost?, retryInvite: CompanionInvite?) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "exclamationmark.triangle")
                .font(.largeTitle)
                .foregroundStyle(style.warn)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(style.danger)
                .multilineTextAlignment(.center)
            HStack(spacing: 12) {
                Button(lang("返回", "Back")) { phase = .browsing }
                    .buttonStyle(.bordered)
                if let retryHost {
                    Button(lang("重试", "Retry")) { startNearbyPairing(retryHost) }
                        .buttonStyle(.borderedProminent)
                        .tint(style.brand)
                        .foregroundStyle(style.onAccent)
                } else if let retryInvite {
                    Button(lang("重试", "Retry")) { startInvitePairing(retryInvite) }
                        .buttonStyle(.borderedProminent)
                        .tint(style.brand)
                        .foregroundStyle(style.onAccent)
                }
            }
        }
        .padding(.vertical, 32)
    }

    private var rejectedView: some View {
        VStack(spacing: 16) {
            Image(systemName: "key.slash")
                .font(.largeTitle)
                .foregroundStyle(style.warn)
            Text(lang("此邀请已失效，请在 Mac 上重新生成配对码或使用附近设备配对。",
                      "This invite is no longer valid. Create a new code on the Mac or pair nearby."))
                .font(.subheadline)
                .foregroundStyle(style.secondary)
                .multilineTextAlignment(.center)
            Button(lang("返回", "Back")) { phase = .browsing }
                .buttonStyle(.bordered)
        }
        .padding(.vertical, 32)
    }

    private struct SaveFailure: Error {
        let error: Error
    }

    private func cancelPairing() {
        pairingTask?.cancel()
        pairingTask = nil
        phase = .browsing
    }

    private func readInvite(_ text: String) {
        do {
            let code = try JSONDecoder().decode(CompanionInvite.self, from: Data(text.utf8))
            scanNotice.clear()
            startInvitePairing(code)
        } catch {
            scanNotice.show(lang("请使用 Magic Code 的设备配对码。", "Use a Magic Code device pairing code."), isError: true)
        }
    }

    private func startNearbyPairing(_ host: DiscoveredNearbyHost) {
        pairingTask?.cancel()
        nearby.stop()
        showScanner = false
        phase = .connecting(label: host.hostName)
        let deviceName = UIDevice.current.name
        let expectedNodeId = host.nodeId.isEmpty ? nil : host.nodeId
        pairingTask = Task {
            do {
                let grant = try await NearbyPairingClient.requestPairing(
                    to: host.endpoint,
                    expectedNodeId: expectedNodeId,
                    deviceName: deviceName,
                    onChallenge: { hostName, code in
                        phase = .verifying(host: host, hostName: hostName, code: code)
                    }
                )
                try Task.checkCancellation()
                let paired = PairedEngine(
                    invite: grant.invite,
                    name: grant.hostName,
                    fallbackEndpoints: grant.endpoints,
                    serviceName: grant.serviceName
                )
                phase = .connecting(label: paired.name)
                do {
                    _ = try await model.store.pair(engine: paired) { updated in
                        do {
                            try model.addOrUpdateEngineThrowing(updated, alreadyConnected: true)
                        } catch {
                            throw SaveFailure(error: error)
                        }
                    }
                    dismiss()
                } catch is CancellationError {
                    return
                } catch let saveFailure as SaveFailure {
                    phase = .failed(message: saveFailure.error.localizedDescription, retryHost: host, retryInvite: nil)
                } catch let error as URLError where error.code == .userAuthenticationRequired {
                    phase = .rejected
                } catch {
                    do {
                        try model.addOrUpdateEngineThrowing(paired, alreadyConnected: true)
                        model.connectActiveEngine()
                        model.store.notice.show(
                            lang("已完成附近设备授权，请接入同一局域网或 Tailscale 后连接。",
                                 "Authorized nearby. Join the same Wi-Fi or Tailscale to connect.")
                        )
                        dismiss()
                    } catch {
                        phase = .failed(message: error.localizedDescription, retryHost: host, retryInvite: nil)
                    }
                }
            } catch is CancellationError {
                return
            } catch {
                phase = .failed(message: error.localizedDescription, retryHost: host, retryInvite: nil)
            }
        }
    }

    private func startInvitePairing(_ code: CompanionInvite) {
        pairingTask?.cancel()
        nearby.stop()
        showScanner = false
        let paired = PairedEngine(invite: code)
        phase = .connecting(label: paired.endpoint)
        pairingTask = Task {
            do {
                _ = try await model.store.pair(engine: paired) { updated in
                    try model.addOrUpdateEngineThrowing(updated, alreadyConnected: true)
                }
                dismiss()
            } catch is CancellationError {
                return
            } catch let error as URLError where error.code == .userAuthenticationRequired {
                phase = .rejected
            } catch {
                phase = .failed(message: error.localizedDescription, retryHost: nil, retryInvite: code)
            }
        }
    }
}

private struct CodeScanner: UIViewControllerRepresentable {
    let scanned: (String) -> Void
    let failed: (String) -> Void

    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let handler: CodeScanner
        init(_ handler: CodeScanner) { self.handler = handler }

        func dataScanner(_ scanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
            if case .barcode(let code) = addedItems.first, let text = code.payloadStringValue {
                handler.scanned(text)
            }
        }

        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            handler.failed(error.localizedDescription)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], recognizesMultipleItems: false)
        scanner.delegate = context.coordinator
        do { try scanner.startScanning() }
        catch { Task { @MainActor in failed(error.localizedDescription) } }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
}
