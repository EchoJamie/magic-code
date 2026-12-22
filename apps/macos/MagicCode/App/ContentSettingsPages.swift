import SwiftUI

/// **网页查询与搜索**（U94）——两项内置工具共用的 DeepSeek 连接。
/// 只选连接；API Key 仍在「模型与连接」里维护。Cantrip 映射只影响 Fetch。
struct WebSettingsPage: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    var body: some View {
        SettingsCard(title: "网页查询与搜索") {
            Text("Search 直接返回逐条服务摘要，由主 Agent 综合；Fetch 由这条连接代读页面，再交 Cantrip 按问题提炼。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)

            let providers = snapshot.configuration["providers"]
            let current = snapshot.configuration["web"]["provider"].text
            let eligible = providers.object.keys.sorted().filter {
                providers[$0]["vendor"].text == "deepseek" && providers[$0].object["baseURL"] == nil
            }

            HStack(alignment: .top, spacing: 12) {
                MagicIcon(name: "globe")
                VStack(alignment: .leading, spacing: 6) {
                    Text(current.isEmpty ? "尚未配置" : displayName(current)).font(.headline)
                    Text(current.isEmpty ? "两项网页工具都不会送入模型工具表。" : "两项网页工具共用这条连接；它仍作为普通连接在「模型与连接」里维护。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Picker("网页服务连接", selection: Binding(get: { current }, set: { value in
                    let provider: SettingsValue = value.isEmpty ? .null : .string(value)
                    model.applySettings(.object(["type": .string("web.configure"), "provider": provider]), stamp: snapshot.stamp, key: "web")
                })) {
                    Text("未配置").tag("")
                    ForEach(eligible, id: \.self) { id in Text(displayName(id)).tag(id) }
                }.labelsHidden().frame(maxWidth: 220)
            }
            if eligible.isEmpty {
                Text("还没有合格的 DeepSeek 官方连接。请先在「模型与连接」里接入一条（首版只接固定官方地址）。")
                    .font(.caption).foregroundStyle(MagicStyle.warning).fixedSize(horizontal: false, vertical: true)
            }

            Divider()
            let cantrip = snapshot.configuration["models"]["cantrip"]
            Text(cantrip["model"].text.isEmpty
                ? "网页提炼：Cantrip 未配置——Fetch 会停下并指路；Search 不受影响。"
                : "网页提炼：Cantrip · \(cantrip["model"].text)")
                .font(.caption).foregroundStyle(.secondary)
        }.id("web")
    }
    private func displayName(_ id: String) -> String {
        let name = snapshot.configuration["providers"][id]["name"].text
        return name.isEmpty ? id : name
    }
}

struct McpSettingsPage: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    @ObservedObject var drafts: SettingsDrafts
    var pushRoute: (SettingsRoute) -> Void = { _ in }
    @State private var remove: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            WebSettingsPage(model: model, snapshot: snapshot)
            SettingsCard(title: "MCP 工具服务器与运行状态") {
                HStack {
                    Text("配置与实时运行连接合并展示；保存后自动增量热加载，新增/变更服务在下一轮模型请求生效。").font(.callout).foregroundStyle(.secondary)
                    Spacer()
                    Button("刷新运行态") { model.readRuntimeSettings() }.disabled(!model.isCurrent)
                    Button("添加服务器", systemImage: "plus") { pushRoute(.mcpServer("")) }
                }
                if let error = model.runtimeSettingsError { Text(error).font(.caption).foregroundStyle(.secondary) }

                let servers = snapshot.configuration["mcp"]["servers"]
                let configuredNames = Set(servers.object.keys)
                let runtimeByName = Dictionary(grouping: model.runtimeMcp.flatMap { work -> [(server: String, session: String, gen: SettingsValue, state: SettingsValue, tools: [SettingsValue])] in
                    work["servers"].array.map { ($0["server"].text, work["session"].text, work["gen"], $0["state"], $0["tools"].array) }
                }, by: \.server)
                let allNames = configuredNames.union(runtimeByName.keys).sorted()

                if allNames.isEmpty {
                    Text("尚未配置 MCP 服务器。").foregroundStyle(.secondary)
                }

                ForEach(allNames, id: \.self) { name in
                    Divider()
                    let configured = servers[name] != .null
                    let runtimes = runtimeByName[name] ?? []
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .top) {
                            MagicIcon(name: "shippingbox", size: 30)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(name).font(.headline)
                                    MagicBadge(text: configured ? "已配置" : "仅运行态")
                                    if let first = runtimes.first {
                                        MagicBadge(text: "\(first.state["status"].text) · \(first.tools.count) 工具",
                                                   color: first.state["status"].text == "connected" ? MagicStyle.success : MagicStyle.warning)
                                    }
                                }
                                if configured {
                                    Text(servers[name]["url"] == .null ? "stdio · \(servers[name]["command"].text)" : "HTTP · \(servers[name]["url"].text)")
                                        .font(.caption).foregroundStyle(.secondary).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer()
                            if configured {
                                Button("编辑") { pushRoute(.mcpServer(name)) }
                                Button("移除", role: .destructive) { remove = name }
                            }
                        }

                        ForEach(Array(runtimes.enumerated()), id: \.offset) { _, rt in
                            HStack(spacing: 8) {
                                Text("工作 \(rt.session.prefix(8)) · \(rt.state["status"].text) · \(rt.tools.count) 个工具")
                                    .font(.caption).foregroundStyle(.secondary)
                                if !rt.state["reason"].text.isEmpty {
                                    Text(rt.state["reason"].text).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                }
                                Spacer()
                                Button("重连") {
                                    model.reconnectMcp(session: rt.session, gen: Int(rt.gen.number ?? -1), name: name)
                                }
                                .controlSize(.small)
                                .disabled(!model.isCurrent || rt.gen == .null)
                            }
                            .padding(.leading, 38)
                        }
                    }
                }
            }.id("servers")
        }
        .confirmationDialog("移除工具服务“\(remove ?? "")”？", isPresented: Binding(get: { remove != nil }, set: { if !$0 { remove = nil } }), titleVisibility: .visible) {
            Button("移除工具服务", role: .destructive) {
                if let name = remove {
                    model.applySettings(.object(["type": .string("mcp.remove"), "name": .string(name)]), stamp: snapshot.stamp, key: "remove-mcp")
                }
                remove = nil
            }
            Button("取消", role: .cancel) { remove = nil }
        } message: {
            Text("将移除此服务器配置并断开已有连接（释放自有本地子进程），未改动服务器保持连接。")
        }
    }
}

