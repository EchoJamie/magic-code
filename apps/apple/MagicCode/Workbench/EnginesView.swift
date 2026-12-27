import MagicKit
import SwiftUI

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
    @State private var failure: String?
    @State private var doctor: JSONValue?

    private var store: CompanionStore { model.store }
    private var online: Bool { store.connected && !store.isRemote }
    private var cluster: ClusterProjection? { online ? store.projection?.cluster : offline }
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
            WorkbenchHeader(model: model, title: lang("引擎与集群", "Engines & Cluster"),
                            subtitle: lang("本机\(phase) · \(count) 个已配对节点", "This Mac (\(phase)) · \(count) paired nodes")) {
                Button(lang("运行诊断", "Run Doctor"), action: runDoctor).buttonStyle(DesktopButtonStyle())
                Button { editor = .device } label: {
                    Label(lang("配对设备", "Pair Device"), systemImage: "qrcode")
                        .fontWeight(.medium).padding(.horizontal, 10).frame(height: 28)
                        .foregroundStyle(style.onAccent).background(style.brand, in: RoundedRectangle(cornerRadius: 6))
                }.buttonStyle(.plain).disabled(cluster == nil)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    section(lang("本机服务", "Local Host Daemon")) { host }
                    if let message = failure ?? store.error {
                        HStack {
                            Text(message).textSelection(.enabled).foregroundStyle(style.danger)
                            Spacer()
                            Button(lang("关闭", "Close")) { failure = nil; store.error = nil }
                        }
                    }
                    if let cluster {
                        section(lang("集群节点", "Cluster Peers") + " (magic-cluster.v1)") {
                            EngineNodeListView(cluster: cluster, works: online ? model.works : [], online: online,
                                               edit: { editor = .peer($0) }, perform: perform)
                            HStack {
                                Button(lang("添加节点…", "Add Peer…")) { editor = .add }
                                Button(lang("导出邀请…", "Export Invite…")) { editor = .export }
                                Spacer()
                                Button(lang("重置配对…", "Reset Pairing…")) { perform(.pairingReset) }
                            }.padding(12).desktopRule(style.hairline, edge: .top)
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
        .task(id: online) {
            if !model.isValidation {
                do { endpoint = try PairingKeychain.load()?.endpoint }
                catch { failure = error.localizedDescription }
            }
            if !online {
                offline = nil
                do { offline = try await store.localCluster().0 }
                catch { if !Task.isCancelled { failure = error.localizedDescription } }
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
            case .companionRevoke: Text(lang("吊销后设备会立即断开，需要重新配对。", "The device will disconnect and must pair again."))
            case .peerRemove: Text(lang("从本机移除此节点？", "Remove this peer from this Mac?"))
            default: Text(lang("现有节点将断开，旧邀请和全部设备授权失效。", "Disconnect peers and invalidate existing invites and all device grants."))
            }
        }
        .sheet(item: $editor) { mode in
            EngineEditor(mode: mode, cluster: cluster, replacing: endpoint != nil) { action in
                let result = try await store.localCluster(action)
                if !online { offline = result.0 }
                failure = nil
                return result.1
            } connect: { invite in
                try PairingKeychain.save(invite)
                endpoint = invite.endpoint
                store.connect(invite: invite)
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
                let version = online ? store.identity.map { " · v\($0.version) · UDS v\(Int($0.protocol))" } ?? "" : ""
                Text(phase + version + " · " + model.base.path).fontDesign(.monospaced).foregroundStyle(style.muted)
                    .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            }
            Spacer()
            if model.engineReady {
                if online { Button(lang("停止引擎", "Stop Engine"), action: model.stop) }
                else { Button(lang("返回本机", "Return to This Mac"), action: model.connectLocal) }
            } else if model.phase != .starting && model.phase != .stopping {
                Button(lang("启动引擎", "Start Engine"), action: model.startEngine)
            }
        }.padding(.horizontal, 16).padding(.vertical, 12).desktopRule(style.hairline)
        HStack(spacing: 16) {
            Text("CLI  " + model.cliDirectory + "/magic").lineLimit(1).truncationMode(.middle).textSelection(.enabled)
            Spacer()
            if online {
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
                    Text(String(device.id.prefix(12)) + " · WSS").foregroundStyle(style.muted).fontDesign(.monospaced)
                }
                Spacer()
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
                else { Button(lang("直连", "Connect"), action: model.connectRemote) }
                Button(lang("忘记…", "Forget…")) { forgetting = true }
                    .confirmationDialog(lang("删除本机保存的直连凭据？", "Remove this connection from Keychain?"),
                                        isPresented: $forgetting, titleVisibility: .visible) {
                        Button(lang("忘记", "Forget"), role: .destructive) {
                            do {
                                try PairingKeychain.remove()
                                endpoint = nil
                                if store.isRemote { store.disconnect(); model.connectLocal() }
                            } catch { failure = error.localizedDescription }
                        }
                    } message: {
                        Text(lang("这不会吊销远端设备授权。", "This will not revoke the device on the remote engine."))
                    }
            }
            Button(endpoint == nil ? lang("添加直连…", "Add Connection…") : lang("更换…", "Replace…")) { editor = .direct }
        }.padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func runDoctor() {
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
                failure = nil
            } catch { failure = error.localizedDescription }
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
        Task {
            defer { busy = false }
            do {
                let result = try await store.localCluster(action)
                if !online { offline = result.0 }
                failure = nil
            } catch { failure = error.localizedDescription }
        }
    }
}

