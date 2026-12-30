@testable import MagicKit
import Observation
import SwiftUI
import XCTest

final class StreamTests: XCTestCase {
    @MainActor func testIdenticalLatestPageLeavesTheReadingPositionUndisturbed() {
        let history = TranscriptHistory()
        let earlier = RichEntry(id: 1, kind: .user, blocks: [])
        let reply = RichEntry(id: 2, kind: .assistant, blocks: [])
        history.mergeLatest([earlier, reply], before: 1)
        withObservationTracking {
            _ = history.rows
        } onChange: {
            XCTFail("内容未变化的最新页不应触发正文刷新")
        }
        history.mergeLatest([reply], before: 2)
        XCTAssertEqual(history.before, 1)
    }

    @MainActor func testPageStartingWithinToolGroupKeepsEarlierMessages() async throws {
        let history = TranscriptHistory()
        let request = RichEntry(id: 1, kind: .user, blocks: [])
        let steps = [RichStep(id: 2, name: "read", detail: "A"), RichStep(id: 4, name: "read", detail: "B")]
        let group = RichEntry(id: 2, kind: .activity, blocks: [],
                              activity: .init(steps: steps, inspections: 2, tests: 0, failed: false))
        let tail = RichEntry(id: 4, kind: .activity, blocks: [],
                             activity: .init(steps: [steps[1]], inspections: 1, tests: 0, failed: false))
        let reply = RichEntry(id: 6, kind: .assistant, blocks: [])
        history.mergeLatest([request, group], before: nil)
        let head = RichEntry(id: 2, kind: .activity, blocks: [],
                             activity: .init(steps: [steps[0]], inspections: 1, tests: 0, failed: false))
        try await history.mergeLatest(.init(request: "latest", rich: [tail, reply], before: 4)) { cursor in
            XCTAssertEqual(cursor, 4)
            return .init(request: "earlier", rich: [head], before: 2)
        }
        XCTAssertEqual(history.rows, [request, head, tail, reply])
        XCTAssertNil(history.before)
    }

    @MainActor func testLargeResultPushingPreviousCallOffPageStillCompletesBothCalls() async throws {
        let history = TranscriptHistory()
        var calls = [1.0, 2.0].map { id in
            RichEntry(id: id, kind: .activity, blocks: [], activity: .init(
                steps: [.init(id: id, name: "exec", detail: "test")], inspections: 0, tests: 1, failed: false))
        }
        history.mergeLatest(calls, before: nil)
        for i in calls.indices { calls[i].activity?.steps[0].ok = true }
        try await history.mergeLatest(.init(request: "latest", rich: [calls[1]], before: 2)) { cursor in
            XCTAssertEqual(cursor, 2)
            return .init(request: "earlier", rich: [calls[0]])
        }
        XCTAssertEqual(history.rows, calls)
    }

    @MainActor func testReturningToSeveralNewPagesKeepsTheOldestLoadedMessage() async throws {
        let history = TranscriptHistory()
        let rows = (1...7).map { RichEntry(id: Double($0), kind: .assistant, blocks: []) }
        history.mergeLatest([rows[0], rows[1]], before: 1)
        try await history.mergeLatest(.init(request: "latest", rich: Array(rows[5...]), before: 6)) { cursor in
            let end = Int(cursor) - 1
            return .init(request: "gap", rich: Array(rows[(end - 2)..<end]), before: cursor - 2)
        }
        XCTAssertEqual(history.rows, rows)
        XCTAssertEqual(history.before, 1)
    }

    @MainActor func testLatestPageUpdatesToolGroupWithoutLosingEarlierMessages() {
        let history = TranscriptHistory()
        let request = RichEntry(id: 5, kind: .user, blocks: [])
        let call = RichStep(id: 6, name: "read", detail: "Main.swift")
        var activity = RichEntry(id: 6, kind: .activity, blocks: [],
                                 activity: .init(steps: [call], inspections: 1, tests: 0, failed: false))
        history.mergeLatest([request, activity], before: 5)
        activity.activity?.steps[0].ok = true
        activity.activity?.steps.append(.init(id: 7, name: "grep", detail: "body"))
        history.mergeLatest([activity], before: 6)
        XCTAssertEqual(history.rows, [request, activity])
        XCTAssertEqual(history.before, 5)
    }

    @MainActor func testCompletionIsReadWhenItsReplyArrives() {
        let history = TranscriptHistory()
        history.loaded = true
        history.rows = [RichEntry(id: 5, kind: .user, blocks: [])]
        let notice = AttentionItem(id: "done", session: "chat", kind: .done, at: 1,
                                   source: .init(session: "chat", entry: 6), unread: true, deliveredTo: [], fact: "6")
        XCTAssertNil(history.unreadNoticeID(notice))
        history.rows.append(RichEntry(id: 6, kind: .assistant, blocks: []))
        XCTAssertEqual(history.unreadNoticeID(notice), "done")
    }

    func testCopyPreservesDiffMarkersAndRawFileIndentation() {
        let context = RichDiffLine(kind: .context, row: 0, tokens: [.init(text: "  end", role: .plain)])
        let patch = FilePatch(added: 1, removed: 1, lines: [
            context, .init(kind: .del, row: 1, tokens: [.init(text: "old", role: .plain)]),
            .init(kind: .add, row: 1, tokens: [.init(text: "new", role: .plain)])
        ])
        XCTAssertEqual(patch.copyText, "   end\n-old\n+new")
        XCTAssertEqual(FilePatch(lines: [context]).copyText, "  end")
    }

