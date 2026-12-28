import SwiftUI

extension ClusterPeerStatus {
    public func errorMessage(_ lang: MagicLanguage) -> String? {
        guard lastError == "PROTOCOL_ERROR" else { return lastError }
        return lang("节点通信协议校验失败，请在 Mac 上重新验证并连接。",
                    "The node failed the protocol check. Re-verify and connect on your Mac.")
    }
}

public struct EngineNodeListView: View {
    private let cluster: ClusterProjection
    private let works: [NativeWork]
    private let online: Bool
    private let edit: (ClusterPeerStatus) -> Void
    private let perform: (ClusterAction) -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    public init(cluster: ClusterProjection, works: [NativeWork], online: Bool,
                edit: @escaping (ClusterPeerStatus) -> Void, perform: @escaping (ClusterAction) -> Void) {
        self.cluster = cluster
        self.works = works
        self.online = online
        self.edit = edit
        self.perform = perform
    }

    public var body: some View {
        VStack(spacing: 0) {
            if cluster.peers.isEmpty {
                Text(lang("暂无集群节点", "No cluster peers")).foregroundStyle(style.muted)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(16)
            }
            ForEach(cluster.peers, id: \.nodeId) { peer in
                if peer.nodeId != cluster.peers.first?.nodeId { style.hairline.frame(height: 0.5) }
                peerRow(peer)
                if let error = peer.errorMessage(lang) {
                    Text(error).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 8)
                        .foregroundStyle(style.warn).background(style.warn.opacity(0.08))
                        .overlay(alignment: .leading) { style.warn.frame(width: 3) }
                }
            }
        }
    }

    private func state(_ value: ClusterPeerConnectionState) -> (String, Color) {
        switch value {
        case .online: (lang("在线", "Online"), style.ok)
        case .offline: (lang("离线", "Offline"), style.subtle)
        case .connecting: (lang("连接中", "Connecting"), style.brand)
        case .reconnecting: (lang("重连中", "Reconnecting"), style.brand)
        case .attention: (lang("需处理", "Needs attention"), style.warn)
        }
    }

    private func peerRow(_ peer: ClusterPeerStatus) -> some View {
        let (label, color) = state(peer.state)
        return HStack(spacing: 12) {
            Circle().strokeBorder(color, lineWidth: peer.state == .offline ? 1 : 3).frame(width: 6, height: 6)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(peer.label ?? peer.name).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                    Text(label).foregroundStyle(color)
                    if let direction = peer.direction {
                        Text(direction == .inbound ? lang("入站", "Inbound") : lang("出站", "Outbound"))
                            .foregroundStyle(style.muted)
                    }
                }
                Text([peer.endpoint ?? String(peer.nodeId.prefix(16)), peer.summary?.softwareVersion]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 12, design: .monospaced)).foregroundStyle(style.muted).lineLimit(1)
            }
            Spacer()
            if peer.state == .online {
                let count = works.count { $0.origin?.nodeId == peer.nodeId && $0.state == .running }
                Text(lang("\(count) 项运行中", "\(count) active runs")).foregroundStyle(style.secondary)
            } else if online && peer.enabled && peer.state != .connecting && peer.state != .reconnecting {
                Button(lang("重新验证并连接", "Re-verify & Connect")) { perform(.reconnect(.init(nodeId: peer.nodeId))) }
            }
            Menu {
                Button(lang("编辑地址…", "Edit Address…")) { edit(peer) }
                if peer.endpoint != nil {
                    Button(peer.enabled ? lang("暂停连接", "Pause") : lang("恢复连接", "Resume")) {
                        perform(.peerEnabled(.init(nodeId: peer.nodeId, enabled: !peer.enabled)))
                    }
                }
                Button(lang("移除节点…", "Remove Peer…"), role: .destructive) { perform(.peerRemove(.init(nodeId: peer.nodeId))) }
            } label: {
                Image(systemName: "ellipsis").fontWeight(.medium)
            }
            .menuStyle(.borderlessButton).fixedSize().accessibilityLabel(lang("节点操作", "Peer actions"))
        }
        .padding(.vertical, 12).padding(.horizontal, 16)
    }
}