struct McpEditor: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    let drafts: SettingsDrafts
    @ObservedObject var draft: SettingsDraft
    let name: String
    var close: () -> Void
    @State private var fieldError: String?
    var body: some View {
        SettingsDetailPage(title: name.isEmpty ? "添加工具服务" : "编辑工具服务", subtitle: name.isEmpty ? "配置可热加载接入的 MCP 工具服务" : "当前服务器：\(name)", icon: "shippingbox") {
            SettingsCard(title: "身份") {
                SettingText(title: "服务器名称", value: draft.field("name")).disabled(!name.isEmpty)
                Text("名称使用字母、数字、点、下划线或短横线，不能含双下划线。").font(.caption).foregroundStyle(.secondary)
            }
            SettingsCard(title: "接入方式与参数") {
                Picker("接入方式", selection: draft.field("transport")) { Text("stdio · 本地命令").tag("stdio"); Text("HTTP").tag("http") }
                if draft.value["transport"].text == "http" { SettingText(title: "HTTP URL", value: draft.field("url"), multiline: true) }
                else { SettingText(title: "命令", value: draft.field("command"), multiline: true); StringListEditor(title: "独立参数（每项为一个参数）", values: draft.strings("args"), ordered: true) }
                if transportChanged {
                    Text("更换接入方式会移除原方式的凭据；需要使用的值请重新输入。").font(.caption).foregroundStyle(MagicStyle.warning)
                }
            }
            SettingsCard(title: draft.value["transport"].text == "http" ? "凭据与请求头" : "凭据与环境变量") {
                ForEach(draft.value["secretRows"].array.indices, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 8) {
                        SettingText(title: "名称", value: row(index, "name")).disabled(snapshot.configuration["mcp"]["servers"][name]["secretNames"].array.contains(draft.value["secretRows"].array[index]["name"]))
                        Picker("值的处理", selection: row(index, "mode")) {
                            if existingSecret(index) { Text("保留已配置值").tag("keep") }
                            Text("替换").tag("replace"); Text("清除").tag("clear")
                        }
                        if draft.value["secretRows"].array[index]["mode"].text == "replace" { SecureField("输入新值", text: row(index, "value")).textFieldStyle(.roundedBorder) }
                        Button("移除此项", role: .destructive) { var rows = draft.value["secretRows"].array; if existingSecret(index) { rows[index] = .object(["name": rows[index]["name"], "mode": .string("clear")]) } else { rows.remove(at: index) }; draft.put("secretRows", .array(rows)) }
                    }.padding(10).background(Color.secondary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
                }
                Button("添加环境变量或请求头", systemImage: "plus") { var rows = draft.value["secretRows"].array; rows.append(.object(["name": .string(""), "mode": .string("replace"), "value": .string("")])); draft.put("secretRows", .array(rows)) }
                Text("已配置值只显示名称。保留、替换和清除分别处理；查看或取消不会执行命令。").font(.caption).foregroundStyle(.secondary)
            }
        } footer: {
            VStack(alignment: .leading, spacing: 8) {
                if let fieldError { Text(fieldError).foregroundStyle(MagicStyle.danger).fixedSize(horizontal: false, vertical: true) }
                DraftFooter(model: model, draft: draft, key: "mcp-\(name)", boundary: "保存后自动增量热加载（不打断单次进行中的流式请求），变更在下一轮模型请求生效。", cancel: { drafts.discard("mcp-\(name)"); close() }, action: action)
            }
        }
        .onChange(of: model.settingsSavedKey) { _, key in if key == "mcp-\(name)" { close() } }
    }
    private var transportChanged: Bool {
        !name.isEmpty && draft.value["transport"].text != (snapshot.configuration["mcp"]["servers"][name]["url"] == .null ? "stdio" : "http")
    }
    private func existingSecret(_ index: Int) -> Bool {
        snapshot.configuration["mcp"]["servers"][name]["secretNames"].array.contains(draft.value["secretRows"].array[index]["name"])
    }
    private func row(_ index: Int, _ key: String) -> Binding<String> {
        Binding(get: { let rows = draft.value["secretRows"].array; return rows.indices.contains(index) ? rows[index][key].text : "" }, set: { value in var rows = draft.value["secretRows"].array; guard rows.indices.contains(index) else { return }; var row = rows[index].object; row[key] = .string(value); rows[index] = .object(row); draft.put("secretRows", .array(rows)) })
    }
    private func action() -> SettingsValue? {
        if transportChanged && draft.value["secretRows"].array.contains(where: { $0["mode"].text == "keep" }) {
            fieldError = "更换接入方式后，请将原凭据选择为替换或清除。"; return nil
        }
        let names = draft.value["secretRows"].array.map { $0["name"].text }
        guard names.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }), Set(names).count == names.count else { fieldError = "环境变量或请求头名称不能为空，也不能重复。"; return nil }
        fieldError = nil
        var secrets: [String: SettingsValue] = [:]
        for row in draft.value["secretRows"].array { let name = row["name"].text; if row["mode"].text == "clear" { secrets[name] = .null }; if row["mode"].text == "replace" { secrets[name] = row["value"] } }
        let server: SettingsValue = draft.value["transport"].text == "http" ? .object(["url": draft.value["url"]]) : .object(["command": draft.value["command"], "args": draft.value["args"]])
        return .object(["type": .string("mcp.save"), "name": draft.value["name"], "server": server, "secrets": .object(secrets)])
    }
}

