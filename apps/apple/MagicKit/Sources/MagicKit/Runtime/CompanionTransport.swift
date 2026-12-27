import CryptoKit
import Foundation
import Network
import Security

struct CompanionFailure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

/// 节点用自签证书，配对时确认的是 SHA-256(SPKI)，而不是整张证书或裸 EC 点。
private final class PinnedNode: NSObject, URLSessionTaskDelegate {
    let nodeId: String

    init(_ nodeId: String) { self.nodeId = nodeId }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard let trust = challenge.protectionSpace.serverTrust,
              let leaf = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first,
              let key = SecCertificateCopyKey(leaf),
              let point = SecKeyCopyExternalRepresentation(key, nil) as Data?,
              let publicKey = try? P256.Signing.PublicKey(x963Representation: point),
              SHA256.hash(data: publicKey.derRepresentation).map({ String(format: "%02x", $0) }).joined() == nodeId else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct JSONLines {
    // nil 表示本行已超限，等到换行后再读下一条，其他请求仍共用此连接。
    private var partial: Data? = Data()

    mutating func append(_ bytes: Data) -> [Data] {
        var frames: [Data] = []
        for part in bytes.split(separator: 10, omittingEmptySubsequences: false) {
            partial?.append(part)
            if let line = partial, line.count > WIRE_MESSAGE_BUDGET_BYTES { partial = nil }
            if part.endIndex < bytes.endIndex {
                if let line = partial { frames.append(line) }
                partial = Data()
            }
        }
        return frames
    }
}

final class CompanionTransport: Sendable {
    private enum Channel: Sendable {
        case local(NWConnection, HostDiscovery)
        case remote(URLSession, URLSessionWebSocketTask, String)
    }
    private let channel: Channel

    init(record: HostDiscovery) {
        channel = .local(NWConnection(to: .unix(path: record.socket), using: .tcp), record)
    }

    private static func endpoint(_ invite: CompanionInvite) throws -> URL {
        guard let url = URL(string: "wss://\(invite.endpoint)\(COMPANION_PATH)"),
              url.host != nil, url.user == nil, url.password == nil,
              invite.nodeId.utf8.count == 64, invite.nodeId.allSatisfy(\.isHexDigit),
              !invite.token.isEmpty, !invite.token.contains(where: \.isWhitespace),
              url.path == COMPANION_PATH, url.query == nil, url.fragment == nil else { throw URLError(.badURL) }
        return url
    }

    init(invite: CompanionInvite) throws {
        var request = URLRequest(url: try Self.endpoint(invite))
        request.setValue("Bearer \(invite.token)", forHTTPHeaderField: "Authorization")
        let session = URLSession(configuration: .ephemeral, delegate: PinnedNode(invite.nodeId), delegateQueue: nil)
        channel = .remote(session, session.webSocketTask(with: request), invite.nodeId)
    }

    func check(_ welcome: CompanionResponseNativeWelcome) throws {
        guard matches(welcome.identity), welcome.projection.serviceInstance == welcome.identity.serviceInstance else {
            throw CompanionFailure(MagicLanguage.system("引擎身份或协议不匹配", "Engine identity or protocol mismatch"))
        }
    }

    private func matches(_ identity: ServiceIdentity) -> Bool {
        guard identity.protocol == NATIVE_PROTOCOL else { return false }
        switch channel {
        case let .local(_, record):
            return record.source == identity.source && record.base == identity.base &&
                record.serviceInstance == identity.serviceInstance
        case let .remote(_, _, nodeId):
            return identity.nodeId == nodeId
        }
    }

    func close() {
        switch channel {
        case .local(let socket, _): socket.cancel()
        case .remote(let session, _, _): session.invalidateAndCancel()
        }
    }

    func send(_ request: CompanionRequest) async throws {
        var data = try JSONEncoder().encode(request)
        switch channel {
        case .local(let socket, _):
            data.append(10)
            try await withCheckedThrowingContinuation { (result: CheckedContinuation<Void, Error>) in
                socket.send(content: data, completion: .contentProcessed { error in
                    if let error { result.resume(throwing: error) } else { result.resume() }
                })
            }
        case .remote(_, let webSocket, _):
            try await webSocket.send(.string(String(decoding: data, as: UTF8.self)))
        }
    }

    private func read(_ socket: URLSessionWebSocketTask) async throws -> Data {
        switch try await socket.receive() {
        case .data(let bytes): return bytes
        case .string(let text): return Data(text.utf8)
        @unknown default: throw URLError(.badServerResponse)
        }
    }

    func openInvite() async throws -> CompanionResponseNativeWelcome {
        guard case .remote(_, let socket, _) = channel else { throw URLError(.unsupportedURL) }
        socket.resume()
        switch try JSONDecoder().decode(CompanionResponse.self, from: await read(socket)) {
        case .nativeWelcome(let welcome):
            try check(welcome)
            return welcome
        case .nativeError(let error): throw CompanionFailure(error.reason)
        default: throw URLError(.badServerResponse)
        }
    }

