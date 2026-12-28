import MagicKit
import XCTest

extension NativeTests {
    @MainActor func testProjectCollapseExcludesHiddenBatchTargetsAndSearchRevealsThemTemporarily() {
        let state = WorkbenchState()
        let local = NativeSession(archived: false, canArchive: true, terminalOpen: false,
                                  id: "a", at: 1, workspace: ["/app"], state: .idle)
        var peer = local
        peer.origin = WorkOrigin(nodeId: "mini", nodeName: "Mini", dataLocation: "", serviceInstance: "b", isRemote: true)
        let projects = SessionProject.groups([local, peer], lang: .en)
        let store = CompanionStore()
        let key = { (row: NativeSession) in store.target(row.id, origin: row.origin) }
        state.showSession(key(local))
        state.select(key(peer), extending: true)
        state.collapsedProjects.insert(local.projectKey)
        state.retainVisibleSelection(in: state.visibleSessions(in: projects).map(key))
        XCTAssertEqual(state.session, key(peer))
        state.filter.search = "app"
        XCTAssertEqual(state.visibleSessions(in: projects).count, 2)
        state.filter.search = ""
        XCTAssertEqual(state.visibleSessions(in: projects), [peer])
    }

    @MainActor func testOfflineDirectoryKeepsLocalAndRemoteDraftKeysDistinct() {
        let store = CompanionStore()
        let local = WorkOrigin(nodeId: "mac", nodeName: "Mac", dataLocation: "/mac", serviceInstance: "a", isRemote: false)
        let peer = WorkOrigin(nodeId: "mini", nodeName: "Mini", dataLocation: "/mini", serviceInstance: "b", isRemote: true)
        XCTAssertEqual(store.target("chat", origin: local), DesktopTarget("chat", nodeId: nil))
        XCTAssertEqual(store.target("chat", origin: peer), DesktopTarget("chat", nodeId: "mini"))
    }

    @MainActor func testInboxKeepsTheDisplayedReportWhenNewerRunsArriveOrThePageChanges() {
        let state = WorkbenchState()
        let first = DesktopTarget("run", nodeId: nil)
        let newer = DesktopTarget("run", nodeId: "other")
        state.updateReportSelection(in: [])
        XCTAssertNil(state.report)
        state.updateReportSelection(in: [first])
        state.updateReportSelection(in: [newer, first], replacing: [first])
        XCTAssertEqual(state.report, first)
        state.updateReportSelection(in: [newer], replacing: [newer, first])
        XCTAssertEqual(state.report, first)

        state.showReport("deep-link", nodeId: "other")
        state.updateReportSelection(in: [newer], replacing: [newer, first], moved: first)
        XCTAssertEqual(state.report, DesktopTarget("deep-link", nodeId: "other"))
    }

    @MainActor func testExternalArchiveAdvancesToTheClosestRemainingReportInTheSameFolder() {
        let state = WorkbenchState()
        let local = DesktopTarget("run", nodeId: nil)
        let remote = DesktopTarget("run", nodeId: "other")
        let next = DesktopTarget("next", nodeId: nil)
        let newer = DesktopTarget("new", nodeId: nil)
        state.showReport(local.id)
        state.updateReportSelection(in: [newer, next], replacing: [local, remote, next], moved: local)
        XCTAssertEqual(state.report, next)
        state.updateReportSelection(in: [newer], replacing: [newer, next], moved: next)
        XCTAssertEqual(state.report, newer)
        state.updateReportSelection(in: [], replacing: [newer], moved: newer)
        XCTAssertNil(state.report)
    }

    @MainActor func testReturningToInboxAfterAnArchiveWhileAwaySelectsAnAvailableReport() {
        let state = WorkbenchState()
        let moved = DesktopTarget("read-on-phone", nodeId: nil)
        let other = DesktopTarget("new", nodeId: nil)
        state.showReport(moved.id)
        state.showSessions()
        state.showInbox()
        state.updateReportSelection(in: [other], replacing: [other], moved: moved)
        XCTAssertEqual(state.report, other)
    }