private enum MaterialSource: String, CaseIterable, Identifiable {
    case rules = "rules.sources", links = "rules.linkSources", skills = "skills.sources"
    var id: String { rawValue }
    var title: String { switch self { case .rules: "主动加载的补充规约"; case .links: "规约链接的允许来源"; case .skills: "补充技能目录" } }
    var icon: String { self == .skills ? "sparkles" : self == .links ? "link" : "book.closed" }
    var detail: String { switch self {
    case .rules: "指定文件或目录，正文在既有加载时点进入上下文。"
    case .links: "只允许根内规约链接跟随至这些来源，不主动加载正文。"
    case .skills: "补充技能发现目录；同名时保留既有来源优先级。"
    } }
    func paths(_ snapshot: SettingsSnapshot) -> [String] {
        let keys = rawValue.split(separator: ".").map(String.init)
        let value = snapshot.configuration[keys[0]][keys[1]]
        return value == .null ? [] : value.array.map(\.text)
    }
}

struct MaterialsAndRolesSettingsPage: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    @ObservedObject var drafts: SettingsDrafts
    var pushRoute: (SettingsRoute) -> Void = { _ in }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            MaterialSettingsPage(model: model, snapshot: snapshot, drafts: drafts)
            RoleSettingsPage(model: model, snapshot: snapshot, drafts: drafts, pushRoute: pushRoute)
        }
    }
}

struct MaterialSettingsPage: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    @ObservedObject var drafts: SettingsDrafts

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            ForEach(MaterialSource.allCases) { source in
                let paths = source.paths(snapshot)
                SettingsCard(title: source.title) {
                    HStack(alignment: .top, spacing: 12) {
                        MagicIcon(name: source.icon, size: 32)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(source.detail).font(.callout).foregroundStyle(.secondary)
                            MagicBadge(text: "\(paths.count) 个配置来源")
                        }
                        Spacer()
                        Button("添加目录…", systemImage: "plus") {
                            settingsDirectory { url in
                                guard !paths.contains(url.path) else { return }
                                save(source: source, paths: paths + [url.path])
                            }
                        }
                        .disabled(model.settingsBusy)
                    }

                    if paths.isEmpty {
                        Text("尚未配置补充来源").font(.caption).foregroundStyle(.secondary)
                    } else {
                        ForEach(Array(paths.enumerated()), id: \.offset) { index, path in
                            let entry = snapshot.sources.first { $0["source"].text == source.rawValue && $0["path"].text == path }
                            Divider()
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(alignment: .center, spacing: 8) {
                                    Text(path).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                                    Spacer()
                                    if let entry {
                                        MagicBadge(text: entry["problem"].text.isEmpty ? "路径已检查" : "需要处理",
                                                   color: entry["problem"].text.isEmpty ? MagicStyle.accent : MagicStyle.warning)
                                    }
                                    Button {
                                        var next = paths
                                        next.swapAt(index, index - 1)
                                        save(source: source, paths: next)
                                    } label: { Image(systemName: "arrow.up") }
                                        .disabled(index == 0 || model.settingsBusy)
                                    Button {
                                        var next = paths
                                        next.swapAt(index, index + 1)
                                        save(source: source, paths: next)
                                    } label: { Image(systemName: "arrow.down") }
                                        .disabled(index + 1 == paths.count || model.settingsBusy)
                                    Button {
                                        var next = paths
                                        next.remove(at: index)
                                        save(source: source, paths: next)
                                    } label: { Image(systemName: "minus.circle") }
                                        .disabled(model.settingsBusy)
                                }
                                if let entry, !entry["problem"].text.isEmpty {
                                    Text(entry["problem"].text).foregroundStyle(MagicStyle.danger).font(.caption)
                                }
                                if let resolved = entry?["resolved"].text, !resolved.isEmpty {
                                    HStack {
                                        Text(resolved).font(.caption2).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                                        Spacer()
                                        Button("Finder 定位") { revealSettingPath(resolved) }.controlSize(.mini)
                                    }
                                }
                            }
                        }
                    }
                }.id(source.rawValue)
            }
            Text("这里管理补充来源；来源路径不授予执行权限。保存后自动热加载，下一轮请求或 /skills 生效，不重写已发送的上下文。").font(.caption).foregroundStyle(.secondary)
        }
    }

    private func save(source: MaterialSource, paths: [String]) {
        model.applySettings(
            .object(["type": .string("sources.set"), "source": .string(source.rawValue), "paths": .strings(paths)]),
            stamp: snapshot.stamp,
            key: source.rawValue
        )
    }
}

