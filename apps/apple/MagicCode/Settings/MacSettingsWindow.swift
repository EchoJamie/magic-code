import MagicKit
import SwiftUI

enum SettingsPage: String {
    case general, notifications, models, mcp, roles, diagnostics

    func title(_ lang: MagicLanguage) -> String {
        switch self {
        case .general: lang("通用", "General")
        case .notifications: lang("通知与快捷键", "Notifications & Keys")
        case .models: lang("模型与供应商", "Models & Providers")
        case .mcp: lang("工具与 MCP", "Tools & MCP")
        case .roles: lang("角色与技能", "Roles & Skills")
        case .diagnostics: lang("数据与诊断", "Data & Diagnostics")
        }
    }
}

struct MacSettingsWindow: View {
    @Bindable var model: AppModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @AppStorage("settingsCategory") private var page = SettingsPage.general
    @State private var nodeID: String?

    private var editingOffline: Bool {
        page != .general && page != .notifications && nodeID == nil && model.phase.offersStart
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                Color.clear.frame(width: 190)
                Text(lang("Magic Code 设置", "Magic Code Settings")).fontWeight(.semibold).padding(.leading, 20)
                Spacer()
            }
            .frame(height: 36).background(DesktopTitleBar()).background(style.sidebar)
            style.hairline.frame(height: 0.5)
            HStack(spacing: 0) {
                sidebar.frame(width: 190).background(style.sidebar)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if page == .general {
                            GeneralPreferences(model: model)
                        } else if page == .notifications {
                            NotificationPreferences(model: model)
                            SettingsContent(model: model, page: page, nodeID: nil)
                        } else {
                            target
                            SettingsContent(model: model, page: page, nodeID: nodeID)
                                .id(nodeID)
                                .id(ObjectIdentifier(nodeID == nil ? model.sentinel : model.store))
                        }
                    }
                    .frame(maxWidth: 500, alignment: .leading)
                    .padding(.vertical, 20).frame(maxWidth: .infinity)
                }
                .id(page)
                .id(model.base)
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if let text = model.integrationNote.text {
                        Text(text).textSelection(.enabled)
                            .foregroundStyle(model.integrationNote.isError ? style.danger : style.primary)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(style.elevated)
                    }
                }
                .onChange(of: page) { model.integrationNote.clear() }
                .onChange(of: nodeID) { model.integrationNote.clear() }
            }
        }
        .overlay(alignment: .leading) { style.hairline.frame(width: 0.5).offset(x: 189.5) }
        .font(.system(size: 12))
        .toggleStyle(.switch)
        .background(style.bg).ignoresSafeArea()
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 2) {
            section(lang("本机客户端", "Client (This Mac)"))
            link(.general, "slider.horizontal.3")
            link(.notifications, "tray")
            style.hairline.frame(height: 0.5).padding(.vertical, 9)
            section(lang("节点引擎配置", "Engine Config"))
            link(.models, "server.rack")
            link(.mcp, "terminal")
            link(.roles, "arrow.triangle.branch")
            link(.diagnostics, "gearshape")
            Spacer()
            style.hairline.frame(height: 0.5).padding(.bottom, 6)
            HStack(spacing: 6) {
                dot(model.engineReady)
                Text(lang("本机", "This Mac")).foregroundStyle(style.secondary)
                Spacer()
                switch model.phase {
                case .starting, .stopping:
                    ProgressView().controlSize(.mini)
                case .ready:
                    Button(lang("停止", "Stop"), action: model.stop)
                case .unreachable:
                    Button(lang("重新连接", "Reconnect")) { Task { await model.connectLocal() } }
                case .stopped, .fault:
                    if !editingOffline { Button(lang("启动", "Start"), action: model.startEngine) }
                }
            }
            .buttonStyle(.plain).foregroundStyle(style.brand)
            .padding(.horizontal, 9).frame(height: 30)
            .background(style.elevated, in: RoundedRectangle(cornerRadius: 6))
            .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(style.hairline, lineWidth: 0.5) }
        }
        .padding(10)
    }

    private func section(_ title: String) -> some View {
        Text(title.uppercased()).tracking(0.6).fontWeight(.semibold)
            .foregroundStyle(style.muted).padding(.horizontal, 8).frame(height: 18)
    }

    private func link(_ value: SettingsPage, _ icon: String) -> some View {
        Button { page = value } label: {
            HStack(spacing: 8) {
                Image(systemName: icon).font(.system(size: 14, weight: .medium)).frame(width: 14)
                    .foregroundStyle(page == value ? style.brand : style.muted)
                Text(value.title(lang)).fontWeight(.medium)
            }
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
            .foregroundStyle(page == value ? style.primary : style.secondary)
            .background(page == value ? style.selected : Color.clear, in: RoundedRectangle(cornerRadius: 6))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings-\(value.rawValue)")
        .accessibilityAddTraits(page == value ? .isSelected : [])
    }

    private func dot(_ online: Bool) -> some View {
        Circle().strokeBorder(online ? style.ok : style.subtle, lineWidth: online ? 3 : 1).frame(width: 6, height: 6)
    }

    private func targetButton(_ id: String?, _ name: String, online: Bool) -> some View {
        Button { nodeID = id } label: {
            HStack(spacing: 6) {
                dot(online)
                Text(name).lineLimit(1)
            }
            .padding(.horizontal, 10).frame(height: 24)
            .background(nodeID == id ? style.selected : Color.clear, in: RoundedRectangle(cornerRadius: 4))
            .foregroundStyle(nodeID == id ? style.primary : style.muted)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(nodeID == id ? .isSelected : [])
    }

    @ViewBuilder private var target: some View {
        let store = model.store
        VStack(spacing: 10) {
            SettingGroup {
                HStack {
                    Text(lang("目标引擎", "Target Engine")).foregroundStyle(style.secondary)
                    Spacer()
                    ScrollView(.horizontal) {
                        HStack(spacing: 0) {
                            targetButton(nil, model.phase.offersStart ? lang("本机（离线）", "This Mac (Offline)") : lang("本机", "This Mac"), online: model.engineReady)
                            if store.isRemote, let id = store.identity?.nodeId {
                                targetButton(id, id, online: store.connected)
                            }
                            ForEach(store.projection?.cluster?.peers ?? [], id: \.nodeId) { peer in
                                targetButton(peer.nodeId, peer.label ?? peer.name, online: store.connected && peer.state == .online)
                            }
                        }
                        .padding(3).background(style.bg, in: RoundedRectangle(cornerRadius: 6))
                    }
                    .scrollIndicators(.hidden).defaultScrollAnchor(.trailing, for: .alignment)
                }.padding(.horizontal, 13).frame(height: 48)
            }
            if case .fault(let reason) = model.phase, nodeID == nil {
                Text(reason).foregroundStyle(style.danger).textSelection(.enabled)
            }
            if editingOffline {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.phase == .stopped ?
                             lang("本机引擎已停止，可离线编辑", "Local Engine stopped — offline editing active") :
                             lang("本机引擎离线，可继续编辑", "Local Engine offline — editing available")).fontWeight(.semibold)
                        let command = Text(verbatim: "magic-engine settings --stdin").fontDesign(.monospaced).foregroundStyle(style.brand)
                        Text("\(lang("通过随包命令", "Changes validate & persist via bundled")) \(command) \(lang("校验并保存，下次启动生效。", "and apply on next start."))")
                            .foregroundStyle(style.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                    Button { model.startEngine() } label: {
                        Text(lang("启动", "Start")).fontWeight(.semibold).padding(.horizontal, 11).frame(height: 28)
                            .foregroundStyle(style.onAccent).background(style.brand, in: RoundedRectangle(cornerRadius: 4))
                    }.buttonStyle(.plain)
                }
                .padding(.horizontal, 15).padding(.vertical, 11)
                .background(style.brand.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
                .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5) }
            }
        }
    }
}

struct SettingGroup<Content: View>: View {
    @Environment(\.magicStyle) private var style
    @ViewBuilder var content: Content

    var body: some View {
        VStack(spacing: 0) {
            Group(subviews: content) { rows in
                ForEach(rows) { row in
                    if row.id != rows.first?.id { style.hairline.frame(height: 0.5) }
                    row
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
        .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5) }
    }
}

struct SettingRow<Control: View>: View {
    @Environment(\.magicStyle) private var style
    let title: String
    let detail: String?
    let mono: Bool
    let control: Control

    init(_ title: String, _ detail: String? = nil, mono: Bool = false, @ViewBuilder control: () -> Control) {
        self.title = title
        self.detail = detail
        self.mono = mono
        self.control = control()
    }

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).fontWeight(.medium)
                if let detail, !detail.isEmpty {
                    Text(detail).fontDesign(mono ? .monospaced : .default).foregroundStyle(style.muted).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
            control.labelsHidden().controlSize(.small)
        }
        .padding(.horizontal, 15).padding(.vertical, 11)
    }
}

extension View {
    func settingHeading() -> some View {
        font(.system(size: 14, weight: .semibold)).frame(minHeight: 20, alignment: .leading)
    }
}
