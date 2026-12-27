import SwiftUI
import ServiceManagement

@MainActor final class SettingsDraft: ObservableObject {
    @Published var value: SettingsValue
    private(set) var original: SettingsValue
    var stamp: String?
    init(_ value: SettingsValue, stamp: String?) { self.value = value; original = value; self.stamp = stamp }
    var dirty: Bool { value != original }
    func field(_ key: String) -> Binding<String> { Binding(get: { self.value[key].text }, set: { self.put(key, .string($0)) }) }
    func flag(_ key: String, default fallback: Bool = false) -> Binding<Bool> { Binding(get: { self.value[key] == .null ? fallback : self.value[key].flag }, set: { self.put(key, .bool($0)) }) }
    func strings(_ key: String) -> Binding<[String]> { Binding(get: { self.value[key].array.map(\.text) }, set: { self.put(key, .strings($0)) }) }
    func put(_ key: String, _ value: SettingsValue, preserveNull: Bool = false) { var next = self.value.object; if value == .null && !preserveNull { next.removeValue(forKey: key) } else { next[key] = value }; self.value = .object(next) }
}
@MainActor final class SettingsDrafts: ObservableObject {
    @Published var mcpEditor: String?
    @Published var roleEditor: String?
    private var values: [String: SettingsDraft] = [:]
    func draft(_ key: String, _ value: SettingsValue, stamp: String?) -> SettingsDraft {
        if let existing = values[key] {
            if !existing.dirty && existing.original != value { values[key] = SettingsDraft(value, stamp: stamp); return values[key]! }
            if !existing.dirty { existing.stamp = stamp }
            return existing
        }
        let draft = SettingsDraft(value, stamp: stamp); values[key] = draft; return draft
    }
    func discard(_ key: String) { values.removeValue(forKey: key); objectWillChange.send() }
}
enum MagicStyle {
    static let accent = adaptive(0x2B8A98, 0x56B6C2)
    static let warning = adaptive(0xD97706, 0xF59E0B)
    static let danger = adaptive(0xDC2626, 0xEF4444)
    static let success = adaptive(0x16A34A, 0x4ADE80)
    static let canvas = adaptive(0xF5F6F8, 0x16181D)
    static let surface = adaptive(0xFFFFFF, 0x1F2229)
    static let subtle = adaptive(0xEFF1F5, 0x282C35)
    static let border = adaptive(0xE2E5EC, 0x343944)
    private static func adaptive(_ light: Int, _ dark: Int) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let value = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat((value >> 16) & 255) / 255,
                           green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
        })
    }
}

struct MagicIcon: View {
    let name: String
    var size: CGFloat = 36
    var body: some View {
        Image(systemName: name).font(.system(size: size * 0.44, weight: .medium))
            .foregroundStyle(MagicStyle.accent).frame(width: size, height: size)
            .background(MagicStyle.accent.opacity(0.11), in: RoundedRectangle(cornerRadius: size * 0.28))
            .accessibilityHidden(true)
    }
}

struct MagicBrandIcon: View {
    var size: CGFloat = 36
    private final class ResourceBundle {}
    var body: some View {
        Image("BrandMark", bundle: Bundle(for: ResourceBundle.self)).resizable().renderingMode(.template)
            .scaledToFit().frame(width: size * 0.6375, height: size * 0.6375)
            .foregroundStyle(Color(red: 86 / 255, green: 182 / 255, blue: 194 / 255))
            .frame(width: size, height: size)
            .background(Color(red: 16 / 255, green: 22 / 255, blue: 29 / 255), in: RoundedRectangle(cornerRadius: size * 0.21875))
            .accessibilityHidden(true)
    }
}

struct MagicBadge: View {
    let text: String
    var color: Color = MagicStyle.accent
    var body: some View {
        Text(text).font(.system(size: 11, weight: .medium)).foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(color.opacity(0.10), in: Capsule()).fixedSize(horizontal: false, vertical: true)
    }
}

struct SettingsDetailPage<Content: View, Footer: View>: View {
    let title: String, subtitle: String, icon: String
    @ViewBuilder var content: Content
    @ViewBuilder var footer: Footer
    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    HStack(alignment: .top, spacing: 14) {
                        MagicIcon(name: icon, size: 40)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                            Text(subtitle).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                    content
                }
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .defaultScrollAnchor(.top)
            Divider().overlay(MagicStyle.border)
            footer.padding(.horizontal, 24).padding(.vertical, 16).background(MagicStyle.surface)
        }
        .frame(minHeight: 420)
        .background(MagicStyle.canvas)
        .tint(MagicStyle.accent)
        .navigationTitle(title)
    }
}