struct RoleSettingsPage: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    @ObservedObject var drafts: SettingsDrafts
    var pushRoute: (SettingsRoute) -> Void = { _ in }
    @State private var remove: String?
    var body: some View {
        SettingsCard(title: "角色模板（agentRoles）") {
            let roles = snapshot.configuration["agentRoles"]
            if roles.object.isEmpty { Text("尚未配置角色。可以先明确职责，再按需设置材料与模型。").foregroundStyle(.secondary) }
            ForEach(roles.object.keys.sorted(), id: \.self) { id in
                HStack(alignment: .top) {
                    MagicIcon(name: "person.crop.rectangle", size: 32)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(roles[id]["name"].text).font(.headline)
                        Text(id).font(.caption).foregroundStyle(.secondary)
                        Text(roles[id]["instructions"].text).font(.callout).foregroundStyle(.secondary).lineLimit(3)
                        Text("\(roleChoiceLabel(roles[id]["model"], snapshot: snapshot)) · \(roles[id]["tools"] == .null ? "继承工具范围" : "指定 \(roles[id]["tools"].array.count) 个工具")").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("编辑") { pushRoute(.role(id)) }
                    Button("删除", role: .destructive) { remove = id }
                }
                Divider()
            }
            Button("添加角色", systemImage: "plus") { pushRoute(.role("")) }
        }.id("roles")
        .confirmationDialog("删除角色“\(remove ?? "")”？", isPresented: Binding(get: { remove != nil }, set: { if !$0 { remove = nil } }), titleVisibility: .visible) {
            Button("删除角色", role: .destructive) {
                if let id = remove {
                    model.applySettings(.object(["type": .string("role.remove"), "id": .string(id)]), stamp: snapshot.stamp, key: "remove-role")
                }
                remove = nil
            }
            Button("取消", role: .cancel) { remove = nil }
        } message: {
            Text("删除此角色的创建默认。已有成员保留原职责、模型与工具范围。")
        }
    }
}

