// 由 bun scripts/codegen-swift-protocol.ts 从 @magic/protocol 生成。

let WIRE_MESSAGE_BUDGET_BYTES = 8388608

public let NATIVE_PROTOCOL: Double = 5
public let COMPANION_PATH = "/magic/companion"
public let NEARBY_PAIR_PATH = "/magic/pair"

public struct CompanionRequestCompanionPushRegister: Codable, Hashable, Sendable {
    public var request: String
    public var token: String?
    public init(request: String, token: String? = nil) {
        self.request = request
        self.token = token
    }
}

public struct CompanionRequestCompanionSettingsRead: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public init(request: String, nodeId: String? = nil) {
        self.request = request
        self.nodeId = nodeId
    }
}

public enum SettingsActionDiagnosticsSetSource: String, CaseIterable, Codable, Hashable, Sendable {
    case app = "app"
    case cli = "cli"
}

public enum SettingsActionDiagnosticsSetLogLevel: String, CaseIterable, Codable, Hashable, Sendable {
    case error = "error"
    case warn = "warn"
    case info = "info"
    case debug = "debug"
    case trace = "trace"
}

public struct SettingsActionDiagnosticsSet: Codable, Hashable, Sendable {
    public var source: SettingsActionDiagnosticsSetSource?
    public var debugMode: Bool?
    public var logLevel: SettingsActionDiagnosticsSetLogLevel?
    public init(source: SettingsActionDiagnosticsSetSource? = nil, debugMode: Bool? = nil, logLevel: SettingsActionDiagnosticsSetLogLevel? = nil) {
        self.source = source
        self.debugMode = debugMode
        self.logLevel = logLevel
    }
}

public enum ModelProtocol: String, CaseIterable, Codable, Hashable, Sendable {
    case responses = "responses"
    case messages = "messages"
    case chatCompletions = "chat-completions"
}

public enum ProviderAuth: String, CaseIterable, Codable, Hashable, Sendable {
    case none = "none"
    case bearer = "bearer"
    case apiKey = "api-key"
}

public struct SettingsActionProviderSave: Codable, Hashable, Sendable {
    public var expectedStamp: String??
    public var `protocol`: ModelProtocol??
    public var auth: ProviderAuth?
    public var provider: String
    public var vendor: String?
    public var name: String?
    public var region: String?
    public var baseURL: String?
    public var apiKey: String?
    public init(expectedStamp: String?? = nil, `protocol`: ModelProtocol?? = nil, auth: ProviderAuth? = nil, provider: String, vendor: String? = nil, name: String? = nil, region: String? = nil, baseURL: String? = nil, apiKey: String? = nil) {
        self.expectedStamp = expectedStamp
        self.`protocol` = `protocol`
        self.auth = auth
        self.provider = provider
        self.vendor = vendor
        self.name = name
        self.region = region
        self.baseURL = baseURL
        self.apiKey = apiKey
    }
    private enum CodingKeys: String, CodingKey { case expectedStamp, `protocol`, auth, provider, vendor, name, region, baseURL, apiKey }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.expectedStamp = c.contains(.expectedStamp) ? .some(try c.decode(String?.self, forKey: .expectedStamp)) : nil
        self.`protocol` = c.contains(.`protocol`) ? .some(try c.decode(ModelProtocol?.self, forKey: .`protocol`)) : nil
        self.auth = try c.decodeIfPresent(ProviderAuth.self, forKey: .auth)
        self.provider = try c.decode(String.self, forKey: .provider)
        self.vendor = try c.decodeIfPresent(String.self, forKey: .vendor)
        self.name = try c.decodeIfPresent(String.self, forKey: .name)
        self.region = try c.decodeIfPresent(String.self, forKey: .region)
        self.baseURL = try c.decodeIfPresent(String.self, forKey: .baseURL)
        self.apiKey = try c.decodeIfPresent(String.self, forKey: .apiKey)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(self.expectedStamp, forKey: .expectedStamp)
        try c.encodeIfPresent(self.`protocol`, forKey: .`protocol`)
        try c.encodeIfPresent(self.auth, forKey: .auth)
        try c.encode(self.provider, forKey: .provider)
        try c.encodeIfPresent(self.vendor, forKey: .vendor)
        try c.encodeIfPresent(self.name, forKey: .name)
        try c.encodeIfPresent(self.region, forKey: .region)
        try c.encodeIfPresent(self.baseURL, forKey: .baseURL)
        try c.encodeIfPresent(self.apiKey, forKey: .apiKey)
    }
}

public struct SettingsActionProviderRemove: Codable, Hashable, Sendable {
    public var provider: String
    public init(provider: String) {
        self.provider = provider
    }
}

public enum ModelChoice: String, CaseIterable, Codable, Hashable, Sendable {
    case cantrip = "cantrip"
    case spell = "spell"
    case arcane = "arcane"
}

public struct SettingsActionModelConfigure: Codable, Hashable, Sendable {
    public var expectedStamp: String??
    public var choice: ModelChoice
    public var provider: String
    public var model: String
    public var initialize: Bool?
    public init(expectedStamp: String?? = nil, choice: ModelChoice, provider: String, model: String, initialize: Bool? = nil) {
        self.expectedStamp = expectedStamp
        self.choice = choice
        self.provider = provider
        self.model = model
        self.initialize = initialize
    }
    private enum CodingKeys: String, CodingKey { case expectedStamp, choice, provider, model, initialize }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.expectedStamp = c.contains(.expectedStamp) ? .some(try c.decode(String?.self, forKey: .expectedStamp)) : nil
        self.choice = try c.decode(ModelChoice.self, forKey: .choice)
        self.provider = try c.decode(String.self, forKey: .provider)
        self.model = try c.decode(String.self, forKey: .model)
        self.initialize = try c.decodeIfPresent(Bool.self, forKey: .initialize)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(self.expectedStamp, forKey: .expectedStamp)
        try c.encode(self.choice, forKey: .choice)
        try c.encode(self.provider, forKey: .provider)
        try c.encode(self.model, forKey: .model)
        try c.encodeIfPresent(self.initialize, forKey: .initialize)
    }
}

public struct SettingsActionModelDefaultTier: Codable, Hashable, Sendable {
    public var tier: ModelChoice
    public init(tier: ModelChoice) {
        self.tier = tier
    }
}

public struct SettingsActionWebConfigure: Codable, Hashable, Sendable {
    public var provider: String?
    public init(provider: String?) {
        self.provider = provider
    }
    private enum CodingKeys: String, CodingKey { case provider }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.provider = try c.decode(String?.self, forKey: .provider)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.provider, forKey: .provider)
    }
}

public struct SettingsActionModelClear: Codable, Hashable, Sendable {
    public var choice: String
    public init(choice: String) {
        self.choice = choice
    }
}

public enum ReasoningSupportDefault: String, CaseIterable, Codable, Hashable, Sendable {
    case on = "on"
    case off = "off"
}

public struct ReasoningSupportBudget: Codable, Hashable, Sendable {
    public var minTokens: Double?
    public var maxTokens: Double?
    public init(minTokens: Double? = nil, maxTokens: Double? = nil) {
        self.minTokens = minTokens
        self.maxTokens = maxTokens
    }
}

public struct ReasoningSupport: Codable, Hashable, Sendable {
    public var `default`: ReasoningSupportDefault?
    public var defaultLevel: String?
    public var levels: [String]?
    public var budget: ReasoningSupportBudget?
    public var disable: Bool?
    public init(`default`: ReasoningSupportDefault? = nil, defaultLevel: String? = nil, levels: [String]? = nil, budget: ReasoningSupportBudget? = nil, disable: Bool? = nil) {
        self.`default` = `default`
        self.defaultLevel = defaultLevel
        self.levels = levels
        self.budget = budget
        self.disable = disable
    }
}

public struct ModelLimits: Codable, Hashable, Sendable {
    public var maxInputTokens: Double?
    public var maxOutputTokens: Double?
    public var maxContextTokens: Double?
    public init(maxInputTokens: Double? = nil, maxOutputTokens: Double? = nil, maxContextTokens: Double? = nil) {
        self.maxInputTokens = maxInputTokens
        self.maxOutputTokens = maxOutputTokens
        self.maxContextTokens = maxContextTokens
    }
}

public struct ModelTraitsInlineThinking: Codable, Hashable, Sendable {
    public var tag: String
    public init(tag: String) {
        self.tag = tag
    }
}

public struct ModelTraits: Codable, Hashable, Sendable {
    public var inlineThinking: ModelTraitsInlineThinking?
    public init(inlineThinking: ModelTraitsInlineThinking? = nil) {
        self.inlineThinking = inlineThinking
    }
}

public struct ModelCapabilities: Codable, Hashable, Sendable {
    public var chat: Bool?
    public var image: Bool?
    public var tools: Bool?
    public init(chat: Bool? = nil, image: Bool? = nil, tools: Bool? = nil) {
        self.chat = chat
        self.image = image
        self.tools = tools
    }
}

public struct ProviderModelOverride: Codable, Hashable, Sendable {
    public var reasoningSupport: ReasoningSupport?
    public var limits: ModelLimits?
    public var traits: ModelTraits?
    public var capabilities: ModelCapabilities?
    public init(reasoningSupport: ReasoningSupport? = nil, limits: ModelLimits? = nil, traits: ModelTraits? = nil, capabilities: ModelCapabilities? = nil) {
        self.reasoningSupport = reasoningSupport
        self.limits = limits
        self.traits = traits
        self.capabilities = capabilities
    }
}

public struct SettingsActionModelOverride: Codable, Hashable, Sendable {
    public var provider: String
    public var model: String
    public var override: ProviderModelOverride?
    public init(provider: String, model: String, override: ProviderModelOverride?) {
        self.provider = provider
        self.model = model
        self.override = override
    }
    private enum CodingKeys: String, CodingKey { case provider, model, override }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.provider = try c.decode(String.self, forKey: .provider)
        self.model = try c.decode(String.self, forKey: .model)
        self.override = try c.decode(ProviderModelOverride?.self, forKey: .override)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.provider, forKey: .provider)
        try c.encode(self.model, forKey: .model)
        try c.encode(self.override, forKey: .override)
    }
}

public struct SettingsActionModelRefresh: Codable, Hashable, Sendable {
    public var provider: String
    public init(provider: String) {
        self.provider = provider
    }
}

public enum VoiceBackendMode: String, CaseIterable, Codable, Hashable, Sendable {
    case system = "system"
    case openai = "openai"
}

public struct VoiceConfigPatchOpenai: Codable, Hashable, Sendable {
    public var baseURL: String??
    public var model: String??
    public var apiKey: String??
    public var language: String??
    public var timeoutMs: Double??
    public init(baseURL: String?? = nil, model: String?? = nil, apiKey: String?? = nil, language: String?? = nil, timeoutMs: Double?? = nil) {
        self.baseURL = baseURL
        self.model = model
        self.apiKey = apiKey
        self.language = language
        self.timeoutMs = timeoutMs
    }
    private enum CodingKeys: String, CodingKey { case baseURL, model, apiKey, language, timeoutMs }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.baseURL = c.contains(.baseURL) ? .some(try c.decode(String?.self, forKey: .baseURL)) : nil
        self.model = c.contains(.model) ? .some(try c.decode(String?.self, forKey: .model)) : nil
        self.apiKey = c.contains(.apiKey) ? .some(try c.decode(String?.self, forKey: .apiKey)) : nil
        self.language = c.contains(.language) ? .some(try c.decode(String?.self, forKey: .language)) : nil
        self.timeoutMs = c.contains(.timeoutMs) ? .some(try c.decode(Double?.self, forKey: .timeoutMs)) : nil
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(self.baseURL, forKey: .baseURL)
        try c.encodeIfPresent(self.model, forKey: .model)
        try c.encodeIfPresent(self.apiKey, forKey: .apiKey)
        try c.encodeIfPresent(self.language, forKey: .language)
        try c.encodeIfPresent(self.timeoutMs, forKey: .timeoutMs)
    }
}

public struct VoiceConfigPatch: Codable, Hashable, Sendable {
    public var backend: VoiceBackendMode?
    public var openai: VoiceConfigPatchOpenai?
    public init(backend: VoiceBackendMode? = nil, openai: VoiceConfigPatchOpenai? = nil) {
        self.backend = backend
        self.openai = openai
    }
}

public enum StatusLineCell: String, CaseIterable, Codable, Hashable, Sendable {
    case session = "session"
    case model = "model"
    case reasoning = "reasoning"
    case context = "context"
    case workspace = "workspace"
    case branch = "branch"
}

public struct StatusLineConfig: Codable, Hashable, Sendable {
    public var cells: [StatusLineCell]
    public var color: Bool?
    public init(cells: [StatusLineCell], color: Bool? = nil) {
        self.cells = cells
        self.color = color
    }
}

public enum ThemePresetChoice: String, CaseIterable, Codable, Hashable, Sendable {
    case crispObsidian = "crisp-obsidian"
    case warmCarbon = "warm-carbon"
    case deepInk = "deep-ink"
}

public enum ThemeModeChoice: String, CaseIterable, Codable, Hashable, Sendable {
    case auto = "auto"
    case light = "light"
    case dark = "dark"
}

public struct ThemeConfig: Codable, Hashable, Sendable {
    public var preset: ThemePresetChoice?
    public var mode: ThemeModeChoice?
    public init(preset: ThemePresetChoice? = nil, mode: ThemeModeChoice? = nil) {
        self.preset = preset
        self.mode = mode
    }
}

public enum SpinnerStyle: String, CaseIterable, Codable, Hashable, Sendable {
    case off = "off"
    case starburst = "starburst"
    case dots = "dots"
    case breathe = "breathe"
}

public enum TurnDurationMode: String, CaseIterable, Codable, Hashable, Sendable {
    case elapsed = "elapsed"
    case active = "active"
}

public enum InputMode: String, CaseIterable, Codable, Hashable, Sendable {
    case queue = "queue"
    case insert = "insert"
}

public struct SettingsActionPrefsSet: Codable, Hashable, Sendable {
    public var voiceConfig: VoiceConfigPatch?
    public var statusLine: StatusLineConfig?
    public var theme: ThemeConfig?
    public var motionStyle: SpinnerStyle?
    public var turnDuration: TurnDurationMode?
    public var inputMode: InputMode?
    public var voice: Bool?
    public init(voiceConfig: VoiceConfigPatch? = nil, statusLine: StatusLineConfig? = nil, theme: ThemeConfig? = nil, motionStyle: SpinnerStyle? = nil, turnDuration: TurnDurationMode? = nil, inputMode: InputMode? = nil, voice: Bool? = nil) {
        self.voiceConfig = voiceConfig
        self.statusLine = statusLine
        self.theme = theme
        self.motionStyle = motionStyle
        self.turnDuration = turnDuration
        self.inputMode = inputMode
        self.voice = voice
    }
}

public struct McpStdioConfig: Codable, Hashable, Sendable {
    public var command: String
    public var args: [String]?
    public var env: [String: String]?
    public init(command: String, args: [String]? = nil, env: [String: String]? = nil) {
        self.command = command
        self.args = args
        self.env = env
    }
}

public struct McpHttpConfig: Codable, Hashable, Sendable {
    public var url: String
    public var headers: [String: String]?
    public init(url: String, headers: [String: String]? = nil) {
        self.url = url
        self.headers = headers
    }
}

public enum McpServerConfig: Codable, Hashable, Sendable {
    case mcpStdioConfig(McpStdioConfig)
    case mcpHttpConfig(McpHttpConfig)
    public init(from decoder: Decoder) throws {
        if let value = try? McpStdioConfig(from: decoder) { self = .mcpStdioConfig(value); return }
        self = .mcpHttpConfig(try McpHttpConfig(from: decoder))
    }
    public func encode(to encoder: Encoder) throws {
        switch self {
        case .mcpStdioConfig(let value): try value.encode(to: encoder)
        case .mcpHttpConfig(let value): try value.encode(to: encoder)
        }
    }
}

public struct SettingsActionMcpSave: Codable, Hashable, Sendable {
    public var name: String
    public var server: McpServerConfig
    public var secrets: [String: String?]
    public init(name: String, server: McpServerConfig, secrets: [String: String?]) {
        self.name = name
        self.server = server
        self.secrets = secrets
    }
}

public struct SettingsActionMcpRemove: Codable, Hashable, Sendable {
    public var name: String
    public init(name: String) {
        self.name = name
    }
}

public enum SettingsActionSourcesSetSource: String, CaseIterable, Codable, Hashable, Sendable {
    case rulesSources = "rules.sources"
    case rulesLinkSources = "rules.linkSources"
    case skillsSources = "skills.sources"
}

public struct SettingsActionSourcesSet: Codable, Hashable, Sendable {
    public var source: SettingsActionSourcesSetSource
    public var paths: [String]
    public init(source: SettingsActionSourcesSetSource, paths: [String]) {
        self.source = source
        self.paths = paths
    }
}

public struct ReasoningSettingLevel: Codable, Hashable, Sendable {
    public var level: String
    public init(level: String) {
        self.level = level
    }
}

public struct ReasoningSettingBudget: Codable, Hashable, Sendable {
    public var budgetTokens: Double
    public init(budgetTokens: Double) {
        self.budgetTokens = budgetTokens
    }
}

public enum ReasoningSetting: Codable, Hashable, Sendable {
    case `default`
    case off
    case level(ReasoningSettingLevel)
    case budget(ReasoningSettingBudget)
    private enum Tag: String, CodingKey { case mode }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .mode) {
        case "default": self = .`default`
        case "off": self = .off
        case "level": self = .level(try ReasoningSettingLevel(from: decoder))
        case "budget": self = .budget(try ReasoningSettingBudget(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .mode, in: c, debugDescription: "ReasoningSetting")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .`default`:
            try c.encode("default", forKey: .mode)
        case .off:
            try c.encode("off", forKey: .mode)
        case .level(let payload):
            try c.encode("level", forKey: .mode)
            try payload.encode(to: encoder)
        case .budget(let payload):
            try c.encode("budget", forKey: .mode)
            try payload.encode(to: encoder)
        }
    }
}

public struct ModelSwitchRequest: Codable, Hashable, Sendable {
    public var choice: ModelChoice?
    public var reasoning: ReasoningSetting?
    public init(choice: ModelChoice? = nil, reasoning: ReasoningSetting? = nil) {
        self.choice = choice
        self.reasoning = reasoning
    }
}

