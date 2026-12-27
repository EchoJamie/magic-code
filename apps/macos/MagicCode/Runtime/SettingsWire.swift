import Foundation

struct SettingsCallResult: Codable {
    let request: String?
    let base: String?
    let configPath: String?
    let saved: Bool
    let note: String?
    let snapshot: SettingsSnapshot?
    let error: String?
    /// Models.dev 检索的答复（`{ matches, note? }`）——只有检索请求才带。
    var modelsDev: SettingsValue? = nil
    /// 写入或刷新失败后，本机配置/偏好文件本身是否已不可读或解析失败。
    var readFailed: Bool? = nil
}

enum SettingsCall {
    static func run(metadataURL: URL, request: SettingsValue, environment: [String: String]) async throws -> SettingsCallResult {
        let metadata = try SettingsFile.read(metadataURL.path)
        let settings = try NativeSettings(request: request, metadata: metadata, environment: environment)
        // 检索 Models.dev（手动对位）——**只读本地资料**：不改配置、不联网兜底。
        if let search = request.object["modelsDevSearch"] {
            let query = search["query"].text
            let matches = settings.models.searchModelsDev(query: query, limit: Int(search["limit"].number ?? 20))
            let note = settings.models.modelsDevSnapshot() == nil
                ? "尚未获取 Models.dev 资料；请先在任一连接上刷新模型列表与资料"
                : matches.isEmpty ? "没有匹配「\(query.trimmingCharacters(in: .whitespacesAndNewlines))」的型号" : nil
            return SettingsCallResult(request: request["request"].text, base: request["base"].text, configPath: request["configPath"].text,
                saved: false, note: nil, snapshot: nil, error: nil,
                modelsDev: .object(["matches": .array(matches), "note": note.map(SettingsValue.string) ?? .null]))
        }
        return await perform(request: request, apply: settings.apply, read: {
            if let raw = try? SettingsFile.read(settings.path) { _ = await settings.models.refreshMetadata(Array(raw["providers"].object.values)) }
            return try settings.read(preview: request.object["preview"])
        }, canRead: {
            // 仅在遭遇读取期间并发变更的瞬态错误时重试一次，避免持久坏文件重复读盘校验。
            do { _ = try settings.read(preview: nil); return true } catch {
                guard error.localizedDescription == "配置在读取期间已改变，请重新读取" else { return false }
                return (try? settings.read(preview: nil)) != nil
            }
        })
    }
    /// 保存只执行一次；后续读失败仍保留已保存事实。
    static func perform(request: SettingsValue, apply: (SettingsValue, String?) async throws -> String,
                        read: () async throws -> SettingsSnapshot,
                        canRead: (() -> Bool)? = nil) async -> SettingsCallResult {
        var saved = false, note: String?
        do {
            if let action = request.object["action"] {
                let stampValid: Bool
                switch request.object["stamp"] {
                case .some(.null), .some(.string): stampValid = true
                default: stampValid = false
                }
                guard action.validSettingsAction, stampValid else {
                    throw WireError.invalid(action["type"].text == "prefs.set" ? "偏好设置参数无效" : "配置参数无效，未保存")
                }
                note = try await apply(action, request["stamp"] == .null ? nil : request["stamp"].text)
                saved = action["type"].text != "model.refresh"
            }
            let snapshot: SettingsSnapshot
            do { snapshot = try await read() } catch { snapshot = try await read() }
            return SettingsCallResult(request: request["request"].text, base: request["base"].text, configPath: request["configPath"].text,
                saved: saved, note: note, snapshot: snapshot, error: nil, readFailed: false)
        } catch {
            let readFailed: Bool
            if request.object["action"] == nil || saved || note != nil {
                readFailed = true
            } else if let canRead {
                readFailed = !canRead()
            } else {
                readFailed = false
            }
            return SettingsCallResult(request: request["request"].text, base: request["base"].text, configPath: request["configPath"].text,
                saved: saved, note: note, snapshot: nil, error: error.localizedDescription, readFailed: readFailed)
        }
    }
}

