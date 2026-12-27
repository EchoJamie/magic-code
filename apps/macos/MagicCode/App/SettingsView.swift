import SwiftUI
import ServiceManagement

enum SettingsRoute: Hashable {
    case modelChoice(String)
    case provider(String)
    case modelSpecifications(String)
    case mcpServer(String)
    case role(String)
}

struct SettingsCategory: Identifiable {
    let id: String, title: String, icon: String, explanation: String
    static let all: [Self] = [
        .init(id: "general", title: "通用", icon: "gearshape", explanation: "界面语言、外观、登录与通知、终端接回与命令安装。"),
        .init(id: "models", title: "模型与连接", icon: "cpu", explanation: "设置默认开局档位，管理服务连接与 Cantrip / Spell / Arcane 模型。"),
        .init(id: "tools", title: "工具与联网", icon: "puzzlepiece.extension", explanation: "配置网页搜索与 MCP 工具服务器，并在同一视图查看运行态。"),
        .init(id: "materials", title: "规约、技能与角色", icon: "doc.text", explanation: "管理补充规约与技能目录，为协作成员预设职责与模型档位。"),
        .init(id: "terminal", title: "终端呈现", icon: "terminal", explanation: "设置本轮耗时口径、状态行 6 字段排序、上色与动效，并实时预览。"),
        .init(id: "cluster", title: "节点与集群", icon: "network", explanation: "配置单固定端口监听、生成或导入节点邀请，并查看多机热插拔连接状态。"),
        .init(id: "advanced", title: "数据与诊断", icon: "externaldrive", explanation: "切换基础数据目录，管理工作区根、日志等级、证据目录与系统集成。")
    ]
}