    @MainActor func testTableRowsGrowForWrappedText() {
        func height(_ reason: String) -> CGFloat {
            let rows: [[[RichSpan]]] = [
                [[.init(text: "字段")], [.init(text: "补的值")], [.init(text: "依据")]],
                [[.init(text: "标签")], [.init(text: "Bug + area:tui", bold: true)], [.init(text: reason)]],
                [[.init(text: "优先级")], [.init(text: "High (2)", bold: true)], [.init(text: reason)]],
            ]
            let host = UIHostingController(rootView: RichBlockView(blocks: [.table(.init(rows: rows))]))
            return host.sizeThatFits(in: CGSize(width: 360, height: CGFloat.infinity)).height
        }

        let wrapped = String(repeating: "多行说明需要保留完整的上下间距，不能叠到下一条说明上。", count: 4)
        XCTAssertGreaterThan(height(wrapped), height("第一行\n第二行\n第三行\n第四行"))
    }

    @MainActor func testFilePreviewCanScrollPastAShortFirstLine() {
        let lines = ["# 工作笔记", "", String(repeating: "后面的长行", count: 30)]
        let patch = FilePatch(lines: lines.enumerated().map { index, text in
            RichDiffLine(kind: .context, row: Double(index), newLine: Double(index + 1),
                         tokens: [.init(text: text, role: .plain)])
        })
        let host = UIHostingController(rootView: MobileDiffInspector(patch: patch, onLine: { _ in }, onClose: {}))
        let content = host.sizeThatFits(in: CGSize(width: CGFloat.infinity, height: 420))
        XCTAssertGreaterThan(content.width, 360)
    }

    func testPatchPreviewStartsAtTheFirstEditAndKeepsTheOriginalLineNumbers() {
        let lines: [RichDiffLine] = [
            .init(kind: .hunk, row: 0, tokens: []),
            .init(kind: .context, row: 1, oldLine: 40, newLine: 40, tokens: []),
            .init(kind: .del, row: 2, oldLine: 41, tokens: []),
            .init(kind: .add, row: 2, newLine: 41, tokens: []),
            .init(kind: .add, row: 3, newLine: 42, tokens: []),
            .init(kind: .context, row: 4, oldLine: 42, newLine: 43, tokens: []),
        ]
        let patch = FilePatch(path: "session-guard.ts", lines: lines)
        XCTAssertEqual(patch.previewLines, lines[2...4])
    }

    @MainActor func testBoardProgressDoesNotDoubleCountPlanOrGoal() {
        let board = NativeBoard(collabId: "group", tasks: [
            .init(id: "a", title: "Patch", status: .done, dependsOn: [], owner: "Jamie", blocked: false),
            .init(id: "b", title: "Verify", status: .inProgress, dependsOn: ["a"], blocked: false),
        ], messages: [])
        let work = NativeWork(session: "root", title: "Run", workspace: [], state: .running, since: 1,
                              gen: 1, affected: true, archived: false, canArchive: false, terminalOpen: false,
                              members: [.init(session: "Jamie", name: "Reviewer", state: .idle)],
                              board: board, goal: .init(text: "Deliver", setAt: 1, status: .active, elapsedMs: 0, activeSince: 1, verdicts: []),
                              plan: .init(steps: [.init(text: "Tests", status: .pending)], notes: ""))
        let steps = AgentProgressWidget(work: work, reveal: {}).steps
        XCTAssertEqual(steps.first?.owner, "Jamie")
        XCTAssertEqual(steps.map(\.title), ["Patch", "Verify"])
        XCTAssertEqual(steps.map(\.status), [.completed, .inProgress])
    }

    @MainActor func testInboxReportCardHidesDuplicateSummaryWhenFullReplyIsShown() {
        let store = CompanionStore()
        let report = CompanionReport(id: "r1", scheduleId: "s1", sessionId: "sess-1",
            scheduledFor: 1000, startedAt: 1000, endedAt: 5000, outcome: .succeeded,
            summary: String(repeating: "这是一段会被截断的重复摘要。", count: 8), error: nil,
            inboxStatus: .unread, promotedAt: nil, finalEntryId: 9, nodeName: "Mac",
            title: "Nightly", workspace: "/src")
        let withoutSummary = UIHostingController(rootView: InboxReportOriginCard(store: store, report: report, showSummary: false, onArchive: { _ in }))
            .sizeThatFits(in: CGSize(width: 360, height: CGFloat.infinity)).height
        let withSummary = UIHostingController(rootView: InboxReportOriginCard(store: store, report: report, showSummary: true, onArchive: { _ in }))
            .sizeThatFits(in: CGSize(width: 360, height: CGFloat.infinity)).height
        XCTAssertLessThan(withoutSummary, withSummary)

        let failed = CompanionReport(id: "r2", scheduleId: "s1", sessionId: "sess-2",
            scheduledFor: 1000, startedAt: 1000, endedAt: 5000, outcome: .failed,
            summary: "partial", error: String(repeating: "模型调用失败说明。", count: 8),
            inboxStatus: .unread, promotedAt: nil, nodeName: "Mac",
            title: "Nightly", workspace: "/src")
        let failedCard = UIHostingController(rootView: InboxReportOriginCard(store: store, report: failed, showSummary: false, onArchive: { _ in }))
            .sizeThatFits(in: CGSize(width: 360, height: CGFloat.infinity)).height
        XCTAssertGreaterThan(failedCard, withoutSummary)
    }
}
