import Foundation

// Codable adapter for packages/contracts/src/conversation/native.ts; no fallback wire versions.
struct ServiceIdentity: Codable, Equatable {
    let `protocol`: Int
    let version: String
    let source: String
    let serviceInstance: String
    let base: String
    let nodeId: String?
    private enum CodingKeys: String, CodingKey {
        case `protocol`, version, source, serviceInstance, base, nodeId
    }
    init(protocol: Int, version: String, source: String, serviceInstance: String, base: String, nodeId: String? = nil) {
        self.protocol = `protocol`
        self.version = version
        self.source = source
        self.serviceInstance = serviceInstance
        self.base = base
        self.nodeId = nodeId
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        `protocol` = try c.decode(Int.self, forKey: .protocol)
        version = try c.decode(String.self, forKey: .version)
        source = try c.decode(String.self, forKey: .source)
        serviceInstance = try c.decode(String.self, forKey: .serviceInstance)
        base = try c.decode(String.self, forKey: .base)
        nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
    }
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.sameEngineInstance(as: rhs) && lhs.nodeId == rhs.nodeId
    }
    func sameEngineInstance(as other: Self) -> Bool {
        `protocol` == other.protocol && version == other.version && source == other.source &&
        serviceInstance == other.serviceInstance &&
        URL(fileURLWithPath: base).resolvingSymlinksInPath().path == URL(fileURLWithPath: other.base).resolvingSymlinksInPath().path
    }
}
struct HostDiscovery: Codable, Equatable {
    let `protocol`: Int
    let version: String
    let source: String
    let serviceInstance: String
    let socket: String
    let base: String
    let nodeId: String?
    let lifecycle: String
    let pid: Int?
    let startedAt: Double?
    let state: String
    let request: String?
    let error: String?
    var identity: ServiceIdentity { ServiceIdentity(protocol: `protocol`, version: version, source: source, serviceInstance: serviceInstance, base: base, nodeId: nodeId) }

}
extension HostDiscovery {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        `protocol` = try c.decode(Int.self, forKey: .protocol)
        version = try c.decode(String.self, forKey: .version)
        source = try c.decode(String.self, forKey: .source)
        serviceInstance = try c.decode(String.self, forKey: .serviceInstance)
        socket = try c.decode(String.self, forKey: .socket)
        base = try c.decode(String.self, forKey: .base)
        nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        lifecycle = try c.decode(String.self, forKey: .lifecycle)
        pid = try c.decodeOptional(Int.self, forKey: .pid)
        startedAt = try c.decodeOptional(Double.self, forKey: .startedAt)
        state = try c.decode(String.self, forKey: .state)
        request = try c.decodeOptional(String.self, forKey: .request)
        error = try c.decodeOptional(String.self, forKey: .error)
        guard ["starting", "ready", "stopping", "stopped", "unreachable", "failed"].contains(state) else { throw WireError.invalid("未知 Engine 状态") }
    }
}
enum RunState: String, Codable { case running, waiting, stopping, stopped, idle, unknown }
enum StopPhase: String, Codable { case accepted, done, unconfirmed }
enum NoticeKind: String, Codable { case done, failed; case needsYou = "needs-you" }
struct AttentionSource: Codable, Equatable {
    let session: String
    var event: Int? = nil
    var entry: Int? = nil
}
struct AttentionItem: Codable, Equatable, Identifiable {
    let id: String
    let session: String
    let kind: NoticeKind
    let at: Double
    let detail: String?
    let unread: Bool
    let deliveredTo: [String]
    let fact: String
    var source: AttentionSource? = nil
}
struct NativeMember: Codable, Equatable, Identifiable {
    let session: String
    let name: String
    let state: RunState
    let action: String?
    let reason: String?
    let retired: Bool?
    var id: String { session }
    private enum CodingKeys: String, CodingKey { case session, name, state, action, reason, retired }
    init(session: String, name: String, state: RunState, action: String? = nil, reason: String? = nil, retired: Bool? = nil) {
        self.session = session; self.name = name; self.state = state; self.action = action; self.reason = reason; self.retired = retired
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        session = try c.decode(String.self, forKey: .session)
        name = try c.decode(String.self, forKey: .name)
        state = try c.decode(RunState.self, forKey: .state)
        action = try c.decodeOptional(String.self, forKey: .action)
        reason = try c.decodeOptional(String.self, forKey: .reason)
        retired = try c.decodeOptional(Bool.self, forKey: .retired)
    }
}

enum NativeWorkNodeState: String, Codable { case working, pass }
enum NativeWorkNodeDisplayState: String, Codable {
    case pending, ready, running, rework, passed
    case awaitingReview = "awaiting-review"
}
enum NativeDelegationState: String, Codable { case queued, clarification, accepted, rejected, delivered, received, cancelled }

struct NativeWorkNodeDelivery: Codable, Equatable {
    let state: NativeDelegationState
    let conclusion: String?
    let artifacts: [String]?
    let unresolved: [String]?
    let deliveredAt: Double?
    let receivedAt: Double?
}

struct NativeVerificationCommandCheck: Codable, Equatable {
    let command: String
    let exitCode: Int
    let output: String
}

struct NativeWorkNodeVerification: Codable, Equatable {
    let at: Double
    let satisfied: [String]
    let missing: [String]
    let uncertain: [String]
    let commandChecks: [NativeVerificationCommandCheck]?
}

struct NativeWorkNodeUsage: Codable, Equatable {
    let calls: Int
    let inputTokens: Double?
    let outputTokens: Double?
    let totalTokens: Double?
    private enum Keys: String, CodingKey { case calls, inputTokens, outputTokens, totalTokens }
    init(calls: Int, inputTokens: Double? = nil, outputTokens: Double? = nil, totalTokens: Double? = nil) {
        self.calls = calls; self.inputTokens = inputTokens; self.outputTokens = outputTokens; self.totalTokens = totalTokens
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        calls = try c.decode(Int.self, forKey: .calls)
        if calls < 0 { throw WireError.invalid("调用次数无效") }
        inputTokens = try c.decodeOptional(Double.self, forKey: .inputTokens)
        outputTokens = try c.decodeOptional(Double.self, forKey: .outputTokens)
        totalTokens = try c.decodeOptional(Double.self, forKey: .totalTokens)
    }
}

struct NativeWorkNode: Codable, Equatable, Identifiable {
    let nodeId: String
    let scope: String
    let expects: String
    let state: NativeWorkNodeState
    let displayState: NativeWorkNodeDisplayState
    let dependsOn: [String]
    let tools: [String]
    let readPaths: [String]?
    let writePaths: [String]?
    let verify: [String]?
    let assigneeSession: String?
    let assigneeName: String?
    let delegationId: Int?
    let delivery: NativeWorkNodeDelivery?
    let verification: NativeWorkNodeVerification?
    let usage: NativeWorkNodeUsage?
    var id: String { nodeId }
}

struct NativeWorkGraph: Codable, Equatable {
    let collaborationId: String
    let authorized: Bool
    let nodes: [NativeWorkNode]
}

struct NativeGoalVerdict: Codable, Equatable {
    let at: Double
    let verdict: String
    let cause: String?
    let reason: String
}

struct NativeGoalSummary: Codable, Equatable {
    let text: String
    let setAt: Double
    let verdicts: [NativeGoalVerdict]
}

struct NativePlanStep: Codable, Equatable {
    let text: String
    let status: String
}

struct NativePlanSummary: Codable, Equatable {
    let goal: String?
    let steps: [NativePlanStep]
    let notes: String
}

struct NativePendingDelivery: Codable, Equatable, Identifiable {
    let delegationId: Int
    let memberName: String
    let memberSession: String
    let scope: String
    let conclusion: String?
    let artifacts: [String]?
    let deliveredAt: Double?
    let nodeId: String?
    var id: Int { delegationId }
}

