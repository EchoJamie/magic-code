import Foundation

/// 原生编辑的文件契约；未知字段保留，已知字段不以默认值掩盖损坏内容。
enum SettingsValidation {
    static let choices = ["cantrip", "spell", "arcane"]
    static func require(_ valid: Bool, _ field: String) throws {
        if !valid { throw WireError.invalid("\(field) 内容无效，请检查该字段") }
    }
    static func object(_ value: SettingsValue, _ field: String) throws { try require(value.isObject, field) }
    static func text(_ value: SettingsValue, _ field: String) throws { try require(value.nonempty, field) }
    static func texts(_ value: SettingsValue, _ field: String, empty: Bool = false) throws {
        try require(value.isArray && value.array.allSatisfy { empty ? $0.isText : $0.nonempty }, field)
    }
    static func positive(_ value: SettingsValue, _ field: String) throws {
        try require(value.number.map { $0 > 0 && $0.rounded() == $0 && $0.isFinite } == true, field)
    }
    static func reasoning(_ value: SettingsValue, _ field: String) throws {
        try object(value, field)
        switch value["mode"].text {
        case "default", "off": break
        case "level": try text(value["level"], field + ".level")
        case "budget": try positive(value["budgetTokens"], field + ".budgetTokens")
        default: try require(false, field + ".mode")
        }
    }
    static func support(_ value: SettingsValue, _ field: String) throws {
        try object(value, field)
        if let levels = value.object["levels"] { try texts(levels, field + ".levels") }
        if let mode = value.object["default"] { try require(["on", "off"].contains(mode.text), field + ".default") }
        if let disable = value.object["disable"] { try require(disable.isBool, field + ".disable") }
        if let budget = value.object["budget"] {
            try object(budget, field + ".budget")
            for key in ["minTokens", "maxTokens"] { if let n = budget.object[key] { try positive(n, field + ".budget." + key) } }
            if let min = budget["minTokens"].number, let max = budget["maxTokens"].number { try require(min <= max, field + ".budget") }
        }
    }
    static func overrides(_ value: SettingsValue, _ field: String) throws {
        try object(value, field)
        for (id, entry) in value.object {
            let field = field + "." + id
            try text(.string(id), field); try object(entry, field)
            try require(entry.object["reasoning"] == nil, field + ".reasoning 已移除")
            if let limits = entry.object["limits"] {
                try object(limits, field + ".limits")
                for key in ["maxInputTokens", "maxOutputTokens", "maxContextTokens"] { if let n = limits.object[key] { try positive(n, field + ".limits." + key) } }
                if let window = limits["maxContextTokens"].number {
                    for key in ["maxInputTokens", "maxOutputTokens"] { if let n = limits[key].number { try require(n <= window, field + ".limits." + key) } }
                }
            }
            if let traits = entry.object["traits"] {
                try object(traits, field + ".traits")
                if let inline = traits.object["inlineThinking"] { try object(inline, field + ".traits.inlineThinking"); try text(inline["tag"], field + ".traits.inlineThinking.tag") }
            }
            if let reasoning = entry.object["reasoningSupport"] { try support(reasoning, field + ".reasoningSupport") }
            if let capabilities = entry.object["capabilities"] {
                try object(capabilities, field + ".capabilities")
                try require(capabilities.object.allSatisfy { ["chat", "image", "tools"].contains($0.key) && $0.value.isBool }, field + ".capabilities")
            }
        }
    }
    static func config(_ raw: SettingsValue) throws {
        try object(raw, "配置根")
        if let providers = raw.object["providers"] {
            try object(providers, "providers")
            for (id, entry) in providers.object {
                let field = "providers." + id
                try object(entry, field)
                for key in ["model", "reasoning", "traits", "contextWindow"] { try require(entry.object[key] == nil, field + "." + key + " 已移除") }
                for key in ["vendor", "protocol", "auth", "name", "region", "baseURL"] { if let v = entry.object[key] { try text(v, field + "." + key) } }
                if let key = entry.object["apiKey"] { try require(key.isText, field + ".apiKey") }
                if entry.object["vendor"] == nil { try text(entry["baseURL"], field + ".baseURL") }
                if let p = entry.object["protocol"] { try require(["responses", "messages", "chat-completions"].contains(p.text), field + ".protocol") }
                if let auth = entry.object["auth"] { try require(["none", "bearer", "api-key"].contains(auth.text), field + ".auth") }
                if let values = entry.object["modelOverrides"] { try overrides(values, field + ".modelOverrides") }
            }
        }
        if let models = raw.object["models"] {
            try object(models, "models")
            for (choice, mapping) in models.object {
                let field = "models." + choice
                // 兼容旧配置读时迁移：`models.default` 仍允许读入并在 NativeSettings 迁移为缺失档位。
                try require(choice == "default" || choices.contains(choice), field); try object(mapping, field)
                try require(mapping.object.keys.allSatisfy { ["provider", "model"].contains($0) }, field)
                try text(mapping["provider"], field + ".provider"); try text(mapping["model"], field + ".model")
                try require(raw["providers"].object[mapping["provider"].text] != nil, field + ".provider")
            }
        }
        if let defaultTier = raw.object["defaultTier"] { try require(choices.contains(defaultTier.text), "defaultTier") }
        if let roles = raw.object["agentRoles"] {
            try object(roles, "agentRoles")
            for (id, role) in roles.object {
                let field = "agentRoles." + id
                try text(.string(id), field); try object(role, field)
                try require(role.object.keys.allSatisfy { ["name", "instructions", "guidanceFiles", "skills", "tools", "model"].contains($0) }, field)
                for key in ["name", "instructions"] { try text(role[key], field + "." + key) }
                for key in ["guidanceFiles", "skills", "tools"] { if let v = role.object[key] { try texts(v, field + "." + key) } }
                if let model = role.object["model"] {
                    try object(model, field + ".model")
                    try require(model.object.keys.allSatisfy { ["choice", "reasoning"].contains($0) }, field + ".model")
                    if let choice = model.object["choice"] { try require(choices.contains(choice.text), field + ".model.choice") }
                    if let value = model.object["reasoning"] { try reasoning(value, field + ".model.reasoning") }
                }
            }
        }
        if let roots = raw.object["workspaceRoots"] { try texts(roots, "workspaceRoots") }
        // 加载/浏览只判形制：悬空引用留给网页功能自己报不可用，别让整份配置读不出来。
        if let web = raw.object["web"] {
            try object(web, "web")
            try require(web.object.keys.allSatisfy { $0 == "provider" }, "web 字段")
            try text(web["provider"], "web.provider")
        }
        for section in ["rules", "skills", "mcp"] { if let value = raw.object[section] { try object(value, section) } }
        for (section, key) in [("rules", "sources"), ("rules", "linkSources"), ("skills", "sources")] {
            if let values = raw[section].object[key] { try texts(values, section + "." + key) }
        }
        if let servers = raw["mcp"].object["servers"] {
            try object(servers, "mcp.servers")
            for (name, server) in servers.object {
                let field = "mcp.servers." + name
                try require(name.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]*$", options: .regularExpression) != nil && !name.contains("__"), field)
                try object(server, field)
                let http = server.object["url"] != nil
                if http {
                    try require(server.object["command"] == nil, field)
                    try text(server["url"], field + ".url")
                    try require(URL(string: server["url"].text)?.scheme != nil, field + ".url")
                } else {
                    try text(server["command"], field + ".command")
                    if let args = server.object["args"] { try texts(args, field + ".args", empty: true) }
                }
                let key = http ? "headers" : "env"
                if let secrets = server.object[key] {
                    try object(secrets, field + "." + key)
                    try require(secrets.object.values.allSatisfy { $0.isText && (!http || $0.text.unicodeScalars.allSatisfy { (32...126).contains($0.value) }) }, field + "." + key)
                }
            }
        }
        if let debug = raw.object["debugMode"] { try require(debug.isBool, "debugMode") }
        if let level = raw.object["logLevel"] { try require(["error", "warn", "info", "debug", "trace"].contains(level.text), "logLevel") }
    }
    /// 个人／界面偏好文件的形制校验（`<magic.base>/preferences.json`）。
    @discardableResult static func preferences(_ raw: SettingsValue) throws -> SettingsValue {
        try object(raw, "偏好配置根")
        if let status = raw.object["statusLine"] {
            try object(status, "statusLine")
            let cells = status["cells"]
            try require(cells.isArray && cells.array.allSatisfy { $0.isText && ["session", "model", "reasoning", "context", "workspace", "branch"].contains($0.text) }, "statusLine.cells")
            try require(Set(cells.array.map(\.text)).count == cells.array.count, "statusLine.cells")
            if let color = status.object["color"] { try require(color.isBool, "statusLine.color") }
        }
        if let motion = raw.object["motion"] {
            try object(motion, "motion")
            if let style = motion.object["style"] { try require(["starburst", "dots", "breathe", "off"].contains(style.text), "motion.style") }
        }
        if let theme = raw.object["theme"] {
            try object(theme, "theme")
            if let preset = theme.object["preset"] { try require(["crisp-obsidian", "warm-carbon", "deep-ink"].contains(preset.text), "theme.preset") }
            if let mode = theme.object["mode"] { try require(["auto", "light", "dark"].contains(mode.text), "theme.mode") }
        }
        if let duration = raw.object["turnDuration"] { try require(["elapsed", "active"].contains(duration.text), "turnDuration") }
        if let inputMode = raw.object["inputMode"] { try require(["queue", "insert"].contains(inputMode.text), "inputMode") }
        if let experimental = raw.object["experimental"] {
            try object(experimental, "experimental")
            if let voice = experimental.object["voice"] { try require(voice.isBool, "experimental.voice") }
        }
        guard let voice = raw.object["voice"] else { return raw }
        var normalized = raw
        normalized.put("voice", try normalizeVoice(voice))
        return normalized
    }
    static let voiceFields = ["baseURL", "model", "language", "apiKey", "timeoutMs"]

