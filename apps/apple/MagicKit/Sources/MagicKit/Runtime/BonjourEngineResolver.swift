import Darwin
import Foundation
import Network

/// 通过 Bonjour `_magiccode._tcp` TXT 记录定位目标节点的当前局域网地址。
public final class BonjourEngineResolver: Sendable {
    public init() {}

    public static func endpointString(from endpoint: NWEndpoint) -> String? {
        guard case .hostPort(let host, let port) = endpoint else { return nil }
        switch host {
        case .ipv4(let v4):
            let bytes = [UInt8](v4.rawValue)
            guard bytes.count == 4 else { return nil }
            // 跳过回环、未指定与 USB NCM 等链路本地地址 (169.254.0.0/16)，避免拔线后地址失效。
            if bytes[0] == 127 || (bytes[0] == 169 && bytes[1] == 254) ||
                (bytes[0] == 0 && bytes[1] == 0 && bytes[2] == 0 && bytes[3] == 0) {
                return nil
            }
            var addr = in_addr()
            bytes.withUnsafeBytes { raw in
                withUnsafeMutableBytes(of: &addr.s_addr) { dst in
                    dst.copyMemory(from: raw)
                }
            }
            var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            guard inet_ntop(AF_INET, &addr, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil else { return nil }
            return "\(decodeCString(buffer)):\(port.rawValue)"
        case .ipv6(let v6):
            let bytes = [UInt8](v6.rawValue)
            guard bytes.count == 16 else { return nil }
            // 跳过 fe80:: 链路本地地址及 :: / ::1，避免 TLS/URL 端点携带接口作用域后缀或回环地址。
            if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 { return nil }
            if bytes[0..<15].allSatisfy({ $0 == 0 }) && (bytes[15] == 0 || bytes[15] == 1) { return nil }
            var addr = in6_addr()
            bytes.withUnsafeBytes { raw in
                withUnsafeMutableBytes(of: &addr) { dst in
                    dst.copyMemory(from: raw)
                }
            }
            var buffer = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
            guard inet_ntop(AF_INET6, &addr, &buffer, socklen_t(INET6_ADDRSTRLEN)) != nil else { return nil }
            return "[\(decodeCString(buffer))]:\(port.rawValue)"
        case .name(let hostname, _):
            var clean = hostname.trimmingCharacters(in: .whitespacesAndNewlines)
            while clean.hasSuffix(".") { clean.removeLast() }
            guard !clean.isEmpty else { return nil }
            return "\(clean):\(port.rawValue)"
        @unknown default:
            return nil
        }
    }

    private static func decodeCString(_ buffer: [CChar]) -> String {
        String(decoding: buffer.prefix(while: { $0 != 0 }).map(UInt8.init(bitPattern:)), as: UTF8.self)
    }

    public func resolveEndpoint(forNodeId nodeId: String, timeout: Duration = .seconds(3)) async -> String? {
        let target = nodeId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !target.isEmpty else { return nil }
        let queue = DispatchQueue(label: "com.magiccode.bonjour-resolver")
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_magiccode._tcp", domain: nil), using: .tcp)
        let state = ResolverState(browser: browser)

        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                state.attach(continuation: continuation)
                let timer = Task {
                    try? await Task.sleep(for: timeout)
                    if !Task.isCancelled {
                        state.finishWithFallback()
                    }
                }
                state.attachTimer(timer)

                browser.browseResultsChangedHandler = { results, _ in
                    for result in results {
                        guard case .bonjour(let txt) = result.metadata,
                              txt.dictionary["node"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == target else {
                            continue
                        }
                        Self.probe(service: result.endpoint, state: state, queue: queue)
                    }
                }
                browser.stateUpdateHandler = { browserState in
                    if case .failed = browserState {
                        state.finishWithFallbackIfNoProbes()
                    }
                }
                browser.start(queue: queue)
            }
        } onCancel: {
            state.finish(nil)
        }
    }

