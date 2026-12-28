import MagicKit
import SwiftUI

struct ModelPreferences: View {
    let snapshot: SettingsSnapshot
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @Environment(SettingsForm.self) private var form
    @State private var providerID: String?
    @State private var choice: ModelChoice?
    @State private var specifications: String?
    @State private var expanded = false

    private var config: JSONValue { .object(snapshot.configuration) }
    private var providers: [String] { config["providers"].fields.keys.sorted() }
    private var tier: ModelChoice? { form.selectedTier ?? ModelChoice(rawValue: config["defaultTier"].textValue) }
    private var route: String {
        if form.nodeID != nil {
            return (form.store.isRemote ? "WSS" : lang("远端", "Remote")) + " · companion.settings.apply"
        }
        if form.store.connected && !form.store.isRemote { return "UDS · companion.settings.apply" }
        return lang("随包命令", "Bundled CLI") + " · magic-engine settings --stdin"
    }

    var body: some View {
        SettingGroup {
            SettingRow(lang("默认开局档位", "Default Session Tier"),
                       lang("新会话与未指定档位的定时计划", "Initial capability tier for new sessions & schedules")) {
                HStack(spacing: 0) {
                    ForEach(ModelChoice.allCases, id: \.self) { value in
                        Button { form.selectedTier = value } label: {
                            Text(value.rawValue.capitalized)
                                .foregroundStyle(tier == value ? style.brand : style.muted)
                                .padding(.horizontal, 10).frame(height: 24)
                                .background(tier == value ? style.selected : Color.clear, in: RoundedRectangle(cornerRadius: 4))
                        }
                        .buttonStyle(.plain).accessibilityAddTraits(tier == value ? .isSelected : [])
                    }
                }.padding(3).background(style.bg, in: RoundedRectangle(cornerRadius: 6))
            }
            if let tier, case .string(let id) = config["models"][tier.rawValue]["provider"], providers.contains(id) {
                let entry = config["providers"][id]
                let source = entry["keySource"].textValue
                let name = entry["name"].textValue
                SettingRow((name.isEmpty ? id : name) + lang(" 连接凭据", " Provider Credential"), credential(source), mono: true) {
                    Button { providerID = id } label: {
                        HStack(spacing: 6) {
                            Circle().frame(width: 7, height: 7)
                            Text(source == "missing" ? lang("未配置", "Missing") : lang("已配置", "Configured"))
                                .fontDesign(.monospaced)
                        }.foregroundStyle(source == "missing" ? style.warn : style.ok)
                    }.buttonStyle(.plain).help(lang("编辑连接", "Edit Provider"))
                }
            } else if let tier, !providers.isEmpty {
                SettingRow(tier.rawValue.capitalized, lang("尚未绑定供应商", "No provider assigned")) {
                    Button(lang("配置映射…", "Configure Mapping…")) { choice = tier }
                }
            } else if providers.isEmpty && form.result?.error == nil {
                SettingRow(lang("供应商", "Providers"), lang("尚未添加连接", "No providers configured")) {
                    Button(lang("添加连接…", "Add Provider…")) { providerID = "" }
                }
            }
            SettingRow(lang("写入路径", "Transport Write Path"), route, mono: true) {
                if let tier {
                    Button { form.apply(.modelDefaultTier(.init(tier: tier))) } label: {
                        Text(lang("校验并保存", "Verify & Save")).padding(.horizontal, 11).frame(height: 28)
                            .background(style.bg, in: RoundedRectangle(cornerRadius: 6))
                            .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(style.hairline, lineWidth: 0.5) }
                    }.buttonStyle(.plain)
                }
            }
        }
        DisclosureGroup(lang("管理供应商与档位映射", "Manage Providers & Tier Mappings"), isExpanded: $expanded) {
            SettingGroup {
                SettingRow(lang("供应商", "Providers")) {
                    Button(lang("添加连接…", "Add Provider…")) { providerID = "" }
                }
                ForEach(providers, id: \.self) { id in
                    let entry = config["providers"][id]
                    SettingRow(id, credential(entry["keySource"].textValue)) {
                        Button(lang("编辑…", "Edit…")) { providerID = id }
                        Button(lang("刷新", "Refresh")) { form.apply(.modelRefresh(.init(provider: id))) }
                            .help(lang("刷新模型列表与资料", "Refresh models and metadata"))
                        Button(lang("模型规格…", "Specifications…")) { specifications = id }
                        RemoveSetting(name: id, action: .providerRemove(.init(provider: id)))
                    }
                }
                ForEach(ModelChoice.allCases, id: \.self) { value in
                    let entry = config["models"][value.rawValue]
                    let unreadable = form.result?.error != nil
                    let empty = unreadable ? lang("无法读取", "Unavailable") : lang("未配置", "Not configured")
                    SettingRow(value.rawValue.capitalized, entry == .null ? empty :
                        "\(entry["provider"].textValue) · \(entry["model"].textValue)") {
                        if !unreadable { Button(lang("编辑…", "Edit…")) { choice = value } }
                        if entry != .null || unreadable {
                            RemoveSetting(name: value.rawValue, action: .modelClear(.init(choice: value.rawValue)))
                        }
                    }
                }
            }
            .padding(.top, 8)
        }
        .sheet(isPresented: presented($providerID)) {
            if let providerID { ProviderEditor(id: providerID, snapshot: snapshot) }
        }
        .sheet(isPresented: presented($choice)) {
            if let choice { MappingEditor(choice: choice, snapshot: snapshot) }
        }
        .sheet(isPresented: presented($specifications)) {
            if let specifications { SpecificationEditor(provider: specifications, snapshot: snapshot) }
        }
    }

    private func credential(_ source: String) -> String {
        switch source {
        case "env": lang("使用环境变量密钥", "Key from environment")
        case "config": lang("密钥已保存在配置中", "Key configured in file")
        case "none": lang("无需认证", "Authentication disabled")
        default: lang("未配置密钥", "No key configured")
        }
    }
}