    private static func normalizeVoice(_ voice: SettingsValue) throws -> SettingsValue {
        try object(voice, "voice")
        if let backend = voice.object["backend"] {
            try require(["system", "openai"].contains(backend.text), "voice.backend")
        }
        var result = voice
        if var service = voice.object["openai"] {
            try object(service, "voice.openai")
            for key in voiceFields {
                guard let field = service.object[key] else { continue }
                let name = "voice.openai." + key
                if key == "timeoutMs" {
                    try positive(field, name)
                    try require((1000...300000).contains(field.number ?? 0), name)
                    continue
                }
                try require(field.isText, name)
                if key == "apiKey" {
                    try require(field.text.utf8.allSatisfy { (33...126).contains($0) }, name)
                }
                let value = field.text.trimmingCharacters(in: .whitespacesAndNewlines)
                if value.isEmpty {
                    try require(key == "language" || key == "apiKey", name)
                    service.put(key, nil)
                } else if key == "baseURL" {
                    guard let url = URL(string: value) else { throw WireError.invalid("服务地址无效") }
                    service.put(key, .string(try SettingsModels.normalizeBaseURL(url.standardized.absoluteString)))
                } else {
                    service.put(key, .string(value))
                }
            }
            result.put("openai", service)
        }
        if voice["backend"].text == "openai" {
            try text(result["openai"]["baseURL"], "voice.openai.baseURL")
            try text(result["openai"]["model"], "voice.openai.model")
        }
        return result
    }
    /// 保存时的网页引用校验——与 `@magic/engine` 的 `webReferenceProblem` 同一条尺子。
    static func webReference(_ raw: SettingsValue) throws {
        guard let web = raw.object["web"] else { return }
        let provider = web["provider"].text
        guard let entry = raw["providers"].object[provider] else {
            throw WireError.invalid("web.provider 指向未知连接「\(provider)」")
        }
        try require(entry["vendor"].text == "deepseek", "web.provider 须为 DeepSeek 官方连接")
        // `region` 是既有模型连接层的官方区域字段，不在这里拒；
        // 有效地址是否固定由 `NativeSettings.apply` 按供应商适配解析后判。
        try require(entry.object["baseURL"] == nil, "web.provider 须使用固定官方地址")
    }
}