enum NativePendingQuestion: Codable, Equatable {
    case secretAuth(requestId: String, command: String, session: String? = nil, nodeId: String? = nil, nodeName: String? = nil)
    case choiceInput(requestId: String, session: String, title: String, summary: [String], approveLabel: String, feedbackLabel: String, nodeId: String? = nil, nodeName: String? = nil)

    var requestId: String {
        switch self {
        case .secretAuth(let id, _, _, _, _), .choiceInput(let id, _, _, _, _, _, _, _): return id
        }
    }

    private enum Keys: String, CodingKey { case kind, requestId, command, session, title, summary, approveLabel, feedbackLabel, nodeId, nodeName }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        let nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("问题节点标识无效") }
        let nodeName = try c.decodeOptional(String.self, forKey: .nodeName)
        switch kind {
        case "secret-auth":
            self = .secretAuth(
                requestId: try c.decode(String.self, forKey: .requestId),
                command: try c.decode(String.self, forKey: .command),
                session: try c.decodeOptional(String.self, forKey: .session),
                nodeId: nodeId,
                nodeName: nodeName
            )
        case "choice-input":
            self = .choiceInput(
                requestId: try c.decode(String.self, forKey: .requestId),
                session: try c.decode(String.self, forKey: .session),
                title: try c.decode(String.self, forKey: .title),
                summary: try c.decode([String].self, forKey: .summary),
                approveLabel: try c.decode(String.self, forKey: .approveLabel),
                feedbackLabel: try c.decode(String.self, forKey: .feedbackLabel),
                nodeId: nodeId,
                nodeName: nodeName
            )
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "不支持的挂起问题类型")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .secretAuth(requestId, command, session, nodeId, nodeName):
            try c.encode("secret-auth", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encode(command, forKey: .command)
            try c.encodeIfPresent(session, forKey: .session)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
            try c.encodeIfPresent(nodeName, forKey: .nodeName)
        case let .choiceInput(requestId, session, title, summary, approveLabel, feedbackLabel, nodeId, nodeName):
            try c.encode("choice-input", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encode(session, forKey: .session)
            try c.encode(title, forKey: .title)
            try c.encode(summary, forKey: .summary)
            try c.encode(approveLabel, forKey: .approveLabel)
            try c.encode(feedbackLabel, forKey: .feedbackLabel)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
            try c.encodeIfPresent(nodeName, forKey: .nodeName)
        }
    }
}

enum NativeQuestionAnswer: Codable, Equatable {
    case secretAuth(requestId: String, secret: String?, cancelled: Bool?)
    case choiceApprove(requestId: String)
    case choiceFeedback(requestId: String, text: String)

