@testable import MagicKit
import XCTest

final class StreamTests: XCTestCase {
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
        let steps = AgentProgressWidget(work: work).steps
        XCTAssertEqual(steps.first?.owner, "Jamie")
        XCTAssertEqual(steps.map(\.title), ["Patch", "Verify"])
        XCTAssertEqual(steps.map(\.status), [.completed, .inProgress])
    }
}
