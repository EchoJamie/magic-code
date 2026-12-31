import CryptoKit
import Foundation
import Security

/// 已配对直连引擎及其已知可达地址。
public struct PairedEngine: Codable, Hashable, Sendable, Identifiable {
    public static let maxFallbackEndpoints = 5

    public var id: String { nodeId }
    public var nodeId: String
    public var name: String
    public var token: String
    public var endpoint: String
    public var fallbackEndpoints: [String]
    public var serviceName: String?
    public var lastConnectedAt: Double?

    public var invite: CompanionInvite {
        CompanionInvite(nodeId: nodeId, endpoint: endpoint, token: token)
    }

    public var shortDeviceId: String { invite.shortDeviceId }

    public var candidateEndpoints: [String] {
        PairedEngine.dedupeEndpoints([endpoint] + fallbackEndpoints)
    }

    public init(nodeId: String, name: String, token: String, endpoint: String,
                fallbackEndpoints: [String] = [], serviceName: String? = nil,
                lastConnectedAt: Double? = nil) {
        let primary = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        self.nodeId = nodeId
        self.name = name
        self.token = token
        self.endpoint = primary
        self.fallbackEndpoints = PairedEngine.boundedFallbacks(fallbackEndpoints, excluding: primary)
        self.serviceName = serviceName
        self.lastConnectedAt = lastConnectedAt
    }

    public init(invite: CompanionInvite, name: String? = nil,
                fallbackEndpoints: [String] = [], serviceName: String? = nil,
                lastConnectedAt: Double? = nil) {
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let derivedName = (trimmedName?.isEmpty == false ? trimmedName : nil)
            ?? URL(string: "wss://\(invite.endpoint)")?.host
            ?? invite.endpoint
        self.init(nodeId: invite.nodeId, name: derivedName, token: invite.token,
                  endpoint: invite.endpoint, fallbackEndpoints: fallbackEndpoints,
                  serviceName: serviceName, lastConnectedAt: lastConnectedAt)
    }

    static func boundedFallbacks(_ endpoints: [String], excluding primary: String) -> [String] {
        let deduped = dedupeEndpoints(endpoints, excluding: primary)
        guard deduped.count > maxFallbackEndpoints else { return deduped }
        let durable = deduped.filter(isDurableEndpoint)
        if durable.count >= maxFallbackEndpoints {
            return Array(durable.prefix(maxFallbackEndpoints))
        }
        let ephemeral = deduped.filter { !isDurableEndpoint($0) }
        return durable + Array(ephemeral.prefix(maxFallbackEndpoints - durable.count))
    }

    private static func isDurableEndpoint(_ endpoint: String) -> Bool {
        let host = URL(string: "wss://\(endpoint)")?.host ?? endpoint
        let lower = host.lowercased()
        if lower.hasSuffix(".local") { return true }
        let parts = lower.split(separator: ".").compactMap { UInt8($0) }
        return parts.count == 4 && parts[0] == 100 && (64...127).contains(parts[1])
    }

    static func dedupeEndpoints(_ endpoints: [String], excluding primary: String? = nil) -> [String] {
        var seen = Set<String>()
        if let primary = primary?.trimmingCharacters(in: .whitespacesAndNewlines), !primary.isEmpty {
            seen.insert(primary)
        }
        var result: [String] = []
        for raw in endpoints {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }
}

/// 多引擎配对目录，维护当前选中的引擎与每台引擎的地址回退顺序。
public struct PairedEngineCatalog: Codable, Hashable, Sendable {
    public var activeNodeId: String?
    public var engines: [PairedEngine]

    public init(activeNodeId: String? = nil, engines: [PairedEngine] = []) {
        self.activeNodeId = activeNodeId
        self.engines = engines
    }

    public mutating func upsert(_ engine: PairedEngine, makeActive: Bool = true) {
        let primary = engine.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        if let index = engines.firstIndex(where: { $0.nodeId == engine.nodeId }) {
            let existing = engines[index]
            let incomingName = engine.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let mergedFallbacks = PairedEngine.boundedFallbacks(
                engine.fallbackEndpoints + [existing.endpoint] + existing.fallbackEndpoints,
                excluding: primary
            )
            engines[index] = PairedEngine(
                nodeId: engine.nodeId,
                name: incomingName.isEmpty ? existing.name : incomingName,
                token: engine.token,
                endpoint: primary,
                fallbackEndpoints: mergedFallbacks,
                serviceName: engine.serviceName ?? existing.serviceName,
                lastConnectedAt: engine.lastConnectedAt ?? existing.lastConnectedAt
            )
        } else {
            engines.append(PairedEngine(
                nodeId: engine.nodeId,
                name: engine.name,
                token: engine.token,
                endpoint: primary,
                fallbackEndpoints: engine.fallbackEndpoints,
                serviceName: engine.serviceName,
                lastConnectedAt: engine.lastConnectedAt
            ))
        }
        if makeActive || activeNodeId == nil {
            activeNodeId = engine.nodeId
        }
    }

    public mutating func remove(nodeId: String) {
        engines.removeAll { $0.nodeId == nodeId }
        if activeNodeId == nodeId {
            activeNodeId = engines.first?.nodeId
        }
    }

    public mutating func setActive(_ nodeId: String?) {
        if nodeId == nil || engines.contains(where: { $0.nodeId == nodeId }) {
            activeNodeId = nodeId
        }
    }