    @MainActor func testUnsubmittedNewSessionCountsAsADraftUntilDismissal() {
        let state = WorkbenchState()
        state.createSession()
        XCTAssertFalse(state.hasDrafts)
        state.newSessionText = "Test"
        XCTAssertTrue(state.hasDrafts)
        state.composing = false
        XCTAssertFalse(state.hasDrafts)
        state.createSession()
        XCTAssertTrue(state.newSessionText.isEmpty)
    }

    @MainActor func testSubmissionStaysWithItsConversationAcrossNavigation() {
        let state = WorkbenchState()
        let local = DesktopTarget("same", nodeId: nil)
        let remote = DesktopTarget("same", nodeId: "remote")
        state.drafts = [local: "First", remote: "Second"]
        state.showSession(local)
        XCTAssertEqual(state.beginSubmission(to: local), "First")
        state.showSession(remote)
        XCTAssertEqual(state.beginSubmission(to: remote), "Second")
        state.showSession(local)
        XCTAssertNil(state.beginSubmission(to: local))
        state.sending.remove(local)
        XCTAssertEqual(state.beginSubmission(to: local), "First")
        XCTAssertNil(state.beginSubmission(to: remote))
    }

    @MainActor func testMemberFollowUpReturnsToCoordinatorAndKeepsNewDraft() {
        let state = WorkbenchState()
        let root = DesktopTarget("root", nodeId: "mac")
        let member = AttentionItemSource(session: "worker", event: 10)
        state.showSession(root, source: member)
        state.drafts[root] = "Retry"
        XCTAssertEqual(state.memberSource, member)
        XCTAssertEqual(state.beginSubmission(to: root), "Retry")
        state.drafts[root] = "Next question"
        state.acceptSubmission(to: root, text: "Retry", from: member)
        XCTAssertEqual(state.session, root)
        XCTAssertNil(state.source)
        XCTAssertEqual(state.drafts[root], "Next question")

        state.showSession(root, source: AttentionItemSource(session: root.id, entry: 12))
        XCTAssertNil(state.memberSource)
    }

    @MainActor func testLateFollowUpPreservesNavigationToAnotherNoticeNodeOrPage() {
        let root = DesktopTarget("root", nodeId: "mac")
        let member = AttentionItemSource(session: "worker", event: 10)
        let newer = AttentionItemSource(session: "worker", event: 11)
        let other = DesktopTarget("root", nodeId: "mini")
        for (target, source, page) in [(root, newer, WorkbenchState.Page.sessions), (other, member, .sessions), (root, member, .inbox)] {
            let state = WorkbenchState()
            state.showSession(root, source: member)
            state.drafts[root] = "Retry"
            XCTAssertEqual(state.beginSubmission(to: root), "Retry")
            state.showSession(target, source: source)
            state.page = page
            state.acceptSubmission(to: root, text: "Retry", from: member)
            XCTAssertEqual(state.page, page)
            XCTAssertEqual(state.session, target)
            XCTAssertEqual(state.source, source)
            XCTAssertNil(state.drafts[root])
        }
    }

    @MainActor func testRestoreKeepsTheReportWhenProjectionPrecedesTheReply() {
        let state = WorkbenchState()
        let item = DesktopTarget("run", nodeId: "node")
        let neighbor = DesktopTarget("next", nodeId: "node")
        state.archived = true
        state.report = item
        state.savingReport = item
        state.updateReportSelection(in: [neighbor], replacing: [item, neighbor], moved: item)
        XCTAssertFalse(state.archived)
        XCTAssertEqual(state.report, item)
        state.showReport(neighbor.id, nodeId: neighbor.nodeId)
        state.restoreReportSelection(replacing: item, fromArchive: true)
        XCTAssertEqual(state.report, neighbor)
    }

