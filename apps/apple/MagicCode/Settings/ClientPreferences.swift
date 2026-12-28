import MagicKit
import SwiftUI
import UserNotifications

struct GeneralPreferences: View {
    @Bindable var model: AppModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var cliPath = ""
    @State private var upgrading = false

    var body: some View {
        let target = TerminalLauncher.resolveTerminal(preferred: model.preferredTerminal)
        VStack(alignment: .leading, spacing: 12) {
            Text(lang("通用（本机客户端）", "General (Client Preferences)")).settingHeading()
            SettingGroup {
                SettingRow(lang("外观", "Appearance"), lang("窗口与菜单栏", "Windows and menu bar")) {
                    Picker(lang("外观", "Appearance"), selection: $model.appearance) {
                        Text(lang("跟随系统", "Follow System")).tag(AppAppearance.system)
                        Text(lang("浅色", "Light")).tag(AppAppearance.light)
                        Text(lang("深色", "Dark")).tag(AppAppearance.dark)
                    }.pickerStyle(.segmented).fixedSize()
                }
                SettingRow(lang("主题", "Color Palette")) {
                    Picker(lang("主题", "Color Palette"), selection: $model.theme) {
                        ForEach(MagicTheme.allCases, id: \.self) { theme in
                            Text(theme.rawValue + (theme == .obsidian ? lang("（默认）", " (Default)") : "")).tag(theme)
                        }
                    }.fixedSize()
                }
                SettingRow(lang("界面语言", "Language")) {
                    Picker(lang("界面语言", "Language"), selection: $model.language) {
                        Text(lang("跟随系统", "Follow System")).tag(MagicLanguage.system)
                        Text("简体中文").tag(MagicLanguage.zhHans)
                        Text("English").tag(MagicLanguage.en)
                    }.fixedSize()
                }
            }
        }

        SettingGroup {
            SettingRow(lang("登录时启动 Magic Code", "Launch Magic Code at Login"),
                       lang("在菜单栏后台启动", "Starts quietly in the menu bar")) {
                Toggle(lang("登录时启动", "Launch at Login"), isOn: $model.launchAtLogin)
            }
            SettingRow(lang("接回终端（⌘ + 字母 O）", "Terminal (⌘ + letter O)"),
                       target == model.preferredTerminal ? nil : lang("当前使用", "Currently using") + " · " + target.title(lang)) {
                Picker(lang("首选终端", "Preferred Terminal"), selection: $model.preferredTerminal) {
                    Text(PreferredTerminal.auto.title(lang)).tag(PreferredTerminal.auto)
                    ForEach(PreferredTerminal.concreteTerminals, id: \.self) { terminal in
                        Text(terminal.title(lang)).tag(terminal)
                    }
                    Text(PreferredTerminal.copyOnly.title(lang)).tag(PreferredTerminal.copyOnly)
                }.fixedSize().accessibilityIdentifier("settings-preferred-terminal")
                if target == .terminal {
                    Text(lang("新建窗口", "New Window")).foregroundStyle(style.secondary)
                } else if target != .copyOnly {
                    Picker(lang("打开方式", "Open Mode"), selection: $model.openMode) {
                        Text(lang("新建标签页", "New Tab")).tag(TerminalOpenMode.newTab)
                        Text(lang("新建窗口", "New Window")).tag(TerminalOpenMode.newWindow)
                    }.fixedSize().accessibilityIdentifier("settings-terminal-open-mode")
                }
            }
        }

        HStack {
            Text(lang("版本", "Version"))
            Spacer()
            let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "—"
            let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "—"
            Text("\(version) (\(build)) · \(lang("协议", "Protocol")) v\(Int(NATIVE_PROTOCOL))")
                .fontDesign(.monospaced).textSelection(.enabled)
        }.foregroundStyle(style.muted).padding(.horizontal, 4)

        SettingGroup {
            SettingRow(lang("终端自动化权限", "Terminal Automation")) {
                Button(lang("打开系统设置", "Open System Settings")) { TerminalLauncher.openAutomationPrivacySettings() }
            }
            VStack(alignment: .leading, spacing: 10) {
                Text(lang("magic 命令安装目录", "magic CLI Installation Directory")).fontWeight(.medium)
                HStack {
                    TextField(lang("目录", "Directory"), text: $cliPath).accessibilityIdentifier("cli-directory")
                    Button(lang("选择…", "Choose…")) { chooseSettingsDirectory { cliPath = $0.path } }
                }
                HStack {
                    Button(lang("安装或修复", "Install or Repair")) { model.installCLI(at: cliPath) }
                    Button(lang("升级 CLI 与引擎…", "Upgrade CLI & Engine…")) { upgrading = true }
                    Button(lang("复制 PATH 配置", "Copy PATH Setup")) {
                        NSPasteboard.general.clearContents()
                        let copied = NSPasteboard.general.setString("export PATH=\(TerminalCommand.quote(cliPath)):\"$PATH\"", forType: .string)
                        model.integrationNote.show(copied ? lang("已复制 PATH 配置", "PATH setup copied") : lang("复制失败", "Copy failed"),
                                                   isError: !copied)
                    }
                }.disabled(cliPath.isEmpty)
            }.padding(14).controlSize(.small)
        }
        .onAppear { cliPath = model.cliDirectory }
        .confirmationDialog(lang("停止引擎并升级 CLI 与引擎？", "Stop the engine and upgrade the CLI and engine?"),
                            isPresented: $upgrading, titleVisibility: .visible) {
            Button(lang("停止并升级", "Stop and Upgrade")) { model.installCLI(at: cliPath, upgrade: true) }
        } message: {
            Text(lang("运行中的工作将停止。配置与记录保留，升级后需手动启动。", "Running work will stop. Configuration and history are kept. Start the engine manually after upgrading."))
        }
    }
}