struct RoleEditor: View {
    @ObservedObject var model: AppModel
    let snapshot: SettingsSnapshot
    let drafts: SettingsDrafts
    @ObservedObject var draft: SettingsDraft
    let id: String
    var close: () -> Void
    var body: some View {
        SettingsDetailPage(title: id.isEmpty ? "添加协作角色" : "编辑协作角色", subtitle: id.isEmpty ? "为后续创建的成员定义职责与默认选项" : "当前角色：\(id)", icon: "person.crop.rectangle") {
            SettingsCard(title: "身份与职责") {
                SettingText(title: "角色 ID", value: draft.field("id")).disabled(!id.isEmpty)
                SettingText(title: "名称", value: draft.field("name"))
                SettingText(title: "职责与指导", value: draft.field("instructions"), multiline: true)
            }
            SettingsCard(title: "指导材料") {
                StringListEditor(title: "指导文件（引用原文件）", values: draft.strings("guidanceFiles"))
                StringListEditor(title: "技能引用", values: draft.strings("skills"))
            }
            SettingsCard(title: "工具范围") {
                Toggle("收窄可用工具", isOn: Binding(get: { draft.value["tools"] != .null }, set: { draft.put("tools", $0 ? .array([]) : .null) }))
                if draft.value["tools"] != .null { StringListEditor(title: "工具名（空列表不使用普通工具）", values: draft.strings("tools")) }
                Text("未收窄时沿既有工具范围；角色不能授予权限。").font(.caption).foregroundStyle(.secondary)
            }
            SettingsCard(title: "模型与思考") {
                Picker("后续创建的默认模型", selection: nestedField("choice")) {
                    Text("继承创建入口").tag("")
                    ForEach(["cantrip", "spell", "arcane"], id: \.self) { Text($0.capitalized).tag($0) }
                }
                Picker("独立思考", selection: reasoningField("mode")) {
                    Text("继承创建入口").tag(""); Text("模型默认").tag("default"); Text("关闭").tag("off"); Text("指定档位").tag("level"); Text("指定 token 预算").tag("budget")
                }
                if draft.value["model"]["reasoning"]["mode"].text == "level" { SettingText(title: "思考档（须由该型号支持）", value: reasoningField("level")) }
                if draft.value["model"]["reasoning"]["mode"].text == "budget" { SettingText(title: "思考 token 预算", value: reasoningField("budgetTokens")) }
                ForEach(Array(roleModelNotes(draft.value, snapshot: snapshot).enumerated()), id: \.offset) { _, note in
                    Text(note).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                Button("清除显式模型与思考默认") { draft.put("model", .null) }
            }
        } footer: {
            DraftFooter(model: model, draft: draft, key: "role-\(id)", boundary: "新建成员使用这些默认值；已有成员保持原设置，工具仍需满足权限要求。", cancel: { drafts.discard("role-\(id)"); close() }, action: {
                var role = draft.value.object; role.removeValue(forKey: "id")
                return .object(["type": .string("role.save"), "id": draft.value["id"], "role": .object(role)])
            })
        }
        .onChange(of: model.settingsSavedKey) { _, key in if key == "role-\(id)" { close() } }
    }
    private func nestedField(_ key: String) -> Binding<String> {
        Binding(get: { draft.value["model"][key].text }, set: { var model = draft.value["model"].object; if $0.isEmpty { model.removeValue(forKey: key) } else { model[key] = .string($0) }; draft.put("model", model.isEmpty ? .null : .object(model)) })
    }
    private func reasoningField(_ key: String) -> Binding<String> {
        Binding(get: { let value = draft.value["model"]["reasoning"][key]; return value.number.map { String(format: "%.0f", $0) } ?? value.text }, set: { value in
            var model = draft.value["model"].object; var reasoning = model["reasoning"]?.object ?? [:]
            if key == "mode" { reasoning = value.isEmpty ? [:] : ["mode": .string(value)] }
            else { reasoning[key] = key == "budgetTokens" ? Double(value).map(SettingsValue.number) ?? .string(value) : .string(value) }
            if reasoning.isEmpty { model.removeValue(forKey: "reasoning") } else { model["reasoning"] = .object(reasoning) }
            draft.put("model", model.isEmpty ? .null : .object(model))
        })
    }
}

/// 列表里的模型列：档位写了但当前未配置时如实标出——保存不拦，只提示下一步。
func roleChoiceLabel(_ model: SettingsValue, snapshot: SettingsSnapshot) -> String {
    let choice = model["choice"].text
    guard !choice.isEmpty else { return "继承创建入口模型" }
    return choice.capitalized + (snapshot.configuration["models"][choice].isObject ? "" : "（尚未配置）")
}

/// 角色默认模型的状态说明（只用于展示）。
func roleModelNotes(_ model: SettingsValue, snapshot: SettingsSnapshot) -> [String] {
    let choice = model["choice"].text
    guard !choice.isEmpty else { return ["未设置独立默认；创建成员时采用创建入口当前的模型与思考。"] }
    let label = choice.capitalized
    let mapping = snapshot.configuration["models"][choice]
    guard mapping.isObject else {
        return ["\(label) 尚未配置；仍可保存。创建成员前请到「模型」设置配置该档位，或改选其他档位。"]
    }
    let provider = mapping["provider"].text, modelID = mapping["model"].text
    let config = snapshot.configuration["providers"][provider]
    var notes: [String] = []
    if !config.isObject {
        notes.append("\(label) 引用的连接「\(provider)」已不存在；仍可保存。请改选档位或修复该连接。")
    } else {
        let vendor = config["vendor"].text, address = config["baseURL"].text
        if vendor.isEmpty {
            if address.isEmpty { notes.append("连接「\(provider)」还没有服务地址；仍可保存。创建成员前请补全地址或改选模型。") }
        } else if let vendorEntry = snapshot.vendors.first(where: { $0["vendor"].text == vendor }) {
            let region = config["region"].text
            if address.isEmpty, !region.isEmpty, !vendorEntry["regions"].array.contains(where: { $0["id"].text == region }) {
                notes.append("连接「\(provider)」的官方区域「\(region)」无法识别；仍可保存。请在该连接中重新选择区域。")
            }
        } else {
            notes.append("连接「\(provider)」的供应商适配「\(vendor)」无法识别；仍可保存。请在该连接中重新选择供应商或改为自定义地址。")
        }
    }
    let row = snapshot.catalog.first { $0["provider"].text == provider } ?? .null
    let known = row["modelInfo"][modelID]
    let override = config["modelOverrides"][modelID]["capabilities"]["chat"]
    let chat = override.isBool ? override : known["capabilities"]["chat"]
    if chat == .bool(false) {
        notes.append("型号「\(modelID)」的资料标记为不支持对话；仍可保存。创建成员后的请求会失败，请改角色默认或更换模型。")
    }
    let reasoning = model["reasoning"], mode = reasoning["mode"].text
    if ["off", "level", "budget"].contains(mode) {
        let support = row["effectiveReasoning"][modelID]
        if !support.isObject {
            notes.append("型号「\(modelID)」的思考能力未知；仍可保存。创建成员时只能使用模型默认思考，请把角色思考改为模型默认或更换模型。")
        } else if mode == "off", support["disable"] != .bool(true) {
            notes.append("型号「\(modelID)」未声明支持关闭思考；仍可保存。请把角色思考改为模型默认或更换模型。")
        } else if mode == "level", !support["levels"].array.contains(reasoning["level"]) {
            notes.append("型号「\(modelID)」没有思考档位「\(reasoning["level"].text)」；仍可保存。可用档位：\(support["levels"].array.map(\.text).joined(separator: " / "))。")
        } else if mode == "budget" {
            let budget = support["budget"], tokens = reasoning["budgetTokens"].number ?? 0
            let unsupported = !budget.isObject || tokens <= 0
                || (budget["minTokens"].number.map { tokens < $0 } ?? false)
                || (budget["maxTokens"].number.map { tokens > $0 } ?? false)
            if unsupported { notes.append("型号「\(modelID)」不支持该思考预算；仍可保存。请把角色思考改为模型默认或更换模型。") }
        }
    }
    return notes.isEmpty ? ["\(label) · \(modelID)：保存只记录默认；创建成员时按当时的连接与能力再解析。"] : notes
}

/// **节点与集群**（U142）：全部集群配对与连接动作均经本地 Socket 交由 Engine 执行，App 不自行建网或算密。
struct ClusterSettingsPage: View {
    @ObservedObject var model: AppModel
    @State private var listenEnabled = false
    @State private var listenHost = "0.0.0.0"
    @State private var listenPortText = "47471"
    @State private var listenInitialized = false
    @State private var lastSyncedListen: ClusterListenConfig?
    @State private var localValidationError: String?

