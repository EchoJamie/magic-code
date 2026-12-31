import CryptoKit
import Foundation
import Network
import Observation

public let NEARBY_PAIRING_SERVICE_TYPE = "_magicpair._tcp"
private let MAX_PAIRING_FRAME_BYTES = 65_536
private let DNS_SERVICE_POLICY_DENIED: Int32 = -65570

private func isLocalNetworkPolicyDenied(_ error: NWError) -> Bool {
    if case .dns(let code) = error, code == DNS_SERVICE_POLICY_DENIED {
        return true
    }
    return false
}

private struct FrameEnvelope: Decodable {
    let type: String
}

private struct PairHello: Codable, Sendable {
    var type: String = "pair.hello"
    var version: Int = 1
    let deviceName: String
    let clientPublicKey: String
    let clientNonce: String
}

private struct PairChallenge: Codable, Sendable {
    var type: String = "pair.challenge"
    var version: Int = 1
    let hostName: String
    let nodeId: String
    let serverPublicKey: String
    let serverNonce: String
}

private struct PairResult: Codable, Sendable {
    var type: String = "pair.result"
    let accepted: Bool
    let encryptedPayload: String?
    let reason: String?
}

public struct PairGrantPayload: Codable, Hashable, Sendable {
    public let invite: CompanionInvite
    public let hostName: String
    public let endpoints: [String]
    public let serviceName: String?

    public init(invite: CompanionInvite, hostName: String, endpoints: [String], serviceName: String? = nil) {
        self.invite = invite
        self.hostName = hostName
        self.endpoints = endpoints
        self.serviceName = serviceName
    }
}

public enum NearbyPairingError: LocalizedError, Equatable, Sendable {
    case invalidMessage
    case frameTooLarge
    case nodeMismatch
    case rejected(String?)
    case busy
    case timedOut
    case connectionClosed
    case cryptoFailure

    public var errorDescription: String? {
        switch self {
        case .invalidMessage:
            MagicLanguage.system("配对消息格式无效", "Invalid pairing message")
        case .frameTooLarge:
            MagicLanguage.system("配对消息超出大小限制", "Pairing message exceeded size limit")
        case .nodeMismatch:
            MagicLanguage.system("设备身份与预期节点不匹配", "Host identity did not match expected node")
        case .rejected(let reason):
            reason?.isEmpty == false ? reason : MagicLanguage.system("对方拒绝了配对请求", "Pairing request was declined")
        case .busy:
            MagicLanguage.system("对方正在处理另一个配对请求", "Host is busy with another pairing request")
        case .timedOut:
            MagicLanguage.system("配对确认已超时", "Pairing confirmation timed out")
        case .connectionClosed:
            MagicLanguage.system("配对连接已关闭", "Pairing connection closed")
        case .cryptoFailure:
            MagicLanguage.system("配对密钥校验失败", "Pairing cryptographic verification failed")
        }
    }
}

public enum NearbyPairingCrypto {
    public static func transcriptHash(clientPub: Data, serverPub: Data,
                                      clientNonce: Data, serverNonce: Data,
                                      nodeId: String) -> Data {
        var hasher = SHA256()
        hasher.update(data: Data("magic-nearby-pair-v1".utf8))
        let fields = [clientPub, serverPub, clientNonce, serverNonce, Data(nodeId.utf8)]
        for field in fields {
            var length = UInt32(field.count).bigEndian
            withUnsafeBytes(of: &length) { hasher.update(bufferPointer: $0) }
            hasher.update(data: field)
        }
        return Data(hasher.finalize())
    }

