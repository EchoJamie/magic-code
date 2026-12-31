import AppKit
import MagicKit
import SwiftUI

extension MagicLanguage {
    var enginesTitle: String { self("引擎与节点", "Engines") }
}

struct EnginesView: View {
    let model: AppModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var offline: ClusterProjection?
    @State private var endpoint: String?
    @State private var editor: Editor?
    @State private var confirmation: ClusterAction?
    @State private var forgetting = false
    @State private var busy = false
    @State private var doctor: JSONValue?

    private var store: CompanionStore { model.store }
    private var cluster: ClusterProjection? { model.engineReady ? model.sentinel.projection?.cluster : offline }
    private var phase: String {
        switch model.phase {
        case .ready: lang("已就绪", "Ready")
        case .starting: lang("启动中", "Starting")
        case .stopping: lang("停止中", "Stopping")
        case .stopped: lang("已停止", "Stopped")
        case .fault: lang("启动失败", "Failed")
        case .unreachable: lang("无法连接", "Unreachable")
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            let count = cluster?.peers.filter(\.paired).count ?? 0
            WorkbenchHeader(model: model, title: lang.enginesTitle,
                            subtitle: lang("本机\(phase) · \(count) 个已配对节点", "This Mac (\(phase)) · \(count) paired nodes")) {
                Button(lang("运行诊断", "Run Doctor"), action: runDoctor).buttonStyle(DesktopButtonStyle())
                Button { editor = .device(nil) } label: {
                    Label(lang("配对设备", "Pair Device"), systemImage: "qrcode")
                        .fontWeight(.medium).padding(.horizontal, 10).frame(height: 28)
                        .foregroundStyle(style.onAccent).background(style.brand, in: RoundedRectangle(cornerRadius: 6))
                }.buttonStyle(.plain).disabled(cluster == nil)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    section(lang("本机服务", "Local Host Daemon")) { host }
                    if let cluster {
                        section(lang("集群节点", "Cluster Peers") + " (magic-cluster.v1)") {
                            EngineNodeListView(cluster: cluster, works: model.works, online: model.engineReady,
                                               edit: { editor = .peer($0) }, perform: perform)
                            HStack {
                                Button(lang("添加节点…", "Add Peer…")) { editor = .add }
                                Button(lang("导出邀请…", "Export Invite…")) { editor = .export }
                                Spacer()
                                Button(lang("重置配对…", "Reset Pairing…")) { perform(.pairingReset) }
                            }.padding(12).desktopRule(style.hairline, edge: .top)
                        }
                        if let req = model.nearbyPairing.pendingRequest {
                            NearbyPairingApprovalCard(
                                request: req,
                                busy: model.nearbyPairingBusy,
                                error: model.nearbyPairingError,
                                approve: model.approveNearbyPairing,
                                reject: model.rejectNearbyPairing
                            )
                        } else if let error = model.nearbyPairingError, !error.isEmpty {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(style.danger)
                                Text(error)
                                    .foregroundStyle(style.danger)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer()
                                Button {
                                    model.nearbyPairingError = nil
                                } label: {
                                    Image(systemName: "xmark")
                                        .foregroundStyle(style.muted)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(lang("关闭", "Dismiss"))
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
                            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5))
                        }
                        section(lang("本机已授权设备", "Authorized Devices") + " (SPKI)") {
                            devices(cluster)
                        }
                    }
                    if !model.isValidation {
                        section(lang("本机停机时直连", "Direct Connection When Local Engine Stops")) { direct }
                    }
                }
                .buttonStyle(DesktopButtonStyle())
                .padding(.horizontal, 24).padding(.vertical, 20)
            }
        }
        .disabled(busy)
        .task(id: model.engineReady) {
            if !model.isValidation {
                do { endpoint = try PairingKeychain.load()?.endpoint }
                catch { store.error = error.localizedDescription }
            }
            if !model.engineReady {
                offline = nil
                do { offline = try await model.sentinel.localCluster().0 }
                catch { if !Task.isCancelled { store.error = error.localizedDescription } }
            }
        }
        .id(model.base)
        .confirmationDialog(lang("确认操作", "Confirm action"), isPresented: Binding(
            get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }
        ), titleVisibility: .visible, presenting: confirmation) { action in
            Button(lang("确认", "Confirm"), role: .destructive) { apply(action) }
            Button(lang("取消", "Cancel"), role: .cancel) {}
        } message: { action in
            switch action {
            case .companionRevoke(let grant):
                let name = cluster?.companions?.first { $0.id == grant.id }?.name ?? lang("此设备", "this device")
                let id = grant.id.prefix(12)
                Text(lang("吊销「\(name)」的授权 \(id)？设备会立即断开，需要重新配对。",
                          "Revoke access for \(name) (grant \(id))? The device will disconnect and must pair again."))
            case .peerRemove: Text(lang("从本机移除此节点？", "Remove this peer from this Mac?"))
            default: Text(lang("现有节点将断开，旧邀请和全部设备授权失效。", "Disconnect peers and invalidate existing invites and all device grants."))
            }
        }
        .sheet(item: $editor) { mode in
            EngineEditor(mode: mode, cluster: cluster, replacing: endpoint != nil,
                         hasFeedback: model.sentinel.hasPairedFeedbackDraft, useKeychain: !model.isValidation,
                         allowNearbyPairing: Binding(get: { model.allowNearbyPairing }, set: { model.allowNearbyPairing = $0 })) { action in
                let result = try await model.sentinel.localCluster(action)
                if !model.engineReady { offline = result.0 }
                return result.1
            } connect: { invite in
                try await model.connectDirect { try await $0.pair(invite) }
                endpoint = invite.endpoint
            }
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title.uppercased()).fontWeight(.semibold).tracking(0.6).foregroundStyle(style.muted)
            VStack(spacing: 0, content: content)
                .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5))
        }
    }

    @ViewBuilder private var host: some View {
        HStack(spacing: 12) {
            Circle().strokeBorder(model.engineReady ? style.ok : style.subtle, lineWidth: model.engineReady ? 3 : 1)
                .frame(width: 6, height: 6)
            VStack(alignment: .leading, spacing: 4) {
                Text(lang("本机", "This Mac") + " · Magic Engine").font(.system(size: 14, weight: .semibold))
                let version = model.engineReady ? model.sentinel.identity.map { " · v\($0.version) · UDS v\(Int($0.protocol))" } ?? "" : ""
                Text(phase + version + " · " + model.base.path).fontDesign(.monospaced).foregroundStyle(style.muted)
                    .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            }
            Spacer()
            if model.engineReady {
                if !store.isRemote { Button(lang("停止引擎", "Stop Engine"), action: model.stop) }
                else { Button(lang("返回本机", "Return to This Mac")) { Task { await model.connectLocal() } } }
            } else if model.phase.offersStart {
                Button(lang("启动引擎", "Start Engine"), action: model.startEngine)
            } else if model.phase == .unreachable {
                Button(lang("重新连接", "Reconnect")) { Task { await model.connectLocal() } }
            }
        }.padding(.horizontal, 16).padding(.vertical, 12).desktopRule(style.hairline)
        HStack(spacing: 16) {
            Text("CLI  " + model.cliDirectory + "/magic").lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            Spacer()
            if model.engineReady {
                Text(lang("本机活跃工作 \(model.localImpact.count)", "Active local work \(model.localImpact.count)"))
            }
            if let cluster {
                Button {
                    editor = .listen
                } label: {
                    let listen = cluster.listen
                    Text(lang("监听", "Listener") + " · " + (listen.enabled ? "\(listen.host):\(Int(listen.port))" : lang("未启用", "Off")))
                }
            }
        }.foregroundStyle(style.secondary).padding(.horizontal, 16).padding(.vertical, 10)
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(lang("允许附近设备配对", "Allow Nearby Device Pairing"))
                    .foregroundStyle(style.primary)
                Text(nearbyStatus)
                    .font(.caption)
                    .foregroundStyle(nearbyStatusIsWarning ? style.warn : style.muted)
            }
            Spacer()
            if model.allowNearbyPairing && cluster?.listening == true && model.nearbyPairing.bonjourBlocked {
                Button(lang("本地网络设置…", "Local Network…")) {
                    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork") {
                        NSWorkspace.shared.open(url)
                    }
                }
                .controlSize(.small)
                Button(lang("重试", "Retry")) {
                    model.retryNearbyPairing()
                }
                .controlSize(.small)
            }
            Toggle("", isOn: Binding(get: { model.allowNearbyPairing }, set: { model.allowNearbyPairing = $0 }))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.small)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .desktopRule(style.hairline, edge: .top)
        if case .fault(let message) = model.phase { detail(message, color: style.danger) }
        if let message = cluster?.listenError { detail(message, color: style.warn) }
        if let doctor {
            let ok = doctor["ok"] == .bool(true)
            let status = ok ? lang("检查通过", "Checks passed") : lang("发现问题", "Issues found")
            let issues = [doctor["error"].textValue] + doctor["errors"].items.map(\.textValue)
            let summary = ["magic-engine doctor · " + status, doctor["config"]["path"].textValue,
                           doctor["preferences"]["path"].textValue] + issues
            detail(summary.filter { !$0.isEmpty }.joined(separator: "\n"), color: ok ? style.secondary : style.warn)
        }
    }

    private var nearbyStatusIsWarning: Bool {
        model.allowNearbyPairing && cluster?.listening == true &&
            (model.nearbyPairing.bonjourBlocked || model.nearbyPairing.lastError != nil)
    }

    private var nearbyStatus: String {
        if !model.allowNearbyPairing {
            return lang("已关闭，不影响已配对设备换网重连", "Off; paired devices still reconnect after network changes")
        }
        if cluster?.listening != true {
            return lang("需先启用监听", "Enable the listener first")
        }
        if model.nearbyPairing.bonjourBlocked {
            return lang("未广播：请在「系统设置 → 隐私与安全性 → 本地网络」开启 Magic Code 后重试或重启应用",
                        "Not broadcasting: allow Magic Code in System Settings → Privacy & Security → Local Network, then retry or relaunch")
        }
        if let err = model.nearbyPairing.lastError, !err.isEmpty {
            return err
        }
        if model.nearbyPairing.bonjourRegistered {
            return lang("监听中且已向附近设备广播", "Listening and broadcasting to nearby devices")
        }
        return lang("监听中，正在注册附近发现广播…", "Listening; registering nearby discovery broadcast…")
    }

    private func detail(_ text: String, color: Color) -> some View {
        Text(text).fontDesign(.monospaced).textSelection(.enabled).foregroundStyle(color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.vertical, 10).desktopRule(style.hairline, edge: .top)
    }

    @ViewBuilder private func devices(_ cluster: ClusterProjection) -> some View {
        let devices = cluster.companions ?? []
        if devices.isEmpty {
            Text(lang("暂无已授权设备", "No authorized devices"))
                .foregroundStyle(style.muted).frame(maxWidth: .infinity, alignment: .leading).padding(16)
        }
        ForEach(devices, id: \.id) { device in
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(device.name).fontWeight(.semibold)
                    Text(lang("授权 ID", "Grant ID") + " · \(device.id.prefix(12)) · WSS")
                        .foregroundStyle(style.muted).fontDesign(.monospaced)
                }
                Spacer()
                Button(lang("显示配对码", "Show Pairing Code")) { editor = .device(device) }
                Button(lang("吊销…", "Revoke…")) { perform(.companionRevoke(.init(id: device.id))) }
            }.padding(.horizontal, 16).padding(.vertical, 12).desktopRule(style.hairline)
        }
        if let node = cluster.nodeId { detail("SPKI SHA-256 · " + node, color: style.muted) }
    }

    private var direct: some View {
        HStack {
            Text(endpoint ?? lang("粘贴远端签发的设备邀请，凭据仅存入本机钥匙串。", "Paste a remote device invite to store it in this Mac’s Keychain."))
                .foregroundStyle(style.secondary)
            Spacer()
            if endpoint != nil {
                if store.isRemote && store.connected { Text(lang("已直连", "Connected")).foregroundStyle(style.ok) }
                else if store.isRemote && store.connecting { ProgressView().controlSize(.small) }
                else if store.pairingRejected { Text(lang("授权已失效，请更换邀请", "Access expired. Replace the invite.")).foregroundStyle(style.warn) }
                else { Button(lang("直连", "Connect")) { Task { await model.connectRemote() } } }
                Button(lang("忘记…", "Forget…")) { forgetting = true }
                    .confirmationDialog(lang("删除本机保存的直连凭据？", "Remove this connection from Keychain?"),
                                        isPresented: $forgetting, titleVisibility: .visible) {
                        Button(lang("忘记", "Forget"), role: .destructive) {
                            Task {
                                do {
                                    try await model.forgetRemote()
                                    endpoint = nil
                                } catch { store.error = error.localizedDescription }
                            }
                        }
                    } message: {
                        if model.sentinel.hasPairedFeedbackDraft {
                            Text(lang("此直连的未提交审批附言将丢失。远端设备授权仍然有效。",
                                      "Unsent approval feedback for this connection will be lost. The remote device grant stays active."))
                        } else {
                            Text(lang("这不会吊销远端设备授权。", "This will not revoke the device on the remote engine."))
                        }
                    }
            }
            Button(endpoint == nil ? lang("添加直连…", "Add Connection…") : lang("更换…", "Replace…")) { editor = .direct }
        }.padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func runDoctor() {
        doctor = nil
        busy = true
        Task {
            defer { busy = false }
            do {
                var environment = model.isValidation ? ["PATH": "/usr/bin:/bin"] : ProcessInfo.processInfo.environment
                environment["HOME"] = model.userHome.path
                environment["MAGIC_HOME"] = model.base.deletingLastPathComponent().path
                let (_, data) = try await EngineCommand.run(model.appURL.appendingPathComponent("Contents/Helpers/magic-engine"),
                    ["doctor", "--json", "--home", model.userHome.path, "--cwd", model.userHome.path], environment: environment)
                doctor = try JSONDecoder().decode(JSONValue.self, from: data)
            } catch { store.error = error.localizedDescription }
        }
    }

    private func perform(_ action: ClusterAction) {
        switch action {
        case .peerRemove, .pairingReset, .companionRevoke: confirmation = action
        default: apply(action)
        }
    }

    private func apply(_ action: ClusterAction) {
        busy = true
        let issuer = cluster?.nodeId
        Task {
            defer { busy = false }
            do {
                let result = try await model.sentinel.localCluster(action)
                if !model.engineReady { offline = result.0 }
                if !model.isValidation, let issuer {
                    switch action {
                    case .companionRevoke(let device): try PairingKeychain.removeIssued(node: issuer, device: device.id)
                    case .pairingReset: try PairingKeychain.removeIssued(node: issuer)
                    default: break
                    }
                }
            } catch { store.error = error.localizedDescription }
        }
    }
}