public struct AgentRoleConfig: Codable, Hashable, Sendable {
    public var name: String
    public var instructions: String
    public var guidanceFiles: [String]?
    public var skills: [String]?
    public var tools: [String]?
    public var model: ModelSwitchRequest?
    public init(name: String, instructions: String, guidanceFiles: [String]? = nil, skills: [String]? = nil, tools: [String]? = nil, model: ModelSwitchRequest? = nil) {
        self.name = name
        self.instructions = instructions
        self.guidanceFiles = guidanceFiles
        self.skills = skills
        self.tools = tools
        self.model = model
    }
}

public struct SettingsActionRoleSave: Codable, Hashable, Sendable {
    public var id: String
    public var role: AgentRoleConfig
    public init(id: String, role: AgentRoleConfig) {
        self.id = id
        self.role = role
    }
}

public struct SettingsActionRoleRemove: Codable, Hashable, Sendable {
    public var id: String
    public init(id: String) {
        self.id = id
    }
}

public struct SettingsActionWorkspaceSet: Codable, Hashable, Sendable {
    public var roots: [String]?
    public init(roots: [String]?) {
        self.roots = roots
    }
    private enum CodingKeys: String, CodingKey { case roots }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.roots = try c.decode([String]?.self, forKey: .roots)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.roots, forKey: .roots)
    }
}

public enum SettingsAction: Codable, Hashable, Sendable {
    case diagnosticsSet(SettingsActionDiagnosticsSet)
    case providerSave(SettingsActionProviderSave)
    case providerRemove(SettingsActionProviderRemove)
    case modelConfigure(SettingsActionModelConfigure)
    case modelDefaultTier(SettingsActionModelDefaultTier)
    case webConfigure(SettingsActionWebConfigure)
    case modelClear(SettingsActionModelClear)
    case modelOverride(SettingsActionModelOverride)
    case modelRefresh(SettingsActionModelRefresh)
    case prefsSet(SettingsActionPrefsSet)
    case mcpSave(SettingsActionMcpSave)
    case mcpRemove(SettingsActionMcpRemove)
    case sourcesSet(SettingsActionSourcesSet)
    case roleSave(SettingsActionRoleSave)
    case roleRemove(SettingsActionRoleRemove)
    case workspaceSet(SettingsActionWorkspaceSet)
    private enum Tag: String, CodingKey { case type }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .type) {
        case "diagnostics.set": self = .diagnosticsSet(try SettingsActionDiagnosticsSet(from: decoder))
        case "provider.save": self = .providerSave(try SettingsActionProviderSave(from: decoder))
        case "provider.remove": self = .providerRemove(try SettingsActionProviderRemove(from: decoder))
        case "model.configure": self = .modelConfigure(try SettingsActionModelConfigure(from: decoder))
        case "model.defaultTier": self = .modelDefaultTier(try SettingsActionModelDefaultTier(from: decoder))
        case "web.configure": self = .webConfigure(try SettingsActionWebConfigure(from: decoder))
        case "model.clear": self = .modelClear(try SettingsActionModelClear(from: decoder))
        case "model.override": self = .modelOverride(try SettingsActionModelOverride(from: decoder))
        case "model.refresh": self = .modelRefresh(try SettingsActionModelRefresh(from: decoder))
        case "prefs.set": self = .prefsSet(try SettingsActionPrefsSet(from: decoder))
        case "mcp.save": self = .mcpSave(try SettingsActionMcpSave(from: decoder))
        case "mcp.remove": self = .mcpRemove(try SettingsActionMcpRemove(from: decoder))
        case "sources.set": self = .sourcesSet(try SettingsActionSourcesSet(from: decoder))
        case "role.save": self = .roleSave(try SettingsActionRoleSave(from: decoder))
        case "role.remove": self = .roleRemove(try SettingsActionRoleRemove(from: decoder))
        case "workspace.set": self = .workspaceSet(try SettingsActionWorkspaceSet(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "SettingsAction")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .diagnosticsSet(let payload):
            try c.encode("diagnostics.set", forKey: .type)
            try payload.encode(to: encoder)
        case .providerSave(let payload):
            try c.encode("provider.save", forKey: .type)
            try payload.encode(to: encoder)
        case .providerRemove(let payload):
            try c.encode("provider.remove", forKey: .type)
            try payload.encode(to: encoder)
        case .modelConfigure(let payload):
            try c.encode("model.configure", forKey: .type)
            try payload.encode(to: encoder)
        case .modelDefaultTier(let payload):
            try c.encode("model.defaultTier", forKey: .type)
            try payload.encode(to: encoder)
        case .webConfigure(let payload):
            try c.encode("web.configure", forKey: .type)
            try payload.encode(to: encoder)
        case .modelClear(let payload):
            try c.encode("model.clear", forKey: .type)
            try payload.encode(to: encoder)
        case .modelOverride(let payload):
            try c.encode("model.override", forKey: .type)
            try payload.encode(to: encoder)
        case .modelRefresh(let payload):
            try c.encode("model.refresh", forKey: .type)
            try payload.encode(to: encoder)
        case .prefsSet(let payload):
            try c.encode("prefs.set", forKey: .type)
            try payload.encode(to: encoder)
        case .mcpSave(let payload):
            try c.encode("mcp.save", forKey: .type)
            try payload.encode(to: encoder)
        case .mcpRemove(let payload):
            try c.encode("mcp.remove", forKey: .type)
            try payload.encode(to: encoder)
        case .sourcesSet(let payload):
            try c.encode("sources.set", forKey: .type)
            try payload.encode(to: encoder)
        case .roleSave(let payload):
            try c.encode("role.save", forKey: .type)
            try payload.encode(to: encoder)
        case .roleRemove(let payload):
            try c.encode("role.remove", forKey: .type)
            try payload.encode(to: encoder)
        case .workspaceSet(let payload):
            try c.encode("workspace.set", forKey: .type)
            try payload.encode(to: encoder)
        }
    }
}

public struct CompanionRequestCompanionSettingsApply: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var action: SettingsAction
    public var stamp: String?
    public init(request: String, nodeId: String? = nil, action: SettingsAction, stamp: String?) {
        self.request = request
        self.nodeId = nodeId
        self.action = action
        self.stamp = stamp
    }
    private enum CodingKeys: String, CodingKey { case request, nodeId, action, stamp }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.request = try c.decode(String.self, forKey: .request)
        self.nodeId = try c.decodeIfPresent(String.self, forKey: .nodeId)
        self.action = try c.decode(SettingsAction.self, forKey: .action)
        self.stamp = try c.decode(String?.self, forKey: .stamp)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.request, forKey: .request)
        try c.encodeIfPresent(self.nodeId, forKey: .nodeId)
        try c.encode(self.action, forKey: .action)
        try c.encode(self.stamp, forKey: .stamp)
    }
}

public struct CompanionRequestCompanionSettingsSearch: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var query: String
    public init(request: String, nodeId: String? = nil, query: String) {
        self.request = request
        self.nodeId = nodeId
        self.query = query
    }
}

public struct CompanionRequestCompanionWorkspaceList: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public init(request: String, nodeId: String? = nil) {
        self.request = request
        self.nodeId = nodeId
    }
}

public struct ScheduleListCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var workspace: String?
    public init(requestId: String? = nil, workspace: String? = nil) {
        self.requestId = requestId
        self.workspace = workspace
    }
}

public enum ScheduleInboxStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case unread = "unread"
    case archived = "archived"
    case promoted = "promoted"
}

public struct ScheduleRunsCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var scheduleId: String?
    public var inboxStatus: ScheduleInboxStatus?
    public var limit: Double?
    public init(requestId: String? = nil, scheduleId: String? = nil, inboxStatus: ScheduleInboxStatus? = nil, limit: Double? = nil) {
        self.requestId = requestId
        self.scheduleId = scheduleId
        self.inboxStatus = inboxStatus
        self.limit = limit
    }
}

public struct ScheduleTriggerOnce: Codable, Hashable, Sendable {
    public var runAt: Double
    public init(runAt: Double) {
        self.runAt = runAt
    }
}

public struct ScheduleTriggerInterval: Codable, Hashable, Sendable {
    public var everyMs: Double
    public init(everyMs: Double) {
        self.everyMs = everyMs
    }
}

public struct ScheduleTriggerCron: Codable, Hashable, Sendable {
    public var expr: String
    public var timezone: String
    public init(expr: String, timezone: String) {
        self.expr = expr
        self.timezone = timezone
    }
}

public enum ScheduleTrigger: Codable, Hashable, Sendable {
    case once(ScheduleTriggerOnce)
    case interval(ScheduleTriggerInterval)
    case cron(ScheduleTriggerCron)
    private enum Tag: String, CodingKey { case kind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "once": self = .once(try ScheduleTriggerOnce(from: decoder))
        case "interval": self = .interval(try ScheduleTriggerInterval(from: decoder))
        case "cron": self = .cron(try ScheduleTriggerCron(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "ScheduleTrigger")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .once(let payload):
            try c.encode("once", forKey: .kind)
            try payload.encode(to: encoder)
        case .interval(let payload):
            try c.encode("interval", forKey: .kind)
            try payload.encode(to: encoder)
        case .cron(let payload):
            try c.encode("cron", forKey: .kind)
            try payload.encode(to: encoder)
        }
    }
}

public struct ScheduleCreateCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var title: String
    public var workspace: String
    public var prompt: String
    public var trigger: ScheduleTrigger
    public var model: ModelSwitchRequest?
    public init(requestId: String? = nil, title: String, workspace: String, prompt: String, trigger: ScheduleTrigger, model: ModelSwitchRequest? = nil) {
        self.requestId = requestId
        self.title = title
        self.workspace = workspace
        self.prompt = prompt
        self.trigger = trigger
        self.model = model
    }
}

public struct ScheduleUpdateCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var id: String
    public var title: String?
    public var workspace: String?
    public var prompt: String?
    public var trigger: ScheduleTrigger?
    public var model: ModelSwitchRequest?
    public init(requestId: String? = nil, id: String, title: String? = nil, workspace: String? = nil, prompt: String? = nil, trigger: ScheduleTrigger? = nil, model: ModelSwitchRequest? = nil) {
        self.requestId = requestId
        self.id = id
        self.title = title
        self.workspace = workspace
        self.prompt = prompt
        self.trigger = trigger
        self.model = model
    }
}

public struct SchedulePauseCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var id: String
    public init(requestId: String? = nil, id: String) {
        self.requestId = requestId
        self.id = id
    }
}

public struct ScheduleResumeCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var id: String
    public init(requestId: String? = nil, id: String) {
        self.requestId = requestId
        self.id = id
    }
}

public struct ScheduleDeleteCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var id: String
    public init(requestId: String? = nil, id: String) {
        self.requestId = requestId
        self.id = id
    }
}

public struct ScheduleRunNowCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var id: String
    public init(requestId: String? = nil, id: String) {
        self.requestId = requestId
        self.id = id
    }
}

public enum ScheduleInboxSetStatusCommandStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case unread = "unread"
    case archived = "archived"
}

public struct ScheduleInboxSetStatusCommand: Codable, Hashable, Sendable {
    public var requestId: String?
    public var runId: String
    public var status: ScheduleInboxSetStatusCommandStatus
    public init(requestId: String? = nil, runId: String, status: ScheduleInboxSetStatusCommandStatus) {
        self.requestId = requestId
        self.runId = runId
        self.status = status
    }
}

public enum ScheduleCommand: Codable, Hashable, Sendable {
    case scheduleList(ScheduleListCommand)
    case scheduleRuns(ScheduleRunsCommand)
    case scheduleCreate(ScheduleCreateCommand)
    case scheduleUpdate(ScheduleUpdateCommand)
    case schedulePause(SchedulePauseCommand)
    case scheduleResume(ScheduleResumeCommand)
    case scheduleDelete(ScheduleDeleteCommand)
    case scheduleRunNow(ScheduleRunNowCommand)
    case scheduleInboxSetStatus(ScheduleInboxSetStatusCommand)
    private enum Tag: String, CodingKey { case type }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .type) {
        case "schedule.list": self = .scheduleList(try ScheduleListCommand(from: decoder))
        case "schedule.runs": self = .scheduleRuns(try ScheduleRunsCommand(from: decoder))
        case "schedule.create": self = .scheduleCreate(try ScheduleCreateCommand(from: decoder))
        case "schedule.update": self = .scheduleUpdate(try ScheduleUpdateCommand(from: decoder))
        case "schedule.pause": self = .schedulePause(try SchedulePauseCommand(from: decoder))
        case "schedule.resume": self = .scheduleResume(try ScheduleResumeCommand(from: decoder))
        case "schedule.delete": self = .scheduleDelete(try ScheduleDeleteCommand(from: decoder))
        case "schedule.runNow": self = .scheduleRunNow(try ScheduleRunNowCommand(from: decoder))
        case "schedule.inbox.setStatus": self = .scheduleInboxSetStatus(try ScheduleInboxSetStatusCommand(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "ScheduleCommand")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .scheduleList(let payload):
            try c.encode("schedule.list", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleRuns(let payload):
            try c.encode("schedule.runs", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleCreate(let payload):
            try c.encode("schedule.create", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleUpdate(let payload):
            try c.encode("schedule.update", forKey: .type)
            try payload.encode(to: encoder)
        case .schedulePause(let payload):
            try c.encode("schedule.pause", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleResume(let payload):
            try c.encode("schedule.resume", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleDelete(let payload):
            try c.encode("schedule.delete", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleRunNow(let payload):
            try c.encode("schedule.runNow", forKey: .type)
            try payload.encode(to: encoder)
        case .scheduleInboxSetStatus(let payload):
            try c.encode("schedule.inbox.setStatus", forKey: .type)
            try payload.encode(to: encoder)
        }
    }
}

public struct CompanionRunCursor: Codable, Hashable, Sendable {
    public var startedAt: Double
    public var id: String
    public var nodeId: String?
    public init(startedAt: Double, id: String, nodeId: String? = nil) {
        self.startedAt = startedAt
        self.id = id
        self.nodeId = nodeId
    }
}

public struct CompanionRequestCompanionSchedule: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var command: ScheduleCommand
    public var after: CompanionRunCursor?
    public init(request: String, nodeId: String? = nil, command: ScheduleCommand, after: CompanionRunCursor? = nil) {
        self.request = request
        self.nodeId = nodeId
        self.command = command
        self.after = after
    }
}

public struct CompanionRequestCompanionReport: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var runId: String
    public init(request: String, nodeId: String? = nil, runId: String) {
        self.request = request
        self.nodeId = nodeId
        self.runId = runId
    }
}

public struct CompanionRequestCompanionHistory: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var session: String
    public var before: Double?
    public init(request: String, nodeId: String? = nil, session: String, before: Double? = nil) {
        self.request = request
        self.nodeId = nodeId
        self.session = session
        self.before = before
    }
}

public enum InputAnnotationKind: String, CaseIterable, Codable, Hashable, Sendable {
    case capability = "capability"
    case line = "line"
}

public struct InputAnnotation: Codable, Hashable, Sendable {
    public var at: Double
    public var length: Double
    public var kind: InputAnnotationKind
    public var label: String
    public init(at: Double, length: Double, kind: InputAnnotationKind, label: String) {
        self.at = at
        self.length = length
        self.kind = kind
        self.label = label
    }
}

public struct InputRefNote: Codable, Hashable, Sendable {
    public var at: Double
    public var marker: String
    public var source: String
    public var session: String
    public init(at: Double, marker: String, source: String, session: String) {
        self.at = at
        self.marker = marker
        self.source = source
        self.session = session
    }
}

public struct InputRefSession: Codable, Hashable, Sendable {
    public var at: Double
    public var marker: String
    public var source: String
    public var through: Double?
    public init(at: Double, marker: String, source: String, through: Double? = nil) {
        self.at = at
        self.marker = marker
        self.source = source
        self.through = through
    }
}

public struct InputRefSkill: Codable, Hashable, Sendable {
    public var at: Double
    public var marker: String
    public var name: String
    public var source: String
    public init(at: Double, marker: String, name: String, source: String) {
        self.at = at
        self.marker = marker
        self.name = name
        self.source = source
    }
}

public struct InputRefFile: Codable, Hashable, Sendable {
    public var at: Double
    public var marker: String
    public var source: String
    public var external: Bool?
    public init(at: Double, marker: String, source: String, external: Bool? = nil) {
        self.at = at
        self.marker = marker
        self.source = source
        self.external = external
    }
}

public struct InputRefDir: Codable, Hashable, Sendable {
    public var at: Double
    public var marker: String
    public var source: String
    public var external: Bool?
    public init(at: Double, marker: String, source: String, external: Bool? = nil) {
        self.at = at
        self.marker = marker
        self.source = source
        self.external = external
    }
}

public struct InputRefImage: Codable, Hashable, Sendable {
    public var at: Double
    public var marker: String
    public var source: String
    public var label: String
    public var name: String
    public var mime: String
    public var blob: String?
    public var data: String?
    public var external: Bool?
    public init(at: Double, marker: String, source: String, label: String, name: String, mime: String, blob: String? = nil, data: String? = nil, external: Bool? = nil) {
        self.at = at
        self.marker = marker
        self.source = source
        self.label = label
        self.name = name
        self.mime = mime
        self.blob = blob
        self.data = data
        self.external = external
    }
}

public enum InputRef: Codable, Hashable, Sendable {
    case note(InputRefNote)
    case session(InputRefSession)
    case skill(InputRefSkill)
    case file(InputRefFile)
    case dir(InputRefDir)
    case image(InputRefImage)
    private enum Tag: String, CodingKey { case kind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "note": self = .note(try InputRefNote(from: decoder))
        case "session": self = .session(try InputRefSession(from: decoder))
        case "skill": self = .skill(try InputRefSkill(from: decoder))
        case "file": self = .file(try InputRefFile(from: decoder))
        case "dir": self = .dir(try InputRefDir(from: decoder))
        case "image": self = .image(try InputRefImage(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "InputRef")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .note(let payload):
            try c.encode("note", forKey: .kind)
            try payload.encode(to: encoder)
        case .session(let payload):
            try c.encode("session", forKey: .kind)
            try payload.encode(to: encoder)
        case .skill(let payload):
            try c.encode("skill", forKey: .kind)
            try payload.encode(to: encoder)
        case .file(let payload):
            try c.encode("file", forKey: .kind)
            try payload.encode(to: encoder)
        case .dir(let payload):
            try c.encode("dir", forKey: .kind)
            try payload.encode(to: encoder)
        case .image(let payload):
            try c.encode("image", forKey: .kind)
            try payload.encode(to: encoder)
        }
    }
}

public struct CompanionInput: Codable, Hashable, Sendable {
    public var model: ModelSwitchRequest?
    public var insert: Bool?
    public var text: String
    public var annotations: [InputAnnotation]?
    public var refs: [InputRef]?
    public var goal: Bool?
    public init(model: ModelSwitchRequest? = nil, insert: Bool? = nil, text: String, annotations: [InputAnnotation]? = nil, refs: [InputRef]? = nil, goal: Bool? = nil) {
        self.model = model
        self.insert = insert
        self.text = text
        self.annotations = annotations
        self.refs = refs
        self.goal = goal
    }
}

public struct CompanionRequestCompanionSessionSubmit: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var session: String
    public var input: CompanionInput
    public init(request: String, nodeId: String? = nil, session: String, input: CompanionInput) {
        self.request = request
        self.nodeId = nodeId
        self.session = session
        self.input = input
    }
}

public struct CompanionRequestCompanionSessionCreate: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var workspace: String
    public var input: CompanionInput
    public init(request: String, nodeId: String? = nil, workspace: String, input: CompanionInput) {
        self.request = request
        self.nodeId = nodeId
        self.workspace = workspace
        self.input = input
    }
}