    private enum Keys: String, CodingKey { case kind, requestId, secret, cancelled, action, text }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .kind) {
        case "secret-auth":
            self = .secretAuth(
                requestId: try c.decode(String.self, forKey: .requestId),
                secret: try c.decodeOptional(String.self, forKey: .secret),
                cancelled: try c.decodeOptional(Bool.self, forKey: .cancelled)
            )
        case "choice-input":
            let requestId = try c.decode(String.self, forKey: .requestId)
            let action = try c.decode(String.self, forKey: .action)
            if action == "approve" { self = .choiceApprove(requestId: requestId) }
            else if action == "feedback" { self = .choiceFeedback(requestId: requestId, text: try c.decode(String.self, forKey: .text)) }
            else { throw DecodingError.dataCorruptedError(forKey: .action, in: c, debugDescription: "无效选项动作") }
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "不支持的回答类型")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .secretAuth(requestId, secret, cancelled):
            try c.encode("secret-auth", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encodeIfPresent(secret, forKey: .secret)
            try c.encodeIfPresent(cancelled, forKey: .cancelled)
        case let .choiceApprove(requestId):
            try c.encode("choice-input", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encode("approve", forKey: .action)
        case let .choiceFeedback(requestId, text):
            try c.encode("choice-input", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encode("feedback", forKey: .action)
            try c.encode(text, forKey: .text)
        }
    }
}
struct NativeGitContext: Codable, Equatable {
    let branch: String?
    let shortSha: String?
    let repoName: String
    let isWorktree: Bool
    let path: String
    private enum Keys: String, CodingKey { case branch, shortSha, repoName, isWorktree, path }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        branch = try c.decode(String?.self, forKey: .branch)
        shortSha = try c.decodeOptional(String.self, forKey: .shortSha)
        repoName = try c.decode(String.self, forKey: .repoName)
        isWorktree = try c.decode(Bool.self, forKey: .isWorktree)
        path = try c.decode(String.self, forKey: .path)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(branch, forKey: .branch)
        try c.encodeIfPresent(shortSha, forKey: .shortSha)
        try c.encode(repoName, forKey: .repoName)
        try c.encode(isWorktree, forKey: .isWorktree)
        try c.encode(path, forKey: .path)
    }
    var displayLabel: String? {
        guard let ref = branch ?? shortSha.map({ "@\($0)" }) else { return nil }
        return isWorktree ? "⑂ \(repoName) · \(ref)" : "⎇ \(ref)"
    }
}
struct WorkOrigin: Codable, Equatable {
    let nodeId: String?
    let nodeName: String
    let dataLocation: String
    let serviceInstance: String
    let isRemote: Bool
    private enum Keys: String, CodingKey { case nodeId, nodeName, dataLocation, serviceInstance, isRemote }
    init(nodeId: String? = nil, nodeName: String, dataLocation: String, serviceInstance: String, isRemote: Bool) {
        self.nodeId = nodeId; self.nodeName = nodeName; self.dataLocation = dataLocation
        self.serviceInstance = serviceInstance; self.isRemote = isRemote
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("工作来源节点标识无效") }
        nodeName = try c.decode(String.self, forKey: .nodeName)
        dataLocation = try c.decode(String.self, forKey: .dataLocation)
        serviceInstance = try c.decode(String.self, forKey: .serviceInstance)
        guard !nodeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !dataLocation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !serviceInstance.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw WireError.invalid("工作来源信息不完整")
        }
        isRemote = try c.decode(Bool.self, forKey: .isRemote)
        if isRemote && nodeId == nil {
            throw WireError.invalid("远端工作来源缺少节点标识")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(nodeId, forKey: .nodeId)
        try c.encode(nodeName, forKey: .nodeName)
        try c.encode(dataLocation, forKey: .dataLocation)
        try c.encode(serviceInstance, forKey: .serviceInstance)
        try c.encode(isRemote, forKey: .isRemote)
    }
}
struct WorkKey: Hashable, Equatable, Codable {
    let nodeId: String?
    let session: String
    var storageKey: String { "\(nodeId ?? "local")::\(session)" }
    init(nodeId: String? = nil, session: String) { self.nodeId = nodeId; self.session = session }
    init(work: NativeWork) { self.init(nodeId: work.remoteNodeId, session: work.session) }
    init(session: NativeSession) { self.init(nodeId: session.remoteNodeId, session: session.id) }
}
struct NativeWork: Codable, Equatable, Identifiable {
    let background: Int?
    let session: String
    let title: String
    let workspace: [String]
    let state: RunState
    let action: String?
    let reason: String?
    let since: Double
    let gen: Int?
    let affected: Bool
    let archived: Bool
    let canArchive: Bool
    let terminalOpen: Bool
    let currentNotice: AttentionItem?
    let members: [NativeMember]?
    let git: NativeGitContext?
    let workGraph: NativeWorkGraph?
    let goal: NativeGoalSummary?
    let plan: NativePlanSummary?
    let pendingQuestion: NativePendingQuestion?
    let pendingDeliveries: [NativePendingDelivery]?
    let queuedInputs: Int?
    let origin: WorkOrigin?
    private enum Keys: String, CodingKey {
        case background, session, title, workspace, state, action, reason, since, gen, affected, archived, canArchive, terminalOpen, currentNotice, members, git
        case workGraph, goal, plan, pendingQuestion, pendingDeliveries, queuedInputs, origin
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        background = try c.decodeOptional(Int.self, forKey: .background)
        if let background, background < 0 { throw DecodingError.dataCorruptedError(forKey: .background, in: c, debugDescription: "后台命令数量无效") }
        session = try c.decode(String.self, forKey: .session)
        title = try c.decode(String.self, forKey: .title)
        workspace = try c.decode([String].self, forKey: .workspace)
        state = try c.decode(RunState.self, forKey: .state)
        action = try c.decodeOptional(String.self, forKey: .action)
        reason = try c.decodeOptional(String.self, forKey: .reason)
        since = try c.decode(Double.self, forKey: .since)
        gen = try c.decode(Int?.self, forKey: .gen)
        affected = try c.decode(Bool.self, forKey: .affected)
        archived = try c.decode(Bool.self, forKey: .archived)
        canArchive = try c.decode(Bool.self, forKey: .canArchive)
        terminalOpen = try c.decode(Bool.self, forKey: .terminalOpen)
        currentNotice = try c.decodeOptional(AttentionItem.self, forKey: .currentNotice)
        members = try c.decodeOptional([NativeMember].self, forKey: .members)
        git = try c.decodeOptional(NativeGitContext.self, forKey: .git)
        workGraph = try c.decodeOptional(NativeWorkGraph.self, forKey: .workGraph)
        goal = try c.decodeOptional(NativeGoalSummary.self, forKey: .goal)
        plan = try c.decodeOptional(NativePlanSummary.self, forKey: .plan)
        pendingQuestion = try c.decodeOptional(NativePendingQuestion.self, forKey: .pendingQuestion)
        pendingDeliveries = try c.decodeOptional([NativePendingDelivery].self, forKey: .pendingDeliveries)
        queuedInputs = try c.decodeOptional(Int.self, forKey: .queuedInputs)
        if let queuedInputs, queuedInputs < 0 { throw WireError.invalid("排队输入数量无效") }
        origin = try c.decodeOptional(WorkOrigin.self, forKey: .origin)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(background, forKey: .background)
        try c.encode(session, forKey: .session)
        try c.encode(title, forKey: .title)
        try c.encode(workspace, forKey: .workspace)
        try c.encode(state, forKey: .state)
        try c.encodeIfPresent(action, forKey: .action)
        try c.encodeIfPresent(reason, forKey: .reason)
        try c.encode(since, forKey: .since)
        try c.encode(gen, forKey: .gen)
        try c.encode(affected, forKey: .affected)
        try c.encode(archived, forKey: .archived)
        try c.encode(canArchive, forKey: .canArchive)
        try c.encode(terminalOpen, forKey: .terminalOpen)
        try c.encodeIfPresent(currentNotice, forKey: .currentNotice)
        try c.encodeIfPresent(members, forKey: .members)
        try c.encodeIfPresent(git, forKey: .git)
        try c.encodeIfPresent(workGraph, forKey: .workGraph)
        try c.encodeIfPresent(goal, forKey: .goal)
        try c.encodeIfPresent(plan, forKey: .plan)
        try c.encodeIfPresent(pendingQuestion, forKey: .pendingQuestion)
        try c.encodeIfPresent(pendingDeliveries, forKey: .pendingDeliveries)
        try c.encodeIfPresent(queuedInputs, forKey: .queuedInputs)
        try c.encodeIfPresent(origin, forKey: .origin)
    }
    var isRemote: Bool { origin?.isRemote == true }
    var remoteNodeId: String? { origin?.isRemote == true ? origin?.nodeId : nil }
    var remoteNodeName: String? { origin?.isRemote == true ? origin?.nodeName : nil }
    var workKey: WorkKey { WorkKey(work: self) }
    var routingKey: WorkKey { workKey }
    var backgroundText: String? { background.map { $0 > 0 ? "\($0) 个后台命令运行中" : nil } ?? "后台命令数量待确认" }
    var id: String { session }
    var project: String { workspace.first.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "未选项目" }
    var statusText: String {
        if let action, !action.isEmpty { return action }
        if let reason, !reason.isEmpty { return reason }
        switch state {
        case .running: return "正在执行"
        case .waiting: return "等待你的答复"
        case .stopping: return "正在停止"
        case .stopped: return "已停止"
        case .idle: return "当前空闲"
        case .unknown: return "状态待确认"
        }
    }
}
struct ConfigurationAdoption: Codable, Equatable {
    let stamp: String?
    let error: String?
    var preferencesStamp: String? = nil
    private enum Keys: String, CodingKey { case stamp, error, preferencesStamp }
    init(stamp: String?, error: String? = nil, preferencesStamp: String? = nil) {
        self.stamp = stamp; self.error = error; self.preferencesStamp = preferencesStamp
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        stamp = try c.decodeIfPresent(String.self, forKey: .stamp)
        error = try c.decodeOptional(String.self, forKey: .error)
        preferencesStamp = try c.decodeIfPresent(String.self, forKey: .preferencesStamp)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(stamp, forKey: .stamp)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encodeIfPresent(preferencesStamp, forKey: .preferencesStamp)
    }
}
struct ClusterListenConfig: Codable, Equatable {
    let enabled: Bool
    let host: String
    let port: Int
    private enum Keys: String, CodingKey { case enabled, host, port }
    init(enabled: Bool, host: String, port: Int) {
        self.enabled = enabled; self.host = host; self.port = port
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        host = try c.decode(String.self, forKey: .host)
        port = try c.decode(Int.self, forKey: .port)
        guard !host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              (1...65_535).contains(port) else {
            throw WireError.invalid("集群监听配置无效")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(enabled, forKey: .enabled)
        try c.encode(host, forKey: .host)
        try c.encode(port, forKey: .port)
    }
}
struct ClusterNodeSummary: Codable, Equatable {
    let nodeId: String
    let name: String
    let dataLocation: String
    let softwareVersion: String
    let clusterProtocol: String
    private enum Keys: String, CodingKey { case nodeId, name, dataLocation, softwareVersion, clusterProtocol }
    init(nodeId: String, name: String, dataLocation: String, softwareVersion: String, clusterProtocol: String) {
        self.nodeId = nodeId; self.name = name; self.dataLocation = dataLocation
        self.softwareVersion = softwareVersion; self.clusterProtocol = clusterProtocol
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        nodeId = try c.decode(String.self, forKey: .nodeId)
        name = try c.decode(String.self, forKey: .name)
        dataLocation = try c.decode(String.self, forKey: .dataLocation)
        softwareVersion = try c.decode(String.self, forKey: .softwareVersion)
        clusterProtocol = try c.decode(String.self, forKey: .clusterProtocol)
        guard Self.isValidNodeId(nodeId),
              !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !dataLocation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !softwareVersion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              clusterProtocol == "magic-cluster.v1" else {
            throw WireError.invalid("集群节点摘要无效")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(nodeId, forKey: .nodeId)
        try c.encode(name, forKey: .name)
        try c.encode(dataLocation, forKey: .dataLocation)
        try c.encode(softwareVersion, forKey: .softwareVersion)
        try c.encode(clusterProtocol, forKey: .clusterProtocol)
    }
    static func isValidNodeId(_ value: String) -> Bool {
        value.count == 64 && value.unicodeScalars.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }
}
enum ClusterPeerConnectionState: String, Codable { case offline, connecting, online, reconnecting, attention }
enum ClusterPeerDirection: String, Codable { case outbound, inbound }
struct ClusterPeerStatus: Codable, Equatable, Identifiable {
    let nodeId: String
    let name: String
    let paired: Bool
    let state: ClusterPeerConnectionState
    let endpoint: String?
    let enabled: Bool
    let label: String?
    let direction: ClusterPeerDirection?
    let summary: ClusterNodeSummary?
    let lastError: String?
    var id: String { nodeId }
    private enum Keys: String, CodingKey { case nodeId, name, paired, state, endpoint, enabled, label, direction, summary, lastError }
    init(nodeId: String, name: String, paired: Bool, state: ClusterPeerConnectionState, endpoint: String? = nil, enabled: Bool, label: String? = nil, direction: ClusterPeerDirection? = nil, summary: ClusterNodeSummary? = nil, lastError: String? = nil) {
        self.nodeId = nodeId; self.name = name; self.paired = paired; self.state = state
        self.endpoint = endpoint; self.enabled = enabled; self.label = label
        self.direction = direction; self.summary = summary; self.lastError = lastError
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        nodeId = try c.decode(String.self, forKey: .nodeId)
        guard ClusterNodeSummary.isValidNodeId(nodeId) else { throw WireError.invalid("对端节点标识无效") }
        name = try c.decode(String.self, forKey: .name)
        paired = try c.decode(Bool.self, forKey: .paired)
        state = try c.decode(ClusterPeerConnectionState.self, forKey: .state)
        endpoint = try c.decodeOptional(String.self, forKey: .endpoint)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        label = try c.decodeOptional(String.self, forKey: .label)
        direction = try c.decodeOptional(ClusterPeerDirection.self, forKey: .direction)
        summary = try c.decodeOptional(ClusterNodeSummary.self, forKey: .summary)
        lastError = try c.decodeOptional(String.self, forKey: .lastError)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(nodeId, forKey: .nodeId)
        try c.encode(name, forKey: .name)
        try c.encode(paired, forKey: .paired)
        try c.encode(state, forKey: .state)
        try c.encodeIfPresent(endpoint, forKey: .endpoint)
        try c.encode(enabled, forKey: .enabled)
        try c.encodeIfPresent(label, forKey: .label)
        try c.encodeIfPresent(direction, forKey: .direction)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(lastError, forKey: .lastError)
    }
}
struct ClusterProjection: Codable, Equatable {
    let nodeId: String?
    let listen: ClusterListenConfig
    let listening: Bool
    let listenError: String?
    let peers: [ClusterPeerStatus]
    private enum Keys: String, CodingKey { case nodeId, listen, listening, listenError, peers }
    init(nodeId: String? = nil, listen: ClusterListenConfig, listening: Bool, listenError: String? = nil, peers: [ClusterPeerStatus]) {
        self.nodeId = nodeId; self.listen = listen; self.listening = listening
        self.listenError = listenError; self.peers = peers
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("本机节点标识无效") }
        listen = try c.decode(ClusterListenConfig.self, forKey: .listen)
        listening = try c.decode(Bool.self, forKey: .listening)
        listenError = try c.decodeOptional(String.self, forKey: .listenError)
        peers = try c.decode([ClusterPeerStatus].self, forKey: .peers)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(nodeId, forKey: .nodeId)
        try c.encode(listen, forKey: .listen)
        try c.encode(listening, forKey: .listening)
        try c.encodeIfPresent(listenError, forKey: .listenError)
        try c.encode(peers, forKey: .peers)
    }
}
enum ClusterAction: Codable, Equatable {
    case listenSet(enabled: Bool, host: String? = nil, port: Int? = nil)
    case inviteExport(suggestedEndpoint: String? = nil)
    case inviteImport(invite: String, endpoint: String? = nil, label: String? = nil)
    case peerEndpoint(nodeId: String, endpoint: String, label: String? = nil)
    case peerEnabled(nodeId: String, enabled: Bool)
    case peerRemove(nodeId: String)
    case pairingReset
    case reconnect(nodeId: String? = nil)
    private enum Keys: String, CodingKey { case type, enabled, host, port, suggestedEndpoint, invite, endpoint, label, nodeId }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "listen.set":
            let enabled = try c.decode(Bool.self, forKey: .enabled)
            let host = try c.decodeOptional(String.self, forKey: .host)
            let port = try c.decodeOptional(Int.self, forKey: .port)
            if let host, host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { throw WireError.invalid("监听主机无效") }
            if let port, !(1...65_535).contains(port) { throw WireError.invalid("监听端口无效") }
            self = .listenSet(enabled: enabled, host: host, port: port)
        case "invite.export":
            self = .inviteExport(suggestedEndpoint: try c.decodeOptional(String.self, forKey: .suggestedEndpoint))
        case "invite.import":
            let invite = try c.decode(String.self, forKey: .invite)
            guard !invite.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw WireError.invalid("邀请码不能为空") }
            self = .inviteImport(
                invite: invite,
                endpoint: try c.decodeOptional(String.self, forKey: .endpoint),
                label: try c.decodeOptional(String.self, forKey: .label)
            )
        case "peer.endpoint":
            let nodeId = try c.decode(String.self, forKey: .nodeId)
            guard ClusterNodeSummary.isValidNodeId(nodeId) else { throw WireError.invalid("节点标识无效") }
            let endpoint = try c.decode(String.self, forKey: .endpoint)
            guard !endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw WireError.invalid("对端地址无效") }
            self = .peerEndpoint(nodeId: nodeId, endpoint: endpoint, label: try c.decodeOptional(String.self, forKey: .label))
        case "peer.enabled":
            let nodeId = try c.decode(String.self, forKey: .nodeId)
            guard ClusterNodeSummary.isValidNodeId(nodeId) else { throw WireError.invalid("节点标识无效") }
            self = .peerEnabled(nodeId: nodeId, enabled: try c.decode(Bool.self, forKey: .enabled))
        case "peer.remove":
            let nodeId = try c.decode(String.self, forKey: .nodeId)
            guard ClusterNodeSummary.isValidNodeId(nodeId) else { throw WireError.invalid("节点标识无效") }
            self = .peerRemove(nodeId: nodeId)
        case "pairing.reset":
            self = .pairingReset
        case "reconnect":
            let nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
            if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("节点标识无效") }
            self = .reconnect(nodeId: nodeId)
        default:
            throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "不支持的集群动作")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .listenSet(enabled, host, port):
            try c.encode("listen.set", forKey: .type)
            try c.encode(enabled, forKey: .enabled)
            try c.encodeIfPresent(host, forKey: .host)
            try c.encodeIfPresent(port, forKey: .port)
        case let .inviteExport(suggestedEndpoint):
            try c.encode("invite.export", forKey: .type)
            try c.encodeIfPresent(suggestedEndpoint, forKey: .suggestedEndpoint)
        case let .inviteImport(invite, endpoint, label):
            try c.encode("invite.import", forKey: .type)
            try c.encode(invite, forKey: .invite)
            try c.encodeIfPresent(endpoint, forKey: .endpoint)
            try c.encodeIfPresent(label, forKey: .label)
        case let .peerEndpoint(nodeId, endpoint, label):
            try c.encode("peer.endpoint", forKey: .type)
            try c.encode(nodeId, forKey: .nodeId)
            try c.encode(endpoint, forKey: .endpoint)
            try c.encodeIfPresent(label, forKey: .label)
        case let .peerEnabled(nodeId, enabled):
            try c.encode("peer.enabled", forKey: .type)
            try c.encode(nodeId, forKey: .nodeId)
            try c.encode(enabled, forKey: .enabled)
        case let .peerRemove(nodeId):
            try c.encode("peer.remove", forKey: .type)
            try c.encode(nodeId, forKey: .nodeId)
        case .pairingReset:
            try c.encode("pairing.reset", forKey: .type)
        case let .reconnect(nodeId):
            try c.encode("reconnect", forKey: .type)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        }
    }
}
struct NativeProjection: Codable, Equatable {
    let serviceInstance: String
    let revision: Int
    let accepting: Bool
    let works: [NativeWork]
    var configuration: ConfigurationAdoption? = nil
    var evidencePaths: [String]? = nil
    var cluster: ClusterProjection? = nil
    private enum Keys: String, CodingKey { case serviceInstance, revision, accepting, works, configuration, evidencePaths, cluster }
    init(serviceInstance: String, revision: Int, accepting: Bool, works: [NativeWork], configuration: ConfigurationAdoption? = nil, evidencePaths: [String]? = nil, cluster: ClusterProjection? = nil) {
        self.serviceInstance = serviceInstance
        self.revision = revision
        self.accepting = accepting
        self.works = works
        self.configuration = configuration
        self.evidencePaths = evidencePaths
        self.cluster = cluster
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        serviceInstance = try c.decode(String.self, forKey: .serviceInstance)
        revision = try c.decode(Int.self, forKey: .revision)
        accepting = try c.decode(Bool.self, forKey: .accepting)
        works = try c.decode([NativeWork].self, forKey: .works)
        configuration = try c.decodeOptional(ConfigurationAdoption.self, forKey: .configuration)
        evidencePaths = try c.decodeOptional([String].self, forKey: .evidencePaths)
        cluster = try c.decodeOptional(ClusterProjection.self, forKey: .cluster)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(serviceInstance, forKey: .serviceInstance)
        try c.encode(revision, forKey: .revision)
        try c.encode(accepting, forKey: .accepting)
        try c.encode(works, forKey: .works)
        try c.encodeIfPresent(configuration, forKey: .configuration)
        try c.encodeIfPresent(evidencePaths, forKey: .evidencePaths)
        try c.encodeIfPresent(cluster, forKey: .cluster)
    }
}

