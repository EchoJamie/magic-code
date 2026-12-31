#if os(macOS)
import Foundation
@testable import MagicKit
import SwiftUI
import Testing
import Vision

@Test @MainActor func approvalDraftFollowsThePairedNodeBetweenConnections() {
    let sentinel = CompanionStore()
    let key = DesktopTarget("question", nodeId: "mini")
    sentinel.selectSource("/local")
    sentinel.feedback.entries[key] = "Local"
    let direct = CompanionStore(directFrom: sentinel)
    direct.selectSource("mini", remote: true)
    #expect(direct.feedback.entries[key] == nil)
    direct.feedback.entries[key] = "Remote"
    sentinel.selectSource("mini", remote: true)
    #expect(sentinel.feedback.entries[key] == "Remote")
    sentinel.selectSource("/local")
    #expect(sentinel.feedback.entries[key] == "Local")
    sentinel.forgetPairing()
    #expect(direct.feedback.entries[key] == nil)
    #expect(sentinel.feedback.entries[key] == "Local")
}

@MainActor private func withEngine(_ verify: (CompanionStore, URL) async throws -> Void) async throws {
    let files = FileManager.default
    let home = files.temporaryDirectory.appending(path: UUID().uuidString)
    let parent = home.appending(path: "selected")
    let base = parent.appending(path: ".magic")
    try files.createDirectory(at: base, withIntermediateDirectories: true)
    defer { try? files.removeItem(at: home) }
    // 真实 TS 设置入口，只把沙箱 HOME 和启动 Bun 所需的 PATH 交给子进程。
    let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appending(path: "../../../../engine/src/engine.ts").standardizedFileURL
    try files.createSymbolicLink(at: home.appending(path: "engine.ts"), withDestinationURL: source)
    let engine = home.appending(path: "magic-engine")
    try """
    #!/bin/sh
    home="$(dirname "$0")"
    exec /usr/bin/env -i HOME="$home" PATH="$PATH" bun "$home/engine.ts" "$@"
    """.write(to: engine, atomically: true, encoding: .utf8)
    try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: engine.path)

    let store = CompanionStore()
    store.configureLocal(executable: engine, home: home, parent: parent)
    try await verify(store, base)
}

@Test @MainActor func stoppedEngineRepairsLocalSettingsOnly() async throws {
    try await withEngine { store, base in
        let file = base.appending(path: "config.json")
        try #"{"defaultTier":"bad","untouched":42}"#.write(to: file, atomically: true, encoding: .utf8)

        let read = try await store.rpc(.companionSettingsRead(.init(request: "read")))
        #expect(read.error?.contains("defaultTier") == true)
        let stamp = try #require(read.snapshot?.stamp)
        let repair = try await store.rpc(.companionSettingsApply(.init(
            request: "repair", action: .modelDefaultTier(.init(tier: .spell)), stamp: stamp
        )))
        #expect(repair.error == nil)
        #expect(repair.snapshot?.configuration["defaultTier"] == .string("spell"))
        let saved = try JSONDecoder().decode([String: JSONValue].self, from: Data(contentsOf: file))
        #expect(saved == ["defaultTier": .string("spell"), "untouched": .number(42)])

        let prefs = try await store.rpc(.companionSettingsApply(.init(
            request: "prefs", action: .prefsSet(.init(inputMode: .insert)), stamp: nil
        )), preferences: true)
        #expect(prefs.preferences?.inputMode == .insert)
        #expect(prefs.snapshot == nil)
        await #expect(throws: URLError.self) {
            try await store.rpc(.companionSettingsRead(.init(request: "remote", nodeId: "mini")))
        }
        await #expect(throws: URLError.self) {
            try await store.rpc(.companionSettingsRead(.init(request: "remote", nodeId: "mini")), preferences: true)
        }
    }
}