struct SettingsSheet<Content: View, Footer: View>: View {
    let title: String, subtitle: String, icon: String
    var preferredHeight: CGFloat = 640
    @ViewBuilder var content: Content
    @ViewBuilder var footer: Footer
    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top, spacing: 14) {
                MagicIcon(name: icon, size: 44)
                VStack(alignment: .leading, spacing: 6) {
                    Text(title).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    Text(subtitle).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }.frame(maxWidth: .infinity, alignment: .leading)
            }.padding(24)
            Divider().overlay(MagicStyle.border)
            ScrollView { VStack(alignment: .leading, spacing: 20) { content }.padding(24).frame(maxWidth: .infinity, alignment: .leading) }
                .defaultScrollAnchor(.top)
            footer.padding(.horizontal, 24).padding(.bottom, 20)
        }.frame(width: 580).frame(idealHeight: preferredHeight, maxHeight: 720)
            .frame(minHeight: 420)
        .background(MagicStyle.canvas).tint(MagicStyle.accent)
            .background(InitialContentFocus())
            .interactiveDismissDisabled()
    }
}

struct SettingsCard<Content: View>: View {
    let title: String
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(title).font(.headline).accessibilityAddTraits(.isHeader)
            content
        }.frame(maxWidth: .infinity, alignment: .leading).padding(18)
            .background(MagicStyle.surface, in: RoundedRectangle(cornerRadius: 12))
            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(MagicStyle.border, lineWidth: 1))
    }
}
struct SettingText: View {
    let title: String
    @Binding var value: String
    var multiline = false
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.callout.weight(.medium))
            TextField(title, text: $value, axis: multiline ? .vertical : .horizontal)
                .textFieldStyle(.roundedBorder).controlSize(.large).accessibilityIdentifier("settings-field-\(title)")
        }
    }
}
struct StringListEditor: View {
    let title: String
    @Binding var values: [String]
    var ordered = false
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.callout.weight(.medium))
            ForEach(values.indices, id: \.self) { index in
                HStack(alignment: .top) {
                    TextField(title, text: Binding(get: { index < values.count ? values[index] : "" }, set: { if index < values.count { values[index] = $0 } }), axis: .vertical).textFieldStyle(.roundedBorder)
                    if ordered {
                        Button { values.swapAt(index, index - 1) } label: { Image(systemName: "arrow.up") }.disabled(index == 0).accessibilityLabel("上移")
                        Button { values.swapAt(index, index + 1) } label: { Image(systemName: "arrow.down") }.disabled(index + 1 == values.count).accessibilityLabel("下移")
                    }
                    Button { values.remove(at: index) } label: { Image(systemName: "minus.circle") }.accessibilityLabel("移除第 \(index + 1) 项")
                }
            }
            Button("添加一项", systemImage: "plus") { values.append("") }
        }
    }
}
struct DraftFooter: View {
    @ObservedObject var model: AppModel
    @ObservedObject var draft: SettingsDraft
    let key: String, boundary: String
    var cancel: () -> Void
    var action: (() -> SettingsValue?)?
    var canSave = true
    var isPreferences = false
    private var targetStamp: String? {
        isPreferences ? model.settingsSnapshot?.preferencesStamp : model.settingsSnapshot?.stamp
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Divider().padding(.vertical, 4)
            if let error = model.settingsError {
                Label(error, systemImage: "exclamationmark.circle.fill").font(.callout).foregroundStyle(MagicStyle.danger)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            Text(boundary).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if draft.stamp != targetStamp {
                Text("配置已在别处更新。可保留输入并采用当前版本，然后再次保存。").font(.caption).foregroundStyle(MagicStyle.warning)
                Button("保留输入，使用当前版本") { draft.stamp = targetStamp; draft.objectWillChange.send() }.disabled(model.settingsBusy)
            }
            HStack {
                Button("返回", action: cancel).disabled(model.settingsBusy).keyboardShortcut(.cancelAction)
                Spacer()
                if model.settingsBusy { ProgressView().controlSize(.small); Text("正在保存…").font(.caption).foregroundStyle(.secondary) }
                Button("保存") {
                    if let action { if let value = action() { model.applySettings(value, stamp: draft.stamp, key: key) } }
                    else { model.applySettings(draft.value, stamp: draft.stamp, key: key) }
                }.buttonStyle(.borderedProminent).disabled(model.settingsBusy || !canSave).accessibilityIdentifier("settings-save-\(key)")
            }.controlSize(.large)
        }
    }
}
func settingsDirectory(_ action: @escaping (URL) -> Void) {
    let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.canCreateDirectories = true; panel.allowsMultipleSelection = false
    panel.begin { result in if result == .OK, let url = panel.url { action(url) } }
}
func revealSettingPath(_ path: String) { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
struct SettingsPath: View {
    let label: String, path: String
    var copy: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.callout.weight(.medium))
            FullPath(label: label, path: path, copy: copy)
        }
    }
}

