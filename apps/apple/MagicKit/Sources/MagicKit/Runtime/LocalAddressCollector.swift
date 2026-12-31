import Darwin
import Foundation
#if os(macOS)
import SystemConfiguration
#endif

public struct NetworkInterfaceAddress: Hashable, Sendable {
    public let name: String
    public let address: String

    public init(name: String, address: String) {
        self.name = name
        self.address = address
    }
}

/// 按局域网直连、mDNS 主机名、Tailscale 与其余可路由地址排序本机候选端点。
public enum LocalAddressCollector {
    public static func rankEndpoints(interfaces: [NetworkInterfaceAddress],
                                     localHostName: String?,
                                     port: Int) -> [String] {
        guard port > 0 && port <= 65535 else { return [] }
        var tier1: [String] = []
        var tier2: [String] = []
        var tier3: [String] = []
        var tier4: [String] = []

        for iface in interfaces {
            let addr = iface.address.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let octets = parseIPv4(addr) else { continue }
            guard octets.0 != 127, !(octets.0 == 169 && octets.1 == 254),
                  !(octets.0 == 0 && octets.1 == 0 && octets.2 == 0 && octets.3 == 0) else {
                continue
            }
            if isRFC1918(octets), iface.name.hasPrefix("en") {
                tier1.append(addr)
            } else if isCGNAT(octets), iface.name.hasPrefix("utun") {
                tier3.append(addr)
            } else {
                tier4.append(addr)
            }
        }

        if let normalized = normalizedLocalHostName(localHostName) {
            tier2.append(normalized)
        }

        var seen = Set<String>()
        var result: [String] = []
        for host in tier1 + tier2 + tier3 + tier4 {
            let key = host.lowercased()
            guard seen.insert(key).inserted else { continue }
            result.append("\(host):\(port)")
        }
        return result
    }

    public static func candidates(port: Int) -> [String] {
        guard port > 0 && port <= 65535 else { return [] }
        var interfaces: [NetworkInterfaceAddress] = []
        var first: UnsafeMutablePointer<ifaddrs>?
        if getifaddrs(&first) == 0, let start = first {
            defer { freeifaddrs(start) }
            var cursor: UnsafeMutablePointer<ifaddrs>? = start
            while let entry = cursor {
                defer { cursor = entry.pointee.ifa_next }
                guard let addr = entry.pointee.ifa_addr else { continue }
                let flags = entry.pointee.ifa_flags
                guard (flags & UInt32(IFF_UP)) != 0,
                      (flags & UInt32(IFF_LOOPBACK)) == 0,
                      addr.pointee.sa_family == UInt8(AF_INET) else { continue }
                var sin = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                guard inet_ntop(AF_INET, &sin.sin_addr, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil else { continue }
                let ip = decodeCString(buffer)
                let name = String(cString: entry.pointee.ifa_name)
                interfaces.append(NetworkInterfaceAddress(name: name, address: ip))
            }
        }
        return rankEndpoints(interfaces: interfaces, localHostName: currentLocalHostName(), port: port)
    }

    private static func currentLocalHostName() -> String? {
        #if os(macOS)
        if let local = SCDynamicStoreCopyLocalHostName(nil) as String?, !local.isEmpty {
            return local
        }
        #endif
        var buffer = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        guard gethostname(&buffer, buffer.count) == 0 else { return nil }
        return decodeCString(buffer)
    }

    private static func decodeCString(_ buffer: [CChar]) -> String {
        String(decoding: buffer.prefix(while: { $0 != 0 }).map(UInt8.init(bitPattern:)), as: UTF8.self)
    }

    private static func normalizedLocalHostName(_ raw: String?) -> String? {
        guard var host = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty else { return nil }
        while host.hasSuffix(".") { host.removeLast() }
        guard !host.isEmpty else { return nil }
        let lower = host.lowercased()
        if lower == "localhost" || lower == "localhost.local" { return nil }
        if isIPAddress(host) { return nil }
        if lower.hasSuffix(".local") {
            return host
        }
        if let dot = host.firstIndex(of: ".") {
            let label = String(host[..<dot])
            guard !label.isEmpty, label.lowercased() != "localhost" else { return nil }
            return "\(label).local"
        }
        return "\(host).local"
    }

    private static func isIPAddress(_ value: String) -> Bool {
        var v4 = in_addr()
        if inet_pton(AF_INET, value, &v4) == 1 { return true }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, value, &v6) == 1 { return true }
        return false
    }

    private static func parseIPv4(_ value: String) -> (UInt8, UInt8, UInt8, UInt8)? {
        var addr = in_addr()
        guard inet_pton(AF_INET, value, &addr) == 1 else { return nil }
        let bytes = withUnsafeBytes(of: addr.s_addr) { Array($0) }
        guard bytes.count == 4 else { return nil }
        return (bytes[0], bytes[1], bytes[2], bytes[3])
    }

    private static func isRFC1918(_ o: (UInt8, UInt8, UInt8, UInt8)) -> Bool {
        o.0 == 10 || (o.0 == 172 && (16...31).contains(o.1)) || (o.0 == 192 && o.1 == 168)
    }

    private static func isCGNAT(_ o: (UInt8, UInt8, UInt8, UInt8)) -> Bool {
        o.0 == 100 && (64...127).contains(o.1)
    }
}