func presented<T: Sendable>(_ selection: Binding<T?>) -> Binding<Bool> {
    Binding(get: { selection.wrappedValue != nil }, set: { if !$0 { selection.wrappedValue = nil } })
}

private struct ProviderEditor: View {
    let id: String
    let snapshot: SettingsSnapshot
    private let entry: JSONValue
    @Environment(\.magicLanguage) private var lang
    @State private var draft: SettingsActionProviderSave
    @State private var key = ""
    @State private var clear = false

    init(id: String, snapshot: SettingsSnapshot) {
        self.id = id
        self.snapshot = snapshot
        entry = JSONValue.object(snapshot.configuration)["providers"][id]
        var value = SettingsActionProviderSave(provider: id)
        value.name = entry["name"].textValue
        value.vendor = id.isEmpty ? snapshot.vendors.first?["vendor"].textValue : entry["vendor"].textValue
        value.region = entry["region"].textValue
        value.baseURL = entry["baseURL"].textValue
        value.auth = ProviderAuth(rawValue: entry["auth"].textValue)
        value.protocol = .some(ModelProtocol(rawValue: entry["protocol"].textValue))
        _draft = State(initialValue: value)
    }

    private var vendor: JSONValue? { snapshot.vendors.first { $0["vendor"].textValue == draft.vendor } }

    private func save() -> SettingsAction {
        var value = draft
        if vendor == nil {
            value.vendor = nil
            value.region = nil
        } else {
            value.auth = nil
            if value.baseURL == "", entry["baseURL"] == .null { value.baseURL = nil }
        }
        value.apiKey = clear ? "" : key.isEmpty || value.auth == ProviderAuth.none ? nil : key
        return .providerSave(value)
    }