    public static func deriveKeys(myPrivateKey: P256.KeyAgreement.PrivateKey,
                                  peerPublicKeyRaw: Data,
                                  transcriptHash: Data) throws -> (sasCode: String, symmetricKey: SymmetricKey) {
        let peerKey: P256.KeyAgreement.PublicKey
        let sharedSecret: SharedSecret
        do {
            peerKey = try P256.KeyAgreement.PublicKey(rawRepresentation: peerPublicKeyRaw)
            sharedSecret = try myPrivateKey.sharedSecretFromKeyAgreement(with: peerKey)
        } catch {
            throw NearbyPairingError.cryptoFailure
        }
        let sasKey = sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self, salt: transcriptHash,
            sharedInfo: Data("sas".utf8), outputByteCount: 4
        )
        let value = sasKey.withUnsafeBytes { raw -> UInt32 in
            raw.loadUnaligned(as: UInt32.self).bigEndian
        } % 1_000_000
        let sasCode = String(format: "%03d %03d", value / 1000, value % 1000)
        let symmetricKey = sharedSecret.hkdfDerivedSymmetricKey(
            using: SHA256.self, salt: transcriptHash,
            sharedInfo: Data("aes-gcm-key".utf8), outputByteCount: 32
        )
        return (sasCode, symmetricKey)
    }

    public static func seal(_ payload: PairGrantPayload, key: SymmetricKey, transcriptHash: Data) throws -> String {
        let data = try JSONEncoder().encode(payload)
        do {
            let box = try AES.GCM.seal(data, using: key, authenticating: transcriptHash)
            guard let combined = box.combined else { throw NearbyPairingError.cryptoFailure }
            return combined.base64EncodedString()
        } catch {
            throw NearbyPairingError.cryptoFailure
        }
    }

    public static func open(_ base64: String, key: SymmetricKey, transcriptHash: Data) throws -> PairGrantPayload {
        guard let combined = Data(base64Encoded: base64) else {
            throw NearbyPairingError.cryptoFailure
        }
        let plaintext: Data
        do {
            let box = try AES.GCM.SealedBox(combined: combined)
            plaintext = try AES.GCM.open(box, using: key, authenticating: transcriptHash)
        } catch {
            throw NearbyPairingError.cryptoFailure
        }
        do {
            return try JSONDecoder().decode(PairGrantPayload.self, from: plaintext)
        } catch {
            throw NearbyPairingError.invalidMessage
        }
    }

    fileprivate static func randomNonce(byteCount: Int = 16) -> Data {
        SymmetricKey(size: .init(bitCount: byteCount * 8)).withUnsafeBytes { Data($0) }
    }
}

public struct DiscoveredNearbyHost: Identifiable, Hashable, Sendable {
    public var id: String { nodeId.isEmpty ? serviceName : nodeId }
    public let serviceName: String
    public let hostName: String
    public let nodeId: String
    public let listenPort: Int?
    public let protocolVersion: Int
    public let endpoint: NWEndpoint

    public init(serviceName: String, hostName: String, nodeId: String,
                listenPort: Int?, protocolVersion: Int = 1, endpoint: NWEndpoint) {
        self.serviceName = serviceName
        self.hostName = hostName
        self.nodeId = nodeId
        self.listenPort = listenPort
        self.protocolVersion = protocolVersion
        self.endpoint = endpoint
    }
}

public struct PendingNearbyPairRequest: Identifiable, Sendable {
    public let id: UUID
    public let deviceName: String
    public let verificationCode: String
    public let createdAt: Date

    public init(id: UUID = UUID(), deviceName: String, verificationCode: String, createdAt: Date = .now) {
        self.id = id
        self.deviceName = deviceName
        self.verificationCode = verificationCode
        self.createdAt = createdAt
    }
}

private enum NearbyFrameIO {
    static func encode<T: Encodable>(_ value: T) throws -> Data {
        let payload = try JSONEncoder().encode(value)
        guard payload.count <= MAX_PAIRING_FRAME_BYTES else {
            throw NearbyPairingError.frameTooLarge
        }
        var frame = Data(capacity: 4 + payload.count)
        var len = UInt32(payload.count).bigEndian
        withUnsafeBytes(of: &len) { frame.append(contentsOf: $0) }
        frame.append(payload)
        return frame
    }