struct MemorySource: Codable, Equatable, Hashable {
    let session: String
    let entry: Int
    var part: Int? = nil
    var offset: Int? = nil
}
struct NoteReadQuery: Codable, Equatable {
    var path: String? = nil
    var from: Int? = nil
    var lines: Int? = nil
    var cursor: String? = nil
}
struct NoteLink: Codable, Equatable {
    let kind: String
    let label: String
    var path: String? = nil
    var source: MemorySource? = nil
    var inputRef: String? = nil
    var target: String? = nil
    var reason: String? = nil
}
struct NotePage: Codable, Equatable {
    let session: String
    let path: String
    let absolute: String
    let text: String
    let from: Int
    let through: Int
    let totalLines: Int
    let complete: Bool
    let next: Int?
    let cursor: String
    let links: [NoteLink]
}
struct NoteState: Codable, Equatable {
    let directory: String
    let path: String
    let status: String
    let files: [String]
    let page: NotePage?
}
struct KnowledgeQuery: Codable, Equatable {
    var query: String? = nil
    var offset: Int? = nil
    var limit: Int? = nil
}
struct KnowledgeScope: Codable, Equatable {
    let kind: String
    let workspace: [String]?
    var label: String { kind == "user" ? "用户通用" : "项目：" + (workspace ?? []).joined(separator: " · ") }
}
struct MemoryKnowledge: Codable, Equatable, Identifiable {
    let id: String
    let topic: String
    let scope: KnowledgeScope
    let conclusion: String
    let conditions: String
    let evidence: String
    let status: String
    let revision: Int
    let sources: [MemorySource]
}
struct KnowledgePage: Codable, Equatable {
    let items: [MemoryKnowledge]
    let next: Int?
}
struct MaterialPage: Codable, Equatable {
    let source: MemorySource
    let speaker: String
    let kind: String
    let text: String
    let total: Int
    let complete: Bool
    let next: Int?
}