    @concurrent
    func listen(_ receive: @MainActor @Sendable (CompanionResponse) -> Void) async throws {
        let decoder = JSONDecoder()
        switch channel {
        case let .local(socket, record):
            socket.start(queue: .global(qos: .userInitiated))
            try await send(.hello(.init(answersQuestions: true, protocol: NATIVE_PROTOCOL, version: record.version, source: record.source, base: record.base)))
            var lines = JSONLines()
            while !Task.isCancelled {
                let bytes: Data = try await withCheckedThrowingContinuation { result in
                    socket.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, error in
                        if let error { result.resume(throwing: error) }
                        else { result.resume(returning: data ?? Data()) }
                    }
                }
                guard !bytes.isEmpty else { return }
                for line in lines.append(bytes) {
                    // 共享观察通道可能收到新版 Engine 扩展的消息，跳过未知帧。
                    if let message = try? decoder.decode(CompanionResponse.self, from: line) { await receive(message) }
                }
            }
        case .remote(_, let socket, _):
            if socket.state == .suspended { socket.resume() }
            while !Task.isCancelled {
                let data = try await read(socket)
                if let message = try? decoder.decode(CompanionResponse.self, from: data) { await receive(message) }
            }
        }
    }
}

#if os(macOS)
public enum EngineCommand {
    /// 先排空 stdout 再等待退出，避免较大的设置快照写满管道。
    public static func run(_ executable: URL, _ arguments: [String], input: Data? = nil,
                           environment: [String: String]? = nil) async throws -> (Int32, Data) {
        let process = Process(), output = Pipe()
        process.executableURL = executable
        process.arguments = arguments
        if let environment { process.environment = environment }
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let pipe = input.map { _ in Pipe() }
        process.standardInput = pipe ?? FileHandle.nullDevice
        try Task.checkCancellation()
        let (exit, completed) = AsyncStream.makeStream(of: Int32.self)
        process.terminationHandler = { child in
            completed.yield(child.terminationStatus)
            completed.finish()
        }
        try process.run()
        return try await withTaskCancellationHandler {
            let bytes: Data = try await withCheckedThrowingContinuation { result in
                DispatchQueue.global(qos: .userInitiated).async {
                    do {
                        if let pipe, let input {
                            try pipe.fileHandleForWriting.write(contentsOf: input)
                            try pipe.fileHandleForWriting.close()
                        }
                        let bytes = try output.fileHandleForReading.readToEnd() ?? Data()
                        result.resume(returning: bytes)
                    } catch {
                        if process.isRunning { process.terminate() }
                        result.resume(throwing: error)
                    }
                }
            }
            var iterator = exit.makeAsyncIterator()
            guard let status = await iterator.next() else { throw CancellationError() }
            return (status, bytes)
        } onCancel: {
            if process.isRunning { process.terminate() }
        }
    }
}

struct LocalEngine {
    let executable: URL
    let home: URL
    let parent: URL?

    func call(_ request: CompanionRequest, preferences: Bool) async throws -> CompanionResult {
        var arguments = ["settings", "--home", home.path, "--stdin"]
        if let parent { arguments += ["--parent", parent.path] }
        if preferences { arguments.append("--preferences") }
        // 配置损坏时退出码为 1，响应仍含修复所需的路径和版本戳。
        let (_, data) = try await EngineCommand.run(executable, arguments, input: JSONEncoder().encode(request))
        guard case .companionResult(let result) = try JSONDecoder().decode(CompanionResponse.self, from: data) else { throw URLError(.badServerResponse) }
        return result
    }

    func cluster(_ action: ClusterAction?) async throws -> (ClusterProjection, String?) {
        var args: [String]
        var input: Data?
        switch action {
        case nil: args = ["status"]
        case .listenSet(let value):
            args = [value.enabled ? "enable" : "disable"]
            if let host = value.host { args += ["--host", host] }
            if let port = value.port { args += ["--port", String(Int(port))] }
        case .inviteExport(let value):
            args = ["export"]
            if let endpoint = value.suggestedEndpoint { args += ["--endpoint", endpoint] }
        case .inviteImport(let value):
            args = ["add", "--stdin"]
            if let endpoint = value.endpoint { args += ["--endpoint", endpoint] }
            if let label = value.label { args += ["--label", label] }
            switch value.invite {
            case .string(let code): input = Data(code.utf8)
            case .clusterInvite(let invite): input = try JSONEncoder().encode(invite)
            }
        case .peerEndpoint(let value):
            args = ["edit", value.nodeId, "--endpoint", value.endpoint]
            if let label = value.label { args += ["--label", label] }
        case .peerEnabled(let value): args = [value.enabled ? "resume" : "pause", value.nodeId]
        case .peerRemove(let value): args = ["remove", value.nodeId]
        case .pairingReset: args = ["reset-pairing"]
        case .companionIssue(let value): args = ["issue-companion", "--label", value.name, "--endpoint", value.endpoint]
        case .companionRevoke(let value): args = ["revoke-companion", value.id]
        case .reconnect: throw URLError(.notConnectedToInternet)
        }
        args += ["--home", home.path]
        if let parent { args += ["--parent", parent.path] }
        let (_, bytes) = try await EngineCommand.run(executable, ["cluster"] + args, input: input)
        struct Result: Decodable {
            let cluster: ClusterProjection?
            let invite: String?
            let error: String?
        }
        let result = try JSONDecoder().decode(Result.self, from: bytes)
        if let error = result.error { throw CompanionFailure(error) }
        guard let cluster = result.cluster else { throw URLError(.badServerResponse) }
        return (cluster, result.invite)
    }
}
#endif