    static func send<T: Encodable>(_ value: T, over connection: NWConnection,
                                   final: Bool = false) async throws {
        let frame = try encode(value)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            connection.send(
                content: frame,
                contentContext: final ? .finalMessage : .defaultMessage,
                isComplete: true,
                completion: .contentProcessed { error in
                    if let error { continuation.resume(throwing: error) }
                    else { continuation.resume() }
                }
            )
        }
    }

    static func receivePayload(from connection: NWConnection) async throws -> Data {
        let header = try await receiveExact(count: 4, from: connection)
        let length = header.withUnsafeBytes { raw -> UInt32 in
            raw.loadUnaligned(as: UInt32.self).bigEndian
        }
        guard length > 0 else { throw NearbyPairingError.invalidMessage }
        guard length <= UInt32(MAX_PAIRING_FRAME_BYTES) else { throw NearbyPairingError.frameTooLarge }
        return try await receiveExact(count: Int(length), from: connection)
    }

    static func receive<T: Decodable>(_ type: T.Type, from connection: NWConnection) async throws -> T {
        let payload = try await receivePayload(from: connection)
        do {
            return try JSONDecoder().decode(T.self, from: payload)
        } catch {
            throw NearbyPairingError.invalidMessage
        }
    }

    private static func receiveExact(count: Int, from connection: NWConnection) async throws -> Data {
        var buffer = Data(capacity: count)
        while buffer.count < count {
            let remaining = count - buffer.count
            let chunk: Data = try await withCheckedThrowingContinuation { continuation in
                connection.receive(minimumIncompleteLength: 1, maximumLength: remaining) { data, _, isComplete, error in
                    if let error {
                        continuation.resume(throwing: error)
                    } else if let data, !data.isEmpty {
                        continuation.resume(returning: data)
                    } else if isComplete {
                        continuation.resume(throwing: NearbyPairingError.connectionClosed)
                    } else {
                        continuation.resume(returning: Data())
                    }
                }
            }
            buffer.append(chunk)
        }
        return buffer
    }

    static func waitUntilReady(_ connection: NWConnection, queue: DispatchQueue) async throws {
        final class ReadyState: @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<Void, Error>?
            private var outcome: Result<Void, Error>?

            func attach(_ continuation: CheckedContinuation<Void, Error>) {
                let resolved: Result<Void, Error>?
                lock.lock()
                if let outcome {
                    resolved = outcome
                } else {
                    self.continuation = continuation
                    resolved = nil
                }
                lock.unlock()
                if let resolved { continuation.resume(with: resolved) }
            }

            func finish(_ result: Result<Void, Error>) {
                let cont: CheckedContinuation<Void, Error>?
                lock.lock()
                guard outcome == nil else {
                    lock.unlock()
                    return
                }
                outcome = result
                cont = continuation
                continuation = nil
                lock.unlock()
                cont?.resume(with: result)
            }
        }

        let state = ReadyState()
        connection.stateUpdateHandler = { connState in
            switch connState {
            case .ready:
                state.finish(.success(()))
            case .failed(let error):
                state.finish(.failure(error))
            case .cancelled:
                state.finish(.failure(NearbyPairingError.connectionClosed))
            default:
                break
            }
        }
        connection.start(queue: queue)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            state.attach(continuation)
        }
    }

    static func sendAndClose<T: Encodable>(_ value: T, over connection: NWConnection) async {
        do {
            try await send(value, over: connection, final: true)
            // 排空对端已在途的 PairHello 字节并等待 FIN，避免立即 cancel 触发 TCP RST 丢掉忙/拒绝帧。
            await withTaskGroup(of: Void.self) { group in
                group.addTask {
                    while !Task.isCancelled {
                        let done: Bool = await withCheckedContinuation { continuation in
                            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { _, _, isComplete, error in
                                continuation.resume(returning: isComplete || error != nil)
                            }
                        }
                        if done { break }
                    }
                }
                group.addTask {
                    try? await Task.sleep(for: .milliseconds(250))
                }
                _ = await group.next()
                group.cancelAll()
                connection.cancel()
            }
        } catch {
            connection.cancel()
        }
    }
}

/// Mac 端被动近场配对监听器：仅监听并等待用户确认，不主动浏览。
@MainActor @Observable
public final class NearbyPairingAdvertiser {
    public private(set) var active = false
    public private(set) var port: UInt16?
    public private(set) var bonjourRegistered = false
    public private(set) var bonjourBlocked = false
    public private(set) var pendingRequest: PendingNearbyPairRequest?
    public private(set) var lastError: String?

    private struct ActiveSession {
        let id: UUID
        let connection: NWConnection
        let symmetricKey: SymmetricKey
        let transcriptHash: Data
        let timeoutTask: Task<Void, Never>
        let peerClosedTask: Task<Void, Never>
    }

    @ObservationIgnored private var listener: NWListener?
    @ObservationIgnored private var registrationTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var nodeId: String = ""
    @ObservationIgnored private var hostName: String = ""
    @ObservationIgnored private var handshakeTimeout: Duration = .seconds(10)
    @ObservationIgnored private var activeSession: ActiveSession?
    @ObservationIgnored private var approvingSessionId: UUID?
    @ObservationIgnored private var handshakeConnection: NWConnection?
    @ObservationIgnored private let queue = DispatchQueue(label: "com.magiccode.nearby-advertiser")

    public init() {}