enum NativeRequest: Codable, Equatable {
    case memory(request: String, session: String, query: NoteReadQuery, nodeId: String? = nil)
    case knowledge(request: String, session: String, query: KnowledgeQuery?, nodeId: String? = nil)
    case memorySource(request: String, session: String, source: MemorySource, path: String?, inputRef: String?, knowledge: String?, nodeId: String? = nil)
    case hello(role: String, protocol: Int, version: String, source: String, base: String)
    case refresh
    case engineStop(request: String, identity: ServiceIdentity, idleOnly: Bool?)
    case runtimeRead(request: String)
    case runtimeReconnect(request: String, serviceInstance: String, session: String, gen: Int, name: String, nodeId: String? = nil)
    case inspect(request: String, session: String, notice: String?, nodeId: String? = nil)
    case stop(request: String, serviceInstance: String, session: String, gen: Int, nodeId: String? = nil, targetServiceInstance: String? = nil)
    case read(serviceInstance: String, ids: [String], nodeId: String? = nil)
    case delivered(serviceInstance: String, receiver: String?, ids: [String], nodeId: String? = nil)
    case sessions(request: String, archived: Bool?, workspace: [String]?, search: String?, nodeId: String? = nil)
    case history(request: String, session: String, after: Int?, source: AttentionSource?, nodeId: String? = nil)
    case manage(request: String, serviceInstance: String, items: [SessionManagement])
    case answerQuestion(request: String, serviceInstance: String, answer: NativeQuestionAnswer, nodeId: String? = nil)
    case toggleGoal(request: String, serviceInstance: String, session: String, action: String, text: String?, nodeId: String? = nil)
    case resolveCollaboration(request: String, serviceInstance: String, session: String, delegation: Int, action: String, nodeId: String? = nil)
    case clusterAction(request: String, serviceInstance: String, action: ClusterAction)
    private enum Keys: String, CodingKey {
        case query, path, cursor, limit, inputRef, offset, knowledge, after, archived, items, search, workspace, t, role, `protocol`, version, source, base, request, session, notice, serviceInstance, targetServiceInstance, gen, ids, receiver, name, identity, idleOnly
        case answer, action, text, delegation, nodeId
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("目标节点标识无效") }
        switch try c.decode(String.self, forKey: .t) {
        case "native.sessions": self = .sessions(request: try c.decode(String.self, forKey: .request), archived: try c.decodeOptional(Bool.self, forKey: .archived), workspace: try c.decodeOptional([String].self, forKey: .workspace), search: try c.decodeOptional(String.self, forKey: .search), nodeId: nodeId)
        case "native.memory": self = .memory(request: try c.decode(String.self, forKey: .request), session: try c.decode(String.self, forKey: .session), query: try NoteReadQuery(from: decoder), nodeId: nodeId)
        case "native.knowledge": self = .knowledge(request: try c.decode(String.self, forKey: .request), session: try c.decode(String.self, forKey: .session), query: try c.decodeOptional(KnowledgeQuery.self, forKey: .query), nodeId: nodeId)
        case "native.memory.source": self = .memorySource(request: try c.decode(String.self, forKey: .request), session: try c.decode(String.self, forKey: .session), source: try c.decode(MemorySource.self, forKey: .source), path: try c.decodeOptional(String.self, forKey: .path), inputRef: try c.decodeOptional(String.self, forKey: .inputRef), knowledge: try c.decodeOptional(String.self, forKey: .knowledge), nodeId: nodeId)
        case "native.history": self = .history(request: try c.decode(String.self, forKey: .request), session: try c.decode(String.self, forKey: .session), after: try c.decodeOptional(Int.self, forKey: .after), source: try c.decodeOptional(AttentionSource.self, forKey: .source), nodeId: nodeId)
        case "native.session.manage": self = .manage(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), items: try c.decode([SessionManagement].self, forKey: .items))