    var body: some View {
        SettingsEditor(title: lang("服务连接", "Provider"), creating: id.isEmpty, action: save) {
            TextField(lang("连接 ID", "Provider ID"), text: $draft.provider).disabled(!id.isEmpty)
            TextField(lang("显示名称", "Display Name"), text: $draft.name.orEmpty)
            Picker(lang("供应商", "Vendor"), selection: $draft.vendor.orEmpty) {
                Text(lang("自定义", "Custom")).tag("")
                ForEach(snapshot.vendors, id: \.self) { item in
                    Text(item["label"].textValue).tag(item["vendor"].textValue)
                }
            }
            .disabled(!id.isEmpty)
            .onChange(of: draft.vendor) {
                draft.region = nil
                draft.protocol = vendor == nil ? .some(.responses) : .some(nil)
                draft.auth = nil
            }
            if let vendor {
                Picker(lang("服务区域", "Region"), selection: $draft.region.orEmpty) {
                    Text(lang("供应商默认", "Vendor default")).tag("")
                    ForEach(vendor["regions"].items, id: \.self) { region in
                        Text(region["baseURL"].textValue).tag(region["id"].textValue)
                    }
                }
            } else {
                Picker(lang("认证方式", "Authentication"), selection: $draft.auth) {
                    if entry["auth"] == .null {
                        Text(lang("协议默认", "Protocol default")).tag(nil as ProviderAuth?)
                    }
                    ForEach(ProviderAuth.allCases, id: \.self) { Text($0.rawValue).tag(Optional($0)) }
                }
            }
            TextField(vendor == nil ? lang("服务基础地址", "Base URL") : lang("服务基础地址（可选）", "Base URL (optional)"),
                      text: $draft.baseURL.orEmpty)
            Picker(lang("接入协议", "Protocol"), selection: Binding(
                get: { draft.protocol ?? nil }, set: { draft.protocol = .some($0) }
            )) {
                Text(lang("按引擎规则解析", "Engine default")).tag(nil as ModelProtocol?)
                ForEach(ModelProtocol.allCases, id: \.self) { Text($0.rawValue).tag(Optional($0)) }
            }
            if let option = vendor?["protocols"].items.first(where: { $0["id"].textValue == (draft.protocol ?? nil)?.rawValue }),
               !option["models"].items.isEmpty {
                Text(lang("已核实支持的型号", "Verified models") + " · " + option["models"].items.map(\.textValue).joined(separator: ", "))
                    .font(.caption)
            }
            if entry["keyConfigured"] == .bool(true) {
                Toggle(lang("清除已保存的密钥", "Clear Saved Key"), isOn: $clear)
            }
            if draft.auth != ProviderAuth.none {
                SecureField(lang("API Key（留空保留）", "API Key (leave blank to keep)"), text: $key).disabled(clear)
            }
        }
    }
}

extension Binding where Value == String? {
    var orEmpty: Binding<String> {
        Binding<String>(get: { wrappedValue ?? "" }, set: { wrappedValue = $0 })
    }
}

private struct MappingEditor: View {
    let snapshot: SettingsSnapshot
    @State private var draft: SettingsActionModelConfigure
    @Environment(\.magicLanguage) private var lang

    init(choice: ModelChoice, snapshot: SettingsSnapshot) {
        self.snapshot = snapshot
        let config = JSONValue.object(snapshot.configuration)
        let entry = config["models"][choice.rawValue]
        let provider = entry == .null ? config["providers"].fields.keys.sorted().first ?? "" : entry["provider"].textValue
        _draft = State(initialValue: .init(choice: choice, provider: provider, model: entry["model"].textValue,
                                          initialize: config["models"].fields.isEmpty ? true : nil))
    }

    var body: some View {
        SettingsEditor(title: draft.choice.rawValue.capitalized, action: { .modelConfigure(draft) }) {
            Picker(lang("服务连接", "Provider"), selection: $draft.provider) {
                ForEach(JSONValue.object(snapshot.configuration)["providers"].fields.keys.sorted(), id: \.self) { Text($0) }
            }
            ModelField(snapshot: snapshot, provider: draft.provider, modelID: $draft.model)
            if let initialize = Binding($draft.initialize) {
                Toggle(lang("用此型号补齐空缺档位", "Fill unconfigured tiers with this model"), isOn: initialize)
            }
        }
    }
}