    public func start(nodeId: String, hostName: String, listenPort: Int,
                      includePeerToPeer: Bool = true, advertiseBonjour: Bool = true,
                      handshakeTimeout: Duration = .seconds(10),
                      bonjourRegistrationTimeout: Duration = .seconds(3)) {
        stop()
        self.nodeId = nodeId
        self.hostName = hostName
        self.handshakeTimeout = handshakeTimeout
        bonjourRegistered = false
        bonjourBlocked = false
        registrationTimeoutTask?.cancel()
        registrationTimeoutTask = nil
        lastError = nil

        let params = NWParameters.tcp
        params.includePeerToPeer = includePeerToPeer
        let newListener: NWListener
        do {
            newListener = try NWListener(using: params)
        } catch {
            lastError = error.localizedDescription
            return
        }
        if advertiseBonjour {
            newListener.service = NWListener.Service(
                name: hostName,
                type: NEARBY_PAIRING_SERVICE_TYPE,
                txtRecord: NWTXTRecord([
                    "node": nodeId,
                    "name": hostName,
                    "v": "1",
                    "port": String(listenPort)
                ])
            )
            newListener.serviceRegistrationUpdateHandler = { [weak self] change in
                Task { @MainActor in
                    guard let self, self.listener === newListener else { return }
                    switch change {
                    case .add:
                        self.bonjourRegistered = true
                        self.bonjourBlocked = false
                        self.registrationTimeoutTask?.cancel()
                        self.registrationTimeoutTask = nil
                    case .remove:
                        self.bonjourRegistered = false
                    @unknown default:
                        break
                    }
                }
            }
        }
        listener = newListener
        newListener.stateUpdateHandler = { [weak self] state in
            Task { @MainActor in
                guard let self, self.listener === newListener else { return }
                switch state {
                case .ready:
                    self.active = true
                    self.port = newListener.port?.rawValue
                    self.lastError = nil
                    if advertiseBonjour && !self.bonjourRegistered && self.registrationTimeoutTask == nil {
                        self.registrationTimeoutTask = Task { [weak self] in
                            try? await Task.sleep(for: bonjourRegistrationTimeout)
                            guard !Task.isCancelled, let self,
                                  self.listener === newListener,
                                  self.active, !self.bonjourRegistered else { return }
                            self.bonjourBlocked = true
                        }
                    }
                case .waiting(let error):
                    if isLocalNetworkPolicyDenied(error) {
                        self.bonjourBlocked = true
                        self.registrationTimeoutTask?.cancel()
                        self.registrationTimeoutTask = nil
                    }
                case .failed(let error):
                    self.registrationTimeoutTask?.cancel()
                    self.registrationTimeoutTask = nil
                    self.bonjourRegistered = false
                    self.bonjourBlocked = isLocalNetworkPolicyDenied(error)
                    self.lastError = error.localizedDescription
                    self.active = false
                    self.port = nil
                case .cancelled:
                    self.registrationTimeoutTask?.cancel()
                    self.registrationTimeoutTask = nil
                    self.bonjourRegistered = false
                    self.bonjourBlocked = false
                    self.active = false
                    self.port = nil
                default:
                    break
                }
            }
        }
        newListener.newConnectionHandler = { [weak self] connection in
            Task { @MainActor in
                guard let self, self.listener === newListener else {
                    connection.cancel()
                    return
                }
                self.handleIncoming(connection)
            }
        }
        newListener.start(queue: queue)
    }

    public func approve(grant: @escaping () async throws -> PairGrantPayload) async {
        guard let session = activeSession, approvingSessionId == nil else { return }
        approvingSessionId = session.id
        session.timeoutTask.cancel()
        defer {
            if approvingSessionId == session.id {
                approvingSessionId = nil
            }
        }

        do {
            let payload = try await grant()
            guard activeSession?.id == session.id else { return }
            let sealed = try NearbyPairingCrypto.seal(payload, key: session.symmetricKey,
                                                      transcriptHash: session.transcriptHash)
            activeSession = nil
            pendingRequest = nil
            try? await NearbyFrameIO.send(
                PairResult(accepted: true, encryptedPayload: sealed, reason: nil),
                over: session.connection,
                final: true
            )
            await Self.waitForPeerCloseAndCancel(session.peerClosedTask, connection: session.connection)
        } catch {
            guard activeSession?.id == session.id else { return }
            activeSession = nil
            pendingRequest = nil
            lastError = error.localizedDescription
            try? await NearbyFrameIO.send(
                PairResult(accepted: false, encryptedPayload: nil, reason: error.localizedDescription),
                over: session.connection,
                final: true
            )
            await Self.waitForPeerCloseAndCancel(session.peerClosedTask, connection: session.connection)
        }
    }

    public func reject(reason: String? = nil) {
        guard let session = activeSession, approvingSessionId != session.id else { return }
        activeSession = nil
        pendingRequest = nil
        session.timeoutTask.cancel()
        Task {
            try? await NearbyFrameIO.send(
                PairResult(accepted: false, encryptedPayload: nil, reason: reason),
                over: session.connection,
                final: true
            )
            await Self.waitForPeerCloseAndCancel(session.peerClosedTask, connection: session.connection)
        }
    }

    public func stop() {
        registrationTimeoutTask?.cancel()
        registrationTimeoutTask = nil
        bonjourRegistered = false
        bonjourBlocked = false
        let oldListener = listener
        listener = nil
        oldListener?.cancel()
        if let handshake = handshakeConnection {
            handshakeConnection = nil
            handshake.cancel()
        }
        approvingSessionId = nil
        if let session = activeSession {
            activeSession = nil
            pendingRequest = nil
            session.timeoutTask.cancel()
            session.peerClosedTask.cancel()
            let connection = session.connection
            Task {
                try? await NearbyFrameIO.send(
                    PairResult(accepted: false, encryptedPayload: nil, reason: "cancelled"),
                    over: connection,
                    final: true
                )
                connection.cancel()
            }
        }
        active = false
        port = nil
        pendingRequest = nil
    }

