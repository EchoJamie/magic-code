import AVFoundation
import MagicKit
import Network
import SwiftUI
import VisionKit

struct MobilePairingSection: View {
    let model: MobileModel
    private var store: CompanionStore { model.store }
    @EnvironmentObject private var push: MobilePushDeepLinkRouter
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.openURL) private var openURL
    @State private var scanning = false
    @State private var removing = false
    @State private var failure = TransientNotice()

    var body: some View {
        Group {
            if model.invite == nil {
                VStack(spacing: 18) {
                    MagicBrandMark().fill(style.brand).frame(width: 40, height: 37)
                    Text(lang("连接你的 Magic Engine", "Connect your Magic Engine"))
                        .font(.title3.weight(.semibold))
                    Text(lang("在 Mac 工作台打开「引擎与节点」，点「配对设备」。填写设备名称和接入地址，再点「生成邀请」。",
                              "On your Mac, go to Engines → Pair Device. Enter a device name and endpoint, then choose Generate Invite."))
                        .foregroundStyle(style.secondary).multilineTextAlignment(.center)
                    scanButton.buttonStyle(.borderedProminent).controlSize(.large).tint(style.brand)
                        .foregroundStyle(style.onAccent)
                    pairingStatus
                }.frame(maxWidth: 320).padding(24)
            } else {
                settings
            }
        }
        .disabled(connecting)
        .sheet(isPresented: $scanning) {
            PairNodeScannerSheet(pair: model.beginPairing)
        }
        .onDisappear {
            switch model.pairing {
            case .confirm, .rejected: model.pairing = nil
            default: break
            }
        }
        .task(id: model.pairing) {
            guard case .connecting(let code) = model.pairing else { return }
            do {
                try await store.pair(code)
                model.changePairing(code)
            } catch let error as URLError where error.code == .userAuthenticationRequired {
                model.pairing = .rejected
            } catch {
                model.pairing = .failed(code)
                failure.show(error.localizedDescription, isError: true)
            }
        }
    }

    private var scanButton: some View {
        Button { scanning = true } label: {
            Label(lang("扫码配对", "Scan Pairing Code"), systemImage: "qrcode.viewfinder")
        }
    }

    @ViewBuilder private var pairingStatus: some View {
        switch model.pairing {
        case .connecting(let code):
            ProgressView(lang("正在连接 \(code.endpoint)", "Connecting to \(code.endpoint)"))
        case .confirm(let code):
            Text(lang("切换到 \(code.endpoint) 将清除未发送的草稿。", "Switching to \(code.endpoint) will discard unsent drafts."))
            Button(lang("切换并配对", "Switch & Pair"), role: .destructive) { model.pairing = .connecting(code) }
            Button(lang("取消", "Cancel")) { model.pairing = nil }
        case .failed(let code):
            HStack {
                Button { model.beginPairing(code) } label: {
                    Label {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(lang("重试配对", "Retry Pairing")).foregroundStyle(style.brand)
                            Text(code.endpoint).font(.footnote).foregroundStyle(style.muted)
                        }
                    } icon: { Image(systemName: "arrow.clockwise").foregroundStyle(style.brand) }
                }
                Spacer()
                Button(lang("取消", "Cancel")) { model.pairing = nil }
                    .foregroundStyle(style.secondary).frame(minHeight: 44)
            }.buttonStyle(.borderless)
            if let message = failure.text {
                Text(message).font(.footnote).foregroundStyle(style.danger)
            }
        case .rejected:
            Text(lang("此邀请已失效，请在 Mac 上生成新配对码。", "This invite is no longer valid. Create a new code on the Mac."))
                .font(.footnote).foregroundStyle(style.secondary)
        case nil: EmptyView()
        }
    }

    private var settings: some View {
        Section(lang("引擎与配对", "Engines & Pairing")) {
            if let invite = model.invite {
                LabeledContent(invite.endpoint) {
                    if store.connected {
                        Text(lang("在线", "Online")).foregroundStyle(style.ok)
                    } else if store.connecting {
                        Text(lang("连接中", "Connecting")).foregroundStyle(style.muted)
                    } else if store.pairingRejected {
                        Text(lang("授权失效", "Access revoked")).foregroundStyle(style.warn)
                    } else {
                        Button(lang("重新连接", "Reconnect")) { store.connect(invite: invite) }
                    }
                }
                LabeledContent(lang("授权 ID", "Grant ID")) {
                    Text(invite.shortDeviceId).fontDesign(.monospaced).textSelection(.enabled)
                }
            }
            ForEach(store.projection?.cluster?.peers ?? [], id: \.nodeId) { peer in
                LabeledContent(peer.label ?? peer.name) {
                    switch peer.state {
                    case .online: Text(lang("在线", "Online")).foregroundStyle(style.ok)
                    case .attention: Text(peer.errorMessage(lang) ?? lang("需处理", "Needs attention")).foregroundStyle(style.warn)
                    case .connecting: Text(lang("连接中", "Connecting")).foregroundStyle(style.muted)
                    case .reconnecting, .offline: Text(lang("休眠", "Sleeping")).foregroundStyle(style.muted)
                    }
                }
            }
            scanButton
            pairingStatus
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
            if model.invite != nil {
                Button(lang("移除此配对", "Remove Pairing"), role: .destructive) { removing = true }
                    .confirmationDialog(lang("从本设备移除配对？", "Remove pairing from this device?"),
                                        isPresented: $removing, titleVisibility: .visible) {
                        Button(lang("移除", "Remove"), role: .destructive, action: remove)
                        Button(lang("取消", "Cancel"), role: .cancel) {}
                    } message: {
                        if model.hasDraft {
                            Text(lang("未发送的草稿会被清除。重新连接需再次扫码。", "Unsent drafts will be discarded. Scan the code again to reconnect."))
                        } else {
                            Text(lang("重新连接需再次扫码。Mac 上的授权仍然有效。", "Scan the code again to reconnect. The Mac will keep this authorization."))
                        }
                    }
            }
        }
    }

    private var connecting: Bool {
        if case .connecting = model.pairing { true } else { false }
    }

    private func remove() {
        do {
            try PairingKeychain.remove()
            model.changePairing(nil)
        } catch { store.error = error.localizedDescription }
    }
}