/// 仅用于原生协议值适配；用户编辑的是各页字段，不是 JSON。
indirect enum SettingsValue: Codable, Hashable {
    case object([String: SettingsValue]), array([SettingsValue]), string(String), number(Double), bool(Bool), null
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let value = try? c.decode(Bool.self) { self = .bool(value) }
        else if let value = try? c.decode(String.self) { self = .string(value) }
        else if let value = try? c.decode(Double.self) { self = .number(value) }
        else if let value = try? c.decode([String: SettingsValue].self) { self = .object(value) }
        else { self = .array(try c.decode([SettingsValue].self)) }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .object(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .bool(let v): try c.encode(v)
        case .null: try c.encodeNil()
        }
    }
    var object: [String: SettingsValue] { if case .object(let v) = self { return v }; return [:] }
    var array: [SettingsValue] { if case .array(let v) = self { return v }; return [] }
    var text: String { if case .string(let v) = self { return v }; return "" }
    var flag: Bool { if case .bool(let v) = self { return v }; return false }
    var number: Double? { if case .number(let v) = self { return v }; return nil }
    subscript(_ key: String) -> SettingsValue { object[key] ?? .null }
    static func strings(_ values: [String]) -> SettingsValue { .array(values.map { .string($0) }) }
}
struct SettingsSnapshot: Codable, Equatable {
    let preview: SettingsValue
    let configPath: String
    let preferencesPath: String?
    let base: String
    let stamp: String?
    let preferencesStamp: String?
    let configuration: SettingsValue
    let catalog: [SettingsValue]
    let vendors: [SettingsValue]
    let sources: [SettingsValue]
    init(preview: SettingsValue, configPath: String, preferencesPath: String? = nil, base: String, stamp: String?, preferencesStamp: String? = nil,
         configuration: SettingsValue, catalog: [SettingsValue], vendors: [SettingsValue], sources: [SettingsValue]) {
        self.preview = preview; self.configPath = configPath; self.preferencesPath = preferencesPath; self.base = base
        self.stamp = stamp; self.preferencesStamp = preferencesStamp; self.configuration = configuration
        self.catalog = catalog; self.vendors = vendors; self.sources = sources
    }
}