    @State private var suggestedEndpoint = ""
    @State private var importEndpoint = ""
    @State private var importInvite = ""
    @State private var importLabel = ""

    @State private var editingPeer: ClusterPeerStatus?
    @State private var editEndpoint = ""
    @State private var editLabel = ""
    @State private var removingPeer: ClusterPeerStatus?
    @State private var confirmResetPairing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            if let error = localValidationError ?? model.clusterError {
                Label(error, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(MagicStyle.danger)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let note = model.clusterNote {
                Label(note, systemImage: "checkmark.circle")
                    .foregroundStyle(MagicStyle.success)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !model.isCurrent {
                HStack(spacing: 8) {
                    Image(systemName: "bolt.slash")
                        .foregroundStyle(MagicStyle.warning)
                    Text("本机 Engine 未运行（离线配置模式）：可直接读取、导出或编辑本机集群配置，启动 Engine 后生效。")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("重新读取") {
                        model.readOfflineCluster()
                    }
                    .controlSize(.small)
                    .disabled(model.clusterBusy)
                }
                .padding(10)
                .background(MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 10))
            }

            if let cluster = model.cluster {
                localNodeCard(cluster)
                invitePairingCard(cluster)
                peersCard(cluster)
            } else {
                SettingsCard(title: model.isCurrent ? "正在读取集群状态" : "本机 Engine 未运行") {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(model.isCurrent
                            ? "正在读取集群状态，请稍候或刷新。"
                            : "未能读取本机集群配置，可点击重新读取或启动 Engine 后重试。")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        if !model.isCurrent {
                            Button("重新读取") {
                                model.readOfflineCluster()
                            }
                            .disabled(model.clusterBusy)
                        }
                    }
                }
            }
        }
        .id("cluster")
        .onAppear {
            syncListenDraft(model.cluster, force: true)
            if !model.isCurrent && model.cluster == nil {
                model.readOfflineCluster()
            }
        }
        .onChange(of: model.cluster) { _, next in syncListenDraft(next, force: false) }
        .onChange(of: model.isCurrent) { _, current in
            if !current && model.cluster == nil {
                model.readOfflineCluster()
            }
        }
        .onChange(of: model.clusterImportSuccessCount) { _, _ in
            importInvite = ""
            importEndpoint = ""
            importLabel = ""
        }
        .sheet(item: $editingPeer) { peer in
            editPeerSheet(peer)
        }
        .confirmationDialog(
            "移除对端节点“\(removingPeer.map { $0.label ?? $0.name } ?? "")”？",
            isPresented: Binding(get: { removingPeer != nil }, set: { if !$0 { removingPeer = nil } }),
            titleVisibility: .visible
        ) {
            Button("移除节点", role: .destructive) {
                if let peer = removingPeer {
                    model.performClusterAction(.peerRemove(nodeId: peer.nodeId))
                }
                removingPeer = nil
            }
            Button("取消", role: .cancel) { removingPeer = nil }
        } message: {
            Text("将断开该节点的现有连接并从本地集群配置中移除。")
        }
        .confirmationDialog(
            "重置全部集群配对凭据？",
            isPresented: $confirmResetPairing,
            titleVisibility: .visible
        ) {
            Button("重置配对凭据", role: .destructive) {
                model.performClusterAction(.pairingReset)
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("会轮换本机接入密钥、断开所有连接，并把所有已知出站节点设为未配对且暂停。")
        }
    }