struct PairNodeScannerSheet: View {
    let pair: (CompanionInvite) -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    @State private var camera: Camera = .waiting
    @State private var notice = TransientNotice()
    @State private var engines = [String]()
    @State private var browser = NWBrowser(for: .bonjour(type: "_magiccode._tcp", domain: nil), using: .tcp)

    private enum Camera {
        case waiting, ready, unavailable(String)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    Group {
                        switch camera {
                        case .waiting: ProgressView()
                        case .ready: CodeScanner(scanned: read) { camera = .unavailable($0) }
                        case .unavailable(let reason):
                            VStack(spacing: 12) {
                                Text(reason).foregroundStyle(style.muted).multilineTextAlignment(.center)
                                if AVCaptureDevice.authorizationStatus(for: .video) == .denied {
                                    Button(lang("打开设置", "Open Settings")) { openURL(URL(string: UIApplication.openSettingsURLString)!) }
                                }
                                PasteButton(payloadType: String.self) { values in
                                    if let text = values.first { read(text) }
                                }
                            }.padding()
                        }
                    }.frame(width: 240, height: 240).background(style.elevated).clipShape(.rect(cornerRadius: 16))
                    if let message = notice.text { Text(message).foregroundStyle(style.warn) }
                    Text(lang("扫描 Mac 上的配对码。需要重新扫码时，在「引擎与节点」的设备列表中点「显示配对码」。",
                              "Scan the code on your Mac. To scan again, open Engines and choose Show Pairing Code next to your device."))
                        .multilineTextAlignment(.center)
                    if !engines.isEmpty {
                        Text(lang("附近的引擎", "Nearby engines")).font(.headline)
                        ForEach(engines, id: \.self) { Text($0).foregroundStyle(style.muted) }
                    }
                }.padding()
            }
            .background(style.bg)
            .navigationTitle(lang("扫码配对", "Scan Pairing Code"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button(lang("关闭", "Close")) { dismiss() } }
        }
        .task {
            browser.browseResultsChangedHandler = { results, _ in
                let names = results.compactMap { item -> String? in
                    guard case .service(let name, _, _, _) = item.endpoint else { return nil }
                    return name
                }
                Task { @MainActor in engines = Set(names).sorted() }
            }
            browser.start(queue: .main)
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            if !DataScannerViewController.isSupported {
                camera = .unavailable(lang("设备不支持扫码，请粘贴设备邀请。", "Scanning isn’t supported. Paste the device invite."))
            } else if await AVCaptureDevice.requestAccess(for: .video), DataScannerViewController.isAvailable {
                camera = .ready
            } else {
                camera = .unavailable(lang("请允许相机访问，或粘贴设备邀请。", "Allow camera access or paste the device invite."))
            }
        }
        .onDisappear { browser.cancel() }
    }

    private func read(_ text: String) {
        do {
            let code = try JSONDecoder().decode(CompanionInvite.self, from: Data(text.utf8))
            pair(code)
            dismiss()
        } catch { notice.show(lang("请使用 Magic Code 的设备配对码。", "Use a Magic Code device pairing code."), isError: true) }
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