    private func handlePeerClosed(sessionId: UUID) {
        guard let session = activeSession,
              session.id == sessionId,
              approvingSessionId != sessionId else { return }
        activeSession = nil
        pendingRequest = nil
        session.timeoutTask.cancel()
        session.connection.cancel()
    }

    private static func waitForPeerCloseAndCancel(_ peerClosedTask: Task<Void, Never>,
                                                   connection: NWConnection) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await peerClosedTask.value }
            group.addTask { try? await Task.sleep(for: .milliseconds(250)) }
            _ = await group.next()
            group.cancelAll()
        }
        peerClosedTask.cancel()
        connection.cancel()
    }

    private func handleIncoming(_ connection: NWConnection) {
        if activeSession != nil || handshakeConnection != nil {
            let queue = self.queue
            Task {
                do {
                    try await NearbyFrameIO.waitUntilReady(connection, queue: queue)
                    await NearbyFrameIO.sendAndClose(
                        PairResult(accepted: false, encryptedPayload: nil, reason: "busy"),
                        over: connection
                    )
                } catch {
                    connection.cancel()
                }
            }
            return
        }

        handshakeConnection = connection
        let queue = self.queue
        let expectedNodeId = nodeId
        let currentHostName = hostName
        let timeout = handshakeTimeout

        Task { @MainActor [weak self] in
            guard let self else {
                connection.cancel()
                return
            }
            do {
                let (hello, keys, transcript) = try await withThrowingTaskGroup(
                    of: (PairHello, (sasCode: String, symmetricKey: SymmetricKey), Data).self
                ) { group in
                    group.addTask {
                        try await withTaskCancellationHandler {
                            try await NearbyFrameIO.waitUntilReady(connection, queue: queue)
                            let hello = try await NearbyFrameIO.receive(PairHello.self, from: connection)
                            guard hello.type == "pair.hello", hello.version == 1,
                                  let clientPubData = Data(base64Encoded: hello.clientPublicKey),
                                  let clientNonce = Data(base64Encoded: hello.clientNonce),
                                  clientNonce.count == 16 else {
                                throw NearbyPairingError.invalidMessage
                            }
                            let serverKey = P256.KeyAgreement.PrivateKey()
                            let serverPubData = serverKey.publicKey.rawRepresentation
                            let serverNonce = NearbyPairingCrypto.randomNonce(byteCount: 16)
                            let transcript = NearbyPairingCrypto.transcriptHash(
                                clientPub: clientPubData, serverPub: serverPubData,
                                clientNonce: clientNonce, serverNonce: serverNonce,
                                nodeId: expectedNodeId
                            )
                            let keys = try NearbyPairingCrypto.deriveKeys(
                                myPrivateKey: serverKey, peerPublicKeyRaw: clientPubData,
                                transcriptHash: transcript
                            )
                            let challenge = PairChallenge(
                                hostName: currentHostName,
                                nodeId: expectedNodeId,
                                serverPublicKey: serverPubData.base64EncodedString(),
                                serverNonce: serverNonce.base64EncodedString()
                            )
                            try await NearbyFrameIO.send(challenge, over: connection)
                            return (hello, keys, transcript)
                        } onCancel: {
                            connection.cancel()
                        }
                    }
                    group.addTask {
                        try await Task.sleep(for: timeout)
                        throw NearbyPairingError.timedOut
                    }
                    guard let result = try await group.next() else {
                        throw NearbyPairingError.connectionClosed
                    }
                    group.cancelAll()
                    return result
                }

                guard self.handshakeConnection === connection else {
                    connection.cancel()
                    return
                }
                self.handshakeConnection = nil
                let sessionId = UUID()
                let timeoutTask = Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(60))
                    guard !Task.isCancelled, let self, self.activeSession?.id == sessionId else { return }
                    self.reject(reason: "timeout")
                }
                let peerClosedTask = Task { [weak self] in
                    while !Task.isCancelled {
                        let done: Bool = await withCheckedContinuation { continuation in
                            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { _, _, isComplete, error in
                                continuation.resume(returning: isComplete || error != nil)
                            }
                        }
                        if done { break }
                    }
                    guard !Task.isCancelled else { return }
                    self?.handlePeerClosed(sessionId: sessionId)
                }
                self.activeSession = ActiveSession(
                    id: sessionId, connection: connection,
                    symmetricKey: keys.symmetricKey,
                    transcriptHash: transcript,
                    timeoutTask: timeoutTask,
                    peerClosedTask: peerClosedTask
                )
                self.pendingRequest = PendingNearbyPairRequest(
                    id: sessionId,
                    deviceName: hello.deviceName,
                    verificationCode: keys.sasCode
                )
            } catch {
                if self.handshakeConnection === connection {
                    self.handshakeConnection = nil
                    self.lastError = error.localizedDescription
                }
                if (error as? NearbyPairingError) == .timedOut {
                    connection.cancel()
                } else {
                    await NearbyFrameIO.sendAndClose(
                        PairResult(accepted: false, encryptedPayload: nil, reason: error.localizedDescription),
                        over: connection
                    )
                }
            }
        }
    }

    isolated deinit {
        registrationTimeoutTask?.cancel()
        listener?.cancel()
        handshakeConnection?.cancel()
        activeSession?.timeoutTask.cancel()
        activeSession?.peerClosedTask.cancel()
        activeSession?.connection.cancel()
    }
}