@Test func peerProtocolFailureIsLocalizedAndOtherDetailsArePreserved() {
    var peer = ClusterPeerStatus(nodeId: "mini", name: "Mini", paired: true, state: .attention,
                                 enabled: true, lastError: "PROTOCOL_ERROR")
    #expect(peer.errorMessage(.zhHans)?.contains("协议校验失败") == true)
    #expect(peer.errorMessage(.en)?.contains("protocol check") == true)
    peer.lastError = "Connection reset"
    #expect(peer.errorMessage(.zhHans) == "Connection reset")
}

@Test @MainActor func deviceQRCodeAndIndependentRevocation() async throws {
    try await withEngine { store, _ in
        let endpoint = "127.0.0.1:47471"
        let first = try await store.localCluster(.companionIssue(.init(name: "Phone", endpoint: endpoint)))
        let encoded = try #require(first.1)
        let invite = try JSONDecoder().decode(CompanionInvite.self, from: Data(encoded.utf8))
        #expect(invite.nodeId == first.0.nodeId)
        let image = ImageRenderer(content: PairingQRCodeView(encoded: encoded).frame(width: 340))
        image.scale = 2
        let rendered = try #require(image.cgImage)
        var request = DetectBarcodesRequest()
        request.symbologies = [.qr]
        let codes = try await request.perform(on: rendered)
        let decoded = try #require(codes.first?.payloadString)
        #expect(decoded == encoded)

        let phone = try #require(first.0.companions?.first)
        #expect(invite.deviceId == phone.id)
        _ = try await store.localCluster(.companionIssue(.init(name: "Tablet", endpoint: endpoint)))
        let result = try await store.localCluster(.companionRevoke(.init(id: phone.id)))
        #expect(result.0.companions?.map(\.name) == ["Tablet"])
    }
}

@Test @MainActor func feedbackIsReplacedAndExpiresEvenWhenTheViewIsClosed() async throws {
    let store = CompanionStore()
    store.error = "Failed"
    #expect(store.notice.isError)
    store.notice.show("Sent")
    #expect(store.error == nil)
    #expect(!store.notice.isError)
    try await Task.sleep(for: .seconds(1))
    store.notice.show("Sent")
    try await Task.sleep(for: .milliseconds(2500))
    #expect(store.notice.text == "Sent")
    try await Task.sleep(for: .seconds(1))
    #expect(store.notice.text == nil)
    store.error = "Failed"
    store.notice.clear()
    #expect(store.error == nil)
}

@Test func onlyExpiredSingleRunNeedsReschedulingBeforeResume() {
    var plan = CompanionSchedule(id: "plan", title: "Once", workspace: "/tmp", prompt: "Report",
        trigger: .once(.init(runAt: 0)), status: .completed, consecutiveFailures: 0, nextRunAt: nil,
        lastRunAt: nil, lastRunOutcome: nil, lastRunSummary: nil, createdAt: 0, updatedAt: 0, nodeName: "Mac")
    #expect(plan.needsNewTime)
    #expect(plan.statusTitle(.zhHans) == "已完成")
    plan.trigger = .once(.init(runAt: Date.distantFuture.timeIntervalSince1970 * 1000))
    #expect(!plan.needsNewTime)
    #expect(plan.statusTitle(.zhHans) == "待恢复")
    plan.status = .paused
    #expect(plan.statusTitle(.en) == "Paused")
    plan.status = .active
    #expect(plan.statusTitle(.zhHans) == "已启用")
    plan.status = .completed
    plan.trigger = .interval(.init(everyMs: 60_000))
    #expect(!plan.needsNewTime)
    #expect(plan.statusTitle(.en) == "On hold")
}

@Test func scheduleHistoryUsesClientLanguage() {
    #expect(ScheduleRunOutcome.failed.title(.zhHans) == "运行失败")
    #expect(ScheduleRunOutcome.interrupted.title(.en) == "Interrupted")
    #expect(ScheduleInboxStatus.promoted.title(.zhHans) == "已转正")
    #expect(ScheduleInboxStatus.archived.title(.en) == "Archived")
}