public struct CompanionRequestCompanionPathsList: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var query: String
    public var workspace: String
    public var session: String?
    public init(request: String, nodeId: String? = nil, query: String, workspace: String, session: String? = nil) {
        self.request = request
        self.nodeId = nodeId
        self.query = query
        self.workspace = workspace
        self.session = session
    }
}

public struct CompanionRequestCompanionSkillsList: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var workspace: String
    public var session: String?
    public init(request: String, nodeId: String? = nil, workspace: String, session: String? = nil) {
        self.request = request
        self.nodeId = nodeId
        self.workspace = workspace
        self.session = session
    }
}

public struct CompanionRequestCompanionModelList: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var session: String?
    public init(request: String, nodeId: String? = nil, session: String? = nil) {
        self.request = request
        self.nodeId = nodeId
        self.session = session
    }
}

public struct CompanionRequestCompanionModelSwitch: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var session: String
    public var model: ModelSwitchRequest
    public init(request: String, nodeId: String? = nil, session: String, model: ModelSwitchRequest) {
        self.request = request
        self.nodeId = nodeId
        self.session = session
        self.model = model
    }
}

public struct CompanionRequestCompanionCompact: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var session: String
    public init(request: String, nodeId: String? = nil, session: String) {
        self.request = request
        self.nodeId = nodeId
        self.session = session
    }
}

public struct CompanionRequestCompanionTurnInterrupt: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var session: String
    public init(request: String, nodeId: String? = nil, session: String) {
        self.request = request
        self.nodeId = nodeId
        self.session = session
    }
}

public struct CompanionRequestNativeMemory: Codable, Hashable, Sendable {
    public var request: String
    public var session: String
    public var nodeId: String?
    public var path: String?
    public var from: Double?
    public var lines: Double?
    public var cursor: String?
    public init(request: String, session: String, nodeId: String? = nil, path: String? = nil, from: Double? = nil, lines: Double? = nil, cursor: String? = nil) {
        self.request = request
        self.session = session
        self.nodeId = nodeId
        self.path = path
        self.from = from
        self.lines = lines
        self.cursor = cursor
    }
}

public struct MemorySource: Codable, Hashable, Sendable {
    public var session: String
    public var entry: Double
    public var part: Double?
    public var offset: Double?
    public init(session: String, entry: Double, part: Double? = nil, offset: Double? = nil) {
        self.session = session
        self.entry = entry
        self.part = part
        self.offset = offset
    }
}

public struct CompanionRequestNativeMemorySource: Codable, Hashable, Sendable {
    public var request: String
    public var session: String
    public var nodeId: String?
    public var source: MemorySource
    public var item: String?
    public var path: String?
    public var inputRef: String?
    public var limit: Double?
    public init(request: String, session: String, nodeId: String? = nil, source: MemorySource, item: String? = nil, path: String? = nil, inputRef: String? = nil, limit: Double? = nil) {
        self.request = request
        self.session = session
        self.nodeId = nodeId
        self.source = source
        self.item = item
        self.path = path
        self.inputRef = inputRef
        self.limit = limit
    }
}

public struct CompanionRequestNativeSessions: Codable, Hashable, Sendable {
    public var request: String
    public var nodeId: String?
    public var archived: Bool?
    public var workspace: [String]?
    public var search: String?
    public init(request: String, nodeId: String? = nil, archived: Bool? = nil, workspace: [String]? = nil, search: String? = nil) {
        self.request = request
        self.nodeId = nodeId
        self.archived = archived
        self.workspace = workspace
        self.search = search
    }
}

public enum SessionManagementAction: String, CaseIterable, Codable, Hashable, Sendable {
    case archive = "archive"
    case restore = "restore"
    case rename = "rename"
}

public struct SessionManagement: Codable, Hashable, Sendable {
    public var session: String
    public var action: SessionManagementAction
    public var title: String?
    public var nodeId: String?
    public init(session: String, action: SessionManagementAction, title: String? = nil, nodeId: String? = nil) {
        self.session = session
        self.action = action
        self.title = title
        self.nodeId = nodeId
    }
}

public struct CompanionRequestNativeSessionManage: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var items: [SessionManagement]
    public init(request: String, serviceInstance: String, items: [SessionManagement]) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.items = items
    }
}

public enum CompanionRequestHelloRole: String, CaseIterable, Codable, Hashable, Sendable {
    case observer = "observer"
}

public struct CompanionRequestHello: Codable, Hashable, Sendable {
    public var role: CompanionRequestHelloRole
    public var answersQuestions: Bool?
    public var `protocol`: Double
    public var version: String
    public var source: String
    public var base: String
    public init(role: CompanionRequestHelloRole = .observer, answersQuestions: Bool? = nil, `protocol`: Double, version: String, source: String, base: String) {
        self.role = role
        self.answersQuestions = answersQuestions
        self.`protocol` = `protocol`
        self.version = version
        self.source = source
        self.base = base
    }
}

public struct ServiceIdentity: Codable, Hashable, Sendable {
    public var `protocol`: Double
    public var version: String
    public var source: String
    public var serviceInstance: String
    public var base: String
    public var nodeId: String?
    public init(`protocol`: Double, version: String, source: String, serviceInstance: String, base: String, nodeId: String? = nil) {
        self.`protocol` = `protocol`
        self.version = version
        self.source = source
        self.serviceInstance = serviceInstance
        self.base = base
        self.nodeId = nodeId
    }
}

public struct CompanionRequestNativeEngineStop: Codable, Hashable, Sendable {
    public var request: String
    public var identity: ServiceIdentity
    public var idleOnly: Bool?
    public init(request: String, identity: ServiceIdentity, idleOnly: Bool? = nil) {
        self.request = request
        self.identity = identity
        self.idleOnly = idleOnly
    }
}

public struct CompanionRequestNativeRuntimeRead: Codable, Hashable, Sendable {
    public var request: String
    public init(request: String) {
        self.request = request
    }
}

public struct CompanionRequestNativeInspect: Codable, Hashable, Sendable {
    public var request: String
    public var session: String
    public var nodeId: String?
    public var notice: String?
    public init(request: String, session: String, nodeId: String? = nil, notice: String? = nil) {
        self.request = request
        self.session = session
        self.nodeId = nodeId
        self.notice = notice
    }
}

public struct CompanionRequestNativeStop: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var targetServiceInstance: String?
    public var session: String
    public var nodeId: String?
    public var gen: Double
    public init(request: String, serviceInstance: String, targetServiceInstance: String? = nil, session: String, nodeId: String? = nil, gen: Double) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.targetServiceInstance = targetServiceInstance
        self.session = session
        self.nodeId = nodeId
        self.gen = gen
    }
}

public struct CompanionRequestNativeRead: Codable, Hashable, Sendable {
    public var serviceInstance: String
    public var nodeId: String?
    public var ids: [String]
    public init(serviceInstance: String, nodeId: String? = nil, ids: [String]) {
        self.serviceInstance = serviceInstance
        self.nodeId = nodeId
        self.ids = ids
    }
}

public struct CompanionRequestNativeDelivered: Codable, Hashable, Sendable {
    public var serviceInstance: String
    public var nodeId: String?
    public var receiver: String?
    public var ids: [String]
    public init(serviceInstance: String, nodeId: String? = nil, receiver: String? = nil, ids: [String]) {
        self.serviceInstance = serviceInstance
        self.nodeId = nodeId
        self.receiver = receiver
        self.ids = ids
    }
}

public struct SecretAuthAnswer: Codable, Hashable, Sendable {
    public var requestId: String
    public var secret: String?
    public var cancelled: Bool?
    public init(requestId: String, secret: String? = nil, cancelled: Bool? = nil) {
        self.requestId = requestId
        self.secret = secret
        self.cancelled = cancelled
    }
}

public struct QuestionAnswerChoiceInputApprove: Codable, Hashable, Sendable {
    public var requestId: String
    public init(requestId: String) {
        self.requestId = requestId
    }
}

public struct QuestionAnswerChoiceInputFeedback: Codable, Hashable, Sendable {
    public var requestId: String
    public var text: String
    public init(requestId: String, text: String) {
        self.requestId = requestId
        self.text = text
    }
}

public enum QuestionAnswerChoiceInput: Codable, Hashable, Sendable {
    case approve(QuestionAnswerChoiceInputApprove)
    case feedback(QuestionAnswerChoiceInputFeedback)
    private enum Tag: String, CodingKey { case action }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .action) {
        case "approve": self = .approve(try QuestionAnswerChoiceInputApprove(from: decoder))
        case "feedback": self = .feedback(try QuestionAnswerChoiceInputFeedback(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .action, in: c, debugDescription: "QuestionAnswerChoiceInput")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .approve(let payload):
            try c.encode("approve", forKey: .action)
            try payload.encode(to: encoder)
        case .feedback(let payload):
            try c.encode("feedback", forKey: .action)
            try payload.encode(to: encoder)
        }
    }
}

public enum QuestionAnswer: Codable, Hashable, Sendable {
    case secretAuth(SecretAuthAnswer)
    case choiceInput(QuestionAnswerChoiceInput)
    private enum Tag: String, CodingKey { case kind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "secret-auth": self = .secretAuth(try SecretAuthAnswer(from: decoder))
        case "choice-input": self = .choiceInput(try QuestionAnswerChoiceInput(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "QuestionAnswer")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .secretAuth(let payload):
            try c.encode("secret-auth", forKey: .kind)
            try payload.encode(to: encoder)
        case .choiceInput(let payload):
            try c.encode("choice-input", forKey: .kind)
            try payload.encode(to: encoder)
        }
    }
}

public struct CompanionRequestNativeQuestionAnswer: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var nodeId: String?
    public var answer: QuestionAnswer
    public init(request: String, serviceInstance: String, nodeId: String? = nil, answer: QuestionAnswer) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.nodeId = nodeId
        self.answer = answer
    }
}

public enum CompanionRequestNativeGoalToggleAction: String, CaseIterable, Codable, Hashable, Sendable {
    case set = "set"
    case pause = "pause"
    case resume = "resume"
    case stop = "stop"
}

public struct CompanionRequestNativeGoalToggle: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var session: String
    public var nodeId: String?
    public var action: CompanionRequestNativeGoalToggleAction
    public var text: String?
    public init(request: String, serviceInstance: String, session: String, nodeId: String? = nil, action: CompanionRequestNativeGoalToggleAction, text: String? = nil) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.session = session
        self.nodeId = nodeId
        self.action = action
        self.text = text
    }
}

public struct ClusterActionCompanionIssue: Codable, Hashable, Sendable {
    public var name: String
    public var endpoint: String
    public init(name: String, endpoint: String) {
        self.name = name
        self.endpoint = endpoint
    }
}

public struct ClusterActionCompanionRevoke: Codable, Hashable, Sendable {
    public var id: String
    public init(id: String) {
        self.id = id
    }
}

public struct ClusterActionNearbyConfigure: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var hostName: String?
    public init(enabled: Bool, hostName: String? = nil) {
        self.enabled = enabled
        self.hostName = hostName
    }
}

public struct ClusterActionNearbyApprove: Codable, Hashable, Sendable {
    public var requestId: String
    public var endpoints: [String]
    public init(requestId: String, endpoints: [String]) {
        self.requestId = requestId
        self.endpoints = endpoints
    }
}

public struct ClusterActionNearbyReject: Codable, Hashable, Sendable {
    public var requestId: String
    public var reason: String?
    public init(requestId: String, reason: String? = nil) {
        self.requestId = requestId
        self.reason = reason
    }
}

public struct ClusterActionListenSet: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var host: String?
    public var port: Double?
    public init(enabled: Bool, host: String? = nil, port: Double? = nil) {
        self.enabled = enabled
        self.host = host
        self.port = port
    }
}

public struct ClusterActionInviteExport: Codable, Hashable, Sendable {
    public var suggestedEndpoint: String?
    public init(suggestedEndpoint: String? = nil) {
        self.suggestedEndpoint = suggestedEndpoint
    }
}

public struct ClusterInvite: Codable, Hashable, Sendable {
    public var version: Double
    public var nodeId: String
    public var publicKey: String
    public var certificate: String
    public var accessKey: String
    public var suggestedEndpoint: String?
    public init(version: Double, nodeId: String, publicKey: String, certificate: String, accessKey: String, suggestedEndpoint: String? = nil) {
        self.version = version
        self.nodeId = nodeId
        self.publicKey = publicKey
        self.certificate = certificate
        self.accessKey = accessKey
        self.suggestedEndpoint = suggestedEndpoint
    }
}

public enum ClusterActionInviteImportInvite: Codable, Hashable, Sendable {
    case string(String)
    case clusterInvite(ClusterInvite)
    public init(from decoder: Decoder) throws {
        if let value = try? String(from: decoder) { self = .string(value); return }
        self = .clusterInvite(try ClusterInvite(from: decoder))
    }
    public func encode(to encoder: Encoder) throws {
        switch self {
        case .string(let value): try value.encode(to: encoder)
        case .clusterInvite(let value): try value.encode(to: encoder)
        }
    }
}

public struct ClusterActionInviteImport: Codable, Hashable, Sendable {
    public var invite: ClusterActionInviteImportInvite
    public var endpoint: String?
    public var label: String?
    public init(invite: ClusterActionInviteImportInvite, endpoint: String? = nil, label: String? = nil) {
        self.invite = invite
        self.endpoint = endpoint
        self.label = label
    }
}

public struct ClusterActionPeerEndpoint: Codable, Hashable, Sendable {
    public var nodeId: String
    public var endpoint: String
    public var label: String?
    public init(nodeId: String, endpoint: String, label: String? = nil) {
        self.nodeId = nodeId
        self.endpoint = endpoint
        self.label = label
    }
}

public struct ClusterActionPeerEnabled: Codable, Hashable, Sendable {
    public var nodeId: String
    public var enabled: Bool
    public init(nodeId: String, enabled: Bool) {
        self.nodeId = nodeId
        self.enabled = enabled
    }
}

public struct ClusterActionPeerRemove: Codable, Hashable, Sendable {
    public var nodeId: String
    public init(nodeId: String) {
        self.nodeId = nodeId
    }
}

public struct ClusterActionReconnect: Codable, Hashable, Sendable {
    public var nodeId: String?
    public init(nodeId: String? = nil) {
        self.nodeId = nodeId
    }
}

public enum ClusterAction: Codable, Hashable, Sendable {
    case companionIssue(ClusterActionCompanionIssue)
    case companionRevoke(ClusterActionCompanionRevoke)
    case nearbyConfigure(ClusterActionNearbyConfigure)
    case nearbyApprove(ClusterActionNearbyApprove)
    case nearbyReject(ClusterActionNearbyReject)
    case listenSet(ClusterActionListenSet)
    case inviteExport(ClusterActionInviteExport)
    case inviteImport(ClusterActionInviteImport)
    case peerEndpoint(ClusterActionPeerEndpoint)
    case peerEnabled(ClusterActionPeerEnabled)
    case peerRemove(ClusterActionPeerRemove)
    case pairingReset
    case reconnect(ClusterActionReconnect)
    private enum Tag: String, CodingKey { case type }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .type) {
        case "companion.issue": self = .companionIssue(try ClusterActionCompanionIssue(from: decoder))
        case "companion.revoke": self = .companionRevoke(try ClusterActionCompanionRevoke(from: decoder))
        case "nearby.configure": self = .nearbyConfigure(try ClusterActionNearbyConfigure(from: decoder))
        case "nearby.approve": self = .nearbyApprove(try ClusterActionNearbyApprove(from: decoder))
        case "nearby.reject": self = .nearbyReject(try ClusterActionNearbyReject(from: decoder))
        case "listen.set": self = .listenSet(try ClusterActionListenSet(from: decoder))
        case "invite.export": self = .inviteExport(try ClusterActionInviteExport(from: decoder))
        case "invite.import": self = .inviteImport(try ClusterActionInviteImport(from: decoder))
        case "peer.endpoint": self = .peerEndpoint(try ClusterActionPeerEndpoint(from: decoder))
        case "peer.enabled": self = .peerEnabled(try ClusterActionPeerEnabled(from: decoder))
        case "peer.remove": self = .peerRemove(try ClusterActionPeerRemove(from: decoder))
        case "pairing.reset": self = .pairingReset
        case "reconnect": self = .reconnect(try ClusterActionReconnect(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "ClusterAction")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .companionIssue(let payload):
            try c.encode("companion.issue", forKey: .type)
            try payload.encode(to: encoder)
        case .companionRevoke(let payload):
            try c.encode("companion.revoke", forKey: .type)
            try payload.encode(to: encoder)
        case .nearbyConfigure(let payload):
            try c.encode("nearby.configure", forKey: .type)
            try payload.encode(to: encoder)
        case .nearbyApprove(let payload):
            try c.encode("nearby.approve", forKey: .type)
            try payload.encode(to: encoder)
        case .nearbyReject(let payload):
            try c.encode("nearby.reject", forKey: .type)
            try payload.encode(to: encoder)
        case .listenSet(let payload):
            try c.encode("listen.set", forKey: .type)
            try payload.encode(to: encoder)
        case .inviteExport(let payload):
            try c.encode("invite.export", forKey: .type)
            try payload.encode(to: encoder)
        case .inviteImport(let payload):
            try c.encode("invite.import", forKey: .type)
            try payload.encode(to: encoder)
        case .peerEndpoint(let payload):
            try c.encode("peer.endpoint", forKey: .type)
            try payload.encode(to: encoder)
        case .peerEnabled(let payload):
            try c.encode("peer.enabled", forKey: .type)
            try payload.encode(to: encoder)
        case .peerRemove(let payload):
            try c.encode("peer.remove", forKey: .type)
            try payload.encode(to: encoder)
        case .pairingReset:
            try c.encode("pairing.reset", forKey: .type)
        case .reconnect(let payload):
            try c.encode("reconnect", forKey: .type)
            try payload.encode(to: encoder)
        }
    }
}