struct NotificationPreferences: View {
    @Bindable var model: AppModel
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        Text(lang("通知与快捷键", "Notifications & Keyboard Shortcuts")).settingHeading()
        SettingGroup {
            if let notifications = model.notifications {
                NotificationPermissionRow(notifications: notifications, open: model.openNotificationSettings)
            }
            SettingRow(lang("会话提醒与计划异常", "Session Alerts & Schedule Failures")) {
                Toggle(lang("会话提醒与计划异常", "Session Alerts & Schedule Failures"), isOn: $model.notificationsEnabled)
            }
            SettingRow(lang("计划成功时通知", "Notify When a Schedule Succeeds")) {
                Toggle(lang("计划成功时通知", "Notify When a Schedule Succeeds"), isOn: $model.routineNotificationsEnabled)
            }
            SettingRow(lang("静默已在本机终端打开的会话", "Mute Sessions Open in a Local Terminal")) {
                Toggle(lang("终端静默", "Mute Terminal Sessions"), isOn: $model.suppressWhenTerminalOpen)
            }
        }
        SettingGroup {
            SettingRow(lang("显示菜单栏面板", "Show Menu Bar Panel")) {
                Text("⌥⌘M").fontDesign(.monospaced)
            }
        }
    }
}

private struct NotificationPermissionRow: View {
    @ObservedObject var notifications: NotificationCoordinator
    @Environment(\.magicLanguage) private var lang
    let open: () -> Void

    private var status: String {
        switch notifications.authorizationStatus {
        case .authorized: lang("系统已允许", "Allowed")
        case .provisional: lang("仅送达通知中心，不弹出横幅", "Delivered quietly to Notification Center")
        case .ephemeral: lang("系统临时允许", "Temporarily allowed")
        case .denied: lang("系统已关闭通知，请在系统设置中允许", "Blocked by macOS. Allow notifications in System Settings.")
        default: lang("尚未申请权限", "Permission not yet requested")
        }
    }

    var body: some View {
        SettingRow(lang("系统通知权限", "Notification Permissions"), status) {
            Button(lang("打开系统设置", "Open System Settings"), action: open)
        }
    }
}

struct TerminalPreferences: View {
    let prefs: PublicPreferences
    @Environment(SettingsForm.self) private var form
    @Environment(\.magicLanguage) private var lang
    @State private var editingVoice = false
    @State private var editingStatus = false

    private func setting<T>(_ value: T, _ patch: @escaping (T) -> SettingsActionPrefsSet) -> Binding<T> {
        Binding(get: { value }, set: { form.apply(.prefsSet(patch($0))) })
    }

