import CryptoKit
import Foundation
import Security

/// 直连凭据和本机签发的设备邀请只进钥匙串，不与窗口设置一起保存。
public enum PairingKeychain {
    private static var direct: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.magiccode.companion",
         kSecAttrAccount as String: "direct-engine"]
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
