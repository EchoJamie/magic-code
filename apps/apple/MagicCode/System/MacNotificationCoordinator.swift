import MagicKit
import Foundation
import UserNotifications

struct NoticeRoute: Codable, Equatable {
    let nodeId: String?
    let base: String
    let serviceInstance: String
    let session: String
    let notice: AttentionItem
    init(nodeId: String? = nil, base: String, serviceInstance: String, session: String, notice: AttentionItem) {
        self.nodeId = nodeId
        self.base = base
        self.serviceInstance = serviceInstance
        self.session = session
        self.notice = notice
    }
}
struct NoticeDelivery: Equatable {
    let identifier: String
    let title: String
    let subtitle: String
    let body: String
    let route: NoticeRoute
    var ids: [String] { [route.notice.id] }
    static func identifier(nodeId: String? = nil, base: String, session: String) -> String {
        "work:\(nodeId ?? "local"):\(URL(fileURLWithPath: base).resolvingSymlinksInPath().path):\(session)"
    }
    init(work: NativeWork, notice: AttentionItem, identity: ServiceIdentity) {
        let routeNodeId = work.isRemote ? work.origin?.nodeId : identity.nodeId
        identifier = Self.identifier(nodeId: routeNodeId, base: identity.base, session: work.session)
        title = work.title
        subtitle = work.isRemote ? "[\(work.remoteNodeName ?? "远端")] \(work.project)" : work.project
        body = notice.detail?.isEmpty == false ? notice.detail! : work.statusText
        route = NoticeRoute(nodeId: routeNodeId, base: identity.base, serviceInstance: identity.serviceInstance, session: work.session, notice: notice)
    }

    func request() throws -> UNNotificationRequest {
        let content = UNMutableNotificationContent()
        content.title = title
        content.subtitle = subtitle
        content.body = body
        if route.notice.kind == .needsYou || route.notice.kind == .failed { content.interruptionLevel = .timeSensitive }
        content.categoryIdentifier = "MAGIC_WORK"
        content.userInfo = ["route": String(decoding: try JSONEncoder().encode(route), as: UTF8.self)]
        return UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
    }
}