@Test func scheduleModelProtocolPreservesOmissionAndFormatsReportLabel() throws {
    let update = ScheduleUpdateCommand(id: "plan-1", title: "Renamed")
    let encoded = try JSONEncoder().encode(update)
    let json = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
    #expect(json?["model"] == nil)

    let report = CompanionReport(id: "run-1", scheduleId: "plan-1", sessionId: "sess-1",
        scheduledFor: 1, startedAt: 1, endedAt: 2, outcome: .succeeded, summary: "ok", error: nil,
        inboxStatus: .unread, promotedAt: nil, modelChoice: .spell, modelProvider: "main", modelName: "deepseek-v4-pro",
        nodeName: "Mac", title: "Audit", workspace: "/app")
    #expect(report.modelLabel == "Spell · deepseek-v4-pro")

    let plainReport = CompanionReport(id: "run-2", scheduleId: "plan-1", sessionId: "sess-2",
        scheduledFor: 1, startedAt: 1, endedAt: 2, outcome: .succeeded, summary: "ok", error: nil,
        inboxStatus: .unread, promotedAt: nil, nodeName: "Mac", title: "Audit", workspace: "/app")
    #expect(plainReport.modelLabel == nil)
}

@Test @MainActor func offlineInboxKeepsReadContentScopedToDataDirectoryAndNode() async {
    let store = CompanionStore()
    let home = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    let executable = home.appending(path: "engine")
    store.configureLocal(executable: executable, home: home)
    var local = CompanionReport(id: "run", scheduleId: "plan", sessionId: "session",
        scheduledFor: 1, startedAt: 1, endedAt: 2, outcome: .succeeded, summary: "local", error: nil,
        inboxStatus: .unread, promotedAt: nil, nodeId: "mac", nodeName: "Mac", title: "Audit", workspace: "/app")
    var remote = local
    remote.nodeId = "mini"
    remote.summary = "remote"
    remote.startedAt = 3
    store.replaceReports([local, remote], localNode: "mac", directNode: nil)
    let body: [RichBlock] = [.prose(.init(spans: [.init(text: "local report")]))]
    let key = DesktopTarget(local.id, nodeId: nil)
    store.viewedReports[key] = body
    store.disconnect()
    store.configureLocal(executable: executable, home: home, parent: home)
    store.replaceReports([remote, local], localNode: "mac", directNode: "mini")
    #expect(store.reports.map(\.nodeId) == ["mini", nil])
    #expect(store.reports.map(\.summary) == ["remote", "local"])
    #expect(store.viewedReports[key] == body)
    #expect(store.viewedReports[DesktopTarget(remote.id, nodeId: "mini")] == nil)
    local.inboxStatus = .archived
    store.replaceReports([local], localNode: "mac", directNode: nil)
    #expect(store.reports.map(\.inboxStatus) == [.archived])
    #expect(store.viewedReports[key] == body)
    let content = ReportContent()
    await content.read(store: store, report: local, nodeId: nil)
    #expect(content.loaded)
    #expect(content.hasCachedBody)
    #expect(content.blocks == body)
    let uncached = ReportContent()
    await uncached.read(store: store, report: remote, nodeId: "mini")
    #expect(uncached.loaded)
    #expect(!uncached.hasCachedBody)
    #expect(uncached.blocks.isEmpty)
    store.configureLocal(executable: executable, home: home, parent: home.appending(path: "other"))
    #expect(store.reports.isEmpty)
    #expect(store.viewedReports.isEmpty)
}