    private func localNodeCard(_ cluster: ClusterProjection) -> some View {
        SettingsCard(title: "本机节点与固定端口监听") {
            HStack(alignment: .top, spacing: 12) {
                MagicIcon(name: "network")
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Text(listenStateLabel(cluster))
                            .font(.headline)
                        MagicBadge(
                            text: cluster.listening ? "\(cluster.listen.host):\(cluster.listen.port)" : "固定端口 \(cluster.listen.port)",
                            color: cluster.listening ? MagicStyle.success : (cluster.listenError != nil ? MagicStyle.danger : .secondary)
                        )
                    }
                    if let nodeId = cluster.nodeId {
                        HStack(spacing: 8) {
                            Text("节点 ID：\(nodeId)")
                                .font(.system(.caption, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Button("复制") {
                                model.copyText(nodeId)
                                localValidationError = nil
                            }
                            .controlSize(.small)
                        }
                    } else {
                        Text("本机节点身份尚未初始化（启用监听或导出邀请后自动生成）。")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    if let listenError = cluster.listenError {
                        Text("监听失败：\(listenError)")
                            .font(.caption)
                            .foregroundStyle(MagicStyle.danger)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer()
            }

            Divider()

            Toggle("启用单固定端口监听（不回退到随机端口）", isOn: $listenEnabled)
            HStack(spacing: 12) {
                SettingText(title: "监听主机", value: $listenHost)
                SettingText(title: "固定端口", value: $listenPortText)
                    .frame(maxWidth: 160)
            }
            HStack {
                Spacer()
                Button("应用监听设置") {
                    applyListenSettings()
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.clusterBusy)
            }
        }
    }

    private func invitePairingCard(_ cluster: ClusterProjection) -> some View {
        SettingsCard(title: "邀请与配对") {
            VStack(alignment: .leading, spacing: 10) {
                Text("导出本机一次性邀请码（仅含公钥、证书与配对密钥，绝不含私钥）：")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    TextField("可选建议地址，如 192.168.1.10:\(cluster.listen.port)", text: $suggestedEndpoint)
                        .textFieldStyle(.roundedBorder)
                    Button("导出并复制邀请码") {
                        localValidationError = nil
                        let trimmed = suggestedEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
                        model.performClusterAction(.inviteExport(suggestedEndpoint: trimmed.isEmpty ? nil : trimmed))
                    }
                    .disabled(model.clusterBusy)
                }
                if let invite = model.clusterExportedInvite {
                    HStack(spacing: 8) {
                        Text(String(invite.prefix(56)) + (invite.count > 56 ? "…" : ""))
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("再次复制") { model.copyText(invite) }
                            .controlSize(.small)
                    }
                    .padding(8)
                    .background(MagicStyle.subtle, in: RoundedRectangle(cornerRadius: 8))
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 10) {
                Text("添加对端节点（导入邀请码）")
                    .font(.subheadline.weight(.medium))
                HStack(spacing: 12) {
                    SettingText(title: "对端地址 (host:port)", value: $importEndpoint)
                    SettingText(title: "备注（可选）", value: $importLabel)
                }
                VStack(alignment: .leading, spacing: 5) {
                    Text("对端邀请码").font(.callout.weight(.medium))
                    SecureField("粘贴对端节点导出的邀请码", text: $importInvite)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.large)
                }
                HStack {
                    Button("重置配对凭据…", role: .destructive) {
                        confirmResetPairing = true
                    }
                    .disabled(model.clusterBusy)
                    Spacer()
                    Button("添加并连接") {
                        localValidationError = nil
                        let invite = importInvite.trimmingCharacters(in: .whitespacesAndNewlines)
                        let endpoint = importEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
                        let label = importLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !invite.isEmpty else {
                            localValidationError = "请先粘贴对端邀请码"
                            return
                        }
                        model.performClusterAction(.inviteImport(
                            invite: invite,
                            endpoint: endpoint.isEmpty ? nil : endpoint,
                            label: label.isEmpty ? nil : label
                        ))
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.clusterBusy)
                }
            }
        }
    }

    private func peersCard(_ cluster: ClusterProjection) -> some View {
        SettingsCard(title: "对端节点（\(cluster.peers.count)）") {
            HStack {
                Text("五态热插拔实时状态由 Engine 推送；启用且已配置的节点支持断线退避自动重连。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("立即重连全部") {
                    localValidationError = nil
                    model.performClusterAction(.reconnect(nodeId: nil))
                }
                .disabled(model.clusterBusy || !model.isCurrent || cluster.peers.isEmpty)
            }

            if cluster.peers.isEmpty {
                Text("尚未添加任何集群对端节点。")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(cluster.peers) { peer in
                    Divider()
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .top, spacing: 10) {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(peer.label ?? peer.name).font(.headline)
                                    MagicBadge(text: stateLabel(peer.state), color: stateColor(peer.state))
                                    MagicBadge(text: peer.paired ? "已配对" : "未配对", color: peer.paired ? MagicStyle.accent : .secondary)
                                    if !peer.enabled {
                                        MagicBadge(text: "已暂停", color: MagicStyle.warning)
                                    }
                                }
                                Text("ID: \(peer.nodeId.prefix(16))… · 地址: \(peer.endpoint ?? "仅入站")\(peer.direction.map { " · \($0 == .outbound ? "出站" : "入站")" } ?? "")")
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                                if let summary = peer.summary {
                                    Text("版本 \(SoftwareVersionFormat.standard(summary.softwareVersion)) · 数据位置 \(summary.dataLocation)")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .textSelection(.enabled)
                                }
                                if let lastError = peer.lastError {
                                    Text("最近错误：\(errorLabel(lastError))")
                                        .font(.caption)
                                        .foregroundStyle(MagicStyle.danger)
                                        .textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer()
                            HStack(spacing: 6) {
                                Button(peer.enabled ? "暂停" : "恢复") {
                                    model.performClusterAction(.peerEnabled(nodeId: peer.nodeId, enabled: !peer.enabled))
                                }
                                .controlSize(.small)
                                .disabled(model.clusterBusy || peer.endpoint == nil)

                                Button("编辑") {
                                    editEndpoint = peer.endpoint ?? ""
                                    editLabel = peer.label ?? ""
                                    editingPeer = peer
                                }
                                .controlSize(.small)
                                .disabled(model.clusterBusy)

                                Button("重连") {
                                    model.performClusterAction(.reconnect(nodeId: peer.nodeId))
                                }
                                .controlSize(.small)
                                .disabled(model.clusterBusy || !model.isCurrent || !peer.enabled || peer.endpoint == nil)

                                Button("移除", role: .destructive) {
                                    removingPeer = peer
                                }
                                .controlSize(.small)
                                .disabled(model.clusterBusy)
                            }
                        }
                    }
                }
            }
        }
    }