public struct CompanionRequestNativeClusterAction: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var action: ClusterAction
    public init(request: String, serviceInstance: String, action: ClusterAction) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.action = action
    }
}

public enum CompanionRequest: Codable, Hashable, Sendable {
    case companionPushRegister(CompanionRequestCompanionPushRegister)
    case companionSettingsRead(CompanionRequestCompanionSettingsRead)
    case companionSettingsApply(CompanionRequestCompanionSettingsApply)
    case companionSettingsSearch(CompanionRequestCompanionSettingsSearch)
    case companionWorkspaceList(CompanionRequestCompanionWorkspaceList)
    case companionSchedule(CompanionRequestCompanionSchedule)
    case companionReport(CompanionRequestCompanionReport)
    case companionHistory(CompanionRequestCompanionHistory)
    case companionSessionSubmit(CompanionRequestCompanionSessionSubmit)
    case companionSessionCreate(CompanionRequestCompanionSessionCreate)
    case companionPathsList(CompanionRequestCompanionPathsList)
    case companionSkillsList(CompanionRequestCompanionSkillsList)
    case companionModelList(CompanionRequestCompanionModelList)
    case companionModelSwitch(CompanionRequestCompanionModelSwitch)
    case companionCompact(CompanionRequestCompanionCompact)
    case companionTurnInterrupt(CompanionRequestCompanionTurnInterrupt)
    case nativeMemory(CompanionRequestNativeMemory)
    case nativeMemorySource(CompanionRequestNativeMemorySource)
    case nativeSessions(CompanionRequestNativeSessions)
    case nativeSessionManage(CompanionRequestNativeSessionManage)
    case hello(CompanionRequestHello)
    case nativeEngineStop(CompanionRequestNativeEngineStop)
    case nativeRefresh
    case nativeRuntimeRead(CompanionRequestNativeRuntimeRead)
    case nativeInspect(CompanionRequestNativeInspect)
    case nativeStop(CompanionRequestNativeStop)
    case nativeRead(CompanionRequestNativeRead)
    case nativeDelivered(CompanionRequestNativeDelivered)
    case nativeQuestionAnswer(CompanionRequestNativeQuestionAnswer)
    case nativeGoalToggle(CompanionRequestNativeGoalToggle)
    case nativeClusterAction(CompanionRequestNativeClusterAction)
    private enum Tag: String, CodingKey { case t }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .t) {
        case "companion.push.register": self = .companionPushRegister(try CompanionRequestCompanionPushRegister(from: decoder))
        case "companion.settings.read": self = .companionSettingsRead(try CompanionRequestCompanionSettingsRead(from: decoder))
        case "companion.settings.apply": self = .companionSettingsApply(try CompanionRequestCompanionSettingsApply(from: decoder))
        case "companion.settings.search": self = .companionSettingsSearch(try CompanionRequestCompanionSettingsSearch(from: decoder))
        case "companion.workspace.list": self = .companionWorkspaceList(try CompanionRequestCompanionWorkspaceList(from: decoder))
        case "companion.schedule": self = .companionSchedule(try CompanionRequestCompanionSchedule(from: decoder))
        case "companion.report": self = .companionReport(try CompanionRequestCompanionReport(from: decoder))
        case "companion.history": self = .companionHistory(try CompanionRequestCompanionHistory(from: decoder))
        case "companion.session.submit": self = .companionSessionSubmit(try CompanionRequestCompanionSessionSubmit(from: decoder))
        case "companion.session.create": self = .companionSessionCreate(try CompanionRequestCompanionSessionCreate(from: decoder))
        case "companion.paths.list": self = .companionPathsList(try CompanionRequestCompanionPathsList(from: decoder))
        case "companion.skills.list": self = .companionSkillsList(try CompanionRequestCompanionSkillsList(from: decoder))
        case "companion.model.list": self = .companionModelList(try CompanionRequestCompanionModelList(from: decoder))
        case "companion.model.switch": self = .companionModelSwitch(try CompanionRequestCompanionModelSwitch(from: decoder))
        case "companion.compact": self = .companionCompact(try CompanionRequestCompanionCompact(from: decoder))
        case "companion.turn.interrupt": self = .companionTurnInterrupt(try CompanionRequestCompanionTurnInterrupt(from: decoder))
        case "native.memory": self = .nativeMemory(try CompanionRequestNativeMemory(from: decoder))
        case "native.memory.source": self = .nativeMemorySource(try CompanionRequestNativeMemorySource(from: decoder))
        case "native.sessions": self = .nativeSessions(try CompanionRequestNativeSessions(from: decoder))
        case "native.session.manage": self = .nativeSessionManage(try CompanionRequestNativeSessionManage(from: decoder))
        case "hello": self = .hello(try CompanionRequestHello(from: decoder))
        case "native.engine.stop": self = .nativeEngineStop(try CompanionRequestNativeEngineStop(from: decoder))
        case "native.refresh": self = .nativeRefresh
        case "native.runtime.read": self = .nativeRuntimeRead(try CompanionRequestNativeRuntimeRead(from: decoder))
        case "native.inspect": self = .nativeInspect(try CompanionRequestNativeInspect(from: decoder))
        case "native.stop": self = .nativeStop(try CompanionRequestNativeStop(from: decoder))
        case "native.read": self = .nativeRead(try CompanionRequestNativeRead(from: decoder))
        case "native.delivered": self = .nativeDelivered(try CompanionRequestNativeDelivered(from: decoder))
        case "native.question.answer": self = .nativeQuestionAnswer(try CompanionRequestNativeQuestionAnswer(from: decoder))
        case "native.goal.toggle": self = .nativeGoalToggle(try CompanionRequestNativeGoalToggle(from: decoder))
        case "native.cluster.action": self = .nativeClusterAction(try CompanionRequestNativeClusterAction(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .t, in: c, debugDescription: "CompanionRequest")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .companionPushRegister(let payload):
            try c.encode("companion.push.register", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSettingsRead(let payload):
            try c.encode("companion.settings.read", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSettingsApply(let payload):
            try c.encode("companion.settings.apply", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSettingsSearch(let payload):
            try c.encode("companion.settings.search", forKey: .t)
            try payload.encode(to: encoder)
        case .companionWorkspaceList(let payload):
            try c.encode("companion.workspace.list", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSchedule(let payload):
            try c.encode("companion.schedule", forKey: .t)
            try payload.encode(to: encoder)
        case .companionReport(let payload):
            try c.encode("companion.report", forKey: .t)
            try payload.encode(to: encoder)
        case .companionHistory(let payload):
            try c.encode("companion.history", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSessionSubmit(let payload):
            try c.encode("companion.session.submit", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSessionCreate(let payload):
            try c.encode("companion.session.create", forKey: .t)
            try payload.encode(to: encoder)
        case .companionPathsList(let payload):
            try c.encode("companion.paths.list", forKey: .t)
            try payload.encode(to: encoder)
        case .companionSkillsList(let payload):
            try c.encode("companion.skills.list", forKey: .t)
            try payload.encode(to: encoder)
        case .companionModelList(let payload):
            try c.encode("companion.model.list", forKey: .t)
            try payload.encode(to: encoder)
        case .companionModelSwitch(let payload):
            try c.encode("companion.model.switch", forKey: .t)
            try payload.encode(to: encoder)
        case .companionCompact(let payload):
            try c.encode("companion.compact", forKey: .t)
            try payload.encode(to: encoder)
        case .companionTurnInterrupt(let payload):
            try c.encode("companion.turn.interrupt", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeMemory(let payload):
            try c.encode("native.memory", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeMemorySource(let payload):
            try c.encode("native.memory.source", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeSessions(let payload):
            try c.encode("native.sessions", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeSessionManage(let payload):
            try c.encode("native.session.manage", forKey: .t)
            try payload.encode(to: encoder)
        case .hello(let payload):
            try c.encode("hello", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeEngineStop(let payload):
            try c.encode("native.engine.stop", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeRefresh:
            try c.encode("native.refresh", forKey: .t)
        case .nativeRuntimeRead(let payload):
            try c.encode("native.runtime.read", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeInspect(let payload):
            try c.encode("native.inspect", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeStop(let payload):
            try c.encode("native.stop", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeRead(let payload):
            try c.encode("native.read", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeDelivered(let payload):
            try c.encode("native.delivered", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeQuestionAnswer(let payload):
            try c.encode("native.question.answer", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeGoalToggle(let payload):
            try c.encode("native.goal.toggle", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeClusterAction(let payload):
            try c.encode("native.cluster.action", forKey: .t)
            try payload.encode(to: encoder)
        }
    }
    public var request: String? {
        switch self {
        case .companionPushRegister(let payload): payload.request
        case .companionSettingsRead(let payload): payload.request
        case .companionSettingsApply(let payload): payload.request
        case .companionSettingsSearch(let payload): payload.request
        case .companionWorkspaceList(let payload): payload.request
        case .companionSchedule(let payload): payload.request
        case .companionReport(let payload): payload.request
        case .companionHistory(let payload): payload.request
        case .companionSessionSubmit(let payload): payload.request
        case .companionSessionCreate(let payload): payload.request
        case .companionPathsList(let payload): payload.request
        case .companionSkillsList(let payload): payload.request
        case .companionModelList(let payload): payload.request
        case .companionModelSwitch(let payload): payload.request
        case .companionCompact(let payload): payload.request
        case .companionTurnInterrupt(let payload): payload.request
        case .nativeMemory(let payload): payload.request
        case .nativeMemorySource(let payload): payload.request
        case .nativeSessions(let payload): payload.request
        case .nativeSessionManage(let payload): payload.request
        case .hello: nil
        case .nativeEngineStop(let payload): payload.request
        case .nativeRefresh: nil
        case .nativeRuntimeRead(let payload): payload.request
        case .nativeInspect(let payload): payload.request
        case .nativeStop(let payload): payload.request
        case .nativeRead: nil
        case .nativeDelivered: nil
        case .nativeQuestionAnswer(let payload): payload.request
        case .nativeGoalToggle(let payload): payload.request
        case .nativeClusterAction(let payload): payload.request
        }
    }
}

public struct SettingsSnapshotSources: Codable, Hashable, Sendable {
    public var source: String
    public var path: String
    public var resolved: String
    public var problem: String?
    public init(source: String, path: String, resolved: String, problem: String? = nil) {
        self.source = source
        self.path = path
        self.resolved = resolved
        self.problem = problem
    }
}

public struct SettingsSnapshot: Codable, Hashable, Sendable {
    public var configPath: String
    public var base: String
    public var stamp: String?
    public var configuration: [String: JSONValue]
    public var catalog: [JSONValue]
    public var vendors: [JSONValue]
    public var sources: [SettingsSnapshotSources]
    public init(configPath: String, base: String, stamp: String?, configuration: [String: JSONValue], catalog: [JSONValue], vendors: [JSONValue], sources: [SettingsSnapshotSources]) {
        self.configPath = configPath
        self.base = base
        self.stamp = stamp
        self.configuration = configuration
        self.catalog = catalog
        self.vendors = vendors
        self.sources = sources
    }
    private enum CodingKeys: String, CodingKey { case configPath, base, stamp, configuration, catalog, vendors, sources }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.configPath = try c.decode(String.self, forKey: .configPath)
        self.base = try c.decode(String.self, forKey: .base)
        self.stamp = try c.decode(String?.self, forKey: .stamp)
        self.configuration = try c.decode([String: JSONValue].self, forKey: .configuration)
        self.catalog = try c.decode([JSONValue].self, forKey: .catalog)
        self.vendors = try c.decode([JSONValue].self, forKey: .vendors)
        self.sources = try c.decode([SettingsSnapshotSources].self, forKey: .sources)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.configPath, forKey: .configPath)
        try c.encode(self.base, forKey: .base)
        try c.encode(self.stamp, forKey: .stamp)
        try c.encode(self.configuration, forKey: .configuration)
        try c.encode(self.catalog, forKey: .catalog)
        try c.encode(self.vendors, forKey: .vendors)
        try c.encode(self.sources, forKey: .sources)
    }
}

public struct MotionConfig: Codable, Hashable, Sendable {
    public var style: SpinnerStyle?
    public init(style: SpinnerStyle? = nil) {
        self.style = style
    }
}

public struct ExperimentalConfig: Codable, Hashable, Sendable {
    public var voice: Bool?
    public init(voice: Bool? = nil) {
        self.voice = voice
    }
}

public enum VoiceOpenAIPublicConfigKeySource: String, CaseIterable, Codable, Hashable, Sendable {
    case none = "none"
    case config = "config"
    case env = "env"
}

public struct VoiceOpenAIPublicConfig: Codable, Hashable, Sendable {
    public var baseURL: String?
    public var model: String?
    public var language: String?
    public var timeoutMs: Double?
    public var keyConfigured: Bool
    public var keySource: VoiceOpenAIPublicConfigKeySource
    public init(baseURL: String? = nil, model: String? = nil, language: String? = nil, timeoutMs: Double? = nil, keyConfigured: Bool, keySource: VoiceOpenAIPublicConfigKeySource) {
        self.baseURL = baseURL
        self.model = model
        self.language = language
        self.timeoutMs = timeoutMs
        self.keyConfigured = keyConfigured
        self.keySource = keySource
    }
}

public struct VoicePublicConfig: Codable, Hashable, Sendable {
    public var backend: VoiceBackendMode
    public var openai: VoiceOpenAIPublicConfig
    public init(backend: VoiceBackendMode, openai: VoiceOpenAIPublicConfig) {
        self.backend = backend
        self.openai = openai
    }
}

public struct PublicPreferences: Codable, Hashable, Sendable {
    public var statusLine: StatusLineConfig?
    public var theme: ThemeConfig?
    public var motion: MotionConfig?
    public var turnDuration: TurnDurationMode?
    public var inputMode: InputMode?
    public var experimental: ExperimentalConfig?
    public var voice: VoicePublicConfig?
    public init(statusLine: StatusLineConfig? = nil, theme: ThemeConfig? = nil, motion: MotionConfig? = nil, turnDuration: TurnDurationMode? = nil, inputMode: InputMode? = nil, experimental: ExperimentalConfig? = nil, voice: VoicePublicConfig? = nil) {
        self.statusLine = statusLine
        self.theme = theme
        self.motion = motion
        self.turnDuration = turnDuration
        self.inputMode = inputMode
        self.experimental = experimental
        self.voice = voice
    }
}

public enum CompanionWorkspaceSource: String, CaseIterable, Codable, Hashable, Sendable {
    case recent = "recent"
    case configured = "configured"
    case home = "home"
}

public struct CompanionWorkspace: Codable, Hashable, Sendable {
    public var path: String
    public var label: String
    public var source: CompanionWorkspaceSource
    public var lastUsedAt: Double?
    public var sessionCount: Double?
    public var nodeId: String?
    public var nodeName: String
    public init(path: String, label: String, source: CompanionWorkspaceSource, lastUsedAt: Double? = nil, sessionCount: Double? = nil, nodeId: String? = nil, nodeName: String) {
        self.path = path
        self.label = label
        self.source = source
        self.lastUsedAt = lastUsedAt
        self.sessionCount = sessionCount
        self.nodeId = nodeId
        self.nodeName = nodeName
    }
}

public enum ScheduleStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case active = "active"
    case paused = "paused"
    case completed = "completed"
    case faulted = "faulted"
}

public enum ScheduleRunFinalOutcome: String, CaseIterable, Codable, Hashable, Sendable {
    case succeeded = "succeeded"
    case failed = "failed"
    case interrupted = "interrupted"
}

public enum ScheduleRunOutcome: String, CaseIterable, Codable, Hashable, Sendable {
    case running = "running"
    case succeeded = "succeeded"
    case failed = "failed"
    case interrupted = "interrupted"
}

public struct CompanionScheduleRecent: Codable, Hashable, Sendable {
    public var id: String
    public var startedAt: Double
    public var endedAt: Double?
    public var outcome: ScheduleRunOutcome
    public var inboxStatus: ScheduleInboxStatus
    public init(id: String, startedAt: Double, endedAt: Double?, outcome: ScheduleRunOutcome, inboxStatus: ScheduleInboxStatus) {
        self.id = id
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.outcome = outcome
        self.inboxStatus = inboxStatus
    }
    private enum CodingKeys: String, CodingKey { case id, startedAt, endedAt, outcome, inboxStatus }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.startedAt = try c.decode(Double.self, forKey: .startedAt)
        self.endedAt = try c.decode(Double?.self, forKey: .endedAt)
        self.outcome = try c.decode(ScheduleRunOutcome.self, forKey: .outcome)
        self.inboxStatus = try c.decode(ScheduleInboxStatus.self, forKey: .inboxStatus)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.id, forKey: .id)
        try c.encode(self.startedAt, forKey: .startedAt)
        try c.encode(self.endedAt, forKey: .endedAt)
        try c.encode(self.outcome, forKey: .outcome)
        try c.encode(self.inboxStatus, forKey: .inboxStatus)
    }
}

public struct CompanionSchedule: Codable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var workspace: String
    public var prompt: String
    public var trigger: ScheduleTrigger
    public var model: ModelSwitchRequest?
    public var status: ScheduleStatus
    public var consecutiveFailures: Double
    public var nextRunAt: Double?
    public var lastRunAt: Double?
    public var lastRunOutcome: ScheduleRunFinalOutcome?
    public var lastRunSummary: String?
    public var createdAt: Double
    public var updatedAt: Double
    public var nodeId: String?
    public var nodeName: String
    public var recent: [CompanionScheduleRecent]?
    public init(id: String, title: String, workspace: String, prompt: String, trigger: ScheduleTrigger, model: ModelSwitchRequest? = nil, status: ScheduleStatus, consecutiveFailures: Double, nextRunAt: Double?, lastRunAt: Double?, lastRunOutcome: ScheduleRunFinalOutcome?, lastRunSummary: String?, createdAt: Double, updatedAt: Double, nodeId: String? = nil, nodeName: String, recent: [CompanionScheduleRecent]? = nil) {
        self.id = id
        self.title = title
        self.workspace = workspace
        self.prompt = prompt
        self.trigger = trigger
        self.model = model
        self.status = status
        self.consecutiveFailures = consecutiveFailures
        self.nextRunAt = nextRunAt
        self.lastRunAt = lastRunAt
        self.lastRunOutcome = lastRunOutcome
        self.lastRunSummary = lastRunSummary
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.recent = recent
    }
    private enum CodingKeys: String, CodingKey { case id, title, workspace, prompt, trigger, model, status, consecutiveFailures, nextRunAt, lastRunAt, lastRunOutcome, lastRunSummary, createdAt, updatedAt, nodeId, nodeName, recent }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.workspace = try c.decode(String.self, forKey: .workspace)
        self.prompt = try c.decode(String.self, forKey: .prompt)
        self.trigger = try c.decode(ScheduleTrigger.self, forKey: .trigger)
        self.model = try c.decodeIfPresent(ModelSwitchRequest.self, forKey: .model)
        self.status = try c.decode(ScheduleStatus.self, forKey: .status)
        self.consecutiveFailures = try c.decode(Double.self, forKey: .consecutiveFailures)
        self.nextRunAt = try c.decode(Double?.self, forKey: .nextRunAt)
        self.lastRunAt = try c.decode(Double?.self, forKey: .lastRunAt)
        self.lastRunOutcome = try c.decode(ScheduleRunFinalOutcome?.self, forKey: .lastRunOutcome)
        self.lastRunSummary = try c.decode(String?.self, forKey: .lastRunSummary)
        self.createdAt = try c.decode(Double.self, forKey: .createdAt)
        self.updatedAt = try c.decode(Double.self, forKey: .updatedAt)
        self.nodeId = try c.decodeIfPresent(String.self, forKey: .nodeId)
        self.nodeName = try c.decode(String.self, forKey: .nodeName)
        self.recent = try c.decodeIfPresent([CompanionScheduleRecent].self, forKey: .recent)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.id, forKey: .id)
        try c.encode(self.title, forKey: .title)
        try c.encode(self.workspace, forKey: .workspace)
        try c.encode(self.prompt, forKey: .prompt)
        try c.encode(self.trigger, forKey: .trigger)
        try c.encodeIfPresent(self.model, forKey: .model)
        try c.encode(self.status, forKey: .status)
        try c.encode(self.consecutiveFailures, forKey: .consecutiveFailures)
        try c.encode(self.nextRunAt, forKey: .nextRunAt)
        try c.encode(self.lastRunAt, forKey: .lastRunAt)
        try c.encode(self.lastRunOutcome, forKey: .lastRunOutcome)
        try c.encode(self.lastRunSummary, forKey: .lastRunSummary)
        try c.encode(self.createdAt, forKey: .createdAt)
        try c.encode(self.updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(self.nodeId, forKey: .nodeId)
        try c.encode(self.nodeName, forKey: .nodeName)
        try c.encodeIfPresent(self.recent, forKey: .recent)
    }
}

public struct CompanionReport: Codable, Hashable, Sendable {
    public var id: String
    public var scheduleId: String
    public var sessionId: String
    public var scheduledFor: Double
    public var startedAt: Double
    public var endedAt: Double?
    public var outcome: ScheduleRunOutcome
    public var summary: String?
    public var error: String?
    public var inboxStatus: ScheduleInboxStatus
    public var promotedAt: Double?
    public var finalEntryId: Double?
    public var modelChoice: ModelChoice?
    public var modelProvider: String?
    public var modelName: String?
    public var nodeId: String?
    public var nodeName: String
    public var title: String
    public var workspace: String
    public var faulted: Bool?
    public init(id: String, scheduleId: String, sessionId: String, scheduledFor: Double, startedAt: Double, endedAt: Double?, outcome: ScheduleRunOutcome, summary: String?, error: String?, inboxStatus: ScheduleInboxStatus, promotedAt: Double?, finalEntryId: Double? = nil, modelChoice: ModelChoice? = nil, modelProvider: String? = nil, modelName: String? = nil, nodeId: String? = nil, nodeName: String, title: String, workspace: String, faulted: Bool? = nil) {
        self.id = id
        self.scheduleId = scheduleId
        self.sessionId = sessionId
        self.scheduledFor = scheduledFor
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.outcome = outcome
        self.summary = summary
        self.error = error
        self.inboxStatus = inboxStatus
        self.promotedAt = promotedAt
        self.finalEntryId = finalEntryId
        self.modelChoice = modelChoice
        self.modelProvider = modelProvider
        self.modelName = modelName
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.title = title
        self.workspace = workspace
        self.faulted = faulted
    }
    private enum CodingKeys: String, CodingKey { case id, scheduleId, sessionId, scheduledFor, startedAt, endedAt, outcome, summary, error, inboxStatus, promotedAt, finalEntryId, modelChoice, modelProvider, modelName, nodeId, nodeName, title, workspace, faulted }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.scheduleId = try c.decode(String.self, forKey: .scheduleId)
        self.sessionId = try c.decode(String.self, forKey: .sessionId)
        self.scheduledFor = try c.decode(Double.self, forKey: .scheduledFor)
        self.startedAt = try c.decode(Double.self, forKey: .startedAt)
        self.endedAt = try c.decode(Double?.self, forKey: .endedAt)
        self.outcome = try c.decode(ScheduleRunOutcome.self, forKey: .outcome)
        self.summary = try c.decode(String?.self, forKey: .summary)
        self.error = try c.decode(String?.self, forKey: .error)
        self.inboxStatus = try c.decode(ScheduleInboxStatus.self, forKey: .inboxStatus)
        self.promotedAt = try c.decode(Double?.self, forKey: .promotedAt)
        self.finalEntryId = try c.decodeIfPresent(Double.self, forKey: .finalEntryId)
        self.modelChoice = try c.decodeIfPresent(ModelChoice.self, forKey: .modelChoice)
        self.modelProvider = try c.decodeIfPresent(String.self, forKey: .modelProvider)
        self.modelName = try c.decodeIfPresent(String.self, forKey: .modelName)
        self.nodeId = try c.decodeIfPresent(String.self, forKey: .nodeId)
        self.nodeName = try c.decode(String.self, forKey: .nodeName)
        self.title = try c.decode(String.self, forKey: .title)
        self.workspace = try c.decode(String.self, forKey: .workspace)
        self.faulted = try c.decodeIfPresent(Bool.self, forKey: .faulted)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.id, forKey: .id)
        try c.encode(self.scheduleId, forKey: .scheduleId)
        try c.encode(self.sessionId, forKey: .sessionId)
        try c.encode(self.scheduledFor, forKey: .scheduledFor)
        try c.encode(self.startedAt, forKey: .startedAt)
        try c.encode(self.endedAt, forKey: .endedAt)
        try c.encode(self.outcome, forKey: .outcome)
        try c.encode(self.summary, forKey: .summary)
        try c.encode(self.error, forKey: .error)
        try c.encode(self.inboxStatus, forKey: .inboxStatus)
        try c.encode(self.promotedAt, forKey: .promotedAt)
        try c.encodeIfPresent(self.finalEntryId, forKey: .finalEntryId)
        try c.encodeIfPresent(self.modelChoice, forKey: .modelChoice)
        try c.encodeIfPresent(self.modelProvider, forKey: .modelProvider)
        try c.encodeIfPresent(self.modelName, forKey: .modelName)
        try c.encodeIfPresent(self.nodeId, forKey: .nodeId)
        try c.encode(self.nodeName, forKey: .nodeName)
        try c.encode(self.title, forKey: .title)
        try c.encode(self.workspace, forKey: .workspace)
        try c.encodeIfPresent(self.faulted, forKey: .faulted)
    }
}

public struct RichSpan: Codable, Hashable, Sendable {
    public var text: String
    public var bold: Bool?
    public var italic: Bool?
    public var strike: Bool?
    public var code: Bool?
    public var href: String?
    public init(text: String, bold: Bool? = nil, italic: Bool? = nil, strike: Bool? = nil, code: Bool? = nil, href: String? = nil) {
        self.text = text
        self.bold = bold
        self.italic = italic
        self.strike = strike
        self.code = code
        self.href = href
    }
}

public struct RichBlockProse: Codable, Hashable, Sendable {
    public var spans: [RichSpan]
    public init(spans: [RichSpan]) {
        self.spans = spans
    }
}

public struct RichBlockHeading: Codable, Hashable, Sendable {
    public var depth: Double
    public var spans: [RichSpan]
    public init(depth: Double, spans: [RichSpan]) {
        self.depth = depth
        self.spans = spans
    }
}

public struct RichBlockList: Codable, Hashable, Sendable {
    public var depth: Double
    public var ordinal: Double?
    public var checked: Bool?
    public var spans: [RichSpan]
    public init(depth: Double, ordinal: Double? = nil, checked: Bool? = nil, spans: [RichSpan]) {
        self.depth = depth
        self.ordinal = ordinal
        self.checked = checked
        self.spans = spans
    }
}

public struct RichBlockCallout: Codable, Hashable, Sendable {
    public var spans: [RichSpan]
    public init(spans: [RichSpan]) {
        self.spans = spans
    }
}

public enum RichTokenRole: String, CaseIterable, Codable, Hashable, Sendable {
    case string = "string"
    case number = "number"
    case function = "function"
    case type = "type"
    case keyword = "keyword"
    case comment = "comment"
    case variable = "variable"
    case `operator` = "operator"
    case plain = "plain"
}

public struct RichToken: Codable, Hashable, Sendable {
    public var text: String
    public var role: RichTokenRole
    public var changed: Bool?
    public init(text: String, role: RichTokenRole, changed: Bool? = nil) {
        self.text = text
        self.role = role
        self.changed = changed
    }
}

public struct RichBlockCode: Codable, Hashable, Sendable {
    public var language: String
    public var lines: [[RichToken]]
    public init(language: String, lines: [[RichToken]]) {
        self.language = language
        self.lines = lines
    }
}

public enum RichDiffLineKind: String, CaseIterable, Codable, Hashable, Sendable {
    case context = "context"
    case add = "add"
    case del = "del"
    case hunk = "hunk"
    case meta = "meta"
}

public struct RichDiffLine: Codable, Hashable, Sendable {
    public var kind: RichDiffLineKind
    public var row: Double
    public var oldLine: Double?
    public var newLine: Double?
    public var tokens: [RichToken]
    public init(kind: RichDiffLineKind, row: Double, oldLine: Double? = nil, newLine: Double? = nil, tokens: [RichToken]) {
        self.kind = kind
        self.row = row
        self.oldLine = oldLine
        self.newLine = newLine
        self.tokens = tokens
    }
}

public struct FilePatch: Codable, Hashable, Sendable {
    public var path: String?
    public var added: Double?
    public var removed: Double?
    public var truncated: Bool?
    public var lines: [RichDiffLine]
    public init(path: String? = nil, added: Double? = nil, removed: Double? = nil, truncated: Bool? = nil, lines: [RichDiffLine]) {
        self.path = path
        self.added = added
        self.removed = removed
        self.truncated = truncated
        self.lines = lines
    }
}

public struct RichBlockDiff: Codable, Hashable, Sendable {
    public var patch: FilePatch
    public init(patch: FilePatch) {
        self.patch = patch
    }
}

public struct RichBlockTable: Codable, Hashable, Sendable {
    public var rows: [[[RichSpan]]]
    public init(rows: [[[RichSpan]]]) {
        self.rows = rows
    }
}

public struct RichNode: Codable, Hashable, Sendable {
    public var label: String
    public var shape: String
    public var x: Double
    public var y: Double
    public var width: Double
    public var height: Double
    public init(label: String, shape: String, x: Double, y: Double, width: Double, height: Double) {
        self.label = label
        self.shape = shape
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public struct RichPoint: Codable, Hashable, Sendable {
    public var x: Double
    public var y: Double
    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

public enum RichEdgeStyle: String, CaseIterable, Codable, Hashable, Sendable {
    case solid = "solid"
    case dotted = "dotted"
    case thick = "thick"
}

public struct RichEdge: Codable, Hashable, Sendable {
    public var points: [RichPoint]
    public var label: String?
    public var labelAt: RichPoint?
    public var style: RichEdgeStyle
    public var hasArrowStart: Bool
    public var hasArrowEnd: Bool
    public init(points: [RichPoint], label: String? = nil, labelAt: RichPoint? = nil, style: RichEdgeStyle, hasArrowStart: Bool, hasArrowEnd: Bool) {
        self.points = points
        self.label = label
        self.labelAt = labelAt
        self.style = style
        self.hasArrowStart = hasArrowStart
        self.hasArrowEnd = hasArrowEnd
    }
}

public struct RichDiagram: Codable, Hashable, Sendable {
    public var width: Double
    public var height: Double
    public var nodes: [RichNode]
    public var edges: [RichEdge]
    public init(width: Double, height: Double, nodes: [RichNode], edges: [RichEdge]) {
        self.width = width
        self.height = height
        self.nodes = nodes
        self.edges = edges
    }
}

public struct RichBlockDiagram: Codable, Hashable, Sendable {
    public var diagram: RichDiagram
    public init(diagram: RichDiagram) {
        self.diagram = diagram
    }
}

public enum RichBlock: Codable, Hashable, Sendable {
    case prose(RichBlockProse)
    case heading(RichBlockHeading)
    case list(RichBlockList)
    case callout(RichBlockCallout)
    case rule
    case code(RichBlockCode)
    case diff(RichBlockDiff)
    case table(RichBlockTable)
    case diagram(RichBlockDiagram)
    private enum Tag: String, CodingKey { case kind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "prose": self = .prose(try RichBlockProse(from: decoder))
        case "heading": self = .heading(try RichBlockHeading(from: decoder))
        case "list": self = .list(try RichBlockList(from: decoder))
        case "callout": self = .callout(try RichBlockCallout(from: decoder))
        case "rule": self = .rule
        case "code": self = .code(try RichBlockCode(from: decoder))
        case "diff": self = .diff(try RichBlockDiff(from: decoder))
        case "table": self = .table(try RichBlockTable(from: decoder))
        case "diagram": self = .diagram(try RichBlockDiagram(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "RichBlock")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .prose(let payload):
            try c.encode("prose", forKey: .kind)
            try payload.encode(to: encoder)
        case .heading(let payload):
            try c.encode("heading", forKey: .kind)
            try payload.encode(to: encoder)
        case .list(let payload):
            try c.encode("list", forKey: .kind)
            try payload.encode(to: encoder)
        case .callout(let payload):
            try c.encode("callout", forKey: .kind)
            try payload.encode(to: encoder)
        case .rule:
            try c.encode("rule", forKey: .kind)
        case .code(let payload):
            try c.encode("code", forKey: .kind)
            try payload.encode(to: encoder)
        case .diff(let payload):
            try c.encode("diff", forKey: .kind)
            try payload.encode(to: encoder)
        case .table(let payload):
            try c.encode("table", forKey: .kind)
            try payload.encode(to: encoder)
        case .diagram(let payload):
            try c.encode("diagram", forKey: .kind)
            try payload.encode(to: encoder)
        }
    }
}

public enum RichEntryKind: String, CaseIterable, Codable, Hashable, Sendable {
    case user = "user"
    case assistant = "assistant"
    case notice = "notice"
    case handoff = "handoff"
    case local = "local"
    case agentMessage = "agent-message"
    case summary = "summary"
    case activity = "activity"
}

public struct RichRef: Codable, Hashable, Sendable {
    public var kind: String
    public var label: String
    public init(kind: String, label: String) {
        self.kind = kind
        self.label = label
    }
}

public struct RichStep: Codable, Hashable, Sendable {
    public var id: Double
    public var name: String
    public var detail: String
    public var ok: Bool?
    public var notExecuted: Bool?
    public var elapsedMs: Double?
    public var output: String?
    public init(id: Double, name: String, detail: String, ok: Bool? = nil, notExecuted: Bool? = nil, elapsedMs: Double? = nil, output: String? = nil) {
        self.id = id
        self.name = name
        self.detail = detail
        self.ok = ok
        self.notExecuted = notExecuted
        self.elapsedMs = elapsedMs
        self.output = output
    }
}

public struct RichActivity: Codable, Hashable, Sendable {
    public var steps: [RichStep]
    public var inspections: Double
    public var tests: Double
    public var elapsedMs: Double?
    public var failed: Bool
    public init(steps: [RichStep], inspections: Double, tests: Double, elapsedMs: Double? = nil, failed: Bool) {
        self.steps = steps
        self.inspections = inspections
        self.tests = tests
        self.elapsedMs = elapsedMs
        self.failed = failed
    }
}

public struct RichEntry: Codable, Hashable, Sendable {
    public var id: Double
    public var kind: RichEntryKind
    public var blocks: [RichBlock]
    public var reasoning: String?
    public var reasoningMs: Double?
    public var refs: [RichRef]?
    public var sender: String?
    public var activity: RichActivity?
    public init(id: Double, kind: RichEntryKind, blocks: [RichBlock], reasoning: String? = nil, reasoningMs: Double? = nil, refs: [RichRef]? = nil, sender: String? = nil, activity: RichActivity? = nil) {
        self.id = id
        self.kind = kind
        self.blocks = blocks
        self.reasoning = reasoning
        self.reasoningMs = reasoningMs
        self.refs = refs
        self.sender = sender
        self.activity = activity
    }
}

public enum PathCatalogRowKind: String, CaseIterable, Codable, Hashable, Sendable {
    case file = "file"
    case directory = "directory"
}

public struct PathCatalogRow: Codable, Hashable, Sendable {
    public var path: String
    public var display: String
    public var kind: PathCatalogRowKind
    public var external: Bool
    public init(path: String, display: String, kind: PathCatalogRowKind, external: Bool) {
        self.path = path
        self.display = display
        self.kind = kind
        self.external = external
    }
}

public struct CompanionResultPaths: Codable, Hashable, Sendable {
    public var query: String
    public var rows: [PathCatalogRow]
    public var note: String?
    public init(query: String, rows: [PathCatalogRow], note: String? = nil) {
        self.query = query
        self.rows = rows
        self.note = note
    }
}

public enum SkillCatalogRowSource: String, CaseIterable, Codable, Hashable, Sendable {
    case configured = "configured"
    case user = "user"
    case project = "project"
}

public enum SkillCatalogRowOrigin: String, CaseIterable, Codable, Hashable, Sendable {
    case magic = "magic"
    case agents = "agents"
}

public struct SkillCatalogRow: Codable, Hashable, Sendable {
    public var name: String
    public var description: String
    public var path: String
    public var label: String
    public var source: SkillCatalogRowSource
    public var origin: SkillCatalogRowOrigin
    public init(name: String, description: String, path: String, label: String, source: SkillCatalogRowSource, origin: SkillCatalogRowOrigin) {
        self.name = name
        self.description = description
        self.path = path
        self.label = label
        self.source = source
        self.origin = origin
    }
}

public enum SkillProblemRowKind: String, CaseIterable, Codable, Hashable, Sendable {
    case error = "error"
    case choice = "choice"
}

public struct SkillProblemRow: Codable, Hashable, Sendable {
    public var path: String
    public var message: String
    public var kind: SkillProblemRowKind
    public init(path: String, message: String, kind: SkillProblemRowKind) {
        self.path = path
        self.message = message
        self.kind = kind
    }
}

public struct CompanionResultSkills: Codable, Hashable, Sendable {
    public var skills: [SkillCatalogRow]
    public var problems: [SkillProblemRow]
    public var note: String?
    public init(skills: [SkillCatalogRow], problems: [SkillProblemRow], note: String? = nil) {
        self.skills = skills
        self.problems = problems
        self.note = note
    }
}

public struct ModelInfoMetadata: Codable, Hashable, Sendable {
    public var provider: String
    public var updatedAt: String?
    public init(provider: String, updatedAt: String? = nil) {
        self.provider = provider
        self.updatedAt = updatedAt
    }
}

public struct ModelInfo: Codable, Hashable, Sendable {
    public var metadata: ModelInfoMetadata?
    public var id: String
    public var name: String?
    public var description: String?
    public var capabilities: ModelCapabilities?
    public var limits: ModelLimits?
    public var reasoning: ReasoningSupport?
    public var traits: ModelTraits?
    public init(metadata: ModelInfoMetadata? = nil, id: String, name: String? = nil, description: String? = nil, capabilities: ModelCapabilities? = nil, limits: ModelLimits? = nil, reasoning: ReasoningSupport? = nil, traits: ModelTraits? = nil) {
        self.metadata = metadata
        self.id = id
        self.name = name
        self.description = description
        self.capabilities = capabilities
        self.limits = limits
        self.reasoning = reasoning
        self.traits = traits
    }
}

public struct ModelCatalogRowMetadata: Codable, Hashable, Sendable {
    public var fetchedAt: Double?
    public var stale: Bool
    public var failure: String?
    public init(fetchedAt: Double? = nil, stale: Bool, failure: String? = nil) {
        self.fetchedAt = fetchedAt
        self.stale = stale
        self.failure = failure
    }
}

public enum ModelCatalogRowKeySource: String, CaseIterable, Codable, Hashable, Sendable {
    case none = "none"
    case config = "config"
    case env = "env"
}

public struct ModelInfoSnapshot: Codable, Hashable, Sendable {
    public var provider: String
    public var scope: String
    public var fetchedAt: Double
    public var models: [ModelInfo]
    public init(provider: String, scope: String, fetchedAt: Double, models: [ModelInfo]) {
        self.provider = provider
        self.scope = scope
        self.fetchedAt = fetchedAt
        self.models = models
    }
}

public struct ModelFetchFailure: Codable, Hashable, Sendable {
    public var at: Double
    public var reason: String
    public init(at: Double, reason: String) {
        self.at = at
        self.reason = reason
    }
}

public struct ModelInfoRead: Codable, Hashable, Sendable {
    public var snapshot: ModelInfoSnapshot?
    public var stale: Bool?
    public var refreshing: Bool?
    public var failure: ModelFetchFailure?
    public init(snapshot: ModelInfoSnapshot? = nil, stale: Bool? = nil, refreshing: Bool? = nil, failure: ModelFetchFailure? = nil) {
        self.snapshot = snapshot
        self.stale = stale
        self.refreshing = refreshing
        self.failure = failure
    }
}

public struct ModelCatalogRow: Codable, Hashable, Sendable {
    public var modelInfo: [String: ModelInfo]?
    public var metadata: ModelCatalogRowMetadata?
    public var effectiveReasoning: [String: ReasoningSupport]?
    public var `protocol`: ModelProtocol?
    public var auth: ProviderAuth?
    public var modelOverrides: [String: ProviderModelOverride]?
    public var provider: String
    public var name: String?
    public var vendor: String?
    public var region: String?
    public var baseURL: String?
    public var keySource: ModelCatalogRowKeySource?
    public var cache: ModelInfoRead?
    public init(modelInfo: [String: ModelInfo]? = nil, metadata: ModelCatalogRowMetadata? = nil, effectiveReasoning: [String: ReasoningSupport]? = nil, `protocol`: ModelProtocol? = nil, auth: ProviderAuth? = nil, modelOverrides: [String: ProviderModelOverride]? = nil, provider: String, name: String? = nil, vendor: String? = nil, region: String? = nil, baseURL: String? = nil, keySource: ModelCatalogRowKeySource? = nil, cache: ModelInfoRead? = nil) {
        self.modelInfo = modelInfo
        self.metadata = metadata
        self.effectiveReasoning = effectiveReasoning
        self.`protocol` = `protocol`
        self.auth = auth
        self.modelOverrides = modelOverrides
        self.provider = provider
        self.name = name
        self.vendor = vendor
        self.region = region
        self.baseURL = baseURL
        self.keySource = keySource
        self.cache = cache
    }
}

public struct ModelSelectionRef: Codable, Hashable, Sendable {
    public var `protocol`: ModelProtocol
    public var endpoint: String
    public var reasoning: ReasoningSetting?
    public var choice: ModelChoice
    public var provider: String
    public var model: String
    public init(`protocol`: ModelProtocol, endpoint: String, reasoning: ReasoningSetting? = nil, choice: ModelChoice, provider: String, model: String) {
        self.`protocol` = `protocol`
        self.endpoint = endpoint
        self.reasoning = reasoning
        self.choice = choice
        self.provider = provider
        self.model = model
    }
}

public struct ModelRef: Codable, Hashable, Sendable {
    public var provider: String
    public var model: String
    public init(provider: String, model: String) {
        self.provider = provider
        self.model = model
    }
}

public struct CompanionResultModelsConfiguredModels: Codable, Hashable, Sendable {
    public var cantrip: ModelRef?
    public var spell: ModelRef?
    public var arcane: ModelRef?
    public init(cantrip: ModelRef? = nil, spell: ModelRef? = nil, arcane: ModelRef? = nil) {
        self.cantrip = cantrip
        self.spell = spell
        self.arcane = arcane
    }
}

public struct CompanionResultModels: Codable, Hashable, Sendable {
    public var saved: Bool?
    public var stamp: String??
    public var entries: [ModelCatalogRow]
    public var current: ModelSelectionRef?
    public var currentInputBudget: Double?
    public var configuredModels: CompanionResultModelsConfiguredModels?
    public var note: String?
    public init(saved: Bool? = nil, stamp: String?? = nil, entries: [ModelCatalogRow], current: ModelSelectionRef? = nil, currentInputBudget: Double? = nil, configuredModels: CompanionResultModelsConfiguredModels? = nil, note: String? = nil) {
        self.saved = saved
        self.stamp = stamp
        self.entries = entries
        self.current = current
        self.currentInputBudget = currentInputBudget
        self.configuredModels = configuredModels
        self.note = note
    }
    private enum CodingKeys: String, CodingKey { case saved, stamp, entries, current, currentInputBudget, configuredModels, note }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.saved = try c.decodeIfPresent(Bool.self, forKey: .saved)
        self.stamp = c.contains(.stamp) ? .some(try c.decode(String?.self, forKey: .stamp)) : nil
        self.entries = try c.decode([ModelCatalogRow].self, forKey: .entries)
        self.current = try c.decodeIfPresent(ModelSelectionRef.self, forKey: .current)
        self.currentInputBudget = try c.decodeIfPresent(Double.self, forKey: .currentInputBudget)
        self.configuredModels = try c.decodeIfPresent(CompanionResultModelsConfiguredModels.self, forKey: .configuredModels)
        self.note = try c.decodeIfPresent(String.self, forKey: .note)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(self.saved, forKey: .saved)
        try c.encodeIfPresent(self.stamp, forKey: .stamp)
        try c.encode(self.entries, forKey: .entries)
        try c.encodeIfPresent(self.current, forKey: .current)
        try c.encodeIfPresent(self.currentInputBudget, forKey: .currentInputBudget)
        try c.encodeIfPresent(self.configuredModels, forKey: .configuredModels)
        try c.encodeIfPresent(self.note, forKey: .note)
    }
}

public struct CompanionResult: Codable, Hashable, Sendable {
    public var request: String
    public var error: String?
    public var note: String?
    public var snapshot: SettingsSnapshot?
    public var preferences: PublicPreferences?
    public var preferencesStamp: String??
    public var matches: [JSONValue]?
    public var workspaces: [CompanionWorkspace]?
    public var schedules: [CompanionSchedule]?
    public var runs: [CompanionReport]?
    public var nextRun: CompanionRunCursor?
    public var report: CompanionReport?
    public var reportBlocks: [RichBlock]?
    public var session: String?
    public var rich: [RichEntry]?
    public var modelChoice: ModelChoice?
    public var before: Double?
    public var paths: CompanionResultPaths?
    public var skills: CompanionResultSkills?
    public var models: CompanionResultModels?
    public init(request: String, error: String? = nil, note: String? = nil, snapshot: SettingsSnapshot? = nil, preferences: PublicPreferences? = nil, preferencesStamp: String?? = nil, matches: [JSONValue]? = nil, workspaces: [CompanionWorkspace]? = nil, schedules: [CompanionSchedule]? = nil, runs: [CompanionReport]? = nil, nextRun: CompanionRunCursor? = nil, report: CompanionReport? = nil, reportBlocks: [RichBlock]? = nil, session: String? = nil, rich: [RichEntry]? = nil, modelChoice: ModelChoice? = nil, before: Double? = nil, paths: CompanionResultPaths? = nil, skills: CompanionResultSkills? = nil, models: CompanionResultModels? = nil) {
        self.request = request
        self.error = error
        self.note = note
        self.snapshot = snapshot
        self.preferences = preferences
        self.preferencesStamp = preferencesStamp
        self.matches = matches
        self.workspaces = workspaces
        self.schedules = schedules
        self.runs = runs
        self.nextRun = nextRun
        self.report = report
        self.reportBlocks = reportBlocks
        self.session = session
        self.rich = rich
        self.modelChoice = modelChoice
        self.before = before
        self.paths = paths
        self.skills = skills
        self.models = models
    }
    private enum CodingKeys: String, CodingKey { case request, error, note, snapshot, preferences, preferencesStamp, matches, workspaces, schedules, runs, nextRun, report, reportBlocks, session, rich, modelChoice, before, paths, skills, models }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.request = try c.decode(String.self, forKey: .request)
        self.error = try c.decodeIfPresent(String.self, forKey: .error)
        self.note = try c.decodeIfPresent(String.self, forKey: .note)
        self.snapshot = try c.decodeIfPresent(SettingsSnapshot.self, forKey: .snapshot)
        self.preferences = try c.decodeIfPresent(PublicPreferences.self, forKey: .preferences)
        self.preferencesStamp = c.contains(.preferencesStamp) ? .some(try c.decode(String?.self, forKey: .preferencesStamp)) : nil
        self.matches = try c.decodeIfPresent([JSONValue].self, forKey: .matches)
        self.workspaces = try c.decodeIfPresent([CompanionWorkspace].self, forKey: .workspaces)
        self.schedules = try c.decodeIfPresent([CompanionSchedule].self, forKey: .schedules)
        self.runs = try c.decodeIfPresent([CompanionReport].self, forKey: .runs)
        self.nextRun = try c.decodeIfPresent(CompanionRunCursor.self, forKey: .nextRun)
        self.report = try c.decodeIfPresent(CompanionReport.self, forKey: .report)
        self.reportBlocks = try c.decodeIfPresent([RichBlock].self, forKey: .reportBlocks)
        self.session = try c.decodeIfPresent(String.self, forKey: .session)
        self.rich = try c.decodeIfPresent([RichEntry].self, forKey: .rich)
        self.modelChoice = try c.decodeIfPresent(ModelChoice.self, forKey: .modelChoice)
        self.before = try c.decodeIfPresent(Double.self, forKey: .before)
        self.paths = try c.decodeIfPresent(CompanionResultPaths.self, forKey: .paths)
        self.skills = try c.decodeIfPresent(CompanionResultSkills.self, forKey: .skills)
        self.models = try c.decodeIfPresent(CompanionResultModels.self, forKey: .models)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.request, forKey: .request)
        try c.encodeIfPresent(self.error, forKey: .error)
        try c.encodeIfPresent(self.note, forKey: .note)
        try c.encodeIfPresent(self.snapshot, forKey: .snapshot)
        try c.encodeIfPresent(self.preferences, forKey: .preferences)
        try c.encodeIfPresent(self.preferencesStamp, forKey: .preferencesStamp)
        try c.encodeIfPresent(self.matches, forKey: .matches)
        try c.encodeIfPresent(self.workspaces, forKey: .workspaces)
        try c.encodeIfPresent(self.schedules, forKey: .schedules)
        try c.encodeIfPresent(self.runs, forKey: .runs)
        try c.encodeIfPresent(self.nextRun, forKey: .nextRun)
        try c.encodeIfPresent(self.report, forKey: .report)
        try c.encodeIfPresent(self.reportBlocks, forKey: .reportBlocks)
        try c.encodeIfPresent(self.session, forKey: .session)
        try c.encodeIfPresent(self.rich, forKey: .rich)
        try c.encodeIfPresent(self.modelChoice, forKey: .modelChoice)
        try c.encodeIfPresent(self.before, forKey: .before)
        try c.encodeIfPresent(self.paths, forKey: .paths)
        try c.encodeIfPresent(self.skills, forKey: .skills)
        try c.encodeIfPresent(self.models, forKey: .models)
    }
}

public enum NoteStateStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case ready = "ready"
    case empty = "empty"
    case entryMissing = "entry-missing"
    case missing = "missing"
    case changed = "changed"
}

public struct NoteLinkNote: Codable, Hashable, Sendable {
    public var label: String
    public var path: String
    public init(label: String, path: String) {
        self.label = label
        self.path = path
    }
}

public struct NoteLinkSource: Codable, Hashable, Sendable {
    public var label: String
    public var source: MemorySource
    public var inputRef: String?
    public init(label: String, source: MemorySource, inputRef: String? = nil) {
        self.label = label
        self.source = source
        self.inputRef = inputRef
    }
}

public struct NoteLinkUnavailable: Codable, Hashable, Sendable {
    public var label: String
    public var target: String
    public var reason: String
    public init(label: String, target: String, reason: String) {
        self.label = label
        self.target = target
        self.reason = reason
    }
}

public enum NoteLink: Codable, Hashable, Sendable {
    case note(NoteLinkNote)
    case source(NoteLinkSource)
    case unavailable(NoteLinkUnavailable)
    private enum Tag: String, CodingKey { case kind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "note": self = .note(try NoteLinkNote(from: decoder))
        case "source": self = .source(try NoteLinkSource(from: decoder))
        case "unavailable": self = .unavailable(try NoteLinkUnavailable(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "NoteLink")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .note(let payload):
            try c.encode("note", forKey: .kind)
            try payload.encode(to: encoder)
        case .source(let payload):
            try c.encode("source", forKey: .kind)
            try payload.encode(to: encoder)
        case .unavailable(let payload):
            try c.encode("unavailable", forKey: .kind)
            try payload.encode(to: encoder)
        }
    }
}

public struct NotePage: Codable, Hashable, Sendable {
    public var session: String
    public var path: String
    public var absolute: String
    public var text: String
    public var from: Double
    public var through: Double
    public var totalLines: Double
    public var complete: Bool
    public var next: Double?
    public var cursor: String
    public var links: [NoteLink]
    public init(session: String, path: String, absolute: String, text: String, from: Double, through: Double, totalLines: Double, complete: Bool, next: Double? = nil, cursor: String, links: [NoteLink]) {
        self.session = session
        self.path = path
        self.absolute = absolute
        self.text = text
        self.from = from
        self.through = through
        self.totalLines = totalLines
        self.complete = complete
        self.next = next
        self.cursor = cursor
        self.links = links
    }
}

public struct NoteState: Codable, Hashable, Sendable {
    public var directory: String
    public var path: String
    public var status: NoteStateStatus
    public var files: [String]
    public var page: NotePage?
    public init(directory: String, path: String, status: NoteStateStatus, files: [String], page: NotePage? = nil) {
        self.directory = directory
        self.path = path
        self.status = status
        self.files = files
        self.page = page
    }
}

public struct MaterialPage: Codable, Hashable, Sendable {
    public var source: MemorySource
    public var speaker: String
    public var kind: String
    public var text: String
    public var total: Double
    public var complete: Bool
    public var next: Double?
    public init(source: MemorySource, speaker: String, kind: String, text: String, total: Double, complete: Bool, next: Double? = nil) {
        self.source = source
        self.speaker = speaker
        self.kind = kind
        self.text = text
        self.total = total
        self.complete = complete
        self.next = next
    }
}

public struct CompanionResponseNativeMemoryResult: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var session: String
    public var notes: NoteState?
    public var material: MaterialPage?
    public var error: String?
    public init(request: String, serviceInstance: String, session: String, notes: NoteState? = nil, material: MaterialPage? = nil, error: String? = nil) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.session = session
        self.notes = notes
        self.material = material
        self.error = error
    }
}

public struct WorkOrigin: Codable, Hashable, Sendable {
    public var nodeId: String?
    public var nodeName: String
    public var dataLocation: String
    public var serviceInstance: String
    public var isRemote: Bool
    public init(nodeId: String? = nil, nodeName: String, dataLocation: String, serviceInstance: String, isRemote: Bool) {
        self.nodeId = nodeId
        self.nodeName = nodeName
        self.dataLocation = dataLocation
        self.serviceInstance = serviceInstance
        self.isRemote = isRemote
    }
}

public struct NativeGitContext: Codable, Hashable, Sendable {
    public var branch: String?
    public var shortSha: String?
    public var repoName: String
    public var isWorktree: Bool
    public var path: String
    public init(branch: String?, shortSha: String? = nil, repoName: String, isWorktree: Bool, path: String) {
        self.branch = branch
        self.shortSha = shortSha
        self.repoName = repoName
        self.isWorktree = isWorktree
        self.path = path
    }
    private enum CodingKeys: String, CodingKey { case branch, shortSha, repoName, isWorktree, path }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.branch = try c.decode(String?.self, forKey: .branch)
        self.shortSha = try c.decodeIfPresent(String.self, forKey: .shortSha)
        self.repoName = try c.decode(String.self, forKey: .repoName)
        self.isWorktree = try c.decode(Bool.self, forKey: .isWorktree)
        self.path = try c.decode(String.self, forKey: .path)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.branch, forKey: .branch)
        try c.encodeIfPresent(self.shortSha, forKey: .shortSha)
        try c.encode(self.repoName, forKey: .repoName)
        try c.encode(self.isWorktree, forKey: .isWorktree)
        try c.encode(self.path, forKey: .path)
    }
}

public enum RunState: String, CaseIterable, Codable, Hashable, Sendable {
    case running = "running"
    case waiting = "waiting"
    case stopping = "stopping"
    case stopped = "stopped"
    case idle = "idle"
    case unknown = "unknown"
}

public struct NativeSession: Codable, Hashable, Sendable {
    public var archived: Bool
    public var canArchive: Bool
    public var terminalOpen: Bool
    public var recentInput: String?
    public var recentProgress: String?
    public var id: String
    public var title: String?
    public var at: Double
    public var model: String?
    public var modelProvider: String?
    public var modelChoice: ModelChoice?
    public var origin: WorkOrigin?
    public var workspace: [String]?
    public var git: NativeGitContext?
    public var background: Double?
    public var state: RunState
    public var reason: String?
    public init(archived: Bool, canArchive: Bool, terminalOpen: Bool, recentInput: String? = nil, recentProgress: String? = nil, id: String, title: String? = nil, at: Double, model: String? = nil, modelProvider: String? = nil, modelChoice: ModelChoice? = nil, origin: WorkOrigin? = nil, workspace: [String]? = nil, git: NativeGitContext? = nil, background: Double? = nil, state: RunState, reason: String? = nil) {
        self.archived = archived
        self.canArchive = canArchive
        self.terminalOpen = terminalOpen
        self.recentInput = recentInput
        self.recentProgress = recentProgress
        self.id = id
        self.title = title
        self.at = at
        self.model = model
        self.modelProvider = modelProvider
        self.modelChoice = modelChoice
        self.origin = origin
        self.workspace = workspace
        self.git = git
        self.background = background
        self.state = state
        self.reason = reason
    }
}

public struct CompanionResponseNativeSessionsResult: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var sessions: [NativeSession]?
    public var total: Double?
    public var truncated: Bool?
    public var error: String?
    public init(request: String, serviceInstance: String, sessions: [NativeSession]? = nil, total: Double? = nil, truncated: Bool? = nil, error: String? = nil) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.sessions = sessions
        self.total = total
        self.truncated = truncated
        self.error = error
    }
}

public enum SessionManagementResultAction: String, CaseIterable, Codable, Hashable, Sendable {
    case archive = "archive"
    case restore = "restore"
    case rename = "rename"
}

public struct SessionManagementResult: Codable, Hashable, Sendable {
    public var session: String
    public var action: SessionManagementResultAction
    public var title: String?
    public var nodeId: String?
    public var ok: Bool
    public var archived: Bool?
    public var error: String?
    public init(session: String, action: SessionManagementResultAction, title: String? = nil, nodeId: String? = nil, ok: Bool, archived: Bool? = nil, error: String? = nil) {
        self.session = session
        self.action = action
        self.title = title
        self.nodeId = nodeId
        self.ok = ok
        self.archived = archived
        self.error = error
    }
}

public struct CompanionResponseNativeSessionManaged: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var results: [SessionManagementResult]
    public init(request: String, serviceInstance: String, results: [SessionManagementResult]) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.results = results
    }
}