    @MainActor func testLateUndoOnlyReopensTheReportIfTheReaderHasNotMoved() {
        let state = WorkbenchState()
        let archived = DesktopTarget("run", nodeId: "node")
        let next = DesktopTarget("next", nodeId: "node")
        state.savingReport = archived
        state.report = next
        state.showSessions()
        state.restoreReportSelection(replacing: next, fromArchive: false)
        XCTAssertEqual(state.page, .sessions)
        XCTAssertEqual(state.report, next)
        state.showInbox()
        state.report = nil
        state.restoreReportSelection(replacing: next, fromArchive: false)
        XCTAssertNil(state.report)
        state.report = next
        state.restoreReportSelection(replacing: next, fromArchive: false)
        XCTAssertEqual(state.report, archived)
    }

    @MainActor func testCommandClickLeavesResumeOnTheOnlyHighlightedSession() {
        let state = WorkbenchState()
        let local = DesktopTarget("same", nodeId: nil)
        let remote = DesktopTarget("same", nodeId: "remote")
        var opened: [DesktopTarget] = []
        state.launch = { target, _ in opened.append(target) }
        state.showSession(local)
        state.terminal = (local, ["/local"])
        state.select(remote, extending: true)
        state.openTerminal()
        XCTAssertNil(state.session)
        state.select(local, extending: true)
        XCTAssertEqual(state.session, remote)
        state.openTerminal()
        XCTAssertTrue(opened.isEmpty)
        state.terminal = (remote, ["/remote"])
        state.openTerminal()
        XCTAssertEqual(opened, [remote])
    }

    @MainActor func testArchivedSelectionRetainsFilterUntilExplicitNavigation() {
        let state = WorkbenchState()
        let item = DesktopTarget("archived", nodeId: "mac")
        state.showSessions()
        state.filter = SessionFilter(archived: true, search: "release")
        state.select(item)
        state.showInbox()
        state.showSessions()
        XCTAssertTrue(state.filter.archived)
        XCTAssertEqual(state.filter.search, "release")
        XCTAssertEqual(state.session, item)
        XCTAssertNil(state.terminal)

        let active = DesktopTarget("running", nodeId: nil)
        state.showSession(active)
        XCTAssertFalse(state.filter.archived)
        XCTAssertTrue(state.filter.search.isEmpty)
        XCTAssertEqual(state.session, active)
        state.filter.search = "query"
        XCTAssertNil(state.session)
    }

    @MainActor func testRefreshingFilteredSessionsDropsHiddenBatchAndResumeTargets() {
        let state = WorkbenchState()
        let a = DesktopTarget("run", nodeId: "A")
        let b = DesktopTarget("run", nodeId: "B")
        state.showSessions()
        state.filter = SessionFilter(active: true)
        state.select(a)
        state.select(b, extending: true)
        state.showInbox()
        state.showSessions()
        state.retainVisibleSelection(in: [b])
        XCTAssertEqual(state.session, b)
        state.terminal = (b, ["/B"])
        state.retainVisibleSelection(in: [])
        XCTAssertTrue(state.selection.isEmpty)
        XCTAssertNil(state.terminal)

        state.filter = SessionFilter(search: "old title")
        state.select(a)
        state.retainVisibleSelection(in: [b])
        XCTAssertNil(state.session)
    }

    @MainActor func testDefaultDirectoryRetainsUnpagedNotificationButNotHiddenBatchTargets() {
        let state = WorkbenchState()
        let notified = DesktopTarget("old", nodeId: "A")
        let visible = DesktopTarget("recent", nodeId: nil)
        let source = AttentionItemSource(session: "worker", entry: 24)
        state.showSession(notified, source: source)
        state.retainVisibleSelection(in: [visible])
        XCTAssertEqual(state.session, notified)
        XCTAssertEqual(state.source, source)
        state.select(visible, extending: true)
        state.retainVisibleSelection(in: [visible])
        XCTAssertEqual(state.selection, [visible])
    }
}