    private func editPeerSheet(_ peer: ClusterPeerStatus) -> some View {
        SettingsSheet(title: "编辑节点地址", subtitle: peer.label ?? peer.name, icon: "network", preferredHeight: 340) {
            SettingText(title: "对端地址 (host:port)", value: $editEndpoint)
            SettingText(title: "备注（可选）", value: $editLabel)
        } footer: {
            HStack {
                Spacer()
                Button("取消") { editingPeer = nil }
                Button("保存") {
                    let endpoint = editEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
                    let label = editLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !endpoint.isEmpty else {
                        localValidationError = "对端地址不能为空"
                        return
                    }
                    localValidationError = nil
                    model.performClusterAction(.peerEndpoint(
                        nodeId: peer.nodeId,
                        endpoint: endpoint,
                        label: label.isEmpty ? nil : label
                    ))
                    editingPeer = nil
                }
                .buttonStyle(.borderedProminent)
            }
        }
    }

    private func listenStateLabel(_ cluster: ClusterProjection) -> String {
        if cluster.listening { return "监听中" }
        if !cluster.listen.enabled { return "未监听" }
        if cluster.listenError != nil { return "监听异常" }
        return model.isCurrent ? "待监听" : "已启用（Engine 未运行）"
    }

    private func syncListenDraft(_ cluster: ClusterProjection?, force: Bool) {
        guard let cluster else { return }
        let unchangedByUser = lastSyncedListen.map {
            listenEnabled == $0.enabled &&
            listenHost == $0.host &&
            listenPortText == String($0.port)
        } ?? false
        if force || !listenInitialized || (unchangedByUser && cluster.listen != lastSyncedListen) {
            listenEnabled = cluster.listen.enabled
            listenHost = cluster.listen.host
            listenPortText = String(cluster.listen.port)
            listenInitialized = true
            lastSyncedListen = cluster.listen
        }
    }

    private func applyListenSettings() {
        let host = listenHost.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !host.isEmpty else {
            localValidationError = "监听主机不能为空"
            return
        }
        guard let port = Int(listenPortText.trimmingCharacters(in: .whitespacesAndNewlines)),
              (1...65_535).contains(port) else {
            localValidationError = "固定端口必须是 1..65535 整数"
            return
        }
        localValidationError = nil
        model.performClusterAction(.listenSet(enabled: listenEnabled, host: host, port: port))
    }

    private func errorLabel(_ code: String) -> String {
        switch code {
        case "AUTH_FAILED":
            return "接入密钥或签名核验失败，请核对邀请码是否已重置，修正后点击重连"
        case "IDENTITY_MISMATCH":
            return "对端节点身份或证书公钥不匹配，请移除后重新导入对方最新邀请码"
        case "SELF_CONNECTION":
            return "检测到正在连接本机自身节点，请修改对端地址或移除该条记录"
        case "PROTOCOL_ERROR":
            return "集群通信协议校验失败，请确认双方版本兼容"
        case "TLS_VERIFICATION_FAILED":
            return "TLS 证书指纹验证失败，请确认端口映射目标正确或重新配对"
        case "STORE_UNAVAILABLE":
            return "集群配置文件损坏或暂不可读写，请检查 <magic.base>/network.json"
        case "INVALID_ENDPOINT":
            return "对端地址格式无效，请修正为 host:port"
        case "DUPLICATE_CONNECTION":
            return "检测到重复连接，已由确定性裁决保留主连接"
        default:
            return code
        }
    }

    private func stateLabel(_ state: ClusterPeerConnectionState) -> String {
        switch state {
        case .online: return "在线"
        case .connecting: return "连接中"
        case .reconnecting: return "重连中"
        case .attention: return "需处理"
        case .offline: return "离线"
        }
    }

    private func stateColor(_ state: ClusterPeerConnectionState) -> Color {
        switch state {
        case .online: return MagicStyle.success
        case .connecting: return MagicStyle.accent
        case .reconnecting: return MagicStyle.warning
        case .attention: return MagicStyle.danger
        case .offline: return .secondary
        }
    }
}