private struct ModelField: View {
    let snapshot: SettingsSnapshot
    let provider: String
    @Binding var modelID: String
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        let row = snapshot.catalog.first { $0["provider"].textValue == provider } ?? .null
        let known = row["cache"]["snapshot"]["models"].items.map { $0["id"].textValue }
        let overrides = JSONValue.object(snapshot.configuration)["providers"][provider]["modelOverrides"]
        let models = Set(known + row["modelInfo"].fields.keys + overrides.fields.keys)
        HStack {
            TextField(lang("精确型号", "Exact Model ID"), text: $modelID)
            if !models.isEmpty {
                Menu(lang("选择", "Choose")) {
                    ForEach(models.sorted(), id: \.self) { id in Button(id) { modelID = id } }
                }.fixedSize()
            }
        }
        if !modelID.isEmpty {
            let info = row["modelInfo"][modelID]
            if info == .null {
                Text(lang("未找到型号资料，仍可保存。", "No metadata found. You can still save."))
            } else {
                Text(lang("引擎模型目录", "Engine catalog") + " · " + info["id"].textValue)
                if case .number(let context) = info["limits"]["maxContextTokens"] {
                    Text(lang("上下文上限", "Context limit") + " · " + context.formatted())
                }
            }
        }
    }
}

private struct SpecificationEditor: View {
    let provider: String
    let snapshot: SettingsSnapshot
    @Environment(SettingsForm.self) private var form
    @Environment(\.magicLanguage) private var lang
    @State private var model = ""
    @State private var limits = ModelLimits()
    @State private var capabilities = ModelCapabilities()
    @State private var reasoning = ReasoningSupport()
    @State private var budget = ReasoningSupportBudget()
    @State private var traits: ModelTraits?
    @State private var search = ""
    @State private var matches: [JSONValue] = []
    @State private var searchNote: String?
    @State private var clear = false

    private var overrides: JSONValue {
        JSONValue.object(snapshot.configuration)["providers"][provider]["modelOverrides"]
    }

    private func save() -> SettingsAction {
        var support = reasoning
        support.budget = budget == ReasoningSupportBudget() ? nil : budget
        let value = ProviderModelOverride(
            reasoningSupport: support == ReasoningSupport() ? nil : support,
            limits: limits == ModelLimits() ? nil : limits,
            traits: traits,
            capabilities: capabilities == ModelCapabilities() ? nil : capabilities)
        return .modelOverride(.init(provider: provider, model: model, override: clear ? nil : value))
    }

    private func populate(_ value: JSONValue, fromCatalog: Bool = false) {
        limits = value["limits"].decoded(ModelLimits.self) ?? .init()
        capabilities = value["capabilities"].decoded(ModelCapabilities.self) ?? .init()
        reasoning = value[fromCatalog ? "reasoning" : "reasoningSupport"].decoded(ReasoningSupport.self) ?? .init()
        budget = reasoning.budget ?? .init()
        if !fromCatalog { traits = value["traits"].decoded(ModelTraits.self) }
        clear = false
    }

    var body: some View {
        SettingsEditor(title: lang("模型规格", "Model Specifications") + " · " + provider, action: save) {
            ModelField(snapshot: snapshot, provider: provider, modelID: $model)
                .onChange(of: model) { populate(overrides[model]) }
            if overrides[model] != .null {
                Toggle(lang("移除此型号的全部覆盖", "Remove All Overrides for This Model"), isOn: $clear)
            }
            if !clear {
                catalog
                number(lang("上下文上限", "Context limit"), $limits.maxContextTokens)
                number(lang("输入上限", "Input limit"), $limits.maxInputTokens)
                number(lang("输出上限", "Output limit"), $limits.maxOutputTokens)
                support(lang("对话", "Chat"), $capabilities.chat)
                support(lang("图片", "Images"), $capabilities.image)
                support(lang("工具", "Tools"), $capabilities.tools)
                reasoningControls
            }
        }
    }