    public static func resolveServiceEndpoint(_ service: NWEndpoint,
                                              timeout: Duration = .seconds(4)) async -> String? {
        let queue = DispatchQueue(label: "com.magiccode.bonjour-service-resolver")
        let state = ResolverState(browser: nil)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                state.attach(continuation: continuation)
                let timer = Task {
                    try? await Task.sleep(for: timeout)
                    if !Task.isCancelled {
                        state.finishWithFallback()
                    }
                }
                state.attachTimer(timer)
                Self.probe(service: service, state: state, queue: queue)
            }
        } onCancel: {
            state.finish(nil)
        }
    }

    private static func probe(service: NWEndpoint, state: ResolverState, queue: DispatchQueue) {
        let key = "\(service)"
        guard state.beginProbe(key: key) else { return }

        let wifiV4Params = NWParameters.tcp
        wifiV4Params.requiredInterfaceType = .wifi
        if let ip = wifiV4Params.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options {
            ip.version = .v4
        }
        startProbe(service: service, params: wifiV4Params, state: state, queue: queue)

        let v4Params = NWParameters.tcp
        if let ip = v4Params.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options {
            ip.version = .v4
        }
        startProbe(service: service, params: v4Params, state: state, queue: queue)

        // 若当前网络只有 IPv6，并行探测一次常规 TCP 作为回退。
        let anyParams = NWParameters.tcp
        startProbe(service: service, params: anyParams, state: state, queue: queue)
    }

    private static func startProbe(service: NWEndpoint, params: NWParameters,
                                   state: ResolverState, queue: DispatchQueue) {
        let connection = NWConnection(to: service, using: params)
        guard state.trackConnection(connection) else {
            connection.cancel()
            return
        }
        connection.stateUpdateHandler = { connState in
            switch connState {
            case .ready:
                let resolved = connection.currentPath?.remoteEndpoint.flatMap(Self.endpointString(from:))
                connection.cancel()
                guard let resolved else {
                    state.probeEnded(connection)
                    return
                }
                if !resolved.hasPrefix("[") {
                    state.finish(resolved)
                } else {
                    state.recordFallback(resolved, after: connection, queue: queue)
                }
            case .failed, .cancelled:
                connection.cancel()
                state.probeEnded(connection)
            default:
                break
            }
        }
        connection.start(queue: queue)
    }
}

private final class ResolverState: @unchecked Sendable {
    private let lock = NSLock()
    private let browser: NWBrowser?
    private var continuation: CheckedContinuation<String?, Never>?
    private var timer: Task<Void, Never>?
    private var finished = false
    private var probedServices = Set<String>()
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]
    private var fallbackEndpoint: String?

    init(browser: NWBrowser?) {
        self.browser = browser
    }

    func attach(continuation: CheckedContinuation<String?, Never>) {
        let pendingFinish: Bool
        lock.lock()
        if finished {
            pendingFinish = true
        } else {
            self.continuation = continuation
            pendingFinish = false
        }
        lock.unlock()
        if pendingFinish {
            continuation.resume(returning: nil)
        }
    }

    func attachTimer(_ timer: Task<Void, Never>) {
        let cancelNow: Bool
        lock.lock()
        if finished {
            cancelNow = true
        } else {
            self.timer = timer
            cancelNow = false
        }
        lock.unlock()
        if cancelNow { timer.cancel() }
    }

    func beginProbe(key: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return false }
        return probedServices.insert(key).inserted
    }

    func trackConnection(_ connection: NWConnection) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return false }
        activeConnections[ObjectIdentifier(connection)] = connection
        return true
    }

    func probeEnded(_ connection: NWConnection) {
        lock.lock()
        activeConnections.removeValue(forKey: ObjectIdentifier(connection))
        lock.unlock()
    }

    func recordFallback(_ endpoint: String, after connection: NWConnection, queue: DispatchQueue) {
        var shouldSchedule = false
        lock.lock()
        activeConnections.removeValue(forKey: ObjectIdentifier(connection))
        if !finished && fallbackEndpoint == nil {
            fallbackEndpoint = endpoint
            shouldSchedule = true
        }
        lock.unlock()
        if shouldSchedule {
            // 给并行 IPv4 探测留出短暂窗口，避免无谓退回到 IPv6。
            queue.asyncAfter(deadline: .now() + .milliseconds(300)) { [weak self] in
                self?.finishWithFallback()
            }
        }
    }

    func finishWithFallback() {
        let candidate: String?
        lock.lock()
        candidate = fallbackEndpoint
        lock.unlock()
        finish(candidate)
    }

    func finishWithFallbackIfNoProbes() {
        let candidate: String?
        let shouldFinish: Bool
        lock.lock()
        shouldFinish = activeConnections.isEmpty
        candidate = fallbackEndpoint
        lock.unlock()
        if shouldFinish { finish(candidate) }
    }

    func finish(_ value: String?) {
        let cont: CheckedContinuation<String?, Never>?
        let timerToCancel: Task<Void, Never>?
        let conns: [NWConnection]
        lock.lock()
        guard !finished else {
            lock.unlock()
            return
        }
        finished = true
        cont = continuation
        continuation = nil
        timerToCancel = timer
        timer = nil
        conns = Array(activeConnections.values)
        activeConnections.removeAll()
        lock.unlock()

        timerToCancel?.cancel()
        browser?.cancel()
        for conn in conns { conn.cancel() }
        cont?.resume(returning: value)
    }
}
