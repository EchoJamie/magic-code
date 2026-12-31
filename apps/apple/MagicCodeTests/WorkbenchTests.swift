import AppKit
import MagicKit
import XCTest

extension NativeTests {
    @MainActor func testNotificationKeepsNodeAndSourceWithoutReusingPreviousTerminalTarget() {
        let state = WorkbenchState()
        let local = DesktopTarget("shared", nodeId: nil)
        let remote = DesktopTarget("shared", nodeId: "mini")
        state.drafts[local] = "local edits"
        state.drafts[remote] = "remote edits"
        state.terminal = (local, ["/local"])
        var opened: [DesktopTarget] = []
        state.launch = { key, _ in opened.append(key) }
        let source = AttentionItemSource(session: "worker", entry: 24)
        state.showSession(remote, source: source)
        state.openTerminal()
        XCTAssertTrue(opened.isEmpty)
        XCTAssertEqual(state.page, .sessions)
        XCTAssertEqual(state.session, remote)
        XCTAssertEqual(state.source, source)
        XCTAssertEqual(state.drafts[remote], "remote edits")
        state.terminal = (remote, ["/workspace"])
        state.openTerminal()
        state.showSession(local)
        state.openTerminal()
        XCTAssertNil(state.source)
        XCTAssertEqual(state.drafts[local], "local edits")
        XCTAssertEqual(opened, [remote])
        state.terminal = (local, ["/local"])
        state.clearSession()
        XCTAssertNil(state.session)
        XCTAssertNil(state.terminal)
        XCTAssertEqual(state.drafts[local], "local edits")
        XCTAssertEqual(state.drafts[remote], "remote edits")
        state.showReport("run")
        state.terminal = (local, ["/local"])
        state.clearSession()
        state.openTerminal()
        XCTAssertEqual(opened, [remote, local])
    }

    @MainActor func testArchiveAdvancesWithinVisibleNodeQualifiedListAndReportsReopenUnread() {
        let a = DesktopTarget("run", nodeId: nil)
        let b = DesktopTarget("run", nodeId: "mini")
        let c = DesktopTarget("next", nodeId: nil)
        XCTAssertEqual(WorkbenchState.afterArchive(a, in: [a, b, c]), b)
        XCTAssertEqual(WorkbenchState.afterArchive(b, in: [a, b, c]), c)
        XCTAssertEqual(WorkbenchState.afterArchive(c, in: [a, b, c]), b)
        XCTAssertNil(WorkbenchState.afterArchive(a, in: [a]))
        let state = WorkbenchState()
        state.archived = true
        state.showReport("run", nodeId: "mini")
        XCTAssertFalse(state.archived)
        XCTAssertEqual(state.page, .inbox)
        XCTAssertEqual(state.report, b)
    }

    func testSwarmStagesRespectDependenciesAndRetainParallelWorkers() {
        let board = NativeBoard(collabId: "session", tasks: [
            .init(id: "publish", title: "Publish", status: .pending, dependsOn: ["build", "verify"], blocked: true),
            .init(id: "build", title: "Build", status: .inProgress, dependsOn: ["prepare"], blocked: false),
            .init(id: "prepare", title: "Prepare", status: .done, dependsOn: [], blocked: false),
            .init(id: "verify", title: "Verify", status: .done, dependsOn: ["prepare"], blocked: false),
        ], messages: [])
        XCTAssertEqual(board.stages.map { $0.map(\.id) }, [["prepare"], ["build", "verify"], ["publish"]])
        XCTAssertEqual(board.progress, "2/4")
    }

    @MainActor func testWindowVisibilityPredicateRejectsClosedHiddenMinimizedOrOffscreen() {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 220, height: 120),
                              styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        XCTAssertFalse(WindowVisibility.isVisible(nil))
        XCTAssertFalse(WindowVisibility.isVisible(window))
        window.orderBack(nil)
        XCTAssertFalse(WindowVisibility.isVisible(window), "屏外窗口不应视为可见")
        XCTAssertFalse(WindowVisibility.isVisible(window, appHidden: true))
        window.close()
        XCTAssertFalse(WindowVisibility.isVisible(window))
    }
}
