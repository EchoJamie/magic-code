import MagicKit
import SwiftUI

// 开放字段仅用于渲染和填充表单。写操作由协议生成的 SettingsAction 描述。
extension JSONValue {
    subscript(key: String) -> JSONValue { fields[key] ?? .null }
    var fields: [String: JSONValue] { if case .object(let value) = self { value } else { [:] } }
    var items: [JSONValue] { if case .array(let value) = self { value } else { [] } }
    var textValue: String { if case .string(let value) = self { value } else { "" } }
    func decoded<T: Decodable>(_ type: T.Type) -> T? {
        try? JSONDecoder().decode(type, from: JSONEncoder().encode(self))
    }
}

extension MagicLanguage {
    func settingsNote(_ note: String) -> String {
        if chinese { return note }
        return note.components(separatedBy: "；").map { message in
            switch message {
            case "已保存": "Saved."
            case "诊断设置已保存": "Diagnostics settings saved."
            case "运行中的入口随后采用，离线入口下次启动采用": "Running clients will update shortly. Offline clients update on next launch."
            case "服务地址已变更，已清除旧 API Key": "The service address changed. The previous API key was cleared."
            case "模型列表与 Models.dev 资料已刷新": "Model list and Models.dev metadata refreshed."
            case "Models.dev 资料已刷新": "Models.dev metadata refreshed."
            case "未发起模型调用": "No model call was made."
            case "之后解析模型配置时采用，已有 Agent 的选择保留": "Existing agents keep their selections. New selections use the updated configuration."
            case "后续创建采用，已有成员保留": "Changes apply to new members."
            case "下一次工具调用采用，已有工作保持原配置": "Changes apply on the next tool call. Current work keeps its settings."
            case "运行中的会话将自动热加载，下一轮模型请求采用": "Running sessions reload automatically before the next model request."
            case "运行中的会话将自动热加载，下一轮请求或 /skills 采用": "Running sessions reload automatically on the next request or /skills."
            case "下次装配时采用，已有工作保持原配置": "New sessions use these settings. Existing work keeps its configuration."
            default: message
            }
        }.joined(separator: " ")
    }
}

@MainActor @Observable final class SettingsForm {
    let store: CompanionStore
    let nodeID: String?
    let localPreferences: Bool
    private(set) var result: CompanionResult?
    private(set) var busy = false
    var problem: String?

    init(store: CompanionStore, nodeID: String?, localPreferences: Bool) {
        self.store = store
        self.nodeID = nodeID
        self.localPreferences = localPreferences
    }

    @discardableResult
    func submit(_ action: SettingsAction? = nil) async -> Bool {
        guard !busy else { return false }
        busy = true
        defer { busy = false }
        let request = UUID().uuidString
        let message: CompanionRequest
        if let action {
            let stamp = localPreferences ? result?.preferencesStamp ?? nil : result?.snapshot?.stamp
            message = .companionSettingsApply(.init(request: request, nodeId: nodeID, action: action, stamp: stamp))
        } else {
            message = .companionSettingsRead(.init(request: request, nodeId: nodeID))
        }
        do {
            let response = try await store.rpc(message, preferences: localPreferences)
            // 解析失败也可能携带可修复快照。写冲突时保留原指纹，避免草稿覆盖并发修改。
            if action == nil || response.error == nil { result = response }
            problem = response.error
            return response.error == nil
        } catch {
            problem = error.localizedDescription
            return false
        }
    }

    func apply(_ action: SettingsAction) {
        Task { await submit(action) }
    }
}

struct SettingsContent: View {
    let model: AppModel
    let page: SettingsPage
    @State private var form: SettingsForm
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    init(model: AppModel, page: SettingsPage, nodeID: String?) {
        self.model = model
        self.page = page
        _form = State(initialValue: SettingsForm(store: nodeID == nil ? model.sentinel : model.store, nodeID: nodeID, localPreferences: page == .notifications))
    }

    private var heading: String {
        switch page {
        case .models: lang("模型与路由档位", "Models & Routing Tiers")
        case .notifications: lang("本机终端偏好", "Local Terminal Preferences")
        default: page.title(lang)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(heading).settingHeading()
                if !form.localPreferences {
                    Text("· \(targetName)").foregroundStyle(style.muted).lineLimit(1)
                }
                Spacer()
                if form.busy { ProgressView().controlSize(.small) }
                else {
                    Button { Task { await form.submit() } } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.plain).foregroundStyle(style.muted)
                        .help(lang("重新读取", "Reload")).keyboardShortcut("r")
                }
            }
            if let problem = form.problem {
                Text(problem).foregroundStyle(style.danger).textSelection(.enabled)
            } else if let notice = form.result?.note {
                Label(lang.settingsNote(notice), systemImage: "checkmark")
                    .foregroundStyle(style.ok)
            }
            VStack(alignment: .leading, spacing: 16) {
                if let prefs = form.result?.preferences {
                    TerminalPreferences(prefs: prefs)
                }
                if let snapshot = form.result?.snapshot {
                    switch page {
                    case .models: ModelPreferences(snapshot: snapshot)
                    case .mcp: ToolPreferences(snapshot: snapshot)
                    case .roles: RolePreferences(snapshot: snapshot)
                    case .diagnostics: DataPreferences(model: model, snapshot: snapshot)
                    default: EmptyView()
                    }
                }
            }
            .environment(form)
            .disabled(form.busy)
        }
        .task(id: model.base) { await form.submit() }
    }

    private var targetName: String {
        guard let id = form.nodeID else { return lang("本机", "This Mac") }
        let peer = model.store.projection?.cluster?.peers.first { $0.nodeId == id }
        return peer?.label ?? peer?.name ?? id
    }
}

struct SettingsEditor<Content: View>: View {
    @Environment(SettingsForm.self) private var form
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @Environment(\.dismiss) private var dismiss
    let title: String
    let action: () -> SettingsAction
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(title).settingHeading()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    content
                }.padding(4).frame(maxWidth: .infinity, alignment: .leading)
            }
            if let problem = form.problem {
                Text(problem).foregroundStyle(style.danger).textSelection(.enabled)
            }
            HStack {
                if form.busy { ProgressView().controlSize(.small) }
                Spacer()
                Button(lang("取消", "Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(lang("保存", "Save")) {
                    let change = action()
                    Task { if await form.submit(change) { dismiss() } }
                }.keyboardShortcut("s").disabled(form.busy)
            }
        }
        .padding(20).frame(width: 490, height: 456)
        .background(style.bg)
    }
}

struct RemoveSetting: View {
    @Environment(SettingsForm.self) private var form
    @Environment(\.magicLanguage) private var lang
    @State private var confirming = false
    let name: String
    let action: SettingsAction

    var body: some View {
        Button(lang("移除", "Remove"), role: .destructive) { confirming = true }
            .confirmationDialog(lang("移除「\(name)」？", "Remove “\(name)”?"), isPresented: $confirming, titleVisibility: .visible) {
                Button(lang("移除", "Remove"), role: .destructive) { form.apply(action) }
            }
    }
}

@MainActor func chooseSettingsDirectory(_ accept: @escaping (URL) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseFiles = false
    panel.canChooseDirectories = true
    panel.canCreateDirectories = true
    if panel.runModal() == .OK, let url = panel.url { accept(url) }
}