    public mutating func updateEndpoint(nodeId: String, primary: String,
                                        additionalFallbacks: [String] = [],
                                        name: String? = nil, connectedAt: Double? = nil) {
        guard let index = engines.firstIndex(where: { $0.nodeId == nodeId }) else { return }
        let newPrimary = primary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !newPrimary.isEmpty else { return }
        var engine = engines[index]
        let merged = PairedEngine.boundedFallbacks(
            [engine.endpoint] + engine.fallbackEndpoints + additionalFallbacks,
            excluding: newPrimary
        )
        engine.endpoint = newPrimary
        engine.fallbackEndpoints = merged
        if let name {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { engine.name = trimmed }
        }
        if let connectedAt { engine.lastConnectedAt = connectedAt }
        engines[index] = engine
    }

    static func migrated(from legacy: CompanionInvite) -> PairedEngineCatalog {
        let engine = PairedEngine(invite: legacy)
        return PairedEngineCatalog(activeNodeId: engine.nodeId, engines: [engine])
    }
}

/// 直连凭据和本机签发的设备邀请只进钥匙串，不与窗口设置一起保存。
public enum PairingKeychain {
    private static var direct: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.magiccode.companion",
         kSecAttrAccount as String: "direct-engine"]
    }

    private static var catalogQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.magiccode.companion",
         kSecAttrAccount as String: "paired-engines"]
    }

    public static func load() throws -> CompanionInvite? {
        guard let data = try read(direct) else { return nil }
        return try JSONDecoder().decode(CompanionInvite.self, from: data)
    }

    static func save(_ invite: CompanionInvite) throws {
        try write(JSONEncoder().encode(invite), to: direct)
    }

    public static func remove() throws {
        try delete(direct)
    }

    public static func loadCatalog() throws -> PairedEngineCatalog {
        if let data = try read(catalogQuery) {
            return try JSONDecoder().decode(PairedEngineCatalog.self, from: data)
        }
        if let legacy = try load() {
            let migrated = PairedEngineCatalog.migrated(from: legacy)
            try saveCatalog(migrated)
            #if os(iOS)
            try? delete(direct)
            #endif
            return migrated
        }
        return PairedEngineCatalog()
    }

    public static func saveCatalog(_ catalog: PairedEngineCatalog) throws {
        try write(JSONEncoder().encode(catalog), to: catalogQuery)
    }

    @discardableResult
    public static func upsertEngine(_ engine: PairedEngine, makeActive: Bool = true) throws -> PairedEngineCatalog {
        var catalog = try loadCatalog()
        catalog.upsert(engine, makeActive: makeActive)
        try saveCatalog(catalog)
        return catalog
    }

    @discardableResult
    public static func removeEngine(nodeId: String) throws -> PairedEngineCatalog {
        var catalog = try loadCatalog()
        catalog.remove(nodeId: nodeId)
        try saveCatalog(catalog)
        return catalog
    }

    @discardableResult
    public static func setActiveEngine(_ nodeId: String?) throws -> PairedEngineCatalog {
        var catalog = try loadCatalog()
        catalog.setActive(nodeId)
        try saveCatalog(catalog)
        return catalog
    }

    @discardableResult
    public static func updateEngineEndpoint(nodeId: String, primary: String,
                                            additionalFallbacks: [String] = [],
                                            name: String? = nil,
                                            connectedAt: Double? = nil) throws -> PairedEngineCatalog {
        var catalog = try loadCatalog()
        catalog.updateEndpoint(nodeId: nodeId, primary: primary,
                               additionalFallbacks: additionalFallbacks,
                               name: name, connectedAt: connectedAt)
        try saveCatalog(catalog)
        return catalog
    }

    #if os(macOS)
    private static func issued(by node: String, device: String?) -> [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: "com.magiccode.companion.issued.\(node)"]
        query[kSecAttrAccount as String] = device
        return query
    }

    public static func saveIssued(_ encoded: String) throws {
        let data = Data(encoded.utf8)
        let invite = try JSONDecoder().decode(CompanionInvite.self, from: data)
        try write(data, to: issued(by: invite.nodeId, device: invite.deviceId))
    }

    public static func loadIssued(node: String, device: String) throws -> String? {
        try read(issued(by: node, device: device)).map { String(decoding: $0, as: UTF8.self) }
    }

    public static func removeIssued(node: String, device: String? = nil) throws {
        try delete(issued(by: node, device: device))
    }
    #endif

    private static func check(_ status: OSStatus) throws {
        if status != errSecSuccess {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }

    private static func read(_ query: [String: Any]) throws -> Data? {
        var lookup = query
        lookup[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(lookup as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        guard let data = result as? Data else { throw CocoaError(.fileReadCorruptFile) }
        return data
    }

    private static func write(_ data: Data, to query: [String: Any]) throws {
        var attributes = query
        attributes[kSecValueData as String] = data
        #if os(iOS)
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        #endif
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status == errSecDuplicateItem {
            try check(SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary))
        } else { try check(status) }
    }

    private static func delete(_ query: [String: Any]) throws {
        let status = SecItemDelete(query as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }
}

extension CompanionInvite {
    var deviceId: String {
        SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    public var shortDeviceId: String { String(deviceId.prefix(12)) }
}