extension SettingsValue {
    var validSettingsAction: Bool {
        let v = self.object
        let type = self["type"].text
        func text(_ key: String) -> Bool { !self[key].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        func object(_ key: String) -> Bool { if case .object = self[key] { return true }; return false }
        func strings(_ key: String) -> Bool { if case .array(let values) = self[key] { return values.allSatisfy { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } }; return false }
        switch type {
        case "provider.save": return text("provider")
            && (v["protocol"] == nil || self["protocol"] == .null || ["responses", "messages", "chat-completions"].contains(self["protocol"].text))
            && (v["auth"] == nil || ["none", "bearer", "api-key"].contains(self["auth"].text))
            && ["vendor", "name", "region", "baseURL", "apiKey"].allSatisfy { key in if v[key] == nil { return true }; if case .string = self[key] { return true }; return false }
        case "provider.remove", "model.refresh": return text("provider")
        case "model.configure": return ["cantrip", "spell", "arcane"].contains(self["choice"].text) && text("provider") && text("model") && (v["initialize"] == nil || self["initialize"] == .bool(true) || self["initialize"] == .bool(false))
        case "model.defaultTier": return ["cantrip", "spell", "arcane"].contains(self["tier"].text)
        case "web.configure": return self["provider"] == .null || text("provider")
        case "model.clear": return ["cantrip", "spell", "arcane"].contains(self["choice"].text)
        case "model.override": return text("provider") && text("model") && (self["override"] == .null || object("override"))
        case "diagnostics.set":
            return (v["source"] == nil || ["app", "cli"].contains(self["source"].text)) && (v["debugMode"] != nil || v["logLevel"] != nil) && (v["debugMode"] == nil || self["debugMode"] == .bool(true) || self["debugMode"] == .bool(false)) && (v["logLevel"] == nil || LogLevel(rawValue: self["logLevel"].text) != nil)
        case "prefs.set":
            if let style = v["motionStyle"], !["starburst", "dots", "breathe", "off"].contains(style.text) { return false }
            if let voice = v["voice"], voice != .bool(true) && voice != .bool(false) { return false }
            if let config = v["voiceConfig"] {
                guard config.isObject else { return false }
                if let service = config.object["openai"], !service.isObject { return false }
            }
            if let duration = v["turnDuration"], !["elapsed", "active"].contains(duration.text) { return false }
            if let inputMode = v["inputMode"], !["queue", "insert"].contains(inputMode.text) { return false }
            if let theme = v["theme"] {
                guard case .object = theme else { return false }
                if let preset = theme.object["preset"], !["crisp-obsidian", "warm-carbon", "deep-ink"].contains(preset.text) { return false }
                if let mode = theme.object["mode"], !["auto", "light", "dark"].contains(mode.text) { return false }
            }
            if let status = v["statusLine"] {
                guard case .object = status, case .array(let cells) = status["cells"], Set(cells).count == cells.count,
                      cells.allSatisfy({ ["session", "model", "reasoning", "context", "workspace", "branch"].contains($0.text) }) else { return false }
                if let color = status.object["color"], color != .bool(true) && color != .bool(false) { return false }
            }
            return true
        case "mcp.save":
            let server = self["server"]
            let validServer = server.object.keys.allSatisfy { server["url"] == .null ? ["command", "args"].contains($0) : $0 == "url" }
                && (server["url"] == .null ? !server["command"].text.isEmpty && (server.object["args"] == nil || { if case .array(let values) = server["args"] { return values.allSatisfy { if case .string = $0 { return true }; return false } }; return false }()) : !server["url"].text.isEmpty)
            return text("name") && object("server") && validServer && object("secrets") && self["secrets"].object.values.allSatisfy { if $0 == .null { return true }; if case .string = $0 { return true }; return false }
        case "mcp.remove": return text("name")
        case "sources.set": return ["rules.sources", "rules.linkSources", "skills.sources"].contains(self["source"].text) && strings("paths")
        case "role.save": return text("id") && object("role")
        case "role.remove": return text("id")
        case "workspace.set": return self["roots"] == .null || strings("roots")
        default: return false
        }
    }
    var validSettingsPreview: Bool {
        guard let columns = self["columns"].number, columns >= 20, columns <= 300, columns.rounded() == columns else { return false }
        return (self["reducedMotion"] == .bool(true) || self["reducedMotion"] == .bool(false)) && SettingsValue.object(["type": .string("prefs.set"), "statusLine": self["statusLine"]]).validSettingsAction
    }
}
extension SettingsSnapshot {
    private enum Keys: String, CodingKey { case preview, configPath, preferencesPath, base, stamp, preferencesStamp, configuration, catalog, vendors, sources }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        preview = try c.decode(SettingsValue.self, forKey: .preview)
        configPath = try c.decode(String.self, forKey: .configPath)
        if c.contains(.preferencesPath) {
            let value = try c.decode(String.self, forKey: .preferencesPath)
            guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw WireError.invalid("preferencesPath 不能为空")
            }
            preferencesPath = value
        } else {
            preferencesPath = nil
        }
        base = try c.decode(String.self, forKey: .base)
        stamp = try c.decode(String?.self, forKey: .stamp)
        if let stamp, stamp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw WireError.invalid("stamp 不能为空")
        }
        preferencesStamp = try c.decodeIfPresent(String.self, forKey: .preferencesStamp)
        if let preferencesStamp, preferencesStamp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw WireError.invalid("preferencesStamp 不能为空")
        }
        configuration = try c.decode(SettingsValue.self, forKey: .configuration)
        catalog = try c.decode([SettingsValue].self, forKey: .catalog); vendors = try c.decode([SettingsValue].self, forKey: .vendors); sources = try c.decode([SettingsValue].self, forKey: .sources)
        guard case .object = configuration, case .object = preview else { throw WireError.invalid("设置快照必须包含已知配置与预览对象") }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(preview, forKey: .preview); try c.encode(configPath, forKey: .configPath)
        try c.encodeIfPresent(preferencesPath, forKey: .preferencesPath)
        try c.encode(base, forKey: .base)
        try c.encode(stamp, forKey: .stamp)
        if preferencesPath != nil || preferencesStamp != nil {
            try c.encode(preferencesStamp, forKey: .preferencesStamp)
        }
        try c.encode(configuration, forKey: .configuration)
        try c.encode(catalog, forKey: .catalog); try c.encode(vendors, forKey: .vendors); try c.encode(sources, forKey: .sources)
    }
}

extension SettingsValue {
    var validSettingsEnvelope: Bool {
        let fields = object
        guard ["request", "home", "base", "configPath"].allSatisfy({ !self[$0].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else { return false }
        return fields["preview"] == nil || self["preview"].validSettingsPreview
    }
    var validSettingsRequest: Bool {
        guard validSettingsEnvelope else { return false }
        if let action = object["action"] {
            guard action.validSettingsAction, let stamp = object["stamp"], stamp == .null || { if case .string = stamp { return true }; return false }() else { return false }
        }
        return true
    }
}