        case "hello": self = .hello(role: try c.decode(String.self, forKey: .role), protocol: try c.decode(Int.self, forKey: .protocol), version: try c.decode(String.self, forKey: .version), source: try c.decode(String.self, forKey: .source), base: try c.decode(String.self, forKey: .base))
        case "native.runtime.read": self = .runtimeRead(request: try c.decode(String.self, forKey: .request))
        case "native.runtime.reconnect": self = .runtimeReconnect(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), session: try c.decode(String.self, forKey: .session), gen: try c.decode(Int.self, forKey: .gen), name: try c.decode(String.self, forKey: .name), nodeId: nodeId)
        case "native.engine.stop": self = .engineStop(request: try c.decode(String.self, forKey: .request), identity: try c.decode(ServiceIdentity.self, forKey: .identity), idleOnly: try c.decodeOptional(Bool.self, forKey: .idleOnly))
        case "native.refresh": self = .refresh
        case "native.inspect": self = .inspect(request: try c.decode(String.self, forKey: .request), session: try c.decode(String.self, forKey: .session), notice: try c.decodeOptional(String.self, forKey: .notice), nodeId: nodeId)
        case "native.stop":
            let targetServiceInstance = try c.decodeOptional(String.self, forKey: .targetServiceInstance)
            if let targetServiceInstance, targetServiceInstance.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                throw WireError.invalid("目标服务实例标识无效")
            }
            self = .stop(
                request: try c.decode(String.self, forKey: .request),
                serviceInstance: try c.decode(String.self, forKey: .serviceInstance),
                session: try c.decode(String.self, forKey: .session),
                gen: try c.decode(Int.self, forKey: .gen),
                nodeId: nodeId,
                targetServiceInstance: targetServiceInstance
            )
        case "native.read": self = .read(serviceInstance: try c.decode(String.self, forKey: .serviceInstance), ids: try c.decode([String].self, forKey: .ids), nodeId: nodeId)
        case "native.delivered": self = .delivered(serviceInstance: try c.decode(String.self, forKey: .serviceInstance), receiver: try c.decodeOptional(String.self, forKey: .receiver), ids: try c.decode([String].self, forKey: .ids), nodeId: nodeId)
        case "native.question.answer":
            self = .answerQuestion(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), answer: try c.decode(NativeQuestionAnswer.self, forKey: .answer), nodeId: nodeId)
        case "native.goal.toggle":
            self = .toggleGoal(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), session: try c.decode(String.self, forKey: .session), action: try c.decode(String.self, forKey: .action), text: try c.decodeOptional(String.self, forKey: .text), nodeId: nodeId)
        case "native.collaboration.resolve":
            self = .resolveCollaboration(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), session: try c.decode(String.self, forKey: .session), delegation: try c.decode(Int.self, forKey: .delegation), action: try c.decode(String.self, forKey: .action), nodeId: nodeId)
        case "native.cluster.action":
            self = .clusterAction(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), action: try c.decode(ClusterAction.self, forKey: .action))
        default: throw DecodingError.dataCorruptedError(forKey: .t, in: c, debugDescription: "不支持的协议消息")
        }
        if case .hello(let role, _, _, _, _) = self, role != "observer" { throw WireError.invalid("观察连接用途必须为 observer") }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .sessions(request, archived, workspace, search, nodeId):
            try c.encode("native.sessions", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encodeIfPresent(archived, forKey: .archived)
            try c.encodeIfPresent(workspace, forKey: .workspace)
            try c.encodeIfPresent(search, forKey: .search)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .memory(request, session, query, nodeId):
            try c.encode("native.memory", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
            try query.encode(to: encoder)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .knowledge(request, session, query, nodeId):
            try c.encode("native.knowledge", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
            try c.encodeIfPresent(query, forKey: .query)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .memorySource(request, session, source, path, inputRef, knowledge, nodeId):
            try c.encode("native.memory.source", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
            try c.encode(source, forKey: .source)
            try c.encodeIfPresent(path, forKey: .path)
            try c.encodeIfPresent(inputRef, forKey: .inputRef)
            try c.encodeIfPresent(knowledge, forKey: .knowledge)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .history(request, session, after, source, nodeId):
            try c.encode("native.history", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
            try c.encodeIfPresent(after, forKey: .after)
            try c.encodeIfPresent(source, forKey: .source)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .manage(request, serviceInstance, items):
            try c.encode("native.session.manage", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(items, forKey: .items)

        case let .hello(role, `protocol`, version, source, base):
            try c.encode("hello", forKey: .t)
            try c.encode(role, forKey: .role)
            try c.encode(`protocol`, forKey: .protocol)
            try c.encode(version, forKey: .version)
            try c.encode(source, forKey: .source)
            try c.encode(base, forKey: .base)
        case let .runtimeRead(request):
            try c.encode("native.runtime.read", forKey: .t); try c.encode(request, forKey: .request)
        case let .runtimeReconnect(request, serviceInstance, session, gen, name, nodeId):
            try c.encode("native.runtime.reconnect", forKey: .t); try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance); try c.encode(session, forKey: .session)
            try c.encode(gen, forKey: .gen); try c.encode(name, forKey: .name)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .engineStop(request, identity, idleOnly):
            try c.encode("native.engine.stop", forKey: .t); try c.encode(request, forKey: .request)
            try c.encode(identity, forKey: .identity); try c.encodeIfPresent(idleOnly, forKey: .idleOnly)
        case .refresh:
            try c.encode("native.refresh", forKey: .t)
        case let .inspect(request, session, notice, nodeId):
            try c.encode("native.inspect", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
            try c.encodeIfPresent(notice, forKey: .notice)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .stop(request, serviceInstance, session, gen, nodeId, targetServiceInstance):
            try c.encode("native.stop", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(session, forKey: .session)
            try c.encode(gen, forKey: .gen)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
            try c.encodeIfPresent(targetServiceInstance, forKey: .targetServiceInstance)
        case let .read(serviceInstance, ids, nodeId):
            try c.encode("native.read", forKey: .t)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(ids, forKey: .ids)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .delivered(serviceInstance, receiver, ids, nodeId):
            try c.encode("native.delivered", forKey: .t)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encodeIfPresent(receiver, forKey: .receiver)
            try c.encode(ids, forKey: .ids)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .answerQuestion(request, serviceInstance, answer, nodeId):
            try c.encode("native.question.answer", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(answer, forKey: .answer)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .toggleGoal(request, serviceInstance, session, action, text, nodeId):
            try c.encode("native.goal.toggle", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(session, forKey: .session)
            try c.encode(action, forKey: .action)
            try c.encodeIfPresent(text, forKey: .text)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .resolveCollaboration(request, serviceInstance, session, delegation, action, nodeId):
            try c.encode("native.collaboration.resolve", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(session, forKey: .session)
            try c.encode(delegation, forKey: .delegation)
            try c.encode(action, forKey: .action)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
        case let .clusterAction(request, serviceInstance, action):
            try c.encode("native.cluster.action", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(action, forKey: .action)
        }
    }
}

enum EngineStopPhase: String, Codable { case accepted, done, failed }

enum NativeResponse: Codable, Equatable {
    case memoryResult(request: String, serviceInstance: String, session: String, notes: NoteState?, material: MaterialPage?, error: String?)
    case knowledgeResult(request: String, serviceInstance: String, session: String, knowledge: KnowledgePage?, error: String?)
    case welcome(identity: ServiceIdentity, projection: NativeProjection)
    case projection(projection: NativeProjection)
    case inspected(request: String, work: NativeWork?, error: String?)
    case stopped(request: String, session: String, phase: StopPhase, note: String?)
    case attached(request: String, session: String?)
    case runtimeResult(request: String, serviceInstance: String, mcp: [SettingsValue]?, canChangeData: Bool?, error: String?, note: String?)
    case engineResult(request: String, phase: EngineStopPhase, error: String?)
    case actionResult(request: String, serviceInstance: String, ok: Bool, note: String?, error: String?)
    case clusterResult(request: String, serviceInstance: String, ok: Bool, projection: ClusterProjection, encodedInvite: String?, nodeId: String?, error: String?)
    case error(reason: String)
    case sessionsResult(request: String, serviceInstance: String, sessions: [NativeSession]?, total: Int?, truncated: Bool?, error: String?)
    case historyResult(request: String, serviceInstance: String, session: String, entries: [HistoryEntry]?, events: [HistoryEvent]?, next: Int?, done: Bool, truncated: Bool?, error: String?)
    case managed(request: String, serviceInstance: String, results: [SessionManagementResult])
    private enum Keys: String, CodingKey { case notes, knowledge, material, done, entries, events, next, results, sessions, total, truncated, t, identity, projection, request, work, error, session, phase, note, reason, serviceInstance, base, snapshot, mcp, canChangeData, ok, encodedInvite, nodeId }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .t) {
        case "native.sessions.result": self = .sessionsResult(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), sessions: try c.decodeOptional([NativeSession].self, forKey: .sessions), total: try c.decodeOptional(Int.self, forKey: .total), truncated: try c.decodeOptional(Bool.self, forKey: .truncated), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.memory.result": self = .memoryResult(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), session: try c.decode(String.self, forKey: .session), notes: try c.decodeOptional(NoteState.self, forKey: .notes), material: try c.decodeOptional(MaterialPage.self, forKey: .material), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.knowledge.result": self = .knowledgeResult(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), session: try c.decode(String.self, forKey: .session), knowledge: try c.decodeOptional(KnowledgePage.self, forKey: .knowledge), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.history.result": self = .historyResult(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), session: try c.decode(String.self, forKey: .session), entries: try c.decodeOptional([HistoryEntry].self, forKey: .entries), events: try c.decodeOptional([HistoryEvent].self, forKey: .events), next: try c.decodeOptional(Int.self, forKey: .next), done: try c.decode(Bool.self, forKey: .done), truncated: try c.decodeOptional(Bool.self, forKey: .truncated), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.session.managed": self = .managed(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), results: try c.decode([SessionManagementResult].self, forKey: .results))

        case "native.welcome": self = .welcome(identity: try c.decode(ServiceIdentity.self, forKey: .identity), projection: try c.decode(NativeProjection.self, forKey: .projection))
        case "native.projection": self = .projection(projection: try c.decode(NativeProjection.self, forKey: .projection))
        case "native.inspected": self = .inspected(request: try c.decode(String.self, forKey: .request), work: try c.decodeOptional(NativeWork.self, forKey: .work), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.stopped": self = .stopped(request: try c.decode(String.self, forKey: .request), session: try c.decode(String.self, forKey: .session), phase: try c.decode(StopPhase.self, forKey: .phase), note: try c.decodeOptional(String.self, forKey: .note))
        case "native.attached": self = .attached(request: try c.decode(String.self, forKey: .request), session: try c.decode(String?.self, forKey: .session))
        case "native.runtime.result": self = .runtimeResult(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), mcp: try c.decodeOptional([SettingsValue].self, forKey: .mcp), canChangeData: try c.decodeOptional(Bool.self, forKey: .canChangeData), error: try c.decodeOptional(String.self, forKey: .error), note: try c.decodeOptional(String.self, forKey: .note))
        case "native.engine.result": self = .engineResult(request: try c.decode(String.self, forKey: .request), phase: try c.decode(EngineStopPhase.self, forKey: .phase), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.action.result": self = .actionResult(request: try c.decode(String.self, forKey: .request), serviceInstance: try c.decode(String.self, forKey: .serviceInstance), ok: try c.decode(Bool.self, forKey: .ok), note: try c.decodeOptional(String.self, forKey: .note), error: try c.decodeOptional(String.self, forKey: .error))
        case "native.cluster.result":
            let nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
            if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("节点标识无效") }
            self = .clusterResult(
                request: try c.decode(String.self, forKey: .request),
                serviceInstance: try c.decode(String.self, forKey: .serviceInstance),
                ok: try c.decode(Bool.self, forKey: .ok),
                projection: try c.decode(ClusterProjection.self, forKey: .projection),
                encodedInvite: try c.decodeOptional(String.self, forKey: .encodedInvite),
                nodeId: nodeId,
                error: try c.decodeOptional(String.self, forKey: .error)
            )
        case "native.error": self = .error(reason: try c.decode(String.self, forKey: .reason))
        default: throw DecodingError.dataCorruptedError(forKey: .t, in: c, debugDescription: "不支持的协议消息")
        }
        if case .inspected(_, let work, let error) = self, (work == nil) == (error == nil) {
            throw WireError.invalid("事项查询必须给出 work 或 error 其中一项")
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .sessionsResult(request, serviceInstance, sessions, total, truncated, error):
            try c.encode("native.sessions.result", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encodeIfPresent(sessions, forKey: .sessions)
            try c.encodeIfPresent(total, forKey: .total)
            try c.encodeIfPresent(truncated, forKey: .truncated)
            try c.encodeIfPresent(error, forKey: .error)
        case let .memoryResult(request, serviceInstance, session, notes, material, error):
            try c.encode("native.memory.result", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(session, forKey: .session)
            try c.encodeIfPresent(notes, forKey: .notes)
            try c.encodeIfPresent(material, forKey: .material)
            try c.encodeIfPresent(error, forKey: .error)
        case let .knowledgeResult(request, serviceInstance, session, knowledge, error):
            try c.encode("native.knowledge.result", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(session, forKey: .session)
            try c.encodeIfPresent(knowledge, forKey: .knowledge)
            try c.encodeIfPresent(error, forKey: .error)
        case let .historyResult(request, serviceInstance, session, entries, events, next, done, truncated, error):
            try c.encode("native.history.result", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(session, forKey: .session)
            try c.encodeIfPresent(entries, forKey: .entries)
            try c.encodeIfPresent(events, forKey: .events)
            try c.encodeIfPresent(next, forKey: .next)
            try c.encode(done, forKey: .done)
            try c.encodeIfPresent(truncated, forKey: .truncated)
            try c.encodeIfPresent(error, forKey: .error)
        case let .managed(request, serviceInstance, results):
            try c.encode("native.session.managed", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(results, forKey: .results)

        case let .welcome(identity, projection):
            try c.encode("native.welcome", forKey: .t)
            try c.encode(identity, forKey: .identity)
            try c.encode(projection, forKey: .projection)
        case let .projection(projection):
            try c.encode("native.projection", forKey: .t)
            try c.encode(projection, forKey: .projection)
        case let .inspected(request, work, error):
            try c.encode("native.inspected", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encodeIfPresent(work, forKey: .work)
            try c.encodeIfPresent(error, forKey: .error)
        case let .stopped(request, session, phase, note):
            try c.encode("native.stopped", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
            try c.encode(phase, forKey: .phase)
            try c.encodeIfPresent(note, forKey: .note)
        case let .attached(request, session):
            try c.encode("native.attached", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(session, forKey: .session)
        case let .runtimeResult(request, serviceInstance, mcp, canChangeData, error, note):
            try c.encode("native.runtime.result", forKey: .t); try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encodeIfPresent(mcp, forKey: .mcp); try c.encodeIfPresent(canChangeData, forKey: .canChangeData)
            try c.encodeIfPresent(error, forKey: .error); try c.encodeIfPresent(note, forKey: .note)
        case let .engineResult(request, phase, error):
            try c.encode("native.engine.result", forKey: .t); try c.encode(request, forKey: .request)
            try c.encode(phase, forKey: .phase); try c.encodeIfPresent(error, forKey: .error)
        case let .actionResult(request, serviceInstance, ok, note, error):
            try c.encode("native.action.result", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(ok, forKey: .ok)
            try c.encodeIfPresent(note, forKey: .note)
            try c.encodeIfPresent(error, forKey: .error)
        case let .clusterResult(request, serviceInstance, ok, projection, encodedInvite, nodeId, error):
            try c.encode("native.cluster.result", forKey: .t)
            try c.encode(request, forKey: .request)
            try c.encode(serviceInstance, forKey: .serviceInstance)
            try c.encode(ok, forKey: .ok)
            try c.encode(projection, forKey: .projection)
            try c.encodeIfPresent(encodedInvite, forKey: .encodedInvite)
            try c.encodeIfPresent(nodeId, forKey: .nodeId)
            try c.encodeIfPresent(error, forKey: .error)
        case let .error(reason):
            try c.encode("native.error", forKey: .t)
            try c.encode(reason, forKey: .reason)
        }
    }
}

enum WireError: LocalizedError {
    case invalid(String)
    var errorDescription: String? { if case .invalid(let text) = self { return text }; return nil }
}
struct JSONLines {
    private var buffer = Data()
    mutating func append(_ data: Data) throws -> [Data] {
        buffer.append(data)
        var lines: [Data] = []
        while let end = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<end]); buffer.removeSubrange(...end)
            if !line.isEmpty { lines.append(line) }
        }
        // 超过大小上限的残行：丢掉它、继续解析后续帧——**不关连接**。
        // 用户不能因为一条坏帧失去整个界面（2026-11-21 的 App 路径）。
        if buffer.count > 8 * 1024 * 1024 {
            buffer.removeAll(keepingCapacity: false)
            fputs("magic: 丢弃一条超过大小限制的协议帧\n", stderr)
        }
        return lines
    }
}

private extension KeyedDecodingContainer {
    func decodeOptional<T: Decodable>(_ type: T.Type, forKey key: Key) throws -> T? {
        // TS optional means absent, not JSON null. Nullable wire fields use decode(T?.self).
        contains(key) ? try decode(type, forKey: key) : nil
    }
}
extension AttentionItem {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        session = try c.decode(String.self, forKey: .session)
        kind = try c.decode(NoticeKind.self, forKey: .kind)
        at = try c.decode(Double.self, forKey: .at)
        detail = try c.decodeOptional(String.self, forKey: .detail)
        unread = try c.decode(Bool.self, forKey: .unread)
        deliveredTo = try c.decode([String].self, forKey: .deliveredTo)
        fact = try c.decode(String.self, forKey: .fact)
        source = try c.decodeOptional(AttentionSource.self, forKey: .source)
    }
}

struct NativeSession: Codable, Equatable, Identifiable {
    var background: Int? = nil
    var backgroundText: String? { background.map { $0 > 0 ? "\($0) 个后台命令运行中" : nil } ?? "后台命令数量待确认" }
    let id: String
    let title: String?
    let at: Double
    let workspace: [String]?
    let archived: Bool
    let canArchive: Bool
    let terminalOpen: Bool
    let state: RunState
    let reason: String?
    let recentInput: String?
    let recentProgress: String?
    var origin: WorkOrigin? = nil
    var isRemote: Bool { origin?.isRemote == true }
    var remoteNodeId: String? { origin?.isRemote == true ? origin?.nodeId : nil }
    var remoteNodeName: String? { origin?.isRemote == true ? origin?.nodeName : nil }
    var workKey: WorkKey { WorkKey(session: self) }
    var routingKey: WorkKey { workKey }
    var displayTitle: String { title.flatMap { $0.isEmpty ? nil : $0 } ?? "未命名会话" }
    private enum Keys: String, CodingKey {
        case background, id, title, at, workspace, archived, canArchive, terminalOpen, state, reason, recentInput, recentProgress, origin
    }
    init(background: Int? = nil, id: String, title: String?, at: Double, workspace: [String]?, archived: Bool, canArchive: Bool, terminalOpen: Bool, state: RunState, reason: String?, recentInput: String?, recentProgress: String?, origin: WorkOrigin? = nil) {
        self.background = background; self.id = id; self.title = title; self.at = at; self.workspace = workspace
        self.archived = archived; self.canArchive = canArchive; self.terminalOpen = terminalOpen
        self.state = state; self.reason = reason; self.recentInput = recentInput; self.recentProgress = recentProgress
        self.origin = origin
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        background = try c.decodeOptional(Int.self, forKey: .background)
        if let background, background < 0 { throw WireError.invalid("后台命令数量无效") }
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeOptional(String.self, forKey: .title)
        at = try c.decode(Double.self, forKey: .at)
        workspace = try c.decodeOptional([String].self, forKey: .workspace)
        archived = try c.decode(Bool.self, forKey: .archived)
        canArchive = try c.decode(Bool.self, forKey: .canArchive)
        terminalOpen = try c.decode(Bool.self, forKey: .terminalOpen)
        state = try c.decode(RunState.self, forKey: .state)
        reason = try c.decodeOptional(String.self, forKey: .reason)
        recentInput = try c.decodeOptional(String.self, forKey: .recentInput)
        recentProgress = try c.decodeOptional(String.self, forKey: .recentProgress)
        origin = try c.decodeOptional(WorkOrigin.self, forKey: .origin)
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encodeIfPresent(background, forKey: .background)
        try c.encode(id, forKey: .id)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encode(at, forKey: .at)
        try c.encodeIfPresent(workspace, forKey: .workspace)
        try c.encode(archived, forKey: .archived)
        try c.encode(canArchive, forKey: .canArchive)
        try c.encode(terminalOpen, forKey: .terminalOpen)
        try c.encode(state, forKey: .state)
        try c.encodeIfPresent(reason, forKey: .reason)
        try c.encodeIfPresent(recentInput, forKey: .recentInput)
        try c.encodeIfPresent(recentProgress, forKey: .recentProgress)
        try c.encodeIfPresent(origin, forKey: .origin)
    }
}
struct SessionManagement: Codable, Equatable {
    let session: String
    let action: String
    var title: String? = nil
    var nodeId: String? = nil
    private enum Keys: String, CodingKey { case session, action, title, nodeId }
    init(session: String, action: String, title: String? = nil, nodeId: String? = nil) {
        self.session = session; self.action = action; self.title = title; self.nodeId = nodeId
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        session = try c.decode(String.self, forKey: .session)
        action = try c.decode(String.self, forKey: .action)
        title = try c.decodeOptional(String.self, forKey: .title)
        nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("目标节点标识无效") }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(session, forKey: .session)
        try c.encode(action, forKey: .action)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(nodeId, forKey: .nodeId)
    }
}
struct SessionManagementResult: Codable, Equatable {
    let session: String
    let action: String
    let title: String?
    let ok: Bool
    let archived: Bool?
    let error: String?
    var nodeId: String? = nil
    private enum Keys: String, CodingKey { case session, action, title, ok, archived, error, nodeId }
    init(session: String, action: String, title: String? = nil, ok: Bool, archived: Bool? = nil, error: String? = nil, nodeId: String? = nil) {
        self.session = session; self.action = action; self.title = title; self.ok = ok
        self.archived = archived; self.error = error; self.nodeId = nodeId
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        session = try c.decode(String.self, forKey: .session)
        action = try c.decode(String.self, forKey: .action)
        title = try c.decodeOptional(String.self, forKey: .title)
        ok = try c.decode(Bool.self, forKey: .ok)
        archived = try c.decodeOptional(Bool.self, forKey: .archived)
        error = try c.decodeOptional(String.self, forKey: .error)
        nodeId = try c.decodeOptional(String.self, forKey: .nodeId)
        if let nodeId, !ClusterNodeSummary.isValidNodeId(nodeId) { throw WireError.invalid("目标节点标识无效") }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(session, forKey: .session)
        try c.encode(action, forKey: .action)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encode(ok, forKey: .ok)
        try c.encodeIfPresent(archived, forKey: .archived)
        try c.encodeIfPresent(error, forKey: .error)
        try c.encodeIfPresent(nodeId, forKey: .nodeId)
    }
}
struct HistoryEntry: Codable, Equatable, Identifiable {
    let id: Int
    let kind: String
    let content: SettingsValue
    let payload: SettingsValue?
    let at: Double
    let source: String?
    var text: String { content.object["text"]?.text ?? "正文以附件保存，暂不可读取。" }
}

struct HistoryEvent: Codable, Equatable, Identifiable {
    let turn: Int?
    let id: Int
    let session: String
    let at: Double
    let kind: String
    let data: SettingsValue
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(turn, forKey: .turn); try c.encode(id, forKey: .id)
        try c.encode(session, forKey: .session); try c.encode(at, forKey: .at)
        try c.encode(kind, forKey: .kind); try c.encode(data, forKey: .data)
    }
    var text: String {
        if let material = data.object["material"] { return material.text.isEmpty ? material.pretty : material.text }
        if let message = data.object["message"] { return message.text }
        return data.pretty
    }
}
extension SettingsValue {
    var pretty: String {
        guard let data = try? JSONEncoder().encode(self), let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
              let formatted = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys, .fragmentsAllowed]) else { return text }
        return String(decoding: formatted, as: UTF8.self)
    }
}