private enum Editor: Identifiable {
    case listen, device, add, peer(ClusterPeerStatus), export, direct
    var id: String { String(describing: self) }
}

private struct EngineEditor: View {
    let mode: Editor
    let cluster: ClusterProjection?
    let replacing: Bool
    let submit: (ClusterAction) async throws -> String?
    let connect: (CompanionInvite) throws -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(\.dismiss) private var dismiss
    @State private var enabled = false
    @State private var host = ""
    @State private var port = ""
    @State private var name = ""
    @State private var address = ""
    @State private var code = ""
    @State private var issued: String?
    @State private var busy = false
    @State private var copied = false
    @State private var failure: String?

    private var title: String {
        switch mode {
        case .listen: lang("集群监听", "Cluster Listener")
        case .device: lang("配对设备 · SPKI 钉扎", "Pair Device · SPKI Pinning")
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
                if case .device = mode, let invite = try? JSONDecoder().decode(CompanionInvite.self, from: Data(issued.utf8)) {
                    PairingQRCodeView(invite: invite)
                } else {
                    Text(lang("集群邀请包含连接凭据，仅分享给信任的节点。", "This invite contains credentials. Share it only with trusted peers."))
                }
            } else { fields }
            if let failure { Text(failure).foregroundStyle(style.danger).textSelection(.enabled) }
            HStack {
                if let issued {
                    Button(copied ? lang("已复制", "Copied") : lang("复制邀请", "Copy Invite")) {
                        let board = NSPasteboard.general
                        board.prepareForNewContents(with: .currentHostOnly)
                        board.setData(Data(), forType: .init("org.nspasteboard.ConcealedType"))
                        copied = board.setString(issued, forType: .string)
                    }
                }
                Spacer()
                Button(lang("关闭", "Close")) { dismiss() }.keyboardShortcut(.cancelAction)
                if issued == nil {
                    Button(actionTitle, action: save).keyboardShortcut(.defaultAction)
                }
            }
        }
        .font(.system(size: 12)).buttonStyle(DesktopButtonStyle()).disabled(busy)
        .padding(20).frame(width: 380).background(style.elevated).interactiveDismissDisabled(busy)
        .onAppear {
            if let listen = cluster?.listen {
                enabled = listen.enabled
                host = listen.host
                port = String(Int(listen.port))
            }
            if case .peer(let peer) = mode { name = peer.label ?? ""; address = peer.endpoint ?? "" }
        }
    }

    private var actionTitle: String {
        switch mode {
        case .device, .export: lang("生成邀请", "Generate Invite")
        case .direct: replacing ? lang("替换并连接", "Replace & Connect") : lang("保存并连接", "Save & Connect")
        case .add: lang("添加", "Add")
        default: lang("保存", "Save")
        }
    }

    @ViewBuilder private var fields: some View {
        switch mode {
        case .listen:
            Toggle(lang("启用监听", "Enable listener"), isOn: $enabled).toggleStyle(.switch)
            TextField(lang("监听地址", "Listen address"), text: $host)
            TextField(lang("端口", "Port"), text: $port)
        case .direct:
            SecureField(lang("粘贴设备邀请", "Paste device invite"), text: $code)
            Text(lang("保存在钥匙串。本机引擎停止后自动连接此节点。", "Saved in Keychain. Connects automatically when the local engine stops."))
                .foregroundStyle(style.muted)
        case .device, .add, .peer, .export:
            if case .add = mode { SecureField(lang("粘贴集群邀请", "Paste cluster invite"), text: $code) }
            if case .device = mode {
                TextField(lang("设备名称", "Device name"), text: $name)
                if cluster?.listening != true {
                    Text(lang("本机尚未监听。启用监听后，设备才可接入。", "Enable the local listener before the device can connect."))
                        .foregroundStyle(style.warn)
                }
            } else if case .export = mode {
                Text(lang("可填写对端能访问的本机地址。", "Optionally include this Mac’s reachable address."))
            } else {
                TextField(lang("备注名称（可选）", "Label (optional)"), text: $name)
            }
            TextField(lang("接入地址（主机:端口）", "Endpoint (host:port)"), text: $address)
        }
    }

    private func save() {
        let endpoint = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let action: ClusterAction
        switch mode {
        case .direct:
            do {
                let invite = try JSONDecoder().decode(CompanionInvite.self, from: Data(code.utf8))
                try connect(invite)
                dismiss()
            } catch { failure = error.localizedDescription }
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
        busy = true
        Task {
            defer { busy = false }
            do {
                issued = try await submit(action)
                if issued == nil { dismiss() }
            } catch { failure = error.localizedDescription }
        }
    }
}