    var body: some View {
        SettingGroup {
            SettingRow(lang("右 ⌥ 语音输入", "Right Option Dictation"),
                       lang("实验性功能，建议使用 Ghostty", "Experimental. Recommended in Ghostty.")) {
                Toggle(lang("语音输入", "Dictation"), isOn: setting(prefs.experimental?.voice ?? false) { .init(voice: $0) })
            }
            SettingRow(lang("语音转写", "Transcription"),
                       prefs.voice?.backend == .openai ? prefs.voice?.openai.baseURL : lang("系统端侧", "On device")) {
                Button(lang("配置…", "Configure…")) { editingVoice = true }
            }
            SettingRow(lang("忙时输入", "Input While Busy")) {
                Picker(lang("忙时输入", "Input"), selection: setting(prefs.inputMode ?? .queue) { .init(inputMode: $0) }) {
                    Text(lang("按序发送", "Queue")).tag(InputMode.queue)
                    Text(lang("打断插入", "Insert")).tag(InputMode.insert)
                }.fixedSize()
            }
            SettingRow(lang("本轮耗时", "Turn Duration")) {
                Picker(lang("本轮耗时", "Duration"), selection: setting(prefs.turnDuration ?? .elapsed) { .init(turnDuration: $0) }) {
                    Text(lang("总用时", "Elapsed")).tag(TurnDurationMode.elapsed)
                    Text(lang("活跃时间", "Active")).tag(TurnDurationMode.active)
                }.fixedSize()
            }
            SettingRow(lang("终端主题", "Terminal Theme")) {
                Picker(lang("主题", "Theme"), selection: setting(prefs.theme?.preset ?? .crispObsidian) { .init(theme: .init(preset: $0)) }) {
                    ForEach(ThemePresetChoice.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }.fixedSize()
                Picker(lang("模式", "Mode"), selection: setting(prefs.theme?.mode ?? .auto) { .init(theme: .init(mode: $0)) }) {
                    Text(lang("自动", "Auto")).tag(ThemeModeChoice.auto)
                    Text(lang("浅色", "Light")).tag(ThemeModeChoice.light)
                    Text(lang("深色", "Dark")).tag(ThemeModeChoice.dark)
                }.fixedSize()
            }
            SettingRow(lang("终端动效", "Terminal Motion")) {
                Picker(lang("动效", "Motion"), selection: setting(prefs.motion?.style ?? .starburst) { .init(motionStyle: $0) }) {
                    Text(lang("星芒", "Starburst")).tag(SpinnerStyle.starburst)
                    Text(lang("圆点", "Dots")).tag(SpinnerStyle.dots)
                    Text(lang("呼吸", "Breathe")).tag(SpinnerStyle.breathe)
                    Text(lang("关闭", "Off")).tag(SpinnerStyle.off)
                }.fixedSize()
            }
            SettingRow(lang("终端状态行", "Terminal Status Line")) {
                Button(lang("编辑与预览…", "Edit & Preview…")) { editingStatus = true }
            }
        }
        .sheet(isPresented: $editingVoice) { VoiceEditor(voice: prefs.voice) }
        .sheet(isPresented: $editingStatus) {
            StatusEditor(line: prefs.statusLine ?? .init(cells: TerminalStatusSample.defaults))
        }
    }
}

private struct VoiceEditor: View {
    @Environment(\.magicLanguage) private var lang
    @State private var backend: VoiceBackendMode
    @State private var endpoint: String
    @State private var model: String
    @State private var language: String
    @State private var timeout: Double?
    @State private var key = ""
    @State private var clear = false
    private let source: VoiceOpenAIPublicConfigKeySource

    init(voice: VoicePublicConfig?) {
        _backend = State(initialValue: voice?.backend ?? .system)
        _endpoint = State(initialValue: voice?.openai.baseURL ?? "")
        _model = State(initialValue: voice?.openai.model ?? "")
        _language = State(initialValue: voice?.openai.language ?? "")
        _timeout = State(initialValue: voice?.openai.timeoutMs)
        source = voice?.openai.keySource ?? .none
    }

    private func save() -> SettingsAction {
        let service = VoiceConfigPatchOpenai(
            baseURL: endpoint, model: model, apiKey: clear ? .some(nil) : key.isEmpty ? nil : .some(key),
            language: .some(language.isEmpty ? nil : language), timeoutMs: .some(timeout))
        return .prefsSet(.init(voiceConfig: .init(backend: backend, openai: backend == .system ? nil : service)))
    }