    private var catalog: some View {
        VStack(alignment: .leading) {
            HStack {
                TextField(lang("检索本地 Models.dev 目录", "Search local Models.dev catalog"), text: $search)
                    .onChange(of: search) { matches = []; searchNote = nil }
                Button(lang("检索", "Search")) {
                    let query = search
                    matches = []
                    searchNote = nil
                    Task {
                        do {
                            let result = try await form.store.rpc(.companionSettingsSearch(.init(
                                request: UUID().uuidString, nodeId: form.nodeID, query: query)))
                            guard search == query else { return }
                            matches = result.matches ?? []
                            searchNote = result.error ?? result.note
                        } catch { if search == query { searchNote = error.localizedDescription } }
                    }
                }.disabled(search.isEmpty)
            }
            if let searchNote { Text(searchNote) }
            ForEach(matches, id: \.self) { match in
                Button(lang("填入", "Use") + " · " + match["provider"].textValue + " / " + match["model"].textValue) {
                    populate(match, fromCatalog: true)
                    matches.removeAll()
                    searchNote = nil
                }
            }
        }
    }

    @ViewBuilder private var reasoningControls: some View {
        Picker(lang("默认思考", "Default reasoning"), selection: $reasoning.default) {
            Text(lang("继承", "Inherit")).tag(nil as ReasoningSupportDefault?)
            Text(lang("启用", "On")).tag(ReasoningSupportDefault.on)
            Text(lang("关闭", "Off")).tag(ReasoningSupportDefault.off)
        }
        support(lang("允许关闭思考", "Can disable reasoning"), $reasoning.disable)
        TextField(lang("思考档位，逗号分隔", "Reasoning levels, comma separated"), text: Binding(
            get: { reasoning.levels?.joined(separator: ",") ?? "" },
            set: { reasoning.levels = $0.isEmpty ? nil : $0.components(separatedBy: ",") }
        ))
        TextField(lang("默认思考档位", "Default reasoning level"), text: Binding(
            get: { reasoning.defaultLevel ?? "" }, set: { reasoning.defaultLevel = $0.isEmpty ? nil : $0 }
        ))
        number(lang("最低思考预算", "Minimum reasoning budget"), $budget.minTokens)
        number(lang("最高思考预算", "Maximum reasoning budget"), $budget.maxTokens)
        Picker(lang("行内思考识别", "Inline thinking"), selection: Binding(
            get: { traits == nil ? 0 : traits?.inlineThinking == nil ? 1 : 2 },
            set: { traits = $0 == 0 ? nil : .init(inlineThinking: $0 == 1 ? nil : .init(tag: "think")) }
        )) {
            Text(lang("继承", "Inherit")).tag(0)
            Text(lang("关闭", "Disabled")).tag(1)
            Text(lang("按标签", "By tag")).tag(2)
        }
        if let tag = traits?.inlineThinking?.tag {
            TextField(lang("标签", "Tag"), text: Binding(get: { tag }, set: { traits?.inlineThinking?.tag = $0 }))
        }
    }

    private func number(_ name: String, _ value: Binding<Double?>) -> some View {
        LabeledContent(name) {
            TextField(lang("继承", "Inherit"), value: value, format: .number.grouping(.never)).frame(width: 140)
        }
    }

    private func support(_ name: String, _ value: Binding<Bool?>) -> some View {
        Picker(name, selection: value) {
            Text(lang("继承", "Inherit")).tag(nil as Bool?)
            Text(lang("支持", "Supported")).tag(true)
            Text(lang("不支持", "Unsupported")).tag(false)
        }
    }
}