public enum NoticeKind: String, CaseIterable, Codable, Hashable, Sendable {
    case failed = "failed"
    case done = "done"
    case needsYou = "needs-you"
}

public enum NoticeReasonCode: String, CaseIterable, Codable, Hashable, Sendable {
    case completed = "completed"
    case failed = "failed"
    case needsAnswer = "needs-answer"
    case resourceStarved = "resource-starved"
    case needsAttention = "needs-attention"
}

public struct AttentionItemSource: Codable, Hashable, Sendable {
    public var session: String
    public var event: Double?
    public var entry: Double?
    public init(session: String, event: Double? = nil, entry: Double? = nil) {
        self.session = session
        self.event = event
        self.entry = entry
    }
}

public struct AttentionItem: Codable, Hashable, Sendable {
    public var id: String
    public var session: String
    public var kind: NoticeKind
    public var at: Double
    public var detail: String?
    public var reasonCode: NoticeReasonCode?
    public var source: AttentionItemSource?
    public var unread: Bool
    public var deliveredTo: [String]
    public var fact: String
    public init(id: String, session: String, kind: NoticeKind, at: Double, detail: String? = nil, reasonCode: NoticeReasonCode? = nil, source: AttentionItemSource? = nil, unread: Bool, deliveredTo: [String], fact: String) {
        self.id = id
        self.session = session
        self.kind = kind
        self.at = at
        self.detail = detail
        self.reasonCode = reasonCode
        self.source = source
        self.unread = unread
        self.deliveredTo = deliveredTo
        self.fact = fact
    }
}