private enum Editor: Identifiable {
    case listen, device(CompanionDevice?), add, peer(ClusterPeerStatus), export, direct
    var id: String { String(describing: self) }
}

private struct EngineEditor: View {
    let mode: Editor
    let cluster: ClusterProjection?
    let replacing: Bool
    let hasFeedback: Bool
    let useKeychain: Bool
    @Binding var allowNearbyPairing: Bool
    let submit: (ClusterAction) async throws -> String?
    let connect: (CompanionInvite) async throws -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.dismiss) private var dismiss
    @State private var enabled = false
    @State private var nearbyEnabled = true
    @State private var host = ""
    @State private var port = ""
    @State private var name = ""
    @State private var address = ""
    @State private var code = ""
    @State private var issued: String?
    @State private var editingListener = false
    @State private var busy = false
    @State private var copied = TransientNotice()
    @State private var failure: String?

    private var existingDevice: CompanionDevice? {
        if case .device(let device) = mode { device } else { nil }
    }

    private var title: String {
        switch mode {
        case .listen: lang("集群监听", "Cluster Listener")
        case .device: issued == nil ? lang("配对设备", "Pair Device") : name
        case .add: lang("添加集群节点", "Add Cluster Peer")
        case .peer: lang("编辑节点", "Edit Peer")
        case .export: lang("导出集群邀请", "Export Cluster Invite")
        case .direct: lang("直连远端引擎", "Connect to Remote Engine")
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(title).font(.system(size: 14, weight: .semibold))
            if let issued {
                if case .device = mode {
                    PairingQRCodeView(encoded: issued)
                } else {
                    Text(lang("集群邀请包含连接凭据，仅分享给信任的节点。", "This invite contains credentials. Share it only with trusted peers."))
                }
            } else {
                if let device = existingDevice {
                    let id = device.id.prefix(12)
                    Text(lang("这台 Mac 未能读取原配对码。生成新码不会吊销旧授权 \(id)。配对成功后可核对授权 ID，再吊销旧授权。",
                              "The original code is unavailable on this Mac. A new code keeps grant \(id) active. After pairing, check the grant IDs before revoking the old one."))
                        .fixedSize(horizontal: false, vertical: true)
                }
                fields
                    .onChange(of: [name, address, host, port, code]) { failure = nil }
                    .onChange(of: enabled) { failure = nil }
                    .onChange(of: nearbyEnabled) { failure = nil }
            }
            if case .device = mode { listenerStatus }
            if let failure { Text(failure).foregroundStyle(style.danger).textSelection(.enabled) }
            HStack {
                if let issued {
                    Button(copied.text ?? lang("复制邀请", "Copy Invite")) {
                        let board = NSPasteboard.general
                        board.prepareForNewContents(with: .currentHostOnly)
                        board.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
                        if board.setString(issued, forType: .string) {
                            copied.show(lang("已复制", "Copied"))
                        }
                    }
                }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button(lang("关闭", "Close")) { dismiss() }.keyboardShortcut(.cancelAction)
                if issued == nil {
                    Button(actionTitle, action: save).keyboardShortcut(.defaultAction)
                }
            }
        }
        .font(.system(size: 12)).buttonStyle(DesktopButtonStyle()).disabled(busy)
        .padding(20).frame(width: 380).background(style.elevated).interactiveDismissDisabled(busy)
        .sheet(isPresented: $editingListener) {
            EngineEditor(mode: .listen, cluster: cluster, replacing: replacing, hasFeedback: false,
                         useKeychain: useKeychain, allowNearbyPairing: $allowNearbyPairing,
                         submit: submit, connect: connect)
        }
        .onAppear {
            if let listen = cluster?.listen {
                enabled = listen.enabled
                host = listen.host
                port = String(Int(listen.port))
            }
            if case .listen = mode { nearbyEnabled = allowNearbyPairing }
            if case .peer(let peer) = mode { name = peer.label ?? ""; address = peer.endpoint ?? "" }
            if case .device(nil) = mode, address.isEmpty {
                let listenPort = cluster.map { Int($0.listen.port) }.flatMap { $0 > 0 ? $0 : nil } ?? 47471
                address = LocalAddressCollector.candidates(port: listenPort).first ?? ""
            }
            if let device = existingDevice, issued == nil {
                name = device.name
                guard let node = cluster?.nodeId, useKeychain else { return }
                do { issued = try PairingKeychain.loadIssued(node: node, device: device.id) }
                catch { failure = error.localizedDescription }
            }
        }
    }

    private var actionTitle: String {
        switch mode {
        case .device(.some): lang("生成新配对码", "Generate New Code")
        case .device, .export: lang("生成邀请", "Generate Invite")
        case .direct: replacing ? lang("替换并连接", "Replace & Connect") : lang("保存并连接", "Save & Connect")
        case .add: lang("添加", "Add")
        default: lang("保存", "Save")
        }
    }

    @ViewBuilder private var listenerStatus: some View {
        if let cluster {
            HStack {
                if cluster.listening {
                    Text(lang("本机正在监听", "Listening on") + " \(cluster.listen.host):\(Int(cluster.listen.port))")
                        .foregroundStyle(style.ok)
                } else {
                    let hint = cluster.listen.enabled
                        ? lang("本机尚未监听，请确认引擎已启动。", "Not listening yet. Check that the engine is running.")
                        : lang("监听已关闭，启用后设备才能连接。", "The listener is off. Enable it to allow connections.")
                    Text(cluster.listenError ?? hint)
                        .foregroundStyle(style.warn).fixedSize(horizontal: false, vertical: true)
                }
                Spacer()
                Button(lang("监听设置…", "Listener Settings…")) { editingListener = true }
                    .fixedSize()
            }
        } else {
            Text(lang("暂时无法获取监听状态", "Listener status unavailable")).foregroundStyle(style.warn)
        }
    }

    @ViewBuilder private var fields: some View {
        switch mode {
        case .listen:
            Toggle(lang("启用监听", "Enable listener"), isOn: $enabled).toggleStyle(.switch)
            TextField(lang("监听地址", "Listen address"), text: $host)
            TextField(lang("端口", "Port"), text: $port)
            Toggle(lang("允许附近设备配对", "Allow Nearby Device Pairing"), isOn: $nearbyEnabled)
                .toggleStyle(.switch)
            Text(lang("仅被动响应附近 iPhone/iPad 的配对请求，本机不主动探测手机。关闭后不影响已配对设备换网自动重连。",
                      "Passively accepts pairing requests from nearby iPhones/iPads; this Mac never scans for phones. Turning this off does not affect automatic reconnection for already paired devices."))
                .font(.caption)
                .foregroundStyle(style.muted)
                .fixedSize(horizontal: false, vertical: true)
        case .direct:
            SecureField(lang("粘贴设备邀请", "Paste device invite"), text: $code)
            Text(lang("保存在钥匙串。本机引擎停止后自动连接此节点。", "Saved in Keychain. Connects automatically when the local engine stops."))
                .foregroundStyle(style.muted)
            if hasFeedback {
                Text(lang("换到其他节点会丢失当前直连的未提交审批附言。",
                          "Switching to another node discards unsent approval feedback for this connection."))
                    .foregroundStyle(style.warn).fixedSize(horizontal: false, vertical: true)
            }
        case .device, .add, .peer, .export:
            if case .add = mode { SecureField(lang("粘贴集群邀请", "Paste cluster invite"), text: $code) }
            if case .device = mode {
                TextField(lang("设备名称", "Device name"), text: $name)
                Text(lang("填写配对设备能访问的 Mac 地址和端口。", "Use an address and port the device can reach on this Mac."))
                    .foregroundStyle(style.muted)
            } else if case .export = mode {
                Text(lang("可填写对端能访问的本机地址。", "Optionally include this Mac’s reachable address."))
            } else {
                TextField(lang("备注名称（可选）", "Label (optional)"), text: $name)
            }
            TextField(lang("接入地址（主机:端口）", "Endpoint (host:port)"), text: $address)
        }
    }

    private func save() {
        failure = nil
        busy = true
        Task {
            defer { busy = false }
            do { try await apply() }
            catch let error as URLError where error.code == .userAuthenticationRequired {
                failure = lang("此邀请已失效，请粘贴新邀请。", "This invite is no longer valid. Paste a new invite.")
            }
            catch { failure = error.localizedDescription }
        }
    }

    private func apply() async throws {
        let endpoint = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let action: ClusterAction
        switch mode {
        case .direct:
            let invite = try JSONDecoder().decode(CompanionInvite.self, from: Data(code.utf8))
            try await connect(invite)
            dismiss()
            return
        case .listen:
            guard let value = UInt16(port), value > 0 else { failure = lang("端口范围为 1–65535", "Use a port from 1 to 65535"); return }
            action = .listenSet(.init(enabled: enabled, host: host, port: Double(value)))
        case .device:
            guard !label.isEmpty else { failure = lang("请输入设备名称", "Enter a device name"); return }
            action = .companionIssue(.init(name: label, endpoint: endpoint))
        case .export: action = .inviteExport(.init(suggestedEndpoint: endpoint.isEmpty ? nil : endpoint))
        case .add: action = .inviteImport(.init(invite: .string(code), endpoint: endpoint.isEmpty ? nil : endpoint, label: label.isEmpty ? nil : label))
        case .peer(let peer): action = .peerEndpoint(.init(nodeId: peer.nodeId, endpoint: endpoint, label: label))
        }
        issued = try await submit(action)
        if case .listen = mode { allowNearbyPairing = nearbyEnabled }
        guard let issued else { dismiss(); return }
        if case .device = mode, useKeychain {
            do { try PairingKeychain.saveIssued(issued) }
            catch {
                failure = lang("无法在钥匙串中保存配对码，请在关闭前扫码或复制邀请。",
                               "Could not save this code in Keychain. Scan or copy the invite before closing.")
            }
        }
    }
}