@MainActor final class NotificationCoordinator: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    @Published private(set) var authorization = "未启用"
    @Published private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    var maySend: () -> Bool = { true }
    var language = MagicLanguage.system
    var openSchedule: ((String, String?) -> Void)?
    var openReport: ((String, String?) -> Void)?
    var routinePreference = false
    var suppressWhenTerminalOpen: () -> Bool = { true }
    var receiverId: String = "local"
    var deliveredForKey: ((String, String?, [String]) -> Void)?
    var openRoute: ((NoticeRoute) -> Void)?
    var failure: ((String) -> Void)?
    #if DEBUG
    var deliveryAudit: ((NoticeDelivery) -> Bool)?
    #endif
    private var scheduleNotices: Set<String>?
    private var lastReport: [String: Double] = [:]
    private let sendSchedule: (UNNotificationRequest) async throws -> Void
    private var seen = Set<String>()
    private var pending: [WorkKey: NativeWork] = [:]
    private var current: [WorkKey: NativeWork] = [:]
    private var deliveryTokens: [String: UUID] = [:]
    private var displayed: [WorkKey: (identifier: String, source: String)] = [:]
    private let removeFromCenter: ([String]) -> Void
    private var timer: Task<Void, Never>?
    private var timerToken: UUID?
    private(set) var nodeId: String?
    private var base: String?
    private(set) var serviceInstance: String?
    private let center: UNUserNotificationCenter?
    private let sendDelivery: (NoticeDelivery) async throws -> Void
    private let coalescingDelay: Duration
    private let sleepForCoalescing: (Duration) async throws -> Void
    // The authorization surface is a pair of closures: production reads them from the system center,
    // the collector port (no center) is driven by its caller.
    private var statusProvider: () async -> UNAuthorizationStatus
    private var requester: () async throws -> Bool
    init(center: UNUserNotificationCenter = .current()) {
        self.center = center
        coalescingDelay = .seconds(2)
        sleepForCoalescing = { try await Task.sleep(for: $0) }
        statusProvider = { await center.notificationSettings().authorizationStatus }
        requester = { try await center.requestAuthorization(options: [.alert, .sound, .badge]) }
        sendSchedule = { try await center.add($0) }
        sendDelivery = { try await center.add($0.request()) }
        removeFromCenter = { ids in
            center.removePendingNotificationRequests(withIdentifiers: ids)
            center.removeDeliveredNotifications(withIdentifiers: ids)
        }
        super.init(); center.delegate = self
    }
    private func configureActions() {
        guard let center else { return }
        center.setNotificationCategories([UNNotificationCategory(identifier: "MAGIC_WORK", actions: [
            UNNotificationAction(identifier: "VIEW", title: language("查看", "View"), options: [.foreground])
        ], intentIdentifiers: [], options: [])])
    }
    // Collector used by native tests; it cannot reach the system notification center.
    init(send: @escaping (NoticeDelivery) async throws -> Void,
         schedule: @escaping (UNNotificationRequest) async throws -> Void = { _ in },
         status: @escaping () async -> UNAuthorizationStatus = { .authorized },
         request: @escaping () async throws -> Bool = { false },
         remove: @escaping ([String]) -> Void = { _ in },
         coalescingDelay: Duration = .seconds(2),
         sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        center = nil; sendDelivery = send; sendSchedule = schedule; removeFromCenter = remove
        self.coalescingDelay = coalescingDelay
        self.sleepForCoalescing = sleep
        statusProvider = status; requester = request; super.init()
    }

    private func seenKey(for work: NativeWork, noticeId: String) -> String {
        "\(work.routingKey.storageKey)::\(noticeId)"
    }

    private func absorbCurrentWatermark() {
        seen.formUnion(current.values.compactMap { work in work.currentNotice.map { seenKey(for: work, noticeId: $0.id) } })
    }

    /// 权限是**系统的状态**：这里没有 App 自己的「开没开」，投递门直接由系统授权决定。
    /// 静默送达（provisional）与正常允许都能投递，但只有后者弹横幅——两者必须分别显示。
    func refreshAuthorization() async {
        let previousStatus = authorizationStatus
        let previousDeliverable = deliverable
        let status = await statusProvider()
        authorizationStatus = status
        let now = deliverable
        let becameAuthorized = (previousStatus != .authorized && previousStatus != .provisional) &&
            (status == .authorized || status == .provisional)
        if becameAuthorized || (!previousDeliverable && now) {
            absorbCurrentWatermark()
        }
        if !now && !awaitingRequest { pending = [:] }
        switch status {
        case .authorized: authorization = "系统已允许"
        case .provisional: authorization = "系统静默送达：只进通知中心，不弹横幅"
        case .ephemeral: authorization = "系统临时允许（仅本次会话）"
        case .denied: authorization = "系统里还没允许"
        default: authorization = "尚未申请权限"
        }
    }
    /// **「提醒我」＝我们持有的偏好**（默认开，落在 App 的设置里）。与系统那一格**各说各的**：
    /// 系统拒绝时它仍可以是开——那是用户的意图本身，不必藏成什么「待兑现意图」。
    var preference = true {
        didSet {
            if preference && !oldValue { absorbCurrentWatermark() }
            if !preference { pending = [:] }
        }
    }
    var currentWorksByKey: (([WorkKey]) async -> [NativeWork])?
    /// 投递门 = **我们想提醒**（偏好）**且**系统允许。两个条件各归各的主，谁也冒充不了谁。
    private var authorized: Bool {
        maySend() && (authorizationStatus == .authorized || authorizationStatus == .provisional)
    }
    private var deliverable: Bool { preference && authorized }
    /// 偏好开、系统还没问过：候选先攒着，**第一次真要提醒时**再就地请求（不是首次启动）。
    private var awaitingRequest: Bool { maySend() && preference && authorizationStatus == .notDetermined }
    func enableExplicitly() async -> Bool {
        let status = await statusProvider()
        do {
            if status == .notDetermined && maySend() { _ = try await requester() }
            await refreshAuthorization()
            if deliverable { configureActions() }
            return deliverable
        } catch { failure?(error.localizedDescription); return false }
    }
    func reconcile() async {
        // A reconnect establishes a watermark; it never replays offline notices.
        guard let center, let base else { return }
        let sent = await center.deliveredNotifications().map(\.request)
        let queued = await center.pendingNotificationRequests()
        let requests = sent + queued
        for request in requests {
            guard let route = Self.decodeRoute(request.content.userInfo),
                  URL(fileURLWithPath: route.base).resolvingSymlinksInPath().path == base else { continue }
            let key = WorkKey(nodeId: route.nodeId == nodeId ? nil : route.nodeId, session: route.session)
            if let work = current[key], visibleReason(work)?.id == route.notice.id {
                displayed[key] = (request.identifier, route.notice.id)
            } else { removeDelivery([request.identifier]) }
        }
    }
    func observeSchedules(_ plans: [CompanionSchedule]) {
        func node(_ id: String?) -> String { id == nodeId ? "local" : id ?? "local" }
        func faultKey(_ plan: CompanionSchedule) -> String { "schedule:\(node(plan.nodeId)):\(plan.id)" }
        let faulted = plans.filter { $0.status == .faulted }
        // 每个计划自带最近运行，通知不依赖收件箱正在浏览的页。
        let recent = plans.flatMap { plan in
            (plan.recent ?? []).map { (plan, $0, "report:\(node(plan.nodeId)):\($0.id)") }
        }
        let unread = recent.filter { _, run, _ in
            run.inboxStatus == .unread && (run.outcome == .succeeded || run.outcome == .failed)
        }
        let previous = scheduleNotices
        let current = Set(faulted.map(faultKey) + unread.map { $0.2 })
        scheduleNotices = current
        let watermark = lastReport
        lastReport = ["local": watermark["local"] ?? 0]
        for plan in plans {
            let key = node(plan.nodeId)
            lastReport[key] = max(lastReport[key] ?? 0, plan.lastRunAt ?? 0)
        }
        guard let previous, previous != current else { return }
        // 熔断跟随当前计划，战报移出最近列表则不能推断用户已处理。
        let handled = Set(recent.compactMap { $0.1.inboxStatus == .unread ? nil : $0.2 })
        removeDelivery(previous.subtracting(current).filter { $0.hasPrefix("schedule:") || handled.contains($0) })
        for plan in faulted where watermark[node(plan.nodeId)] != nil && !previous.contains(faultKey(plan)) {
            let content = UNMutableNotificationContent()
            content.title = plan.title
            content.subtitle = language("计划已熔断", "Schedule paused after repeated failures")
            content.body = plan.lastRunSummary ?? plan.nodeName
            content.interruptionLevel = .timeSensitive
            content.userInfo = ["schedule": plan.id]
            content.userInfo["node"] = plan.nodeId
            notifySchedule(faultKey(plan), content)
        }
        for (plan, run, key) in unread {
            guard let last = watermark[node(plan.nodeId)], let end = run.endedAt, end > last else { continue }
            let failed = run.outcome == .failed
            if failed && plan.status == .faulted && !previous.contains(faultKey(plan)) && plan.lastRunAt == end { continue }
            let content = UNMutableNotificationContent()
            content.title = plan.title
            content.subtitle = failed ? language("计划执行失败", "Schedule failed") : language("计划已完成", "Schedule completed")
            content.body = end == plan.lastRunAt ? plan.lastRunSummary ?? plan.nodeName : plan.nodeName
            if failed { content.interruptionLevel = .timeSensitive }
            content.userInfo = ["report": run.id]
            content.userInfo["node"] = plan.nodeId
            notifySchedule(key, content, routine: !failed)
        }
    }

    private func notifySchedule(_ id: String, _ content: UNNotificationContent, routine: Bool = false) {
        func enabled() -> Bool { routine ? routinePreference : preference }
        guard enabled() else { return }
        Task {
            if authorizationStatus == .notDetermined { _ = await enableExplicitly() }
            guard authorized, enabled(), scheduleNotices?.contains(id) == true else { return }
            do { try await sendSchedule(UNNotificationRequest(identifier: id, content: content, trigger: nil)) }
            catch { failure?(error.localizedDescription) }
        }
    }

    func disconnect() {
        timer?.cancel(); timer = nil; timerToken = nil; pending = [:]; current = [:]; serviceInstance = nil
        removeDelivery(displayed.values.map(\.identifier) + Array(scheduleNotices ?? []))
        displayed = [:]
        scheduleNotices = nil
        lastReport = [:]
    }
    func beginConnection(_ projection: NativeProjection, identity: ServiceIdentity) {
        disconnect()
        nodeId = identity.nodeId
        base = URL(fileURLWithPath: identity.base).resolvingSymlinksInPath().path
        serviceInstance = identity.serviceInstance
        current = Dictionary(projection.works.map { ($0.routingKey, $0) }, uniquingKeysWith: { _, last in last })
        seen = Set(projection.works.compactMap { work in work.currentNotice.map { seenKey(for: work, noticeId: $0.id) } })
    }
    private func silenced(_ work: NativeWork) -> Bool {
        work.terminalOpen && !work.isRemote && suppressWhenTerminalOpen()
    }
    private func visibleReason(_ work: NativeWork) -> AttentionItem? {
        guard !work.archived, !silenced(work), let notice = work.currentNotice, notice.unread else { return nil }
        return notice
    }
    func observe(_ projection: NativeProjection, identity: ServiceIdentity) {
        guard projection.serviceInstance == identity.serviceInstance else { return }
        guard serviceInstance == identity.serviceInstance else { beginConnection(projection, identity: identity); return }
        nodeId = identity.nodeId
        current = Dictionary(projection.works.map { ($0.routingKey, $0) }, uniquingKeysWith: { _, last in last })
        for (key, shown) in displayed where current[key].flatMap(visibleReason)?.id != shown.source {
            removeDelivery([shown.identifier]); displayed.removeValue(forKey: key)
        }
        pending = pending.filter { key, work in current[key].flatMap(visibleReason)?.id == work.currentNotice?.id }
        for work in projection.works {
            guard let notice = work.currentNotice else { continue }
            let markKey = seenKey(for: work, noticeId: notice.id)
            if notice.deliveredTo.contains(receiverId) || !notice.unread || work.archived { seen.insert(markKey); continue }
            if silenced(work) { continue }
            guard seen.insert(markKey).inserted, deliverable || awaitingRequest else { continue }
            pending[work.routingKey] = work
        }
        schedule(identity)
    }
    private func schedule(_ identity: ServiceIdentity) {
        guard timer == nil, !pending.isEmpty else { return }
        let acknowledgeForKey = deliveredForKey
        let scheduleToken = UUID()
        timerToken = scheduleToken
        let delay = coalescingDelay
        let sleep = sleepForCoalescing
        timer = Task { [weak self] in
            do { try await sleep(delay) } catch {
                if let self, self.timerToken == scheduleToken {
                    self.timer = nil
                    self.timerToken = nil
                }
                return
            }
            guard let self else { return }
            defer {
                if self.timerToken == scheduleToken && self.serviceInstance == identity.serviceInstance {
                    self.timer = nil
                    self.timerToken = nil
                    self.schedule(identity)
                }
            }
            if self.awaitingRequest { _ = await self.enableExplicitly() }
            guard !Task.isCancelled, self.timerToken == scheduleToken, self.serviceInstance == identity.serviceInstance else { return }
            guard self.deliverable else { self.pending = [:]; return }
            let candidates = self.pending; self.pending = [:]
            let refreshed: [NativeWork]
            if let currentWorksByKey = self.currentWorksByKey {
                refreshed = await currentWorksByKey(Array(candidates.keys))
            } else {
                refreshed = Array(self.current.values)
            }
            guard !Task.isCancelled, self.timerToken == scheduleToken, self.serviceInstance == identity.serviceInstance else { return }
            for work in refreshed {
                let workKey = work.routingKey
                guard let notice = self.visibleReason(work), !notice.deliveredTo.contains(self.receiverId),
                      candidates[workKey]?.currentNotice?.id == notice.id,
                      self.current[workKey].flatMap(self.visibleReason)?.id == notice.id,
                      self.deliverable else { continue }
                let effectiveIdentity = ServiceIdentity(
                    protocol: identity.protocol, version: identity.version, source: identity.source,
                    serviceInstance: identity.serviceInstance, base: identity.base, nodeId: self.nodeId ?? identity.nodeId
                )
                let delivery = NoticeDelivery(work: work, notice: notice, identity: effectiveIdentity)
                let token = UUID(); self.deliveryTokens[delivery.identifier] = token
                do {
                    #if DEBUG
                    if self.deliveryAudit?(delivery) == false { self.failure?("系统验收尚未授权或已达到本轮次数上限"); continue }
                    #endif
                    try await self.sendDelivery(delivery)
                    guard !Task.isCancelled, self.timerToken == scheduleToken, self.serviceInstance == identity.serviceInstance,
                          self.current[workKey].flatMap(self.visibleReason)?.id == notice.id else {
                        if self.deliveryTokens[delivery.identifier] == token { self.removeDelivery([delivery.identifier]) }; continue
                    }
                    self.displayed[workKey] = (delivery.identifier, notice.id)
                    acknowledgeForKey?(self.receiverId, work.remoteNodeId, [notice.id])
                } catch { self.failure?("通知未送达：\(error.localizedDescription)") }
            }
        }
    }
    private func removeDelivery(_ ids: [String]) {
        if !ids.isEmpty && maySend() { removeFromCenter(ids) }
    }
    func removeNotifications(identifiers: [String]) { removeDelivery(identifiers) }
    nonisolated static func decodeRoute(_ info: [AnyHashable: Any]) -> NoticeRoute? {
        guard let json = info["route"] as? String else { return nil }
        return try? JSONDecoder().decode(NoticeRoute.self, from: Data(json.utf8))
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                           withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        Task { @MainActor in
            if response.actionIdentifier != UNNotificationDismissActionIdentifier {
                if let route = Self.decodeRoute(info) { self.openRoute?(route) }
                else if let id = info["schedule"] as? String { self.openSchedule?(id, info["node"] as? String) }
                else if let id = info["report"] as? String { self.openReport?(id, info["node"] as? String) }
            }
            completionHandler()
        }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                           withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner])
    }
}

struct WorkKey: Hashable, Equatable, Codable {
    let nodeId: String?
    let session: String
    var storageKey: String { "\(nodeId ?? "local")::\(session)" }
    init(nodeId: String? = nil, session: String) { self.nodeId = nodeId; self.session = session }
    init(work: NativeWork) { self.init(nodeId: work.remoteNodeId, session: work.session) }
}

extension NativeWork {
    var isRemote: Bool { origin?.isRemote == true }
    var remoteNodeId: String? { origin?.isRemote == true ? origin?.nodeId : nil }
    var remoteNodeName: String? { origin?.isRemote == true ? origin?.nodeName : nil }
    var routingKey: WorkKey { WorkKey(work: self) }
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