public enum CollabMemberState: String, CaseIterable, Codable, Hashable, Sendable {
    case waiting = "waiting"
    case stopped = "stopped"
    case working = "working"
}

public enum CollabWorkspaceMode: String, CaseIterable, Codable, Hashable, Sendable {
    case inherit = "inherit"
    case worktree = "worktree"
}

public struct NativeMember: Codable, Hashable, Sendable {
    public var session: String
    public var name: String
    public var state: RunState
    public var elapsedMs: Double?
    public var activeSince: Double?
    public var role: String?
    public var collabState: CollabMemberState?
    public var workspaceMode: CollabWorkspaceMode?
    public var worktreePath: String?
    public var model: String?
    public var readonly: Bool?
    public var taskId: String?
    public var lastError: String?
    public var action: String?
    public var reason: String?
    public init(session: String, name: String, state: RunState, elapsedMs: Double? = nil, activeSince: Double? = nil, role: String? = nil, collabState: CollabMemberState? = nil, workspaceMode: CollabWorkspaceMode? = nil, worktreePath: String? = nil, model: String? = nil, readonly: Bool? = nil, taskId: String? = nil, lastError: String? = nil, action: String? = nil, reason: String? = nil) {
        self.session = session
        self.name = name
        self.state = state
        self.elapsedMs = elapsedMs
        self.activeSince = activeSince
        self.role = role
        self.collabState = collabState
        self.workspaceMode = workspaceMode
        self.worktreePath = worktreePath
        self.model = model
        self.readonly = readonly
        self.taskId = taskId
        self.lastError = lastError
        self.action = action
        self.reason = reason
    }
}