    var body: some View {
        SettingsEditor(title: lang("语音转写", "Transcription"), action: save) {
            Picker(lang("转写服务", "Service"), selection: $backend) {
                Text(lang("系统端侧", "On device")).tag(VoiceBackendMode.system)
                Text(lang("OpenAI 兼容服务", "OpenAI Compatible")).tag(VoiceBackendMode.openai)
            }.pickerStyle(.segmented)
            if backend == .openai {
                Text(lang("录音将发送到此服务。修改地址会清除已保存的密钥。", "Audio goes to this service. Changing the URL clears the saved key."))
                TextField("https://api.openai.com/v1", text: $endpoint)
                TextField(lang("转写模型", "Model"), text: $model)
                TextField(lang("语言（可选）", "Language (optional)"), text: $language)
                TextField(lang("超时毫秒数（可选）", "Timeout in ms (optional)"), value: $timeout, format: .number.grouping(.never))
                if source == .config {
                    Toggle(lang("清除已保存的密钥", "Clear Saved Key"), isOn: $clear)
                } else if source == .env {
                    Text(lang("使用环境变量 MAGIC_VOICE_API_KEY", "Using MAGIC_VOICE_API_KEY"))
                }
                SecureField(lang("API Key（留空保留）", "API Key (leave blank to keep)"), text: $key).disabled(clear)
            }
        }
    }
}

extension TerminalStatusSample {
    static func visible(_ fields: [StatusLineCell], width: Int) -> [(kind: StatusLineCell, text: String, columns: Int)] {
        var budget = width - columns
        var kept = cells.filter { fields.contains($0.kind) }
        for cell in kept { budget -= cell.columns }
        while budget < 0 { budget += kept.removeFirst().columns }
        return fields.compactMap { field in kept.first { $0.kind == field } }
    }
}

private struct StatusEditor: View {
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State var line: StatusLineConfig
    @State private var columns = 80

    private func tint(_ cell: StatusLineCell) -> Color {
        switch cell {
        case .session: style.secondary
        case .branch: style.purple
        case .model: style.brand
        case .reasoning, .workspace: style.muted
        case .context: style.ref
        }
    }

    private func label(_ cell: StatusLineCell) -> String {
        switch cell {
        case .session: lang("会话名", "Session")
        case .branch: lang("分支", "Branch")
        case .model: lang("模型", "Model")
        case .reasoning: lang("思考", "Reasoning")
        case .context: lang("上下文", "Context")
        case .workspace: lang("工作区", "Workspace")
        }
    }

    var body: some View {
        SettingsEditor(title: lang("终端状态行", "Terminal Status Line"), action: { .prefsSet(.init(statusLine: line)) }) {
            Stepper(lang("左侧预览 · \(columns) 列", "Left preview · \(columns) columns"), value: $columns, in: 30...80, step: 10)
            ScrollView(.horizontal) {
                HStack(spacing: 0) {
                    Text(TerminalStatusSample.heading).foregroundStyle(line.color == false ? style.primary : style.brand)
                    ForEach(TerminalStatusSample.visible(line.cells, width: columns), id: \.kind) { cell in
                        Text(cell.text).foregroundStyle(line.color == false ? style.primary : tint(cell.kind))
                    }
                }.fontDesign(.monospaced).fixedSize()
            }
            Toggle(lang("状态行上色", "Color Status Line"), isOn: Binding(get: { line.color ?? true }, set: { line.color = $0 }))
            ForEach(line.cells + StatusLineCell.allCases.filter { !line.cells.contains($0) }, id: \.self) { cell in
                HStack {
                    Toggle(label(cell), isOn: Binding(get: { line.cells.contains(cell) }, set: { enabled in
                        if enabled { line.cells.append(cell) } else { line.cells.removeAll { $0 == cell } }
                    })).toggleStyle(.checkbox)
                    Spacer()
                    if let index = line.cells.firstIndex(of: cell) {
                        Button(lang("上移", "Up")) { line.cells.swapAt(index, index - 1) }.disabled(index == 0)
                        Button(lang("下移", "Down")) { line.cells.swapAt(index, index + 1) }.disabled(index + 1 == line.cells.count)
                    }
                }
            }
        }
    }
}
