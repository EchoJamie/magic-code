import MagicKit
import SwiftUI

struct ToolPreferences: View {
    let snapshot: SettingsSnapshot
    @Environment(SettingsForm.self) private var form
    @Environment(\.magicLanguage) private var lang
    @State private var selection: String?
    @State private var runtime: CompanionResponseNativeRuntimeResult?
    @State private var runtimeProblem: String?

    private var config: JSONValue { .object(snapshot.configuration) }
    private var servers: JSONValue { config["mcp"]["servers"] }
    private var canInspect: Bool {
        form.store.connected && (form.store.isRemote ? (form.nodeID != nil && form.nodeID == form.store.identity?.nodeId) : form.nodeID == nil)
    }

    var body: some View {
        SettingGroup {
            SettingRow(lang("网页搜索与查询", "Web Search & Fetch"), lang("使用 DeepSeek 官方连接", "Uses an official DeepSeek provider")) {
                Picker(lang("服务连接", "Provider"), selection: Binding(
                    get: { config["web"]["provider"].textValue },
                    set: { form.apply(.webConfigure(.init(provider: $0.isEmpty ? nil : $0))) }
                )) {
                    Text(lang("未配置", "None")).tag("")
                    ForEach(config["providers"].fields.keys.sorted(), id: \.self) { Text($0) }
                }.fixedSize()
            }
        }
        SettingGroup {
            SettingRow(lang("MCP 工具服务器", "MCP Servers")) {
                Button(lang("添加…", "Add…")) { selection = "" }
            }
            ForEach(servers.fields.keys.sorted(), id: \.self) { name in
                let entry = servers[name]
                SettingRow(name, entry["url"] == .null ? entry["command"].textValue : entry["url"].textValue) {
                    Button(lang("编辑…", "Edit…")) { selection = name }
                    RemoveSetting(name: name, action: .mcpRemove(.init(name: name)))
                }
            }
        }
        .sheet(isPresented: presented($selection)) {
            if let selection { McpEditor(name: selection, entry: servers[selection]) }
        }
        if canInspect {
            SettingGroup {
                SettingRow(lang("当前 MCP 状态", "MCP Runtime Status"), runtimeProblem ?? runtime?.note) {
                    Text(lang("由 Engine 自动管理", "Managed by Engine"))
                        .foregroundStyle(.secondary)
                }
                ForEach(runtime?.mcp ?? [], id: \.server) { row in
                    SettingRow("\(row.server) · \(row.transport.rawValue) · \(mcpStateLabel(row.state))", mcpRowDetail(row)) {
                        if case .available = row.state {
                            Text("\(row.tools.count) \(lang("个工具", "tools"))")
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .task(id: "\(snapshot.stamp ?? "")|\(form.store.identity?.serviceInstance ?? "")|\(form.store.projection?.mcpRevision ?? -1)|\(form.refreshRevision)") { await readRuntime() }
        }
    }

    private func mcpStateLabel(_ state: McpCatalogRowState) -> String {
        switch state {
        case .idle: lang("未连接", "Idle")
        case .connecting: lang("连接中", "Connecting")
        case .available: lang("可用", "Available")
        case .unavailable: lang("不可用", "Unavailable")
        }
    }

    private func mcpRowDetail(_ row: McpCatalogRow) -> String? {
        var parts: [String] = []
        if case .unavailable(let payload) = row.state, !payload.reason.isEmpty {
            parts.append(payload.reason)
        }
        for rejected in row.rejected {
            parts.append(lang("未采用「\(rejected.tool)」：\(rejected.reason)", "Rejected \"\(rejected.tool)\": \(rejected.reason)"))
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n")
    }

    private func readRuntime() async {
        do {
            let request: CompanionRequest = .nativeRuntimeRead(.init(request: UUID().uuidString))
            if case .nativeRuntimeResult(let response) = try await form.store.call(request) {
                guard !Task.isCancelled else { return }
                runtimeProblem = response.error
                runtime = response.error == nil ? response : nil
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            runtime = nil
            runtimeProblem = error.localizedDescription
        }
    }
}

private struct McpEditor: View {
    struct Secret: Identifiable {
        let id = UUID()
        var name: String
        var existing = false
        var value = ""
        var remove = false
    }

    @Environment(\.magicLanguage) private var lang
    let entry: JSONValue
    @State private var name: String
    @State private var http: Bool
    @State private var command: String
    @State private var url: String
    @State private var args: [String]
    @State private var env: [Secret]
    @State private var headers: [Secret]

    private var secrets: Binding<[Secret]> { http ? $headers : $env }

    init(name: String, entry: JSONValue) {
        self.entry = entry
        let isHTTP = entry["url"] != .null
        _name = State(initialValue: name)
        _http = State(initialValue: isHTTP)
        _command = State(initialValue: entry["command"].textValue)
        _url = State(initialValue: entry["url"].textValue)
        _args = State(initialValue: entry["args"].items.map(\.textValue))
        let names = entry["secretNames"].items.map { Secret(name: $0.textValue, existing: true) }
        _env = State(initialValue: isHTTP ? [] : names)
        _headers = State(initialValue: isHTTP ? names : [])
    }

    private func save() -> SettingsAction {
        let server = http ? McpServerConfig.mcpHttpConfig(.init(url: url)) : .mcpStdioConfig(.init(command: command, args: args))
        var updates: [String: String?] = [:]
        for secret in secrets.wrappedValue {
            if secret.remove { updates[secret.name] = .some(nil) }
            else if !secret.value.isEmpty || !secret.existing { updates[secret.name] = secret.value }
        }
        return .mcpSave(.init(name: name, server: server, secrets: updates))
    }

    var body: some View {
        SettingsEditor(title: lang("MCP 服务器", "MCP Server"), creating: entry == .null, action: save) {
            TextField(lang("服务名", "Name"), text: $name).disabled(entry != .null)
            Picker(lang("传输方式", "Transport"), selection: $http) {
                Text("stdio").tag(false)
                Text("HTTP").tag(true)
            }.pickerStyle(.segmented)
            if http != (entry["url"] != .null), !entry["secretNames"].items.isEmpty {
                Text(lang("保存后将移除原传输方式的凭据。", "Saving removes credentials for the previous transport."))
                    .foregroundStyle(.secondary)
            }
            TextField(http ? "URL" : lang("命令", "Command"), text: http ? $url : $command)
            if !http {
                ForEach(args.indices, id: \.self) { index in
                    HStack {
                        TextField(lang("参数", "Argument"), text: $args[index])
                        Button(lang("移除", "Remove")) { args.remove(at: index) }
                    }
                }
                Button(lang("添加参数", "Add Argument")) { args.append("") }
            }
            Text(http ? lang("请求头", "Headers") : lang("环境变量", "Environment Variables"))
            ForEach(secrets) { $secret in
                HStack {
                    TextField(lang("名称", "Name"), text: $secret.name).disabled(secret.existing)
                    SecureField(secret.existing ? lang("留空保留", "Leave blank to keep") : lang("值", "Value"), text: $secret.value)
                        .disabled(secret.remove)
                    if secret.existing {
                        Toggle(lang("清除", "Clear"), isOn: $secret.remove).toggleStyle(.checkbox)
                    } else {
                        Button(lang("移除", "Remove")) { secrets.wrappedValue.removeAll { $0.id == secret.id } }
                    }
                }
            }
            Button(lang("添加字段", "Add Field")) { secrets.wrappedValue.append(Secret(name: "")) }
        }
    }
}

struct RolePreferences: View {
    let snapshot: SettingsSnapshot
    @Environment(\.magicLanguage) private var lang
    @State private var selection: String?
    @State private var paths: SettingsActionSourcesSetSource?

    var body: some View {
        let roles = JSONValue.object(snapshot.configuration)["agentRoles"]
        SettingGroup {
            SettingRow(lang("成员角色", "Agent Roles")) {
                Button(lang("添加角色…", "Add Role…")) { selection = "" }
            }
            ForEach(roles.fields.keys.sorted(), id: \.self) { id in
                SettingRow(roles[id]["name"].textValue, id) {
                    Button(lang("编辑…", "Edit…")) { selection = id }
                    RemoveSetting(name: id, action: .roleRemove(.init(id: id)))
                }
            }
        }
        .sheet(isPresented: presented($selection)) {
            if let selection { RoleEditor(id: selection, entry: roles[selection], snapshot: snapshot) }
        }

        SettingGroup {
            ForEach(SettingsActionSourcesSetSource.allCases, id: \.self) { source in
                let details = snapshot.sources.filter { $0.source == source.rawValue }
                SettingRow(title(source), details.map { item in
                    item.path + (item.problem.map { " · " + $0 } ?? "")
                }.joined(separator: "\n")) {
                    Button(lang("编辑…", "Edit…")) { paths = source }
                }
            }
        }
        .sheet(isPresented: presented($paths)) {
            if let paths {
                PathEditor(title: title(paths), source: paths, paths: snapshot.sources.filter { $0.source == paths.rawValue }.map(\.path))
            }
        }
    }

    private func title(_ source: SettingsActionSourcesSetSource) -> String {
        switch source {
        case .rulesSources: lang("主动加载的补充规约", "Additional Rule Sources")
        case .rulesLinkSources: lang("规约链接的允许来源", "Allowed Rule Link Sources")
        case .skillsSources: lang("补充技能目录", "Additional Skill Directories")
        }
    }
}

private struct RoleEditor: View {
    let snapshot: SettingsSnapshot
    let existing: Bool
    @Environment(\.magicLanguage) private var lang
    @State private var id: String
    @State private var role: AgentRoleConfig
    @State private var restrictTools: Bool

    init(id: String, entry: JSONValue, snapshot: SettingsSnapshot) {
        self.snapshot = snapshot
        existing = entry != .null
        _id = State(initialValue: id)
        let role = entry.decoded(AgentRoleConfig.self) ?? .init(name: "", instructions: "")
        _role = State(initialValue: role)
        _restrictTools = State(initialValue: role.tools != nil)
    }

    private func save() -> SettingsAction {
        var next = role
        next.tools = restrictTools ? role.tools ?? [] : nil
        return .roleSave(.init(id: id, role: next))
    }

    var body: some View {
        SettingsEditor(title: lang("角色模板", "Role Template"), creating: !existing, action: save) {
            TextField(lang("角色 ID", "Role ID"), text: $id).disabled(existing)
            TextField(lang("角色名", "Role Name"), text: $role.name)
            TextField(lang("角色职责", "Instructions"), text: $role.instructions, axis: .vertical).lineLimit(3...8)
            list(lang("指导文件", "Guidance files"), $role.guidanceFiles)
            list(lang("技能", "Skills"), $role.skills)
            Toggle(lang("只允许指定工具（留空禁用全部工具）", "Restrict tools (empty disables all)"), isOn: $restrictTools)
            if restrictTools { list(lang("工具", "Tools"), $role.tools) }
            Picker(lang("模型档位", "Model Tier"), selection: Binding(
                get: { role.model?.choice },
                set: { choice in role.model = choice.map { ModelSwitchRequest(choice: $0, reasoning: role.model?.reasoning) } }
            )) {
                Text(lang("继承", "Inherit")).tag(nil as ModelChoice?)
                ForEach(ModelChoice.allCases, id: \.self) { tier in
                    Text(tier.rawValue.capitalized).tag(Optional(tier))
                }
            }
            if let choice = role.model?.choice {
                let mapping = JSONValue.object(snapshot.configuration)["models"][choice.rawValue]
                Text(mapping == .null ? lang("此档位尚未配置，仍可保存角色。", "Tier not configured. You can still save this role.") :
                        "\(mapping["provider"].textValue) · \(mapping["model"].textValue)")
            } else if role.model != nil {
                Text(lang("此角色已有独立思考设置。请选择模型档位，或清除设置以完全继承。", "Choose a tier for this role’s reasoning settings, or clear them to inherit both."))
                Button(lang("清除独立设置", "Clear overrides")) { role.model = nil }
            }
            if let model = Binding($role.model) {
                reasoningEditor(model.reasoning)
            }
        }
    }

    @ViewBuilder private func reasoningEditor(_ setting: Binding<ReasoningSetting?>) -> some View {
        let level = Binding<String>(
            get: { if case .level(let value) = setting.wrappedValue { return value.level }; return "" },
            set: { setting.wrappedValue = .level(.init(level: $0)) })
        let budget = Binding<Double>(
            get: { if case .budget(let value) = setting.wrappedValue { return value.budgetTokens }; return 0 },
            set: { setting.wrappedValue = .budget(.init(budgetTokens: $0)) })
        Picker(lang("思考方式", "Reasoning"), selection: setting) {
            Text(lang("继承", "Inherit")).tag(nil as ReasoningSetting?)
            Text(lang("模型默认", "Model Default")).tag(ReasoningSetting.default)
            Text(lang("关闭", "Off")).tag(ReasoningSetting.off)
            Text(lang("指定档位", "Level")).tag(ReasoningSetting.level(.init(level: level.wrappedValue)))
            Text(lang("指定预算", "Budget")).tag(ReasoningSetting.budget(.init(budgetTokens: budget.wrappedValue)))
        }
        if case .level = setting.wrappedValue { TextField(lang("思考档位", "Level"), text: level) }
        if case .budget = setting.wrappedValue { TextField(lang("预算", "Budget"), value: budget, format: .number.grouping(.never)) }
    }

    private func list(_ label: String, _ items: Binding<[String]?>) -> some View {
        TextField(label + lang("（每行一项）", " (one per line)"), text: Binding(
            get: { items.wrappedValue?.joined(separator: "\n") ?? "" },
            set: { items.wrappedValue = $0.isEmpty ? nil : $0.components(separatedBy: "\n") }
        ), axis: .vertical)
    }
}

private struct PathEditor: View {
    @Environment(SettingsForm.self) private var form
    @Environment(\.magicLanguage) private var lang
    let title: String
    let source: SettingsActionSourcesSetSource?
    @State var paths: [String]

    var body: some View {
        SettingsEditor(title: title, action: {
            if let source { return .sourcesSet(.init(source: source, paths: paths)) }
            return .workspaceSet(.init(roots: paths))
        }) {
            ForEach(paths.indices, id: \.self) { index in
                HStack {
                    TextField(lang("路径", "Path"), text: $paths[index])
                    Button(lang("上移", "Up")) { paths.swapAt(index, index - 1) }.disabled(index == 0)
                    Button(lang("下移", "Down")) { paths.swapAt(index, index + 1) }.disabled(index + 1 == paths.count)
                    Button(lang("移除", "Remove")) { paths.remove(at: index) }
                }
            }
            HStack {
                Button(lang("添加路径", "Add Path")) { paths.append("") }
                if form.nodeID == nil {
                    Button(lang("选择…", "Choose…")) { chooseSettingsDirectory { paths.append($0.path) } }
                }
            }
        }
    }
}

struct DataPreferences: View {
    let model: AppModel
    let snapshot: SettingsSnapshot
    @Environment(\.magicLanguage) private var lang
    @Environment(SettingsForm.self) private var form
    @State private var editingRoots = false
    @State private var removing = false

    private var config: JSONValue { .object(snapshot.configuration) }

    private func switchDirectory(to parent: URL) {
        guard parent.standardizedFileURL.path != model.base.deletingLastPathComponent().path else { return }
        guard model.confirmDiscardingDrafts(title: lang("切换数据目录并丢弃草稿？", "Switch data directory and discard drafts?"),
                                            action: lang("丢弃并切换", "Discard and Switch"), switchingBase: true) else { return }
        model.changeBase(parent)
    }

    var body: some View {
        SettingGroup {
            SettingRow(lang("配置文件", "Configuration File"), snapshot.configPath) {
                if form.nodeID == nil {
                    Button(lang("在 Finder 显示", "Show in Finder")) {
                        NSWorkspace.shared.selectFile(snapshot.configPath, inFileViewerRootedAtPath: snapshot.base)
                    }
                }
            }
            if form.nodeID == nil {
                SettingRow(lang("数据目录", "Data Directory"),
                           lang("选择 .magic 的上级目录，原位置数据不会移动。", "Choose the parent of .magic. Existing data stays in place.")) {
                    Button(lang("选择…", "Choose…")) { chooseSettingsDirectory(switchDirectory) }
                    Button(lang("使用默认位置", "Use Default")) { switchDirectory(to: model.userHome) }
                }.disabled(!model.canChangeData)
            }
            SettingRow(lang("工作区根目录", "Workspace Roots"), config["workspaceRoots"].items.map(\.textValue).joined(separator: "\n")) {
                Button(lang("编辑…", "Edit…")) { editingRoots = true }
                if config["workspaceRoots"] != .null {
                    RemoveSetting(name: "workspaceRoots", action: .workspaceSet(.init(roots: nil)))
                }
            }
        }
        .sheet(isPresented: $editingRoots) {
            PathEditor(title: lang("工作区根目录", "Workspace Roots"), source: nil,
                       paths: config["workspaceRoots"].items.map(\.textValue))
        }
        SettingGroup {
            SettingRow(lang("调试模式", "Debug Mode")) {
                Toggle(lang("调试模式", "Debug Mode"), isOn: Binding(
                    get: { config["debugMode"] == .bool(true) },
                    set: { form.apply(.diagnosticsSet(.init(source: .app, debugMode: $0))) }
                )).accessibilityIdentifier("debug-mode")
            }
            SettingRow(lang("日志等级", "Log Level")) {
                Picker(lang("日志等级", "Log Level"), selection: Binding(
                    get: { SettingsActionDiagnosticsSetLogLevel(rawValue: config["logLevel"].textValue) },
                    set: { form.apply(.diagnosticsSet(.init(source: .app, logLevel: $0))) }
                )) {
                    ForEach(SettingsActionDiagnosticsSetLogLevel.allCases, id: \.self) { Text($0.rawValue).tag(Optional($0)) }
                }.fixedSize().accessibilityIdentifier("log-level")
            }
            if form.nodeID == nil {
                SettingRow(lang("本机日志", "Local Logs"), model.logProblem ?? model.logDirectory) {
                    Button(lang("打开", "Open")) { NSWorkspace.shared.open(URL(fileURLWithPath: model.logDirectory)) }
                }
            }
        }
        .onChange(of: snapshot.stamp) {
            if form.nodeID == nil { model.applyDiagnostics(snapshot) }
        }
        if form.nodeID == nil {
            Button(lang("移除系统集成并退出…", "Remove System Integration & Quit…"), role: .destructive) { removing = true }
                .accessibilityIdentifier("remove-integration")
                .confirmationDialog(lang("移除登录项并退出？", "Remove the login item and quit?"), isPresented: $removing, titleVisibility: .visible) {
                    Button(lang("移除并退出", "Remove & Quit"), role: .destructive) { model.uninstallIntegration() }
                } message: {
                    Text(lang("CLI、引擎、配置与记录均保留。", "The CLI, engine, configuration and history will be kept."))
                }
        }
    }
}