public enum BoardTaskStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case done = "done"
    case pending = "pending"
    case inProgress = "in_progress"
}

public struct NativeBoardTask: Codable, Hashable, Sendable {
    public var id: String
    public var title: String
    public var status: BoardTaskStatus
    public var dependsOn: [String]
    public var owner: String?
    public var note: String?
    public var blocked: Bool
    public init(id: String, title: String, status: BoardTaskStatus, dependsOn: [String], owner: String? = nil, note: String? = nil, blocked: Bool) {
        self.id = id
        self.title = title
        self.status = status
        self.dependsOn = dependsOn
        self.owner = owner
        self.note = note
        self.blocked = blocked
    }
}

public struct NativeBoardMessage: Codable, Hashable, Sendable {
    public var seq: Double
    public var sender: String
    public var content: String
    public var mentions: [String]
    public var createdAt: Double
    public init(seq: Double, sender: String, content: String, mentions: [String], createdAt: Double) {
        self.seq = seq
        self.sender = sender
        self.content = content
        self.mentions = mentions
        self.createdAt = createdAt
    }
}

public struct NativeBoard: Codable, Hashable, Sendable {
    public var diagram: RichDiagram?
    public var collabId: String
    public var tasks: [NativeBoardTask]
    public var messages: [NativeBoardMessage]
    public init(diagram: RichDiagram? = nil, collabId: String, tasks: [NativeBoardTask], messages: [NativeBoardMessage]) {
        self.diagram = diagram
        self.collabId = collabId
        self.tasks = tasks
        self.messages = messages
    }
}

public enum GoalStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case active = "active"
    case paused = "paused"
    case done = "done"
}

public enum GoalVerdictVerdict: String, CaseIterable, Codable, Hashable, Sendable {
    case `continue` = "continue"
    case end = "end"
}

public enum GoalVerdictCause: String, CaseIterable, Codable, Hashable, Sendable {
    case done = "done"
    case needsYou = "needs-you"
}

public struct GoalVerdict: Codable, Hashable, Sendable {
    public var at: Double
    public var verdict: GoalVerdictVerdict
    public var cause: GoalVerdictCause?
    public var reason: String
    public init(at: Double, verdict: GoalVerdictVerdict, cause: GoalVerdictCause? = nil, reason: String) {
        self.at = at
        self.verdict = verdict
        self.cause = cause
        self.reason = reason
    }
}

public struct NativeGoalSummary: Codable, Hashable, Sendable {
    public var text: String
    public var setAt: Double
    public var status: GoalStatus
    public var elapsedMs: Double
    public var activeSince: Double?
    public var verdicts: [GoalVerdict]
    public init(text: String, setAt: Double, status: GoalStatus, elapsedMs: Double, activeSince: Double?, verdicts: [GoalVerdict]) {
        self.text = text
        self.setAt = setAt
        self.status = status
        self.elapsedMs = elapsedMs
        self.activeSince = activeSince
        self.verdicts = verdicts
    }
    private enum CodingKeys: String, CodingKey { case text, setAt, status, elapsedMs, activeSince, verdicts }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.text = try c.decode(String.self, forKey: .text)
        self.setAt = try c.decode(Double.self, forKey: .setAt)
        self.status = try c.decode(GoalStatus.self, forKey: .status)
        self.elapsedMs = try c.decode(Double.self, forKey: .elapsedMs)
        self.activeSince = try c.decode(Double?.self, forKey: .activeSince)
        self.verdicts = try c.decode([GoalVerdict].self, forKey: .verdicts)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.text, forKey: .text)
        try c.encode(self.setAt, forKey: .setAt)
        try c.encode(self.status, forKey: .status)
        try c.encode(self.elapsedMs, forKey: .elapsedMs)
        try c.encode(self.activeSince, forKey: .activeSince)
        try c.encode(self.verdicts, forKey: .verdicts)
    }
}

public enum PlanStepStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case completed = "completed"
    case pending = "pending"
    case inProgress = "in_progress"
}

public struct PlanStep: Codable, Hashable, Sendable {
    public var text: String
    public var status: PlanStepStatus
    public init(text: String, status: PlanStepStatus) {
        self.text = text
        self.status = status
    }
}

public struct NativePlanSummary: Codable, Hashable, Sendable {
    public var goal: String?
    public var steps: [PlanStep]
    public var notes: String
    public init(goal: String? = nil, steps: [PlanStep], notes: String) {
        self.goal = goal
        self.steps = steps
        self.notes = notes
    }
}

public struct SecretAuthQuestion: Codable, Hashable, Sendable {
    public var requestId: String
    public var command: String
    public var session: String?
    public var nodeId: String?
    public var nodeName: String?
    public init(requestId: String, command: String, session: String? = nil, nodeId: String? = nil, nodeName: String? = nil) {
        self.requestId = requestId
        self.command = command
        self.session = session
        self.nodeId = nodeId
        self.nodeName = nodeName
    }
}

public struct ChoiceInputQuestion: Codable, Hashable, Sendable {
    public var requestId: String
    public var session: String
    public var title: String
    public var summary: [String]
    public var approveLabel: String
    public var feedbackLabel: String
    public var nodeId: String?
    public var nodeName: String?
    public init(requestId: String, session: String, title: String, summary: [String], approveLabel: String, feedbackLabel: String, nodeId: String? = nil, nodeName: String? = nil) {
        self.requestId = requestId
        self.session = session
        self.title = title
        self.summary = summary
        self.approveLabel = approveLabel
        self.feedbackLabel = feedbackLabel
        self.nodeId = nodeId
        self.nodeName = nodeName
    }
}

public enum QuestionRequest: Codable, Hashable, Sendable {
    case secretAuth(SecretAuthQuestion)
    case choiceInput(ChoiceInputQuestion)
    private enum Tag: String, CodingKey { case kind }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "secret-auth": self = .secretAuth(try SecretAuthQuestion(from: decoder))
        case "choice-input": self = .choiceInput(try ChoiceInputQuestion(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "QuestionRequest")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .secretAuth(let payload):
            try c.encode("secret-auth", forKey: .kind)
            try payload.encode(to: encoder)
        case .choiceInput(let payload):
            try c.encode("choice-input", forKey: .kind)
            try payload.encode(to: encoder)
        }
    }
}

public struct NativeWork: Codable, Hashable, Sendable {
    public var thinking: Bool?
    public var background: Double?
    public var session: String
    public var title: String
    public var workspace: [String]
    public var state: RunState
    public var action: String?
    public var reason: String?
    public var since: Double
    public var gen: Double?
    public var affected: Bool
    public var archived: Bool
    public var canArchive: Bool
    public var terminalOpen: Bool
    public var currentNotice: AttentionItem?
    public var members: [NativeMember]?
    public var git: NativeGitContext?
    public var board: NativeBoard?
    public var goal: NativeGoalSummary?
    public var plan: NativePlanSummary?
    public var pendingQuestion: QuestionRequest?
    public var queuedInputs: Double?
    public var origin: WorkOrigin?
    public init(thinking: Bool? = nil, background: Double? = nil, session: String, title: String, workspace: [String], state: RunState, action: String? = nil, reason: String? = nil, since: Double, gen: Double?, affected: Bool, archived: Bool, canArchive: Bool, terminalOpen: Bool, currentNotice: AttentionItem? = nil, members: [NativeMember]? = nil, git: NativeGitContext? = nil, board: NativeBoard? = nil, goal: NativeGoalSummary? = nil, plan: NativePlanSummary? = nil, pendingQuestion: QuestionRequest? = nil, queuedInputs: Double? = nil, origin: WorkOrigin? = nil) {
        self.thinking = thinking
        self.background = background
        self.session = session
        self.title = title
        self.workspace = workspace
        self.state = state
        self.action = action
        self.reason = reason
        self.since = since
        self.gen = gen
        self.affected = affected
        self.archived = archived
        self.canArchive = canArchive
        self.terminalOpen = terminalOpen
        self.currentNotice = currentNotice
        self.members = members
        self.git = git
        self.board = board
        self.goal = goal
        self.plan = plan
        self.pendingQuestion = pendingQuestion
        self.queuedInputs = queuedInputs
        self.origin = origin
    }
    private enum CodingKeys: String, CodingKey { case thinking, background, session, title, workspace, state, action, reason, since, gen, affected, archived, canArchive, terminalOpen, currentNotice, members, git, board, goal, plan, pendingQuestion, queuedInputs, origin }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.thinking = try c.decodeIfPresent(Bool.self, forKey: .thinking)
        self.background = try c.decodeIfPresent(Double.self, forKey: .background)
        self.session = try c.decode(String.self, forKey: .session)
        self.title = try c.decode(String.self, forKey: .title)
        self.workspace = try c.decode([String].self, forKey: .workspace)
        self.state = try c.decode(RunState.self, forKey: .state)
        self.action = try c.decodeIfPresent(String.self, forKey: .action)
        self.reason = try c.decodeIfPresent(String.self, forKey: .reason)
        self.since = try c.decode(Double.self, forKey: .since)
        self.gen = try c.decode(Double?.self, forKey: .gen)
        self.affected = try c.decode(Bool.self, forKey: .affected)
        self.archived = try c.decode(Bool.self, forKey: .archived)
        self.canArchive = try c.decode(Bool.self, forKey: .canArchive)
        self.terminalOpen = try c.decode(Bool.self, forKey: .terminalOpen)
        self.currentNotice = try c.decodeIfPresent(AttentionItem.self, forKey: .currentNotice)
        self.members = try c.decodeIfPresent([NativeMember].self, forKey: .members)
        self.git = try c.decodeIfPresent(NativeGitContext.self, forKey: .git)
        self.board = try c.decodeIfPresent(NativeBoard.self, forKey: .board)
        self.goal = try c.decodeIfPresent(NativeGoalSummary.self, forKey: .goal)
        self.plan = try c.decodeIfPresent(NativePlanSummary.self, forKey: .plan)
        self.pendingQuestion = try c.decodeIfPresent(QuestionRequest.self, forKey: .pendingQuestion)
        self.queuedInputs = try c.decodeIfPresent(Double.self, forKey: .queuedInputs)
        self.origin = try c.decodeIfPresent(WorkOrigin.self, forKey: .origin)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(self.thinking, forKey: .thinking)
        try c.encodeIfPresent(self.background, forKey: .background)
        try c.encode(self.session, forKey: .session)
        try c.encode(self.title, forKey: .title)
        try c.encode(self.workspace, forKey: .workspace)
        try c.encode(self.state, forKey: .state)
        try c.encodeIfPresent(self.action, forKey: .action)
        try c.encodeIfPresent(self.reason, forKey: .reason)
        try c.encode(self.since, forKey: .since)
        try c.encode(self.gen, forKey: .gen)
        try c.encode(self.affected, forKey: .affected)
        try c.encode(self.archived, forKey: .archived)
        try c.encode(self.canArchive, forKey: .canArchive)
        try c.encode(self.terminalOpen, forKey: .terminalOpen)
        try c.encodeIfPresent(self.currentNotice, forKey: .currentNotice)
        try c.encodeIfPresent(self.members, forKey: .members)
        try c.encodeIfPresent(self.git, forKey: .git)
        try c.encodeIfPresent(self.board, forKey: .board)
        try c.encodeIfPresent(self.goal, forKey: .goal)
        try c.encodeIfPresent(self.plan, forKey: .plan)
        try c.encodeIfPresent(self.pendingQuestion, forKey: .pendingQuestion)
        try c.encodeIfPresent(self.queuedInputs, forKey: .queuedInputs)
        try c.encodeIfPresent(self.origin, forKey: .origin)
    }
}