struct SettingsSearchItem: Identifiable {
    let id: String, category: String, title: String, words: String
    static let all: [Self] = [
        .init(id: "appearance", category: "general", title: "界面语言与外观", words: "语言 English 中文 外观 浅色 深色 跟随系统"),
        .init(id: "notifications", category: "general", title: "登录与通知", words: "开机启动 提醒 系统设置"),
        .init(id: "terminal-launcher", category: "general", title: "终端接回方式", words: "Ghostty Terminal iTerm2 Warp tab window automation"),
        .init(id: "cli", category: "general", title: "magic 终端命令", words: "安装 升级 CLI magic PATH"),
        .init(id: "experimental", category: "general", title: "输入与实验性功能", words: "inputMode queue insert voice 右 Option 语音 转写 ASR OpenAI Whisper MAGIC_VOICE_API_KEY"),
        .init(id: "configuredModels", category: "models", title: "默认开局档位与任务模型", words: "defaultTier Cantrip Spell Arcane 型号 映射"),
        .init(id: "providers", category: "models", title: "服务连接与模型规格", words: "密钥 API key DeepSeek MiniMax GLM 智谱 Models.dev"),
        .init(id: "web", category: "tools", title: "网页查询与搜索", words: "web search fetch DeepSeek Cantrip"),
        .init(id: "servers", category: "tools", title: "MCP 工具服务器", words: "stdio HTTP 运行状态 重连 工具"),
        .init(id: "rules.sources", category: "materials", title: "主动加载的补充规约", words: "规则 AGENTS CLAUDE sources"),
        .init(id: "rules.linkSources", category: "materials", title: "规约链接的允许来源", words: "符号链接 linkSources"),
        .init(id: "skills.sources", category: "materials", title: "补充技能目录", words: "skill sources 技能目录"),
        .init(id: "roles", category: "materials", title: "成员角色模板", words: "职责 指导 文件 技能 工具 模型"),
        .init(id: "turnDuration", category: "terminal", title: "本轮耗时口径", words: "turnDuration elapsed active 耗时"),
        .init(id: "status", category: "terminal", title: "状态行与动效", words: "session branch model reasoning context workspace 颜色 减少动效"),
        .init(id: "cluster", category: "cluster", title: "节点与集群", words: "cluster nodeId 监听 固定端口 邀请 配对 节点 热插拔 重连"),
        .init(id: "data", category: "advanced", title: "数据基础目录", words: "config.json base 位置"),
        .init(id: "roots", category: "advanced", title: "工作区根目录", words: "workspaceRoots 根目录"),
        .init(id: "diagnostics", category: "advanced", title: "诊断与证据目录", words: "debug 日志 logLevel evidencePaths 移除 卸载")
    ]
}

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @StateObject private var drafts = SettingsDrafts()
    @State private var search = ""
    @State private var returnSearch = ""
    @State private var anchor: String?
    @State private var initialized = false
    @State private var navPath: [SettingsRoute] = []
    @FocusState private var searchFocused: Bool
    @Environment(\.scenePhase) private var scenePhase

    private var category: SettingsCategory {
        let normalized = AppModel.normalizedSettingsCategory(model.settingsCategory)
        return SettingsCategory.all.first { $0.id == normalized } ?? SettingsCategory.all[0]
    }

    var body: some View {
        GeometryReader { geometry in
            HStack(spacing: 0) {
                if geometry.size.width >= 700 {
                    sidebar
                    Divider()
                }
                NavigationStack(path: $navPath) {
                    VStack(spacing: 0) {
                        if geometry.size.width < 700 {
                            compactNavigation
                            Divider()
                        }
                        HStack(spacing: 8) {
                            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                            TextField("搜索设置", text: $search)
                                .textFieldStyle(.plain)
                                .focused($searchFocused)
                                .accessibilityIdentifier("settings-search")
                            Button("搜索设置") { searchFocused = true }.keyboardShortcut("f", modifiers: .command).hidden().frame(width: 0, height: 0)
                            if !search.isEmpty {
                                Button { search = "" } label: { Image(systemName: "xmark.circle.fill") }
                                    .buttonStyle(.plain).accessibilityLabel("清除搜索")
                            }
                            Button { model.readSettings() } label: { Image(systemName: "arrow.clockwise") }
                                .disabled(model.settingsBusy).help("重新读取当前配置；保留未提交草稿")
                            if model.settingsBusy { ProgressView().controlSize(.small) }
                        }
                        .padding(.horizontal, 20).padding(.vertical, 12).background(MagicStyle.surface)

                        Text(model.configurationStatus)
                            .font(.caption).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 20).padding(.bottom, 8).background(MagicStyle.surface)
                        Divider()

                        ScrollViewReader { proxy in
                            ScrollView {
                                VStack(alignment: .leading, spacing: 20) {
                                    if !search.isEmpty {
                                        results
                                    } else {
                                        if !returnSearch.isEmpty {
                                            Button("返回搜索：\(returnSearch)") { search = returnSearch; returnSearch = "" }
                                        }
                                        VStack(alignment: .leading, spacing: 6) {
                                            Text(category.title).font(.system(size: 24, weight: .semibold))
                                            Text(category.explanation).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                                        }
                                        if let error = model.settingsError {
                                            Label(error, systemImage: "exclamationmark.circle")
                                                .foregroundStyle(MagicStyle.danger)
                                                .textSelection(.enabled)
                                                .fixedSize(horizontal: false, vertical: true)
                                                .id("settings-feedback")
                                        }
                                        if let note = model.settingsNote {
                                            Label(note, systemImage: "checkmark.circle")
                                                .foregroundStyle(.secondary)
                                                .textSelection(.enabled)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }
                                        categoryPage
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(20)
                            }
                            .background(MagicStyle.canvas)
                            .onChange(of: anchor) { _, value in if let value { withAnimation { proxy.scrollTo(value, anchor: .top) } } }
                            .onChange(of: model.settingsError) { _, value in if value != nil { proxy.scrollTo("settings-feedback", anchor: .top) } }
                        }
                    }
                    .navigationDestination(for: SettingsRoute.self) { route in
                        destinationView(route)
                    }
                }
            }
        }
        .background(MagicStyle.canvas).tint(MagicStyle.accent)
        .frame(minWidth: 460, minHeight: 420)
        .background(InitialContentFocus())
        .onAppear { model.refreshLogin(); Task { await model.refreshNotifications() }; model.readSettings() }
        .onChange(of: model.isCurrent) { _, current in if current { model.readSettings() } }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in model.readSettings() }
        .onChange(of: scenePhase) { _, value in if value == .active { model.readSettings() } }
        .onChange(of: model.settingsSnapshot) { _, value in
            if !initialized, let value {
                let tier = value.configuration["defaultTier"].text
                if value.configuration["models"][tier.isEmpty ? "cantrip" : tier] == .null {
                    model.rememberSettingsCategory("models")
                }
                initialized = true
            }
        }
        .onChange(of: model.settingsSavedKey) { _, key in if let key { drafts.discard(key) } }
    }

    @ViewBuilder
    private var categoryPage: some View {
        if category.id == "general" {
            GeneralSettingsPage(model: model, drafts: drafts)
        } else if category.id == "cluster" {
            ClusterSettingsPage(model: model)
        } else if let snapshot = model.settingsSnapshot {
            switch category.id {
            case "models":
                ModelSettingsPage(model: model, snapshot: snapshot, drafts: drafts) { route in navPath.append(route) }
            case "tools":
                McpSettingsPage(model: model, snapshot: snapshot, drafts: drafts) { route in navPath.append(route) }
            case "materials":
                MaterialsAndRolesSettingsPage(model: model, snapshot: snapshot, drafts: drafts) { route in navPath.append(route) }
            case "terminal":
                TerminalSettingsPage(model: model, snapshot: snapshot, drafts: drafts)
            default:
                AdvancedSettingsPage(model: model, snapshot: snapshot, drafts: drafts)
            }
        } else {
            Text(model.isCurrent ? "正在读取配置…" : "服务尚未就绪。就绪后可读取与编辑配置。")
            Button("重新读取") { model.readSettings() }.disabled(model.settingsBusy)
        }
    }

    @ViewBuilder
    private func destinationView(_ route: SettingsRoute) -> some View {
        let current = model.settingsSnapshot
        switch route {
        case .modelChoice(let name):
            if let current {
                var initial = current.configuration["models"][name].object
                let draft: SettingsDraft = {
                    initial["type"] = .string("model.configure")
                    initial["choice"] = .string(name)
                    if current.configuration["models"].object.isEmpty { initial["initialize"] = .bool(true) }
                    return drafts.draft("choice-\(name)", .object(initial), stamp: current.stamp)
                }()
                ModelChoiceEditor(model: model, snapshot: current, draft: draft, drafts: drafts, choice: name) {
                    if !navPath.isEmpty { navPath.removeLast() }
                }
            }
        case .provider(let id):
            if let current {
                ProviderEditor(
                    model: model,
                    snapshot: current,
                    drafts: drafts,
                    draft: drafts.draft("provider-\(id)", providerFormValue(id: id, snapshot: current), stamp: current.stamp),
                    id: id
                ) {
                    if !navPath.isEmpty { navPath.removeLast() }
                }
            }
        case .modelSpecifications(let id):
            if let current {
                ModelOverrideEditor(
                    model: model,
                    snapshot: current,
                    drafts: drafts,
                    provider: id,
                    selection: drafts.draft("override-selection-\(id)", .object([:]), stamp: current.stamp)
                ) {
                    if !navPath.isEmpty { navPath.removeLast() }
                }
            }
        case .mcpServer(let name):
            if let current {
                let server = current.configuration["mcp"]["servers"][name]
                McpEditor(
                    model: model,
                    snapshot: current,
                    drafts: drafts,
                    draft: drafts.draft("mcp-\(name)", .object([
                        "name": .string(name),
                        "transport": .string(server["url"] == .null ? "stdio" : "http"),
                        "command": .string(server["command"].text),
                        "url": .string(server["url"].text),
                        "args": server["args"] == .null ? .array([]) : server["args"],
                        "secretRows": .array(server["secretNames"].array.map { .object(["name": $0, "mode": .string("keep"), "value": .string("")]) })
                    ]), stamp: current.stamp),
                    name: name
                ) {
                    if !navPath.isEmpty { navPath.removeLast() }
                }
            }
        case .role(let id):
            if let current {
                var fields = current.configuration["agentRoles"][id].object
                let draft: SettingsDraft = {
                    fields["id"] = .string(id)
                    return drafts.draft("role-\(id)", .object(fields), stamp: current.stamp)
                }()
                RoleEditor(model: model, snapshot: current, drafts: drafts, draft: draft, id: id) {
                    if !navPath.isEmpty { navPath.removeLast() }
                }
            }
        }
    }

    private func selectCategory(_ id: String) {
        model.rememberSettingsCategory(id)
        search = ""
        returnSearch = ""
        anchor = nil
        if !navPath.isEmpty { navPath.removeAll() }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                MagicBrandIcon(size: 32)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Magic Code").font(.headline)
                    Text("设置").font(.caption).foregroundStyle(.secondary)
                }
            }.padding(.horizontal, 16).padding(.vertical, 18)

            ScrollView {
                VStack(spacing: 3) {
                    ForEach(SettingsCategory.all) { item in
                        let active = item.id == category.id && search.isEmpty
                        Button { selectCategory(item.id) } label: {
                            HStack(spacing: 10) {
                                Image(systemName: item.icon).frame(width: 18)
                                Text(item.title).lineLimit(1)
                            }
                            .font(.system(size: 13, weight: active ? .medium : .regular))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12).padding(.vertical, 9)
                            .background(active ? MagicStyle.accent.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 8))
                            .foregroundStyle(active ? MagicStyle.accent : Color.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("settings-category-\(item.id)")
                    }
                }.padding(.horizontal, 10)
            }

            Spacer(minLength: 10)
            Divider()
            Text(model.appVersionDisplay)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .accessibilityIdentifier("settings-version")
        }
        .frame(width: 200)
        .background(MagicStyle.canvas)
    }

    private var compactNavigation: some View {
        HStack(spacing: 12) {
            MagicBrandIcon(size: 28)
            Picker("设置分类", selection: Binding(get: { category.id }, set: { selectCategory($0) })) {
                ForEach(SettingsCategory.all) { item in
                    Label(item.title, systemImage: item.icon).tag(item.id)
                }
            }
            .labelsHidden()
            .pickerStyle(.menu)
            .accessibilityIdentifier("settings-category-picker")
            Spacer(minLength: 0)
            Text("v\(model.appVersion)")
                .font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("settings-version")
        }
        .padding(.horizontal, 20).padding(.vertical, 10).background(MagicStyle.canvas)
    }

    private var results: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("搜索结果").font(.title2.weight(.semibold))
            let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
            let found = SettingsSearchItem.all.filter { item in
                let values = safeSearchValue(item)
                return term.split(whereSeparator: \.isWhitespace).allSatisfy { "\(item.title) \(item.words) \(values)".localizedCaseInsensitiveContains(String($0)) }
            }
            if found.isEmpty {
                Text("没有找到相关设置。可修改关键词或清除搜索。").foregroundStyle(.secondary)
            }
            ForEach(found) { item in
                Button {
                    returnSearch = search
                    search = ""
                    model.rememberSettingsCategory(item.category)
                    if !navPath.isEmpty { navPath.removeAll() }
                    anchor = nil
                    DispatchQueue.main.async { anchor = item.id }
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(item.title).font(.headline)
                        Text(SettingsCategory.all.first { $0.id == item.category }?.title ?? "").font(.caption).foregroundStyle(.secondary)
                        Text(safeSearchValue(item)).font(.callout).foregroundStyle(.secondary).lineLimit(3)
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(12)
                }.buttonStyle(.bordered)
            }
        }
    }

    private func safeSearchValue(_ item: SettingsSearchItem) -> String {
        if item.id == "cluster" {
            if let cluster = model.cluster {
                let state: String = if cluster.listening {
                    "监听中"
                } else if !cluster.listen.enabled {
                    "未监听"
                } else if cluster.listenError != nil {
                    "监听异常"
                } else if model.isCurrent {
                    "待监听"
                } else {
                    "已启用（离线）"
                }
                return "\(state) · \(cluster.listen.host):\(cluster.listen.port) · 对端 \(cluster.peers.count) 台"
            }
            return "查看节点与集群"
        }
        guard let config = model.settingsSnapshot?.configuration else { return "查看设置" }
        switch item.id {
        case "configuredModels":
            return ["cantrip", "spell", "arcane"].map { "\($0.capitalized)：\(config["models"][$0]["model"].text.isEmpty ? "未配置" : config["models"][$0]["model"].text)" }.joined(separator: " · ")
        case "providers":
            return config["providers"].object.keys.sorted().map { config["providers"][$0]["name"].text.isEmpty ? $0 : config["providers"][$0]["name"].text }.joined(separator: " · ")
        case "servers":
            return config["mcp"]["servers"].object.keys.sorted().joined(separator: " · ")
        case "web":
            return config["web"]["provider"].text.isEmpty ? "尚未配置" : "\(config["web"]["provider"].text) · Fetch 提炼 \(config["models"]["cantrip"]["model"].text.isEmpty ? "未配置" : config["models"]["cantrip"]["model"].text)"
        case "roles":
            return config["agentRoles"].object.keys.sorted().joined(separator: " · ")
        case "rules.sources", "rules.linkSources", "skills.sources":
            return model.settingsSnapshot?.sources.filter { $0["source"].text == item.id }.map { $0["path"].text }.joined(separator: " · ") ?? ""
        case "data":
            return model.settingsSnapshot?.configPath ?? ""
        default:
            return "查看当前值并编辑"
        }
    }
}

struct NotificationAuthorizationRow: View {
    @ObservedObject var notifications: NotificationCoordinator
    var openSettings: () -> Void
    var body: some View {
        switch notifications.authorizationStatus {
        case .denied: LabeledContent("系统里还没允许通知") { Button("去系统设置允许", action: openSettings).accessibilityIdentifier("open-notification-settings") }
        case .provisional: LabeledContent("只进通知中心，不弹横幅") { Button("改提醒样式", action: openSettings).accessibilityIdentifier("open-notification-settings") }
        default: EmptyView()
        }
    }
}
