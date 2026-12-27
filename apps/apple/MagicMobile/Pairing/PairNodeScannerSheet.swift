import AVFoundation
import MagicKit
import Network
import SwiftUI
import VisionKit

struct MobilePairingSection: View {
    let store: CompanionStore
    @Binding var invite: CompanionInvite?
    @EnvironmentObject private var push: MobilePushDeepLinkRouter
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.openURL) private var openURL
    @State private var scanning = false
    @State private var pairing: CompanionInvite?
    @State private var failure: String?

    var body: some View {
        Section(lang("引擎与配对", "Engines & Pairing")) {
            if let invite {
                LabeledContent(invite.endpoint) {
                    if store.connected {
                        Text(lang("在线", "Online")).foregroundStyle(style.ok)
                    } else {
                        Button(lang("重新连接", "Reconnect")) { store.connect(invite: invite) }
                    }
                }
            }
            ForEach(store.projection?.cluster?.peers ?? [], id: \.nodeId) { peer in
                LabeledContent(peer.label ?? peer.name) {
                    switch peer.state {
                    case .online: Text(lang("在线", "Online")).foregroundStyle(style.ok)
                    case .attention: Text(peer.lastError ?? lang("需处理", "Needs attention")).foregroundStyle(style.warn)
                    case .connecting: Text(lang("连接中", "Connecting")).foregroundStyle(style.muted)
                    case .reconnecting, .offline: Text(lang("休眠", "Sleeping")).foregroundStyle(style.muted)
                    }
                }
            }
            Button { scanning = true } label: {
                Label(lang("扫码配对", "Scan Pairing Code"), systemImage: "qrcode.viewfinder")
            }
            if let failure { Text(failure).foregroundStyle(style.danger) }
            if store.connected {
                if push.authorization == .notDetermined {
                    Button(lang("启用锁屏通知", "Enable Lock Screen Alerts")) { Task { await push.enable(store: store) } }
                } else {
                    Button(lang("系统通知设置", "Notification Settings")) { openURL(URL(string: UIApplication.openNotificationSettingsURLString)!) }
                }
                if let error = push.error { Text(error).foregroundStyle(style.danger) }
            }
            if invite != nil {
                Button(lang("移除此配对", "Remove Pairing"), role: .destructive) {
                    Task {
                        do {
                            try PairingKeychain.remove()
                            if store.connected {
                                _ = try? await store.rpc(.companionPushRegister(.init(request: UUID().uuidString)))
                            }
                            invite = nil
                        } catch { failure = error.localizedDescription }
                    }
                }
            }
        }
        .disabled(pairing != nil)
        .sheet(isPresented: $scanning) {
            PairNodeScannerSheet { pairing = $0 }
        }
        .task(id: pairing) {
            guard let code = pairing else { return }
            defer { pairing = nil }
            do {
                try await store.pair(code)
                invite = code
                failure = nil
            } catch { failure = error.localizedDescription }
        }
    }
}

struct PairNodeScannerSheet: View {
    let pair: (CompanionInvite) -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.dismiss) private var dismiss
    @State private var allowed = false
    @State private var failure: String?
    @State private var engines = [String]()
    @State private var browser = NWBrowser(for: .bonjour(type: "_magiccode._tcp", domain: nil), using: .tcp)

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    Group {
                        if allowed {
                            CodeScanner { text in
                                do {
                                    let code = try JSONDecoder().decode(CompanionInvite.self, from: Data(text.utf8))
                                    pair(code)
                                    dismiss()
                                } catch { failure = lang("请扫描 Magic Code 配对码", "Scan a Magic Code pairing code") }
                            } failed: { failure = $0 }
                        } else {
                            Image(systemName: "qrcode.viewfinder").font(.system(size: 56)).foregroundStyle(style.muted)
                        }
                    }.frame(width: 240, height: 240).background(style.elevated).clipShape(.rect(cornerRadius: 16))
                    if let failure { Text(failure).foregroundStyle(style.warn) }
                    Text(lang("打开 Mac 工作台的「引擎」，扫描新设备配对码。", "Open Engines on your Mac and scan a new device pairing code."))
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
            if DataScannerViewController.isSupported, await AVCaptureDevice.requestAccess(for: .video) {
                allowed = DataScannerViewController.isAvailable
            }
            if !allowed { failure = lang("相机不可用，请检查设备和相机权限。", "Camera unavailable. Check your device and camera access.") }
        }
        .onDisappear { browser.cancel() }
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
        catch { failed(error.localizedDescription) }
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}
}