public struct ScheduleSummary: Codable, Hashable, Sendable {
    public var revision: Double
    public var runningCount: Double
    public var unreadCount: Double
    public var faultedCount: Double
    public var latest: CompanionReport?
    public init(revision: Double, runningCount: Double, unreadCount: Double, faultedCount: Double, latest: CompanionReport? = nil) {
        self.revision = revision
        self.runningCount = runningCount
        self.unreadCount = unreadCount
        self.faultedCount = faultedCount
        self.latest = latest
    }
}

public struct NativeProjectionConfiguration: Codable, Hashable, Sendable {
    public var stamp: String?
    public var error: String?
    public init(stamp: String?, error: String? = nil) {
        self.stamp = stamp
        self.error = error
    }
    private enum CodingKeys: String, CodingKey { case stamp, error }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.stamp = try c.decode(String?.self, forKey: .stamp)
        self.error = try c.decodeIfPresent(String.self, forKey: .error)
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(self.stamp, forKey: .stamp)
        try c.encodeIfPresent(self.error, forKey: .error)
    }
}

public struct ClusterListenConfig: Codable, Hashable, Sendable {
    public var enabled: Bool
    public var host: String
    public var port: Double
    public init(enabled: Bool, host: String, port: Double) {
        self.enabled = enabled
        self.host = host
        self.port = port
    }
}

public struct ClusterNearbyRequest: Codable, Hashable, Sendable {
    public var id: String
    public var deviceName: String
    public var verificationCode: String
    public var createdAt: Double
    public init(id: String, deviceName: String, verificationCode: String, createdAt: Double) {
        self.id = id
        self.deviceName = deviceName
        self.verificationCode = verificationCode
        self.createdAt = createdAt
    }
}

public enum ClusterPeerConnectionState: String, CaseIterable, Codable, Hashable, Sendable {
    case offline = "offline"
    case connecting = "connecting"
    case online = "online"
    case reconnecting = "reconnecting"
    case attention = "attention"
}

public enum ClusterPeerStatusDirection: String, CaseIterable, Codable, Hashable, Sendable {
    case outbound = "outbound"
    case inbound = "inbound"
}

public enum ClusterNodeSummaryClusterProtocol: String, CaseIterable, Codable, Hashable, Sendable {
    case magicClusterV1 = "magic-cluster.v1"
}

public struct ClusterNodeSummary: Codable, Hashable, Sendable {
    public var nodeId: String
    public var name: String
    public var dataLocation: String
    public var softwareVersion: String
    public var clusterProtocol: ClusterNodeSummaryClusterProtocol
    public init(nodeId: String, name: String, dataLocation: String, softwareVersion: String, clusterProtocol: ClusterNodeSummaryClusterProtocol = .magicClusterV1) {
        self.nodeId = nodeId
        self.name = name
        self.dataLocation = dataLocation
        self.softwareVersion = softwareVersion
        self.clusterProtocol = clusterProtocol
    }
}

public struct ClusterPeerStatus: Codable, Hashable, Sendable {
    public var nodeId: String
    public var name: String
    public var paired: Bool
    public var state: ClusterPeerConnectionState
    public var endpoint: String?
    public var enabled: Bool
    public var label: String?
    public var direction: ClusterPeerStatusDirection?
    public var summary: ClusterNodeSummary?
    public var lastError: String?
    public init(nodeId: String, name: String, paired: Bool, state: ClusterPeerConnectionState, endpoint: String? = nil, enabled: Bool, label: String? = nil, direction: ClusterPeerStatusDirection? = nil, summary: ClusterNodeSummary? = nil, lastError: String? = nil) {
        self.nodeId = nodeId
        self.name = name
        self.paired = paired
        self.state = state
        self.endpoint = endpoint
        self.enabled = enabled
        self.label = label
        self.direction = direction
        self.summary = summary
        self.lastError = lastError
    }
}

public struct CompanionDevice: Codable, Hashable, Sendable {
    public var id: String
    public var name: String
    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

public struct ClusterProjection: Codable, Hashable, Sendable {
    public var nodeId: String?
    public var listen: ClusterListenConfig
    public var listening: Bool
    public var listenError: String?
    public var nearbyListening: Bool?
    public var nearbyRequest: ClusterNearbyRequest?
    public var peers: [ClusterPeerStatus]
    public var companions: [CompanionDevice]?
    public init(nodeId: String? = nil, listen: ClusterListenConfig, listening: Bool, listenError: String? = nil, nearbyListening: Bool? = nil, nearbyRequest: ClusterNearbyRequest? = nil, peers: [ClusterPeerStatus], companions: [CompanionDevice]? = nil) {
        self.nodeId = nodeId
        self.listen = listen
        self.listening = listening
        self.listenError = listenError
        self.nearbyListening = nearbyListening
        self.nearbyRequest = nearbyRequest
        self.peers = peers
        self.companions = companions
    }
}

public struct NativeProjection: Codable, Hashable, Sendable {
    public var serviceInstance: String
    public var revision: Double
    public var mcpRevision: Double?
    public var accepting: Bool
    public var works: [NativeWork]
    public var scheduleSummary: ScheduleSummary?
    public var configuration: NativeProjectionConfiguration?
    public var evidencePaths: [String]?
    public var cluster: ClusterProjection?
    public init(serviceInstance: String, revision: Double, mcpRevision: Double? = nil, accepting: Bool, works: [NativeWork], scheduleSummary: ScheduleSummary? = nil, configuration: NativeProjectionConfiguration? = nil, evidencePaths: [String]? = nil, cluster: ClusterProjection? = nil) {
        self.serviceInstance = serviceInstance
        self.revision = revision
        self.mcpRevision = mcpRevision
        self.accepting = accepting
        self.works = works
        self.scheduleSummary = scheduleSummary
        self.configuration = configuration
        self.evidencePaths = evidencePaths
        self.cluster = cluster
    }
}

public struct CompanionResponseNativeWelcome: Codable, Hashable, Sendable {
    public var identity: ServiceIdentity
    public var projection: NativeProjection
    public init(identity: ServiceIdentity, projection: NativeProjection) {
        self.identity = identity
        self.projection = projection
    }
}

public struct CompanionResponseNativeProjection: Codable, Hashable, Sendable {
    public var projection: NativeProjection
    public init(projection: NativeProjection) {
        self.projection = projection
    }
}

public struct CompanionResponseNativeInspected: Codable, Hashable, Sendable {
    public var request: String
    public var work: NativeWork?
    public var error: String?
    public init(request: String, work: NativeWork? = nil, error: String? = nil) {
        self.request = request
        self.work = work
        self.error = error
    }
}

public enum StopPhase: String, CaseIterable, Codable, Hashable, Sendable {
    case done = "done"
    case accepted = "accepted"
    case unconfirmed = "unconfirmed"
}

public struct CompanionResponseNativeStopped: Codable, Hashable, Sendable {
    public var request: String
    public var session: String
    public var phase: StopPhase
    public var note: String?
    public init(request: String, session: String, phase: StopPhase, note: String? = nil) {
        self.request = request
        self.session = session
        self.phase = phase
        self.note = note
    }
}

public enum McpCatalogRowTransport: String, CaseIterable, Codable, Hashable, Sendable {
    case stdio = "stdio"
    case http = "http"
}

public struct McpCatalogRowStateUnavailable: Codable, Hashable, Sendable {
    public var reason: String
    public init(reason: String) {
        self.reason = reason
    }
}

public enum McpCatalogRowState: Codable, Hashable, Sendable {
    case idle
    case connecting
    case available
    case unavailable(McpCatalogRowStateUnavailable)
    private enum Tag: String, CodingKey { case status }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .status) {
        case "idle": self = .idle
        case "connecting": self = .connecting
        case "available": self = .available
        case "unavailable": self = .unavailable(try McpCatalogRowStateUnavailable(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .status, in: c, debugDescription: "McpCatalogRowState")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .idle:
            try c.encode("idle", forKey: .status)
        case .connecting:
            try c.encode("connecting", forKey: .status)
        case .available:
            try c.encode("available", forKey: .status)
        case .unavailable(let payload):
            try c.encode("unavailable", forKey: .status)
            try payload.encode(to: encoder)
        }
    }
}

public struct McpCatalogRowRejected: Codable, Hashable, Sendable {
    public var tool: String
    public var reason: String
    public init(tool: String, reason: String) {
        self.tool = tool
        self.reason = reason
    }
}

public struct McpCatalogRow: Codable, Hashable, Sendable {
    public var server: String
    public var transport: McpCatalogRowTransport
    public var state: McpCatalogRowState
    public var tools: [String]
    public var rejected: [McpCatalogRowRejected]
    public init(server: String, transport: McpCatalogRowTransport, state: McpCatalogRowState, tools: [String], rejected: [McpCatalogRowRejected]) {
        self.server = server
        self.transport = transport
        self.state = state
        self.tools = tools
        self.rejected = rejected
    }
}

public struct CompanionResponseNativeRuntimeResult: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var mcp: [McpCatalogRow]?
    public var canChangeData: Bool?
    public var error: String?
    public var note: String?
    public init(request: String, serviceInstance: String, mcp: [McpCatalogRow]? = nil, canChangeData: Bool? = nil, error: String? = nil, note: String? = nil) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.mcp = mcp
        self.canChangeData = canChangeData
        self.error = error
        self.note = note
    }
}

public enum CompanionResponseNativeEngineResultPhase: String, CaseIterable, Codable, Hashable, Sendable {
    case failed = "failed"
    case done = "done"
    case accepted = "accepted"
}

public struct CompanionResponseNativeEngineResult: Codable, Hashable, Sendable {
    public var request: String
    public var phase: CompanionResponseNativeEngineResultPhase
    public var error: String?
    public init(request: String, phase: CompanionResponseNativeEngineResultPhase, error: String? = nil) {
        self.request = request
        self.phase = phase
        self.error = error
    }
}

public struct CompanionResponseNativeActionResult: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var ok: Bool
    public var note: String?
    public var error: String?
    public init(request: String, serviceInstance: String, ok: Bool, note: String? = nil, error: String? = nil) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.ok = ok
        self.note = note
        self.error = error
    }
}

public struct CompanionResponseNativeClusterResult: Codable, Hashable, Sendable {
    public var request: String
    public var serviceInstance: String
    public var ok: Bool
    public var projection: ClusterProjection
    public var encodedInvite: String?
    public var nodeId: String?
    public var error: String?
    public init(request: String, serviceInstance: String, ok: Bool, projection: ClusterProjection, encodedInvite: String? = nil, nodeId: String? = nil, error: String? = nil) {
        self.request = request
        self.serviceInstance = serviceInstance
        self.ok = ok
        self.projection = projection
        self.encodedInvite = encodedInvite
        self.nodeId = nodeId
        self.error = error
    }
}

public struct CompanionResponseNativeError: Codable, Hashable, Sendable {
    public var reason: String
    public init(reason: String) {
        self.reason = reason
    }
}

public enum CompanionResponse: Codable, Hashable, Sendable {
    case companionResult(CompanionResult)
    case nativeMemoryResult(CompanionResponseNativeMemoryResult)
    case nativeSessionsResult(CompanionResponseNativeSessionsResult)
    case nativeSessionManaged(CompanionResponseNativeSessionManaged)
    case nativeWelcome(CompanionResponseNativeWelcome)
    case nativeProjection(CompanionResponseNativeProjection)
    case nativeInspected(CompanionResponseNativeInspected)
    case nativeStopped(CompanionResponseNativeStopped)
    case nativeRuntimeResult(CompanionResponseNativeRuntimeResult)
    case nativeEngineResult(CompanionResponseNativeEngineResult)
    case nativeActionResult(CompanionResponseNativeActionResult)
    case nativeClusterResult(CompanionResponseNativeClusterResult)
    case nativeError(CompanionResponseNativeError)
    private enum Tag: String, CodingKey { case t }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Tag.self)
        switch try c.decode(String.self, forKey: .t) {
        case "companion.result": self = .companionResult(try CompanionResult(from: decoder))
        case "native.memory.result": self = .nativeMemoryResult(try CompanionResponseNativeMemoryResult(from: decoder))
        case "native.sessions.result": self = .nativeSessionsResult(try CompanionResponseNativeSessionsResult(from: decoder))
        case "native.session.managed": self = .nativeSessionManaged(try CompanionResponseNativeSessionManaged(from: decoder))
        case "native.welcome": self = .nativeWelcome(try CompanionResponseNativeWelcome(from: decoder))
        case "native.projection": self = .nativeProjection(try CompanionResponseNativeProjection(from: decoder))
        case "native.inspected": self = .nativeInspected(try CompanionResponseNativeInspected(from: decoder))
        case "native.stopped": self = .nativeStopped(try CompanionResponseNativeStopped(from: decoder))
        case "native.runtime.result": self = .nativeRuntimeResult(try CompanionResponseNativeRuntimeResult(from: decoder))
        case "native.engine.result": self = .nativeEngineResult(try CompanionResponseNativeEngineResult(from: decoder))
        case "native.action.result": self = .nativeActionResult(try CompanionResponseNativeActionResult(from: decoder))
        case "native.cluster.result": self = .nativeClusterResult(try CompanionResponseNativeClusterResult(from: decoder))
        case "native.error": self = .nativeError(try CompanionResponseNativeError(from: decoder))
        default: throw DecodingError.dataCorruptedError(forKey: .t, in: c, debugDescription: "CompanionResponse")
        }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Tag.self)
        switch self {
        case .companionResult(let payload):
            try c.encode("companion.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeMemoryResult(let payload):
            try c.encode("native.memory.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeSessionsResult(let payload):
            try c.encode("native.sessions.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeSessionManaged(let payload):
            try c.encode("native.session.managed", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeWelcome(let payload):
            try c.encode("native.welcome", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeProjection(let payload):
            try c.encode("native.projection", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeInspected(let payload):
            try c.encode("native.inspected", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeStopped(let payload):
            try c.encode("native.stopped", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeRuntimeResult(let payload):
            try c.encode("native.runtime.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeEngineResult(let payload):
            try c.encode("native.engine.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeActionResult(let payload):
            try c.encode("native.action.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeClusterResult(let payload):
            try c.encode("native.cluster.result", forKey: .t)
            try payload.encode(to: encoder)
        case .nativeError(let payload):
            try c.encode("native.error", forKey: .t)
            try payload.encode(to: encoder)
        }
    }
    public var request: String? {
        switch self {
        case .companionResult(let payload): payload.request
        case .nativeMemoryResult(let payload): payload.request
        case .nativeSessionsResult(let payload): payload.request
        case .nativeSessionManaged(let payload): payload.request
        case .nativeWelcome: nil
        case .nativeProjection: nil
        case .nativeInspected(let payload): payload.request
        case .nativeStopped(let payload): payload.request
        case .nativeRuntimeResult(let payload): payload.request
        case .nativeEngineResult(let payload): payload.request
        case .nativeActionResult(let payload): payload.request
        case .nativeClusterResult(let payload): payload.request
        case .nativeError: nil
        }
    }
}

public enum EnginePhase: String, CaseIterable, Codable, Hashable, Sendable {
    case failed = "failed"
    case ready = "ready"
    case stopping = "stopping"
    case stopped = "stopped"
    case starting = "starting"
    case unreachable = "unreachable"
}

public struct HostDiscovery: Codable, Hashable, Sendable {
    public var `protocol`: Double
    public var version: String
    public var source: String
    public var serviceInstance: String
    public var base: String
    public var nodeId: String?
    public var socket: String
    public var lifecycle: String
    public var pid: Double?
    public var startedAt: Double?
    public var state: EnginePhase
    public var request: String?
    public var error: String?
    public init(`protocol`: Double, version: String, source: String, serviceInstance: String, base: String, nodeId: String? = nil, socket: String, lifecycle: String, pid: Double? = nil, startedAt: Double? = nil, state: EnginePhase, request: String? = nil, error: String? = nil) {
        self.`protocol` = `protocol`
        self.version = version
        self.source = source
        self.serviceInstance = serviceInstance
        self.base = base
        self.nodeId = nodeId
        self.socket = socket
        self.lifecycle = lifecycle
        self.pid = pid
        self.startedAt = startedAt
        self.state = state
        self.request = request
        self.error = error
    }
}

public enum CompanionInviteRole: String, CaseIterable, Codable, Hashable, Sendable {
    case companion = "companion"
}

public struct CompanionInvite: Codable, Hashable, Sendable {
    public var role: CompanionInviteRole
    public var nodeId: String
    public var endpoint: String
    public var token: String
    public init(role: CompanionInviteRole = .companion, nodeId: String, endpoint: String, token: String) {
        self.role = role
        self.nodeId = nodeId
        self.endpoint = endpoint
        self.token = token
    }
}