typealias AppSettingsPage = GeneralSettingsPage

struct GeneralSettingsPage: View {
    @ObservedObject var model: AppModel
    @ObservedObject var drafts: SettingsDrafts
    @State private var upgrading = false
    @State private var cliDraft = ""
    @State private var pathCopied = false

    private var activeCLIDir: String {
        let trimmed = cliDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? model.cliDirectory : trimmed
    }

    private var cliStatus: String {
        let path = URL(fileURLWithPath: activeCLIDir).appendingPathComponent("magic")
        if let cli = try? model.cliURL, path.resolvingSymlinksInPath() == cli { return "magic 命令已连接独立 CLI" }
        return FileManager.default.fileExists(atPath: path.path) ? "安装位置已被其他文件占用" : "此目录尚未安装 magic 命令"
    }

    private var installedTerminalsText: String {
        let list = TerminalLauncher.installedTerminals().map(\.title)
        return list.isEmpty ? "未检测到外部终端，将仅复制命令" : "已检测：\(list.joined(separator: " / "))"
    }

    var body: some View {
        let lang = model.language
        VStack(alignment: .leading, spacing: 20) {
            SettingsCard(title: L10n.t("界面与外观", "Language & Appearance", language: lang)) {
                Picker(L10n.t("界面语言", "Language", language: lang), selection: Binding(
                    get: { model.language },
                    set: { model.setLanguage($0) }
                )) {
                    ForEach(AppLanguage.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .accessibilityIdentifier("settings-language-picker")

                Picker(L10n.t("外观模式", "Appearance", language: lang), selection: Binding(
                    get: { model.appearance },
                    set: { model.setAppearance($0) }
                )) {
                    ForEach(AppAppearance.allCases, id: \.self) { Text($0.title(language: lang)).tag($0) }
                }
                .accessibilityIdentifier("settings-appearance-picker")
            }
            .id("appearance")

            SettingsCard(title: L10n.t("登录与通知", "Startup & Notifications", language: lang)) {
                HStack(alignment: .top, spacing: 14) {
                    MagicIcon(name: "power")
                    VStack(alignment: .leading, spacing: 5) {
                        Toggle(L10n.t("登录时打开 Magic Code", "Open Magic Code at Login", language: lang),
                               isOn: Binding(get: { model.loginStatus == .enabled }, set: { model.setLogin($0) }))
                            .disabled(!model.canChangeLogin)
                        Text("登录后保留菜单栏入口，随时查看正在进行的工作。").font(.caption).foregroundStyle(.secondary)
                        if model.loginStatus == .requiresApproval { Button("在系统设置中允许登录启动") { SMAppService.openSystemSettingsLoginItems() } }
                    }
                }
                Divider().padding(.vertical, 4)
                HStack(alignment: .top, spacing: 14) {
                    MagicIcon(name: "bell.badge")
                    VStack(alignment: .leading, spacing: 5) {
                        Toggle(L10n.t("提醒我", "Notifications", language: lang),
                               isOn: Binding(get: { model.notificationsEnabled }, set: { value in Task { await model.setNotifications(value) } }))
                            .disabled(!model.canChangeNotifications)
                        Text("需要答复、遇到问题或结果可查看时提醒。会话已在终端打开时不发系统提醒。").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        if model.notificationsEnabled { NotificationAuthorizationRow(notifications: model.notifications, openSettings: model.openNotificationSettings) }
                    }
                }
            }
            .toggleStyle(.switch)
            .id("notifications")

            SettingsCard(title: L10n.t("终端接回方式", "Terminal Resume", language: lang)) {
                Picker("首选终端", selection: Binding(
                    get: { model.preferredTerminal },
                    set: { model.setPreferredTerminal($0) }
                )) {
                    ForEach(PreferredTerminal.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .accessibilityIdentifier("settings-preferred-terminal")

                Picker("打开方式", selection: Binding(
                    get: { model.terminalOpenMode },
                    set: { model.setTerminalOpenMode($0) }
                )) {
                    ForEach(TerminalOpenMode.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .accessibilityIdentifier("settings-terminal-open-mode")

                Text("\(installedTerminalsText)\(model.preferredTerminal == .auto ? "（当前默认：\(model.resolvedPreferredTerminal.title)）" : "")")
                    .font(.caption).foregroundStyle(.secondary)

                HStack(spacing: 10) {
                    Button("检查「自动化」权限") { TerminalLauncher.openAutomationPrivacySettings() }
                    if model.terminalNeedsAutomationPermission {
                        MagicBadge(text: "需要「自动化」授权", color: MagicStyle.warning)
                    }
                }
            }
            .id("terminal-launcher")

            SettingsCard(title: L10n.t("magic 终端命令", "CLI Command", language: lang)) {
                HStack(alignment: .top, spacing: 14) {
                    MagicIcon(name: "terminal")
                    VStack(alignment: .leading, spacing: 6) {
                        Text(cliStatus).font(.callout.weight(.medium))
                        HStack(spacing: 8) {
                            TextField("安装目录", text: $cliDraft).textFieldStyle(.roundedBorder)
                                .accessibilityIdentifier("cli-directory")
                            Button("选择…") { settingsDirectory { cliDraft = $0.path } }
                        }
                        Text(URL(fileURLWithPath: activeCLIDir).appendingPathComponent("magic").path)
                            .font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary).textSelection(.enabled)
                        HStack(spacing: 8) {
                            Button("安装或修复命令") { model.installCLI(at: activeCLIDir) }
                                .buttonStyle(.borderedProminent)
                                .disabled(model.engineBusy || activeCLIDir.isEmpty)
                            Button("升级 CLI 与 Engine…") { upgrading = true }
                                .disabled(model.engineBusy || activeCLIDir.isEmpty)
                            Button(pathCopied ? "已复制 PATH" : "复制 PATH 配置") {
                                model.copyText("export PATH=\(TerminalCommand.quote(activeCLIDir)):\"$PATH\"")
                                pathCopied = true
                            }
                        }
                    }
                }
            }
            .id("cli")

            if let snapshot = model.settingsSnapshot {
                let currentMode = snapshot.configuration["inputMode"].text == "insert" ? "insert" : "queue"
                let voiceEnabled = snapshot.configuration["experimental"]["voice"].flag
                SettingsCard(title: L10n.t("输入与实验性功能", "Input & Experimental", language: lang)) {
                    Picker("忙时输入处理（inputMode）", selection: Binding(
                        get: { currentMode },
                        set: { value in
                            model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string(value)]), stamp: snapshot.preferencesStamp, key: "general-input-mode")
                        }
                    )) {
                        Text("队列按序发送（queue）").tag("queue")
                        Text("打断插入（insert）").tag("insert")
                    }
                    .disabled(model.settingsBusy)

                    Divider()

                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("右 ⌥ 语音输入（experimental.voice）").font(.callout.weight(.medium))
                            Text("实验性能力 · 当前仅保证 Ghostty 下右 Option 按键边界行为。").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button(voiceEnabled ? "已启用（点击关闭）" : "已关闭（点击启用）") {
                            model.applySettings(.object(["type": .string("prefs.set"), "voice": .bool(!voiceEnabled)]), stamp: snapshot.preferencesStamp, key: "general-voice")
                        }
                        .disabled(model.settingsBusy)
                    }
                    let voice = snapshot.configuration["voice"]
                    let key = "voice-config-" + snapshot.base
                    VoicePreferencesEditor(model: model, drafts: drafts, key: key,
                        draft: drafts.draft(key, voiceFormValue(voice), stamp: snapshot.preferencesStamp))
                }
                .id("experimental")
            }

            if let message = model.actionMessage { Text(message).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
        }
        .onAppear { cliDraft = model.cliDirectory }
        .onChange(of: model.cliDirectory) { _, newValue in cliDraft = newValue }
        .confirmationDialog("升级 CLI 与 Engine 到 App 所带版本 \(model.appVersionSummary)？", isPresented: $upgrading, titleVisibility: .visible) {
            Button("停止 Engine 并升级组件") { model.installCLI(at: activeCLIDir, upgrade: true) }
            Button("取消", role: .cancel) {}
        } message: {
            Text("此次明确替换 CLI 和 Engine。Engine 将先停止并完成工作资源收尾；配置和记录保留，升级后需要明确启动 Engine。")
        }
    }
}

func voiceFormValue(_ voice: SettingsValue) -> SettingsValue {
    let service = voice["openai"]
    return .object([
        "backend": voice.object["backend"] ?? .string("system"),
        "baseURL": .string(service["baseURL"].text), "model": .string(service["model"].text),
        "language": .string(service["language"].text),
        "timeoutMs": .string(service["timeoutMs"].number.map { String(Int($0)) } ?? ""),
        "keySource": service["keySource"]
    ])
}

func voiceFormAction(_ form: SettingsValue) -> SettingsValue {
    var config: SettingsValue = .object(["backend": form["backend"]])
    if form["backend"].text == "openai" {
        let timeout = form["timeoutMs"].text.trimmingCharacters(in: .whitespacesAndNewlines)
        var service: SettingsValue = .object([
            "baseURL": form["baseURL"], "model": form["model"], "language": form["language"],
            "timeoutMs": timeout.isEmpty ? .null : .number(Double(Int(timeout) ?? 0))
        ])
        if form["clearKey"].flag { service.put("apiKey", .null) }
        else if !form["apiKey"].text.isEmpty { service.put("apiKey", form["apiKey"]) }
        config.put("openai", service)
    }
    return .object(["type": .string("prefs.set"), "voiceConfig": config])
}

private struct VoicePreferencesEditor: View {
    @ObservedObject var model: AppModel
    let drafts: SettingsDrafts
    let key: String
    @ObservedObject var draft: SettingsDraft

    private func label(_ zh: String, _ en: String) -> String { L10n.t(zh, en, language: model.language) }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Picker(label("语音转写", "Transcription"), selection: draft.field("backend")) {
                Text(label("系统端侧", "On device")).tag("system")
                Text(label("OpenAI 兼容服务", "OpenAI-compatible service")).tag("openai")
            }
            if draft.value["backend"].text == "openai" {
                Text(label("录音将发送至下方服务。请填写包含版本路径的基础地址，例如 https://api.openai.com/v1。",
                           "Audio goes to this service. Include the version path, e.g. https://api.openai.com/v1."))
                    .font(.caption).foregroundStyle(.secondary)
                SettingText(title: label("服务基础地址", "Base URL"), value: draft.field("baseURL"))
                SettingText(title: label("转写模型", "Model"), value: draft.field("model"))
                if draft.value["keySource"].text == "config" {
                    Toggle(label("清除文件中的 API Key", "Clear saved API key"), isOn: draft.flag("clearKey"))
                    Text(label("留空保留已保存的密钥。修改地址后，原密钥会自动清除。",
                               "Leave blank to keep the saved key. Changing the address clears it."))
                        .font(.caption).foregroundStyle(.secondary)
                } else if draft.value["keySource"].text == "env" {
                    Text(label("伴侣面板检测到环境变量 MAGIC_VOICE_API_KEY。", "The companion detected MAGIC_VOICE_API_KEY."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                SecureField(label("新 API Key（可选）", "New API key (optional)"), text: draft.field("apiKey"))
                    .textFieldStyle(.roundedBorder).disabled(draft.value["clearKey"].flag)
                    .accessibilityIdentifier("settings-voice-key")
                Text(label("未保存密钥时，CLI 使用 MAGIC_VOICE_API_KEY，未设置则不鉴权。.zshrc 中的变量仅对终端命令生效。",
                           "Without a saved key, the CLI uses MAGIC_VOICE_API_KEY or no authentication. Variables from .zshrc only apply in the terminal."))
                    .font(.caption).foregroundStyle(.secondary)
                SettingText(title: label("语言（留空自动检测）", "Language (blank for auto-detect)"), value: draft.field("language"))
                SettingText(title: label("超时毫秒数（1000–300000，默认 30000）", "Timeout in ms (1000–300000, default 30000)"), value: draft.field("timeoutMs"))
            }
        }
        .disabled(model.settingsBusy)
        if draft.dirty {
            DraftFooter(model: model, draft: draft, key: key,
                boundary: label("保存后下次录音生效。切回系统端侧将保留已保存的服务配置。",
                                "Applies to the next recording. On-device mode keeps saved service settings."),
                cancel: { drafts.discard(key) },
                action: { voiceFormAction(draft.value) }, isPreferences: true)
        }
    }
}