@Test @MainActor func failedNoticeMarksReadOnceLoadedAndStaysInlineWithoutEntry() {
    let history = TranscriptHistory()
    let unreadFailed = AttentionItem(
        id: "worker:failed:1",
        session: "root",
        kind: .failed,
        at: 1,
        detail: "verifier：HTTP 404",
        source: .init(session: "worker"),
        unread: true,
        deliveredTo: [],
        fact: "worker@1"
    )
    let readFailed = AttentionItem(
        id: unreadFailed.id,
        session: unreadFailed.session,
        kind: .failed,
        at: 1,
        detail: unreadFailed.detail,
        source: unreadFailed.source,
        unread: false,
        deliveredTo: [],
        fact: unreadFailed.fact
    )
    let readDone = AttentionItem(
        id: "root:done:2",
        session: "root",
        kind: .done,
        at: 2,
        detail: "done",
        source: .init(session: "root"),
        unread: false,
        deliveredTo: [],
        fact: "2"
    )

    #expect(history.unreadNoticeID(unreadFailed) == nil)
    history.loaded = true
    #expect(history.unreadNoticeID(unreadFailed) == "worker:failed:1")
    #expect(history.unreadNoticeID(readFailed) == nil)
    #expect(unreadFailed.showsInlineDetail(alongside: nil))
    #expect(readFailed.showsInlineDetail(alongside: nil))
    #expect(!readDone.showsInlineDetail(alongside: nil))
}

@Test func sessionCatalogSignalIgnoresUnrelatedProjectionFieldsAndTracksCatalogChanges() {
    let baseWork = NativeWork(
        thinking: false,
        session: "s1",
        title: "Initial",
        workspace: ["/ws"],
        state: .running,
        since: 100,
        gen: 1,
        affected: true,
        archived: false,
        canArchive: false,
        terminalOpen: true
    )
    let p1 = NativeProjection(serviceInstance: "svc", revision: 1, mcpRevision: 1, accepting: true, works: [baseWork])
    var unrelatedWork = baseWork
    unrelatedWork.thinking = true
    unrelatedWork.queuedInputs = 3
    unrelatedWork.goal = NativeGoalSummary(text: "Goal", setAt: 1, status: .active, elapsedMs: 10, activeSince: 1, verdicts: [])
    unrelatedWork.plan = NativePlanSummary(steps: [], notes: "n")
    unrelatedWork.board = NativeBoard(collabId: "s1", tasks: [], messages: [])
    let p2 = NativeProjection(
        serviceInstance: "svc",
        revision: 2,
        mcpRevision: 9,
        accepting: true,
        works: [unrelatedWork],
        scheduleSummary: ScheduleSummary(revision: 2, runningCount: 2, unreadCount: 5, faultedCount: 0),
        evidencePaths: ["/tmp/ev"]
    )
    #expect(p1.sessionCatalogSignal == p2.sessionCatalogSignal)

    var renamed = unrelatedWork
    renamed.title = "Renamed"
    let p3 = NativeProjection(serviceInstance: "svc", revision: 3, accepting: true, works: [renamed])
    #expect(p2.sessionCatalogSignal != p3.sessionCatalogSignal)

    var stopped = renamed
    stopped.state = .idle
    let p4 = NativeProjection(serviceInstance: "svc", revision: 4, accepting: true, works: [stopped])
    #expect(p3.sessionCatalogSignal != p4.sessionCatalogSignal)

    var noticed = stopped
    noticed.currentNotice = AttentionItem(id: "n1", session: "s1", kind: .done, at: 50, unread: true, deliveredTo: [], fact: "f1")
    let p5 = NativeProjection(serviceInstance: "svc", revision: 5, accepting: true, works: [noticed])
    #expect(p4.sessionCatalogSignal != p5.sessionCatalogSignal)

    let p6 = NativeProjection(
        serviceInstance: "svc",
        revision: 6,
        accepting: true,
        works: [noticed],
        cluster: ClusterProjection(
            nodeId: "local",
            listen: .init(enabled: true, host: "127.0.0.1", port: 47471),
            listening: true,
            peers: [.init(nodeId: "peer-1", name: "Mini", paired: true, state: .online, enabled: true)]
        )
    )
    #expect(p5.sessionCatalogSignal != p6.sessionCatalogSignal)

    let p7 = NativeProjection(serviceInstance: "svc", revision: 7, accepting: true, works: [noticed, NativeWork(
        session: "s2", title: "Second", workspace: ["/ws"], state: .idle, since: 200, gen: 2,
        affected: false, archived: false, canArchive: true, terminalOpen: false
    )])
    #expect(p5.sessionCatalogSignal != p7.sessionCatalogSignal)
}
#endif