/// 移动端近场发现浏览器。
@MainActor @Observable
public final class NearbyPairingBrowser {
    public private(set) var hosts: [DiscoveredNearbyHost] = []
    public private(set) var localNetworkDenied = false
    public private(set) var browseError: String?

    @ObservationIgnored private var browser: NWBrowser?
    @ObservationIgnored private let queue = DispatchQueue(label: "com.magiccode.nearby-browser")

    public init() {}

    public func start(includePeerToPeer: Bool = true) {
        stop()
        localNetworkDenied = false
        browseError = nil
        let params = NWParameters.tcp
        params.includePeerToPeer = includePeerToPeer
        let newBrowser = NWBrowser(
            for: .bonjourWithTXTRecord(type: NEARBY_PAIRING_SERVICE_TYPE, domain: nil),
            using: params
        )
        browser = newBrowser
        newBrowser.stateUpdateHandler = { [weak self] state in
            Task { @MainActor in
                guard let self, self.browser === newBrowser else { return }
                switch state {
                case .ready:
                    self.localNetworkDenied = false
                    self.browseError = nil
                case .waiting(let error), .failed(let error):
                    if isLocalNetworkPolicyDenied(error) {
                        self.localNetworkDenied = true
                        self.browseError = MagicLanguage.system(
                            "未获得本地网络权限，请在「系统设置 → 隐私与安全性 → 本地网络」中允许 Magic Code。",
                            "Local Network access is denied. Enable Magic Code in Settings → Privacy & Security → Local Network."
                        )
                    } else {
                        self.browseError = error.localizedDescription
                    }
                default:
                    break
                }
            }
        }
        newBrowser.browseResultsChangedHandler = { [weak self] results, _ in
            var byKey: [String: DiscoveredNearbyHost] = [:]
            for result in results {
                guard case .service(let serviceName, _, _, _) = result.endpoint else { continue }
                let dict: [String: String]
                if case .bonjour(let txt) = result.metadata { dict = txt.dictionary }
                else { dict = [:] }
                let nodeId = (dict["node"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let hostName = (dict["name"] ?? serviceName).trimmingCharacters(in: .whitespacesAndNewlines)
                let listenPort = dict["port"].flatMap(Int.init)
                let protocolVersion = dict["v"].flatMap(Int.init) ?? 1
                let host = DiscoveredNearbyHost(
                    serviceName: serviceName,
                    hostName: hostName.isEmpty ? serviceName : hostName,
                    nodeId: nodeId,
                    listenPort: listenPort,
                    protocolVersion: protocolVersion,
                    endpoint: result.endpoint
                )
                let key = host.id
                if let existing = byKey[key], existing.listenPort != nil && host.listenPort == nil {
                    continue
                }
                byKey[key] = host
            }
            let sorted = byKey.values.sorted {
                $0.hostName.localizedCaseInsensitiveCompare($1.hostName) == .orderedAscending
            }
            Task { @MainActor in
                guard let self, self.browser === newBrowser else { return }
                self.hosts = sorted
            }
        }
        newBrowser.start(queue: queue)
    }

    public func stop() {
        let old = browser
        browser = nil
        old?.cancel()
        hosts = []
        localNetworkDenied = false
        browseError = nil
    }

    isolated deinit {
        browser?.cancel()
    }
}

/// 移动端近场配对客户端。
public enum NearbyPairingClient {
    public static func requestPairing(to host: DiscoveredNearbyHost,
                                      deviceName: String,
                                      includePeerToPeer: Bool = true,
                                      onChallenge: @MainActor @Sendable (String, String) -> Void) async throws -> PairGrantPayload {
        if host.protocolVersion >= 2 && !host.nodeId.isEmpty {
            let resolved = await BonjourEngineResolver.resolveServiceEndpoint(host.endpoint)
            let fallback: String?
            if resolved == nil {
                fallback = await BonjourEngineResolver().resolveEndpoint(forNodeId: host.nodeId)
            } else {
                fallback = nil
            }
            guard let target = resolved ?? fallback else {
                throw NearbyPairingError.connectionClosed
            }
            return try await requestPairing(
                toWSS: target,
                nodeId: host.nodeId,
                deviceName: deviceName,
                onChallenge: onChallenge
            )
        }
        return try await requestPairing(
            to: host.endpoint,
            expectedNodeId: host.nodeId.isEmpty ? nil : host.nodeId,
            deviceName: deviceName,
            includePeerToPeer: includePeerToPeer,
            onChallenge: onChallenge
        )
    }

    public static func requestPairing(toWSS endpoint: String,
                                      nodeId: String,
                                      deviceName: String,
                                      onChallenge: @MainActor @Sendable (String, String) -> Void) async throws -> PairGrantPayload {
        let socket: NodeSocket
        do {
            socket = try NodeSocket(endpoint: endpoint, path: NEARBY_PAIR_PATH, pinnedNodeId: nodeId)
        } catch {
            throw NearbyPairingError.invalidMessage
        }
        defer { socket.close() }

        return try await withTaskCancellationHandler {
            var iterator = socket.messages.makeAsyncIterator()
            let clientKey = P256.KeyAgreement.PrivateKey()
            let clientPubData = clientKey.publicKey.rawRepresentation
            let clientNonce = NearbyPairingCrypto.randomNonce(byteCount: 16)
            let hello = PairHello(
                deviceName: deviceName,
                clientPublicKey: clientPubData.base64EncodedString(),
                clientNonce: clientNonce.base64EncodedString()
            )
            do {
                try await socket.send(JSONEncoder().encode(hello))
            } catch let error as URLError where error.code == .noPermissionsToReadFile {
                throw NearbyPairingError.rejected(MagicLanguage.system("对方已关闭附近设备配对", "Nearby pairing is turned off on the host"))
            } catch {
                throw NearbyPairingError.connectionClosed
            }

            let firstPayload: Data
            do {
                guard let next = try await iterator.next() else {
                    throw NearbyPairingError.connectionClosed
                }
                firstPayload = next
            } catch let error as NearbyPairingError {
                throw error
            } catch let error as URLError where error.code == .noPermissionsToReadFile {
                throw NearbyPairingError.rejected(MagicLanguage.system("对方已关闭附近设备配对", "Nearby pairing is turned off on the host"))
            } catch {
                throw NearbyPairingError.connectionClosed
            }

            let envelope: FrameEnvelope
            do {
                envelope = try JSONDecoder().decode(FrameEnvelope.self, from: firstPayload)
            } catch {
                throw NearbyPairingError.invalidMessage
            }
            if envelope.type == "pair.result" {
                let earlyResult: PairResult
                do {
                    earlyResult = try JSONDecoder().decode(PairResult.self, from: firstPayload)
                } catch {
                    throw NearbyPairingError.invalidMessage
                }
                guard !earlyResult.accepted else { throw NearbyPairingError.invalidMessage }
                if earlyResult.reason == "busy" { throw NearbyPairingError.busy }
                if earlyResult.reason == "timeout" { throw NearbyPairingError.timedOut }
                throw NearbyPairingError.rejected(earlyResult.reason)
            }
            let challenge: PairChallenge
            do {
                challenge = try JSONDecoder().decode(PairChallenge.self, from: firstPayload)
            } catch {
                throw NearbyPairingError.invalidMessage
            }
            guard challenge.type == "pair.challenge", challenge.version == 1,
                  let serverPubData = Data(base64Encoded: challenge.serverPublicKey),
                  let serverNonce = Data(base64Encoded: challenge.serverNonce),
                  serverNonce.count == 16 else {
                throw NearbyPairingError.invalidMessage
            }
            guard challenge.nodeId.lowercased() == nodeId.lowercased() else {
                throw NearbyPairingError.nodeMismatch
            }

            let transcript = NearbyPairingCrypto.transcriptHash(
                clientPub: clientPubData, serverPub: serverPubData,
                clientNonce: clientNonce, serverNonce: serverNonce,
                nodeId: challenge.nodeId
            )
            let keys = try NearbyPairingCrypto.deriveKeys(
                myPrivateKey: clientKey, peerPublicKeyRaw: serverPubData,
                transcriptHash: transcript
            )
            await onChallenge(challenge.hostName, keys.sasCode)
            try Task.checkCancellation()

            let secondPayload: Data
            do {
                guard let next = try await iterator.next() else {
                    throw NearbyPairingError.connectionClosed
                }
                secondPayload = next
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                throw NearbyPairingError.connectionClosed
            }
            let result: PairResult
            do {
                result = try JSONDecoder().decode(PairResult.self, from: secondPayload)
            } catch {
                throw NearbyPairingError.invalidMessage
            }
            guard result.type == "pair.result" else {
                throw NearbyPairingError.invalidMessage
            }
            if !result.accepted {
                if result.reason == "busy" { throw NearbyPairingError.busy }
                if result.reason == "timeout" { throw NearbyPairingError.timedOut }
                throw NearbyPairingError.rejected(result.reason)
            }
            guard let encrypted = result.encryptedPayload else {
                throw NearbyPairingError.invalidMessage
            }
            let grant = try NearbyPairingCrypto.open(encrypted, key: keys.symmetricKey,
                                                     transcriptHash: transcript)
            guard grant.invite.nodeId.lowercased() == challenge.nodeId.lowercased() else {
                throw NearbyPairingError.nodeMismatch
            }
            return grant
        } onCancel: {
            socket.close()
        }
    }

    public static func requestPairing(to endpoint: NWEndpoint,
                                      expectedNodeId: String?,
                                      deviceName: String,
                                      includePeerToPeer: Bool = true,
                                      onChallenge: @MainActor @Sendable (String, String) -> Void) async throws -> PairGrantPayload {
        let params = NWParameters.tcp
        params.includePeerToPeer = includePeerToPeer
        let connection = NWConnection(to: endpoint, using: params)
        let queue = DispatchQueue(label: "com.magiccode.nearby-client")
        defer { connection.cancel() }

        return try await withTaskCancellationHandler {
            try await NearbyFrameIO.waitUntilReady(connection, queue: queue)
            try Task.checkCancellation()

            let clientKey = P256.KeyAgreement.PrivateKey()
            let clientPubData = clientKey.publicKey.rawRepresentation
            let clientNonce = NearbyPairingCrypto.randomNonce(byteCount: 16)
            let hello = PairHello(
                deviceName: deviceName,
                clientPublicKey: clientPubData.base64EncodedString(),
                clientNonce: clientNonce.base64EncodedString()
            )
            try await NearbyFrameIO.send(hello, over: connection)

            let payload = try await NearbyFrameIO.receivePayload(from: connection)
            let envelope: FrameEnvelope
            do {
                envelope = try JSONDecoder().decode(FrameEnvelope.self, from: payload)
            } catch {
                throw NearbyPairingError.invalidMessage
            }
            if envelope.type == "pair.result" {
                let earlyResult: PairResult
                do {
                    earlyResult = try JSONDecoder().decode(PairResult.self, from: payload)
                } catch {
                    throw NearbyPairingError.invalidMessage
                }
                guard !earlyResult.accepted else { throw NearbyPairingError.invalidMessage }
                if earlyResult.reason == "busy" { throw NearbyPairingError.busy }
                if earlyResult.reason == "timeout" { throw NearbyPairingError.timedOut }
                throw NearbyPairingError.rejected(earlyResult.reason)
            }
            let challenge: PairChallenge
            do {
                challenge = try JSONDecoder().decode(PairChallenge.self, from: payload)
            } catch {
                throw NearbyPairingError.invalidMessage
            }
            guard challenge.type == "pair.challenge", challenge.version == 1,
                  let serverPubData = Data(base64Encoded: challenge.serverPublicKey),
                  let serverNonce = Data(base64Encoded: challenge.serverNonce),
                  serverNonce.count == 16 else {
                throw NearbyPairingError.invalidMessage
            }
            if let expectedNodeId,
               challenge.nodeId.lowercased() != expectedNodeId.lowercased() {
                throw NearbyPairingError.nodeMismatch
            }

            let transcript = NearbyPairingCrypto.transcriptHash(
                clientPub: clientPubData, serverPub: serverPubData,
                clientNonce: clientNonce, serverNonce: serverNonce,
                nodeId: challenge.nodeId
            )
            let keys = try NearbyPairingCrypto.deriveKeys(
                myPrivateKey: clientKey, peerPublicKeyRaw: serverPubData,
                transcriptHash: transcript
            )
            await onChallenge(challenge.hostName, keys.sasCode)
            try Task.checkCancellation()

            let result = try await NearbyFrameIO.receive(PairResult.self, from: connection)
            guard result.type == "pair.result" else {
                throw NearbyPairingError.invalidMessage
            }
            if !result.accepted {
                if result.reason == "busy" { throw NearbyPairingError.busy }
                if result.reason == "timeout" { throw NearbyPairingError.timedOut }
                throw NearbyPairingError.rejected(result.reason)
            }
            guard let encrypted = result.encryptedPayload else {
                throw NearbyPairingError.invalidMessage
            }
            let grant = try NearbyPairingCrypto.open(encrypted, key: keys.symmetricKey,
                                                     transcriptHash: transcript)
            guard grant.invite.nodeId.lowercased() == challenge.nodeId.lowercased() else {
                throw NearbyPairingError.nodeMismatch
            }
            return grant
        } onCancel: {
            connection.cancel()
        }
    }
}
