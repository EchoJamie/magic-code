import MagicKit
import XCTest

@MainActor final class NavigationTests: XCTestCase {
    func testConversationTitleTracksTheMatchingDrawerRow() {
        let model = MobileModel()
        model.open(DesktopTarget("same", nodeId: nil))
        var row = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "same", at: 0, state: .idle)
        row.title = "Renamed"
        model.searchResults = [row]
        XCTAssertEqual(model.title, "Renamed")
    }

    func testLinksKeepEngineAndSelectTheExactDestination() throws {
        let model = MobileModel()
        for kind in ["session", "report", "schedule"] {
            let link = try XCTUnwrap(MobileLink(URL(string: "magiccode://\(kind)/same-id?node=mini")!))
            model.route(link)
            let target = DesktopTarget("same-id", nodeId: "mini")
            switch kind {
            case "session":
                XCTAssertEqual(model.session, target)
                XCTAssertNil(model.title)
            case "report":
                XCTAssertEqual(model.linkedReport, target)
                XCTAssertEqual(model.session, target)
            default:
                XCTAssertNil(model.linkedReport)
                XCTAssertEqual(model.schedule, target)
                XCTAssertEqual(model.sheet, .schedules)
            }
        }
        XCTAssertNil(MobileLink(URL(string: "magiccode://other/1")!))
    }

    func testApprovalLinkRepositionsTheSameConversationWithoutDroppingTheDraft() throws {
        let model = MobileModel()
        let link = try XCTUnwrap(MobileLink(URL(string: "magiccode://session/chat?node=mini")!))
        model.route(link)
        model.draft.text = "Draft"
        model.present(.inbox)
        let previous = model.streamJump
        model.route(link)
        XCTAssertNotEqual(model.streamJump, previous)
        XCTAssertEqual(model.session, DesktopTarget("chat", nodeId: "mini"))
        XCTAssertNil(model.sheet)
        XCTAssertEqual(model.draft.text, "Draft")
    }

    func testFailedReportLinkTakesPriorityOverTheInitialConversationAndReopensTheRun() throws {
        let model = MobileModel()
        let item = CompanionReport(id: "failed-run", scheduleId: "plan", sessionId: "thread",
            scheduledFor: 0, startedAt: 0, endedAt: 1, outcome: .failed, summary: nil, error: "Failed",
            inboxStatus: .unread, promotedAt: nil, nodeId: "mini", nodeName: "mini", title: "Nightly", workspace: "/src")
        let link = try XCTUnwrap(MobileLink(URL(string: "magiccode://report/failed-run?node=mini")!))
        model.route(link)
        model.selectInitialSession(.init("unrelated", nodeId: "mini"))
        XCTAssertNil(model.session)
        XCTAssertEqual(model.linkedReport, item.key)
        model.show(item)
        XCTAssertEqual(model.report, item)
        XCTAssertEqual(model.session, DesktopTarget("thread", nodeId: "mini"))
        XCTAssertNil(model.schedule)

        let previous = model.streamJump
        model.route(link)
        XCTAssertNotEqual(model.streamJump, previous)
        XCTAssertNil(model.linkedReport)
        XCTAssertEqual(model.report, item)
    }

    func testReselectingWorkspaceKeepsTheOpenReportAndDraft() {
        let model = MobileModel()
        let item = CompanionReport(id: "run", scheduleId: "plan", sessionId: "thread",
            scheduledFor: 0, startedAt: 0, endedAt: 1, outcome: .succeeded, summary: nil, error: nil,
            inboxStatus: .unread, promotedAt: nil, nodeId: "mini", nodeName: "mini", title: "Nightly", workspace: "/src")
        model.show(item)
        model.draft.text = "继续"
        model.present(.workspace)
        model.newSession(in: .init(path: "/src", label: "src", source: .recent, nodeId: "mini", nodeName: "mini"), keepInput: true)
        XCTAssertNil(model.sheet)
        XCTAssertEqual(model.report, item)
        XCTAssertEqual(model.draft.text, "继续")
        model.newSession(in: .init(path: "/other", label: "other", source: .recent, nodeId: "mini", nodeName: "mini"), keepInput: true)
        XCTAssertNil(model.report)
        XCTAssertEqual(model.draft.text, "继续")
    }

    func testChoosingWorkspaceKeepsUnsentTextAndTierAndDropsForeignFiles() {
        let model = MobileModel()
        model.newSession(in: .init(path: "/a", label: "a", source: .recent, nodeId: "first", nodeName: "first"))
        let original = model.draft
        model.draft.text = "Read the report"
        model.draft.tier = .spell
        model.draft.attachments = [.capability(.goal), .file(.init(path: "/a/b", display: "b", kind: .file, external: false))]
        let space = CompanionWorkspace(path: "/src", label: "src", source: .recent, nodeId: "mini", nodeName: "mini")
        model.newSession(in: space, keepInput: true)
        XCTAssertEqual(model.node, "mini")
        model.submitted(DesktopTarget("old", nodeId: "first"), draft: original, accepted: true)
        XCTAssertNil(model.session)
        XCTAssertEqual(model.roots, ["/src"])
        XCTAssertEqual(model.draft.text, "Read the report")
        XCTAssertEqual(model.draft.tier, .spell)
        XCTAssertEqual(model.draft.attachments, [.capability(.goal)])
        model.newSession(in: space)
        XCTAssertTrue(model.draft.text.isEmpty)
    }

    func testRefreshedWorkspaceCountsDoNotInvalidateTheDraft() {
        let model = MobileModel()
        var space = CompanionWorkspace(path: "/src", label: "src", source: .recent, nodeId: "mini", nodeName: "mini")
        model.newSession(in: space)
        let ref = MobileAttachment.file(.init(path: "/src/b", display: "b", kind: .file, external: false))
        model.draft.toggle(ref)
        space.sessionCount = 4
        model.newSession(in: space, keepInput: true)
        XCTAssertEqual(model.draft.attachments, [ref])
        let create = model.draft.submission(session: nil, nodeId: space.nodeId, workspace: space.path, running: false, lang: .en)
        guard case .companionSessionCreate(let request) = create else { return XCTFail() }
        XCTAssertNil(request.input.model)
    }

    func testRemovingPairingClearsConversationAndDraft() {
        let model = MobileModel()
        model.invite = CompanionInvite(nodeId: "node", endpoint: "localhost", token: "fake")
        model.open(.init("chat", nodeId: "node"))
        model.draft.text = "Draft"
        model.changePairing(nil)
        XCTAssertNil(model.session)
        XCTAssertNil(model.title)
        XCTAssertTrue(model.draft.text.isEmpty)
        XCTAssertFalse(model.store.connected)
    }

    func testPlanHistoryOpensReportOutsideTheInboxPageAndPromotionKeepsTheThread() {
        let model = MobileModel()
        let item = CompanionReport(id: "past", scheduleId: "plan", sessionId: "thread",
            scheduledFor: 0, startedAt: 0, endedAt: 1, outcome: .succeeded, summary: "done", error: nil,
            inboxStatus: .archived, promotedAt: nil, nodeId: "mini", nodeName: "mini", title: "Nightly", workspace: "/src")
        model.show(item)
        XCTAssertEqual(model.report, item)
        XCTAssertEqual(model.title, item.title)
        XCTAssertEqual(model.roots, ["/src"])
        let previousJump = model.streamJump
        model.submitted(DesktopTarget("thread", nodeId: "mini"), draft: model.draft, accepted: true)
        XCTAssertGreaterThan(model.streamJump, previousJump)
        XCTAssertNil(model.report)
        XCTAssertEqual(model.session?.id, item.sessionId)
    }

    func testRejectedFirstMessageRetriesInTheCreatedSession() {
        let model = MobileModel()
        let draft = model.draft
        draft.text = "Review"
        let key = DesktopTarget("created", nodeId: "mini")
        model.submitted(key, draft: draft, accepted: false)
        XCTAssertEqual(model.session, key)
        XCTAssertEqual(model.draft.text, "Review")
        guard case .companionSessionSubmit(let next) = model.draft.submission(session: model.session?.id,
            nodeId: model.node, workspace: "", running: false, lang: .en) else { return XCTFail() }
        XCTAssertEqual(next.session, key.id)
        model.drawer = true
        model.submitted(key, draft: draft, accepted: true)
        XCTAssertTrue(model.draft.text.isEmpty)
        XCTAssertTrue(model.drawer)
    }

    func testConversationGroupingPrefersActiveThenCalendarDay() {
        var row = NativeSession(archived: false, canArchive: false, terminalOpen: false, id: "a",
                                at: 0, state: .waiting)
        XCTAssertEqual(DrawerContent.Bucket.group(row), .running)
        row.state = .idle
        XCTAssertEqual(DrawerContent.Bucket.group(row), .earlier)
        row.at = Date.now.timeIntervalSince1970 * 1000
        XCTAssertEqual(DrawerContent.Bucket.group(row), .today)
    }
}
