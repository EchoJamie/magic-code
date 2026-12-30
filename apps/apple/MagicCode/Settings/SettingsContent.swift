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
    private let notice: TransientNotice
    private(set) var result: CompanionResult?
    private(set) var busy = false
    private(set) var refreshRevision = 0
    var problem: String?
    var selectedTier: ModelChoice?

    init(store: CompanionStore, nodeID: String?, localPreferences: Bool, notice: TransientNotice) {
        self.store = store
        self.nodeID = nodeID
        self.localPreferences = localPreferences
        self.notice = notice
    }

    @discardableResult
    func submit(_ action: SettingsAction? = nil) async -> Bool {
        guard !busy else { return false }
        busy = true
        problem = nil
        defer { busy = false }
        let request = UUID().uuidString
        let message: CompanionRequest
        defer {
            if action == nil { refreshRevision += 1 }
        }
        if let action {
            let stamp = localPreferences ? result?.preferencesStamp ?? nil : result?.snapshot?.stamp
            message = .companionSettingsApply(.init(request: request, nodeId: nodeID, action: action, stamp: stamp))
        } else {
            message = .companionSettingsRead(.init(request: request, nodeId: nodeID))
        }
        do {
            let response = try await store.rpc(message, preferences: localPreferences)
            // 解析失败也可能携带可修复快照。写冲突时保留原指纹，避免草稿覆盖并发修改。
            if response.error == nil || (action == nil && response.snapshot != nil) {
                let savedDefaultTier: Bool = if case .modelDefaultTier = action { true } else { false }
                if action == nil || savedDefaultTier || response.snapshot?.configuration["defaultTier"] != result?.snapshot?.configuration["defaultTier"] {
                    selectedTier = nil
                }
                result = response
            }
            problem = response.error
            return response.error == nil
        } catch {
            problem = error.localizedDescription
            return false
        }
    }

    func apply(_ action: SettingsAction? = nil) {
        notice.clear()
        Task {
            await submit(action)
            if let problem, result != nil, result?.error != problem { notice.show(problem, isError: true) }
        }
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
        _form = State(initialValue: SettingsForm(store: nodeID == nil ? model.sentinel : model.store, nodeID: nodeID,
                                                localPreferences: page == .notifications, notice: model.integrationNote))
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
                    Button { form.apply() } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.plain).foregroundStyle(style.muted)
                        .help(lang("重新读取", "Reload")).keyboardShortcut("r")
                }
            }
            if let problem = form.result?.error ?? (form.result == nil ? form.problem : nil) {
                Text(problem).foregroundStyle(style.danger).textSelection(.enabled)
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
        .onChange(of: form.result?.request) {
            if let note = form.result?.note { model.integrationNote.show(lang.settingsNote(note)) }
        }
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
    var creating = false
    let action: () -> SettingsAction
    @ViewBuilder var content: Content

    var body: some View {
        let change = action()
        let issue = change.editorIssue(creating: creating, configuration: form.result?.snapshot?.configuration ?? [:], lang: lang)
        VStack(alignment: .leading, spacing: 14) {
            Text(title).settingHeading()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    content
                }.padding(4).frame(maxWidth: .infinity, alignment: .leading)
            }
            if let issue {
                Text(issue).foregroundStyle(style.secondary)
            } else if let problem = form.problem {
                Text(problem).foregroundStyle(style.danger).textSelection(.enabled)
            }
            HStack {
                if form.busy { ProgressView().controlSize(.small) }
                if form.problem != nil {
                    Button(lang("放弃修改并重新读取", "Discard Changes and Reload"), role: .destructive) {
                        dismiss()
                        form.apply()
                    }.disabled(form.busy)
                }
                Spacer()
                Button(lang("取消", "Cancel")) { dismiss() }.keyboardShortcut(.cancelAction)
                Button(lang("保存", "Save")) {
                    Task { if await form.submit(change) { dismiss() } }
                }.keyboardShortcut("s").disabled(form.busy || issue != nil)
            }
        }
        .onAppear {
            form.problem = nil
            LongLivedWindows.shared.editingRemoteSettings = form.nodeID != nil
        }
        .onDisappear { LongLivedWindows.shared.editingRemoteSettings = false }
        .onChange(of: change) { form.problem = nil }
        .padding(20).frame(width: 490, height: 456)
        .background(style.bg)
    }
}

extension SettingsAction {
    // 只在表单提示无法编码成有效请求的空项，以及“添加”会覆盖的已有条目。
    func editorIssue(creating: Bool, configuration: [String: JSONValue], lang: MagicLanguage) -> String? {
        func blank(_ text: String) -> Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let config = JSONValue.object(configuration)
        switch self {
        case .providerSave(let item):
            if blank(item.provider) { return lang("请输入连接 ID", "Enter a provider ID") }
            if creating && config["providers"][item.provider] != .null { return lang("该连接已存在，请在列表中编辑", "This provider already exists. Edit it in the list.") }
        case .roleSave(let item):
            if blank(item.id) { return lang("请输入角色 ID", "Enter a role ID") }
            if creating && config["agentRoles"][item.id] != .null { return lang("该角色已存在，请在列表中编辑", "This role already exists. Edit it in the list.") }
        case .mcpSave(let item):
            if blank(item.name) { return lang("请输入服务名", "Enter a server name") }
            if creating && config["mcp"]["servers"][item.name] != .null { return lang("该服务已存在，请在列表中编辑", "This server already exists. Edit it in the list.") }
            switch item.server {
            case .mcpStdioConfig(let server) where blank(server.command): return lang("请输入命令", "Enter a command")
            case .mcpHttpConfig(let server) where blank(server.url): return lang("请输入 URL", "Enter a URL")
            default: break
            }
        case .modelConfigure(let item):
            if blank(item.provider) { return lang("请先添加服务连接", "Add a provider first") }
            if blank(item.model) { return lang("请输入型号", "Enter a model ID") }
        case .modelOverride(let item) where blank(item.model): return lang("请输入型号", "Enter a model ID")
        case .sourcesSet(let item) where item.paths.contains(where: blank):
            return lang("请填写或移除空路径", "Fill in or remove empty paths")
        case .workspaceSet(let item) where item.roots?.contains(where: blank) == true:
            return lang("请填写或移除空路径", "Fill in or remove empty paths")
        default: break
        }
        return nil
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
