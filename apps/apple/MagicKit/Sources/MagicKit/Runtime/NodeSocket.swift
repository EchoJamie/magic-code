import CryptoKit
import Foundation
import NIOCore
import NIOHTTP1
import NIOPosix
import NIOSSL
import NIOWebSocket

struct NodeSocket: Sendable {
    private let channel: EventLoopFuture<Channel>
    private let upgraded: EventLoopFuture<Channel>
    private let input: AsyncThrowingStream<Data, Error>.Continuation
    let messages: AsyncThrowingStream<Data, Error>

    init(_ invite: CompanionInvite) throws {
        guard !invite.token.isEmpty, !invite.token.contains(where: \.isWhitespace) else {
            throw URLError(.badURL)
        }
        try self.init(
            endpoint: invite.endpoint,
            path: COMPANION_PATH,
            pinnedNodeId: invite.nodeId,
            bearerToken: invite.token
        )
    }

    init(endpoint: String, path: String, pinnedNodeId: String, bearerToken: String? = nil) throws {
        guard let url = URL(string: "wss://\(endpoint)\(path)"),
              let host = url.host, url.user == nil, url.password == nil,
              pinnedNodeId.utf8.count == 64, pinnedNodeId.allSatisfy(\.isHexDigit),
              url.path == path, url.query == nil, url.fragment == nil else { throw URLError(.badURL) }
        if let bearerToken, bearerToken.isEmpty || bearerToken.contains(where: \.isWhitespace) {
            throw URLError(.badURL)
        }

        // URLSession 在证书回调前就无法与旧 Ed25519 节点协商签名算法。
        var config = TLSConfiguration.makeClientConfiguration()
        config.verifySignatureAlgorithms = [.ecdsaSecp256R1Sha256, .ed25519]
        let context = try NIOSSLContext(configuration: config)
        let serverName = "n-\(pinnedNodeId.prefix(32)).\(pinnedNodeId.suffix(32)).magic.invalid"
        var headers = HTTPHeaders([("Host", endpoint)])
        if let bearerToken {
            headers.add(name: "Authorization", value: "Bearer \(bearerToken)")
        }
        let request = HTTPRequestHead(version: .http1_1, method: .GET, uri: url.path, headers: headers)

        let group = MultiThreadedEventLoopGroup.singleton
        let upgradePromise = group.next().makePromise(of: Channel.self)
        upgraded = upgradePromise.futureResult
        channel = ClientBootstrap(group: group)
            .connect(host: host, port: url.port ?? 443)
        let (stream, input) = AsyncThrowingStream<Data, Error>.makeStream()
        self.input = input
        messages = stream
        input.onTermination = { [channel] _ in
            upgradePromise.fail(CancellationError())
            channel.whenSuccess { $0.close(promise: nil) }
        }

        // 域名可能同时解析到多个地址，只在实际连接的通道上开始握手。
        channel.flatMapThrowing { channel in
            let pipeline = channel.pipeline.syncOperations
            let tls = try NIOSSLClientHandler(context: context, serverHostname: serverName) { chain, result in
                // nodeId 是完整 SPKI 的 SHA-256，校验通过才发送后续升级请求。
                let spki = try? chain.first?.extractPublicKey().toSPKIBytes()
                let pin = spki.map { bytes in
                    SHA256.hash(data: Data(bytes)).map { String(format: "%02x", $0) }.joined()
                }
                result.succeed(pin == pinnedNodeId ? .certificateVerified : .failed)
            }
            try pipeline.addHandler(tls)
            let websocket = NIOTypedWebSocketClientUpgrader<Void>(maxFrameSize: WIRE_MESSAGE_BUDGET_BYTES) { channel, _ in
                channel.eventLoop.makeCompletedFuture {
                    let frames = NIOWebSocketFrameAggregator(minNonFinalFragmentSize: 0, maxAccumulatedFrameCount: .max,
                                                             maxAccumulatedFrameSize: WIRE_MESSAGE_BUDGET_BYTES)
                    try channel.pipeline.syncOperations.addHandlers(frames, Messages(input, upgradePromise))
                    upgradePromise.succeed(channel)
                }
            }
            let upgrade = NIOTypedHTTPClientUpgradeConfiguration(
                upgradeRequestHead: request, upgraders: [websocket],
                notUpgradingCompletionHandler: { channel in
                    channel.eventLoop.makeCompletedFuture {
                        try channel.pipeline.syncOperations.addHandler(RejectedUpgrade(input: input, upgradePromise: upgradePromise))
                    }
                }
            )
            var http = NIOUpgradableHTTPClientPipelineConfiguration(upgradeConfiguration: upgrade)
            // Engine 可能把 welcome 和 101 响应放在同一批数据中。
            http.leftOverBytesStrategy = .forwardBytes
            return try pipeline.configureUpgradableHTTPClientPipeline(configuration: http)
        }.flatMap { $0 }.whenFailure { error in
            upgradePromise.fail(error)
            input.finish(throwing: error)
        }
    }

    func close() { input.finish() }

    func send(_ data: Data) async throws {
        let socket = try await upgraded.get()
        try await socket.writeAndFlush(WebSocketFrame(fin: true, opcode: .text, maskKey: .random(), data: ByteBuffer(bytes: data)))
    }
}

private final class RejectedUpgrade: ChannelInboundHandler {
    typealias InboundIn = HTTPClientResponsePart
    let input: AsyncThrowingStream<Data, Error>.Continuation
    let upgradePromise: EventLoopPromise<Channel>

    init(input: AsyncThrowingStream<Data, Error>.Continuation, upgradePromise: EventLoopPromise<Channel>) {
        self.input = input
        self.upgradePromise = upgradePromise
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        if case .head(let response) = unwrapInboundIn(data) {
            let error: URLError
            switch response.status {
            case .unauthorized: error = URLError(.userAuthenticationRequired)
            case .forbidden: error = URLError(.noPermissionsToReadFile)
            default: error = URLError(.badServerResponse)
            }
            upgradePromise.fail(error)
            input.finish(throwing: error)
        }
    }
}

private final class Messages: ChannelInboundHandler {
    typealias InboundIn = WebSocketFrame
    let input: AsyncThrowingStream<Data, Error>.Continuation
    let upgradePromise: EventLoopPromise<Channel>

    init(_ input: AsyncThrowingStream<Data, Error>.Continuation, _ upgradePromise: EventLoopPromise<Channel>) {
        self.input = input
        self.upgradePromise = upgradePromise
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        let frame = unwrapInboundIn(data)
        switch frame.opcode {
        case .binary, .text: input.yield(Data(frame.data.readableBytesView))
        case .ping, .connectionClose:
            let opcode: WebSocketOpcode = frame.opcode == .ping ? .pong : .connectionClose
            let response = WebSocketFrame(fin: true, opcode: opcode, maskKey: .random(), data: frame.data)
            context.channel.writeAndFlush(response, promise: nil)
            if frame.opcode == .connectionClose {
                var payload = frame.data
                if payload.readInteger(as: UInt16.self) == 1008, payload.readableBytesView.elementsEqual("revoked".utf8) {
                    input.finish(throwing: URLError(.userAuthenticationRequired))
                }
                context.close(promise: nil)
            }
        default: break
        }
    }

    func channelInactive(context: ChannelHandlerContext) {
        upgradePromise.fail(URLError(.networkConnectionLost))
        input.finish()
    }
    func errorCaught(context: ChannelHandlerContext, error: Error) {
        upgradePromise.fail(error)
        input.finish(throwing: error)
    }
}
