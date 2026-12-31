@testable import MagicKit
import Network
import XCTest

@MainActor final class NavigationTests: XCTestCase {
    func testPushRegistrationCanRecoverAfterAPNsFailure() {
        let router = MobilePushDeepLinkRouter()
        router.receiveToken(nil)
        XCTAssertTrue(router.registrationFailed)
        router.receiveToken(Data([0x0f, 0xfa]))
        XCTAssertFalse(router.registrationFailed)
    }

    func testInitialDirectoryDoesNotRetargetTheFocusedEmptyComposer() {
        let model = MobileModel()
        let row = NativeSession(archived: false, canArchive: true, terminalOpen: false,
                                id: "past", at: 0, state: .idle)
        model.updateDirectory([row], composing: true)
        XCTAssertNil(model.session)
        model.updateDirectory([row])
        XCTAssertEqual(model.session, row.key)
    }

    func testChoosingAWorkspaceBeforeTheDirectoryArrivesStillCreatesANewChat() {
        let model = MobileModel()
        let space = CompanionWorkspace(path: "/app", label: "app", source: .recent, nodeName: "mac")
        model.present(.workspace)
        model.updateDirectory([NativeSession(archived: false, canArchive: true, terminalOpen: false,
                                             id: "past", at: 0, workspace: [space.path], state: .idle)])
        XCTAssertNil(model.session)
        model.newSession(in: space, keepInput: true)
        model.draft.text = "Start here"
        let request = model.draft.submission(session: model.session?.id, nodeId: model.node,
                                              workspace: model.roots.first ?? "", running: false, lang: .en)
        guard case .companionSessionCreate(let create) = request else { return XCTFail() }
        XCTAssertEqual(create.workspace, space.path)
    }

    func testModelChangeFollowsItsSessionEvenWithAnEmptyDraft() {
        let model = MobileModel()
        let a = DesktopTarget("chat", nodeId: "first")
        let b = DesktopTarget("chat", nodeId: "second")
        model.open(a)
        let original = model.draft
        original.switchingTier = .arcane
        model.open(b)
        XCTAssertNil(model.draft.switchingTier)
        XCTAssertFalse(model.hasDraft)
        model.open(a)
        XCTAssertEqual(model.draft.switchingTier, .arcane)
        original.selectedTier = .arcane
        original.switchingTier = nil
        XCTAssertNil(model.draft.switchingTier)
        XCTAssertEqual(model.draft.selectedTier, .arcane)
        XCTAssertFalse(model.hasDraft)

        original.switchingTier = .spell
        model.open(b)
        original.selectedTier = .spell
        original.switchingTier = nil
        XCTAssertNil(model.draft.selectedTier)
        model.open(a)
        XCTAssertEqual(model.draft.selectedTier, .spell)
        XCTAssertNil(model.draft.switchingTier)
    }

    func testInitialDirectoryDoesNotMoveActiveDictationIntoAnotherChat() {
        let model = MobileModel()
        let recording = model.draft.beginDictation()
        model.updateDirectory([NativeSession(archived: false, canArchive: true, terminalOpen: false,
                                             id: "past", at: 0, state: .idle)])
        model.draft.transcribe("New message", from: recording)
        XCTAssertNil(model.session)
        XCTAssertEqual(model.draft.text, "New message")
    }

    func testSearchSelectionSurvivesClosingDrawer() {
        let model = MobileModel()
        var row = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "past", at: 0, state: .idle)
        row.title = "From search"
        row.workspace = ["/project"]
        model.searchResults = [row]
        model.open(row.key)
        model.searchResults = []
        XCTAssertEqual(model.title(.en), row.title)
        XCTAssertEqual(model.roots, ["/project"])
        model.open(.init("another", nodeId: nil))
        XCTAssertNil(model.title(.en))
    }

    private final class CatalogBox {
        var catalog: PairedEngineCatalog
        var saves = 0
        init(_ catalog: PairedEngineCatalog = PairedEngineCatalog()) {
            self.catalog = catalog
        }
    }

    private func makeModel(initial: PairedEngineCatalog = PairedEngineCatalog(),
                           offlineCache: OfflineCacheStore? = nil) -> (MobileModel, CatalogBox) {
        let box = CatalogBox(initial)
        let model = MobileModel(
            offlineCache: offlineCache,
            loadCatalog: { box.catalog },
            saveCatalog: {
                box.catalog = $0
                box.saves += 1
            },
            resolver: nil
        )
        return (model, box)
    }

    func testSwitchingConversationsRecoversDraftByNodeAndClearsOnUnpair() async {
        let (model, _) = makeModel()
        model.invite = CompanionInvite(nodeId: "host", endpoint: "localhost", token: "fake")
        let first = DesktopTarget("same", nodeId: "first")
        let second = DesktopTarget("same", nodeId: "second")
        model.open(first)
        model.draft.text = "unsent"
        model.draft.toggle(.capability(.goal))
        model.open(second)
        XCTAssertTrue(model.draft.isEmpty)
        XCTAssertTrue(model.hasDraft)
        model.open(first)
        XCTAssertEqual(model.draft.text, "unsent")
        XCTAssertEqual(model.draft.attachments, [.capability(.goal)])
        model.open(second)
        await model.removeEngineNow("host")
        XCTAssertFalse(model.hasDraft)
        model.open(first)
        XCTAssertTrue(model.draft.isEmpty)
    }

    func testNewChatInCurrentWorkspaceLeavesOtherNodesDraftAvailable() {
        let model = MobileModel()
        let space = CompanionWorkspace(path: "/a", label: "a", source: .recent, nodeId: "first", nodeName: "first")
        let current = CompanionWorkspace(path: "/a", label: "a", source: .recent, nodeId: "second", nodeName: "second")
        model.newSession(in: space)
        model.draft.text = "unsent"
        let origin = WorkOrigin(nodeId: "second", nodeName: "second", dataLocation: "", serviceInstance: "host", isRemote: true)
        let row = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "another", at: 0,
                                origin: origin, workspace: [current.path], state: .idle)
        model.searchResults = [row]
        model.open(row.key)
        model.draft.text = "in session"
        model.startNewChat()
        XCTAssertNil(model.sheet)
        XCTAssertNil(model.session)
        XCTAssertEqual(model.workspace, current)
        XCTAssertTrue(model.isCurrent(current))
        XCTAssertFalse(model.isCurrent(space))
        XCTAssertTrue(model.draft.isEmpty)
        XCTAssertEqual(model.workspaceDraft(in: space)?.text, "unsent")
        model.newSession(in: space, keepInput: true)
        XCTAssertEqual(model.workspace, space)
        XCTAssertEqual(model.draft.text, "unsent")
        XCTAssertNil(model.session)
        model.open(row.key)
        XCTAssertEqual(model.draft.text, "in session")
    }

    func testNewChatWithoutKnownWorkspaceOpensPickerAndKeepsDraft() {
        let model = MobileModel()
        let session = DesktopTarget("past", nodeId: "mini")
        model.open(session)
        model.draft.text = "unsent"
        model.startNewChat()
        XCTAssertEqual(model.sheet, .workspace)
        XCTAssertEqual(model.session, session)
        XCTAssertEqual(model.draft.text, "unsent")
    }

    func testUnassignedDraftCanResumeWithoutOverwritingAWorkspaceDraft() {
        let model = MobileModel()
        let space = CompanionWorkspace(path: "/src", label: "src", source: .recent, nodeName: "mac")
        model.draft.text = "Choose later"
        model.open(.init("history", nodeId: nil))
        XCTAssertTrue(model.hasUnassignedDraft)
        model.newSession(in: space)
        model.draft.text = "Work here"
        model.newSession(in: nil)
        XCTAssertFalse(model.hasUnassignedDraft)
        XCTAssertEqual(model.draft.text, "Choose later")
        model.newSession(in: space, keepInput: true)
        XCTAssertEqual(model.draft.text, "Work here")
        XCTAssertTrue(model.hasUnassignedDraft)
    }

    func testSameReportLinkCanBeRetriedAfterRpcFailure() async {
        let model = MobileModel()
        let target = DesktopTarget("failed", nodeId: "offline")
        model.route(.report(target))
        await model.resolveReport(target, language: .zhHans)
        XCTAssertNil(model.linkedReport)
        model.route(.report(target))
        XCTAssertEqual(model.linkedReport, target)
    }

    func testOpeningSchedulesSupersedesAnUnresolvedReportLink() {
        let model = MobileModel()
        model.route(.report(.init("old", nodeId: "mini")))
        model.present(.schedules)
        XCTAssertNil(model.linkedReport)
        XCTAssertEqual(model.sheet, .schedules)
    }

    func testNewChatDraftsKeepTheirOwnWorkspaceWhileBrowsingHistory() {
        let model = MobileModel()
        let first = CompanionWorkspace(path: "/app", label: "app", source: .recent, nodeId: "a", nodeName: "A")
        let second = CompanionWorkspace(path: "/app", label: "app", source: .recent, nodeId: "b", nodeName: "B")
        let history = DesktopTarget("history", nodeId: "b")
        model.newSession(in: first)
        model.draft.text = "A"
        model.open(history)
        model.newSession(in: second, keepInput: true)
        model.draft.text = "B"
        model.open(history)
        model.newSession(in: first, keepInput: true)
        XCTAssertEqual(model.draft.text, "A")
        model.newSession(in: second, keepInput: true)
        XCTAssertEqual(model.draft.text, "B")
    }

    func testSendingAndLateRejectionStayWithTheOriginalDraft() {
        let model = MobileModel()
        let created = DesktopTarget("created", nodeId: "a")
        let history = DesktopTarget("history", nodeId: "b")
        let original = model.draft
        original.text = "Check"
        original.sending = true
        model.open(history)
        XCTAssertFalse(model.draft.sending)
        model.submitted(created, draft: original, accepted: false)
        XCTAssertEqual(model.session, history)
        XCTAssertFalse(model.hasUnassignedDraft)
        model.open(created)
        XCTAssertTrue(model.draft === original)
        XCTAssertEqual(model.draft.text, "Check")
        model.open(history)
        model.open(created)
        XCTAssertTrue(model.draft.sending)
    }

    func testRejectedFirstMessageDoesNotOverwriteTheNextDraftInTheSameChat() {
        let model = MobileModel()
        let space = CompanionWorkspace(path: "/app", label: "app", source: .recent, nodeId: "a", nodeName: "A")
        let created = DesktopTarget("created", nodeId: "a")
        model.newSession(in: space)
        let original = model.draft
        original.text = "First"
        original.sending = true
        model.open(created)
        model.draft.text = "Follow up"
        model.open(.init("another", nodeId: "b"))
        model.submitted(created, draft: original, accepted: false)
        model.open(created)
        XCTAssertEqual(model.draft.text, "Follow up")
        model.newSession(in: space)
        XCTAssertEqual(model.draft.text, "First")
    }

    func testConversationTitleTracksTheMatchingDrawerRow() {
        let model = MobileModel()
        model.open(DesktopTarget("same", nodeId: nil))
        var row = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "same", at: 0, state: .idle)
        model.searchResults = [row]
        XCTAssertEqual(model.title(.zhHans), "未命名会话 · same")
        row.recentInput = "First request"
        model.searchResults = [row]
        XCTAssertEqual(model.title(.en), "First request")
        row.title = "Renamed"
        model.searchResults = [row]
        XCTAssertEqual(model.title(.en), "Renamed")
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
                XCTAssertNil(model.title(.en))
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
        model.updateDirectory([NativeSession(archived: false, canArchive: true, terminalOpen: false,
                                             id: "unrelated", at: 0, state: .idle)])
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

    func testSwitchingWorkspacesKeepsFilesAndSkillsWithTheirOriginalDraft() {
        let model = MobileModel()
        let first = CompanionWorkspace(path: "/a", label: "a", source: .recent, nodeId: "first", nodeName: "first")
        model.newSession(in: first)
        let original = model.draft
        model.draft.text = "Read the report"
        model.draft.tier = .spell
        let file = MobileAttachment.file(.init(path: "/a/b", display: "b", kind: .file, external: false))
        let skill = MobileAttachment.skill(.init(name: "read", description: "", path: "/a/read",
                                                 label: "Read", source: .project, origin: .magic))
        model.draft.attachments = [.capability(.goal), file, skill]
        let space = CompanionWorkspace(path: "/src", label: "src", source: .recent, nodeId: "mini", nodeName: "mini")
        model.newSession(in: space, keepInput: true)
        XCTAssertEqual(model.node, "mini")
        XCTAssertNil(model.session)
        XCTAssertEqual(model.roots, ["/src"])
        XCTAssertEqual(model.draft.text, "Read the report")
        XCTAssertEqual(model.draft.tier, .spell)
        XCTAssertEqual(model.draft.attachments, [.capability(.goal)])
        model.draft.text = "Another message"
        model.newSession(in: first, keepInput: true)
        XCTAssertTrue(model.draft === original)
        XCTAssertEqual(model.draft.text, "Read the report")
        XCTAssertEqual(model.draft.attachments, [.capability(.goal), file, skill])
        model.newSession(in: space, keepInput: true)
        XCTAssertEqual(model.draft.text, "Another message")
        model.newSession(in: space)
        XCTAssertTrue(model.draft.text.isEmpty)
    }

    func testSwitchingWorkspacesDoesNotCopyAnInFlightSubmission() {
        let model = MobileModel()
        let first = CompanionWorkspace(path: "/a", label: "a", source: .recent, nodeId: "first", nodeName: "first")
        let second = CompanionWorkspace(path: "/b", label: "b", source: .recent, nodeId: "second", nodeName: "second")
        model.newSession(in: first)
        let original = model.draft
        original.text = "First message"
        original.tier = .spell
        original.toggle(.capability(.goal))
        original.sending = true
        model.newSession(in: second, keepInput: true)
        XCTAssertTrue(model.draft.isEmpty)
        XCTAssertTrue(model.workspaceDraft(in: first) === original)
        model.draft.text = "Keep writing"
        model.submitted(.init("created", nodeId: "first"), draft: original, accepted: true)
        XCTAssertNil(model.workspaceDraft(in: first))
        XCTAssertNil(model.session)
        XCTAssertEqual(model.workspace, second)
        XCTAssertEqual(model.draft.text, "Keep writing")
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

    func testRepairingPreservesDraftAcrossEnginesAndUpdatesToken() async {
        let (model, box) = makeModel()
        defer { model.store.disconnect() }
        let phone = CompanionInvite(nodeId: "mac", endpoint: "127.0.0.1:1", token: "original")
        let other = CompanionInvite(nodeId: "mini", endpoint: "127.0.0.1:2", token: "other")
        model.addOrUpdateEngine(PairedEngine(invite: phone, name: "Mac"), alreadyConnected: true)
        model.draft.text = "unsent"
        model.addOrUpdateEngine(PairedEngine(invite: other, name: "Mini"), alreadyConnected: true)
        XCTAssertEqual(model.engines.map(\.nodeId), ["mac", "mini"])
        XCTAssertEqual(model.activeNodeId, "mini")
        XCTAssertTrue(model.draft.text.isEmpty)
        await model.switchEngineNow(to: "mac")
        XCTAssertEqual(model.draft.text, "unsent")
        let replacement = CompanionInvite(nodeId: "mac", endpoint: "127.0.0.1:1", token: "new")
        model.addOrUpdateEngine(PairedEngine(invite: replacement, name: "Mac"), alreadyConnected: true)
        XCTAssertEqual(model.draft.text, "unsent")
        XCTAssertEqual(box.catalog.engines.count, 2)
        XCTAssertEqual(box.catalog.engines.first { $0.nodeId == "mac" }?.token, "new")
    }

    func testFeedbackSurvivesPeerReconnectUntilTheQuestionIsResolved() {
        let (model, _) = makeModel()
        model.invite = .init(nodeId: "gateway", endpoint: "gateway.local", token: "fake")
        var question = ChoiceInputQuestion(requestId: "decision", session: "chat", title: "Review",
            summary: [], approveLabel: "Continue", feedbackLabel: "Adjust", nodeId: "mini")
        model.store.feedback.entries[question.feedbackKey] = ""
        XCTAssertFalse(model.hasDraft)
        model.store.feedback.entries[question.feedbackKey] = "Keep the changes"

        var snapshot = NativeProjection(serviceInstance: "engine", revision: 1, accepting: true, works: [],
            cluster: .init(nodeId: "gateway", listen: .init(enabled: true, host: "localhost", port: 1234),
                listening: true, peers: [.init(nodeId: "mini", name: "Mini", paired: true, state: .offline, enabled: true)]))
        model.store.reconcileFeedback(with: snapshot)
        snapshot.cluster?.peers[0].state = .online
        model.store.reconcileFeedback(with: snapshot)
        XCTAssertEqual(model.store.feedback.entries[question.feedbackKey], "Keep the changes")
        snapshot.works = [.init(session: "chat", title: "Review", workspace: [], state: .running, since: 1,
            gen: 1, affected: true, archived: false, canArchive: false, terminalOpen: false,
            origin: .init(nodeId: "mini", nodeName: "Mini", dataLocation: "/tmp", serviceInstance: "mini", isRemote: true))]
        question.nodeName = "Office"
        snapshot.works[0].pendingQuestion = .choiceInput(question)
        model.store.reconcileFeedback(with: snapshot)
        XCTAssertEqual(model.store.feedback.entries[question.feedbackKey], "Keep the changes")
        snapshot.works[0].pendingQuestion = nil
        model.store.reconcileFeedback(with: snapshot)
        XCTAssertFalse(model.hasDraft)
    }

    func testRemovingPairingClearsConversationAndDraft() async {
        let (model, _) = makeModel()
        model.invite = CompanionInvite(nodeId: "node", endpoint: "localhost", token: "fake")
        model.open(.init("chat", nodeId: "node"))
        model.draft.text = "Draft"
        await model.removeEngineNow("node")
        XCTAssertNil(model.session)
        XCTAssertNil(model.title(.en))
        XCTAssertTrue(model.draft.text.isEmpty)
        XCTAssertFalse(model.store.connected)
        XCTAssertNil(model.activeEngine)
    }

    func testOpenAddEngineDefersWhenSheetIsPresented() {
        let (model, _) = makeModel()
        let host = DiscoveredNearbyHost(
            serviceName: "Studio",
            hostName: "Studio",
            nodeId: "studio",
            listenPort: 47471,
            endpoint: .service(name: "Studio", type: NEARBY_PAIRING_SERVICE_TYPE, domain: "local.", interface: nil)
        )

        model.openAddEngine(preselected: host)
        XCTAssertTrue(model.addingEngine)
        XCTAssertFalse(model.pendingAddEngine)
        XCTAssertEqual(model.preselectedNearbyHost?.nodeId, "studio")
        XCTAssertFalse(model.drawer)

        model.addingEngine = false
        model.preselectedNearbyHost = nil
        model.drawer = true
        model.present(.inbox)
        model.openAddEngine(preselected: host)
        XCTAssertNil(model.sheet)
        XCTAssertTrue(model.pendingAddEngine)
        XCTAssertFalse(model.addingEngine)
        XCTAssertEqual(model.preselectedNearbyHost?.nodeId, "studio")
        XCTAssertFalse(model.drawer)
    }

    func testAddOrUpdateEngineThrowingLeavesStateUnchangedOnSaveFailure() {
        struct SaveFailure: Error {}
        var catalog = PairedEngineCatalog()
        var failSave = false
        let model = MobileModel(
            offlineCache: nil,
            loadCatalog: { catalog },
            saveCatalog: { updated in
                if failSave { throw SaveFailure() }
                catalog = updated
            },
            resolver: nil
        )
        let engineA = PairedEngine(nodeId: "A", name: "Studio", token: "tok-a", endpoint: "127.0.0.1:1")
        let engineB = PairedEngine(nodeId: "B", name: "Laptop", token: "tok-b", endpoint: "127.0.0.1:2")
        XCTAssertNoThrow(try model.addOrUpdateEngineThrowing(engineA, alreadyConnected: true))
        let sessionA = DesktopTarget("sess-a", nodeId: "A")
        model.open(sessionA)
        model.draft.text = "Keep"

        failSave = true
        XCTAssertThrowsError(try model.addOrUpdateEngineThrowing(engineB, alreadyConnected: true))
        XCTAssertEqual(model.engines.map(\.nodeId), ["A"])
        XCTAssertEqual(model.activeNodeId, "A")
        XCTAssertEqual(model.session, sessionA)
        XCTAssertEqual(model.draft.text, "Keep")

        let repairedA = PairedEngine(nodeId: "A", name: "Studio", token: "tok-new", endpoint: "127.0.0.1:9")
        XCTAssertThrowsError(try model.addOrUpdateEngineThrowing(repairedA, alreadyConnected: true))
        XCTAssertEqual(model.activeEngine?.token, "tok-a")
        XCTAssertEqual(model.activeEngine?.endpoint, "127.0.0.1:1")
    }

    func testAddingSecondEngineKeepsFirstAndIsolatesPerEngineDraftsAndSessions() async {
        let (model, box) = makeModel()
        defer { model.store.disconnect() }
        let engineA = PairedEngine(nodeId: "A", name: "Studio", token: "tok-a", endpoint: "127.0.0.1:1")
        let engineB = PairedEngine(nodeId: "B", name: "Laptop", token: "tok-b", endpoint: "127.0.0.1:2")
        model.addOrUpdateEngine(engineA, alreadyConnected: true)
        let sessionA = DesktopTarget("sess-a", nodeId: "A")
        let collapsedA = DesktopTarget("/repo-a", nodeId: "A")
        model.open(sessionA)
        model.draft.text = "Draft on A"
        model.collapsedProjects.insert(collapsedA)

        model.addOrUpdateEngine(engineB, alreadyConnected: true)
        XCTAssertEqual(model.engines.map(\.nodeId), ["A", "B"])
        XCTAssertEqual(model.activeNodeId, "B")
        XCTAssertNil(model.session)
        XCTAssertTrue(model.draft.text.isEmpty)
        XCTAssertTrue(model.collapsedProjects.isEmpty)

        let sessionB = DesktopTarget("sess-b", nodeId: "B")
        model.open(sessionB)
        model.draft.text = "Draft on B"

        await model.switchEngineNow(to: "A")
        XCTAssertEqual(model.activeNodeId, "A")
        XCTAssertEqual(model.session, sessionA)
        XCTAssertEqual(model.draft.text, "Draft on A")
        XCTAssertEqual(model.collapsedProjects, [collapsedA])
        XCTAssertEqual(box.catalog.activeNodeId, "A")
        XCTAssertEqual(box.catalog.engines.count, 2)

        await model.switchEngineNow(to: "B")
        XCTAssertEqual(model.activeNodeId, "B")
        XCTAssertEqual(model.session, sessionB)
        XCTAssertEqual(model.draft.text, "Draft on B")
        XCTAssertTrue(model.collapsedProjects.isEmpty)
        XCTAssertEqual(box.catalog.activeNodeId, "B")
    }

    func testRepairingSameNodeUpdatesTokenAndEndpointWithoutDuplicates() {
        let (model, box) = makeModel()
        let initial = PairedEngine(nodeId: "A", name: "Studio", token: "old-token", endpoint: "10.0.0.1:8080")
        model.addOrUpdateEngine(initial, alreadyConnected: true)
        let sessionA = DesktopTarget("sess-a", nodeId: "A")
        model.open(sessionA)
        model.draft.text = "Keep me"

        let updated = PairedEngine(nodeId: "A", name: "Studio Pro", token: "new-token", endpoint: "10.0.0.2:8080")
        model.addOrUpdateEngine(updated, alreadyConnected: true)

        XCTAssertEqual(model.engines.count, 1)
        XCTAssertEqual(model.activeEngine?.nodeId, "A")
        XCTAssertEqual(model.activeEngine?.name, "Studio Pro")
        XCTAssertEqual(model.activeEngine?.token, "new-token")
        XCTAssertEqual(model.activeEngine?.endpoint, "10.0.0.2:8080")
        XCTAssertEqual(model.activeEngine?.fallbackEndpoints, ["10.0.0.1:8080"])
        XCTAssertEqual(model.session, sessionA)
        XCTAssertEqual(model.draft.text, "Keep me")
        XCTAssertEqual(box.catalog.engines.count, 1)
    }

    func testRemovingActiveEngineSwitchesToRemainingAndClearsOfflineCache() async {
        let tempRoot = FileManager.default.temporaryDirectory.appending(path: "magic-mobile-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempRoot) }
        let cache = OfflineCacheStore(root: tempRoot)
        let sessionA = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "a1", at: 1, state: .idle)
        let sessionB = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "b1", at: 2, state: .idle)
        await cache.saveSnapshot(CachedGatewaySnapshot(sessions: [sessionA]), gateway: "A")
        await cache.saveSnapshot(CachedGatewaySnapshot(sessions: [sessionB]), gateway: "B")

        let (model, box) = makeModel(offlineCache: cache)
        defer { model.store.disconnect() }
        model.addOrUpdateEngine(PairedEngine(nodeId: "A", name: "A", token: "t1", endpoint: "127.0.0.1:1"), alreadyConnected: true)
        model.draft.text = "Draft A"
        model.addOrUpdateEngine(PairedEngine(nodeId: "B", name: "B", token: "t2", endpoint: "127.0.0.1:2"), alreadyConnected: true)
        model.draft.text = "Draft B"

        model.present(.settings)
        await model.removeEngineNow("B")
        XCTAssertEqual(model.sheet, .settings)
        XCTAssertEqual(model.engines.map(\.nodeId), ["A"])
        XCTAssertEqual(model.activeNodeId, "A")
        XCTAssertEqual(model.activeEngine?.nodeId, "A")
        XCTAssertEqual(model.draft.text, "Draft A")
        XCTAssertEqual(model.store.sessions.map(\.id), ["a1"])
        let removedB = await cache.loadSnapshot(gateway: "B")
        let keptA = await cache.loadSnapshot(gateway: "A")
        XCTAssertNil(removedB)
        XCTAssertNotNil(keptA)
        XCTAssertEqual(box.catalog.engines.map(\.nodeId), ["A"])

        await model.removeEngineNow("A")
        XCTAssertTrue(model.engines.isEmpty)
        XCTAssertNil(model.activeEngine)
        XCTAssertNil(model.activeNodeId)
        XCTAssertNil(model.sheet)
        XCTAssertNil(model.session)
        XCTAssertFalse(model.hasDraft)
        let removedA = await cache.loadSnapshot(gateway: "A")
        XCTAssertNil(removedA)
        XCTAssertTrue(box.catalog.engines.isEmpty)
    }

    func testSwitchingEnginesWhileDisconnectedHydratesOfflineCacheImmediately() async {
        let tempRoot = FileManager.default.temporaryDirectory.appending(path: "magic-mobile-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempRoot) }
        let cache = OfflineCacheStore(root: tempRoot)
        let sessionA = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "a-cached", at: 10, state: .idle)
        let sessionB = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "b-cached", at: 20, state: .idle)
        let workspaceB = CompanionWorkspace(path: "/b", label: "B", source: .recent, nodeId: "B", nodeName: "B")
        let scheduleB = CompanionSchedule(id: "sched-b", title: "Nightly", workspace: "/b", prompt: "Run",
                                          trigger: .interval(.init(everyMs: 3_600_000)), status: .active,
                                          consecutiveFailures: 0, nextRunAt: nil, lastRunAt: nil,
                                          lastRunOutcome: nil, lastRunSummary: nil, createdAt: 0, updatedAt: 0,
                                          nodeId: "B", nodeName: "B")
        let peerB = ClusterPeerStatus(nodeId: "peer-b", name: "Mini", paired: true, state: .online, enabled: true)
        await cache.saveSnapshot(CachedGatewaySnapshot(sessions: [sessionA]), gateway: "A")
        await cache.saveSnapshot(
            CachedGatewaySnapshot(sessions: [sessionB], workspaces: [workspaceB], schedules: [scheduleB], peers: [peerB]),
            gateway: "B"
        )

        let initialCatalog = PairedEngineCatalog(
            activeNodeId: "A",
            engines: [
                PairedEngine(nodeId: "A", name: "A", token: "ta", endpoint: "127.0.0.1:1"),
                PairedEngine(nodeId: "B", name: "B", token: "tb", endpoint: "127.0.0.1:2")
            ]
        )
        let (model, _) = makeModel(initial: initialCatalog, offlineCache: cache)
        defer { model.store.disconnect() }

        await model.loadInitialEngines()
        XCTAssertFalse(model.store.connected)
        XCTAssertEqual(model.store.sessions.map(\.id), ["a-cached"])

        await model.switchEngineNow(to: "B")
        XCTAssertFalse(model.store.connected)
        XCTAssertEqual(model.store.sessions.map(\.id), ["b-cached"])
        XCTAssertEqual(model.store.workspaces.map(\.path), ["/b"])
        XCTAssertEqual(model.store.schedules.map(\.id), ["sched-b"])
        XCTAssertEqual(model.store.cachedPeers.map(\.nodeId), ["peer-b"])
    }

    func testPlanHistoryOpensReportOutsideTheInboxPageAndPromotionKeepsTheThread() {
        let model = MobileModel()
        let item = CompanionReport(id: "past", scheduleId: "plan", sessionId: "thread",
            scheduledFor: 0, startedAt: 0, endedAt: 1, outcome: .succeeded, summary: "done", error: nil,
            inboxStatus: .archived, promotedAt: nil, nodeId: "mini", nodeName: "mini", title: "Nightly", workspace: "/src")
        model.show(item)
        XCTAssertEqual(model.report, item)
        XCTAssertEqual(model.title(.en), item.title)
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
        let before = model.streamJump
        model.submitted(key, draft: draft, accepted: false)
        XCTAssertEqual(model.streamJump, before)
        XCTAssertEqual(model.session, key)
        XCTAssertEqual(model.draft.text, "Review")
        guard case .companionSessionSubmit(let next) = model.draft.submission(session: model.session?.id,
            nodeId: model.node, workspace: "", running: false, lang: .en) else { return XCTFail() }
        XCTAssertEqual(next.session, key.id)
        model.drawer = true
        model.submitted(key, draft: draft, accepted: true)
        XCTAssertGreaterThan(model.streamJump, before)
        XCTAssertTrue(model.draft.text.isEmpty)
        XCTAssertTrue(model.drawer)
    }

    func testProjectGroupingKeepsActiveSessionsFirstAndOrdersByRecency() {
        let rows = [
            NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "a", at: 2, workspace: ["/app"], state: .idle),
            NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "b", at: 3, workspace: ["/app"], state: .idle),
            NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "c", at: 4, workspace: ["/web"], state: .idle),
            NativeSession(archived: false, canArchive: false, terminalOpen: false, id: "d", at: 1, workspace: ["/app"], state: .waiting),
            NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "e", at: 0, state: .idle)
        ]
        let groups = SessionProject.groups(rows, lang: .zhHans)
        XCTAssertEqual(groups.map(\.name), ["app", "web", "无工作区"])
        XCTAssertEqual(groups.map { $0.sessions.map(\.id) }, [["d", "b", "a"], ["c"], ["e"]])
    }

    func testProjectNamesDistinguishPathsAndNodes() {
        let local = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "a", at: 3, workspace: ["/one/app"], state: .idle)
        var remote = local
        remote.at = 2
        remote.origin = WorkOrigin(nodeId: "other", nodeName: "mini", dataLocation: "", serviceInstance: "host", isRemote: true)
        var second = local
        second.id = "b"
        second.at = 1
        second.workspace = ["/two/app"]
        let groups = SessionProject.groups([local, remote, second], lang: .en)
        XCTAssertEqual(groups.map(\.name), ["/one/app", "app", "/two/app"])
        XCTAssertEqual(groups[1].node, "mini")

        let model = MobileModel()
        model.collapsedProjects = Set(groups.map(\.id))
        model.searchResults = [remote]
        model.open(remote.key)
        XCTAssertEqual(model.collapsedProjects, [local.projectKey, second.projectKey])
    }

    func testNewConversationRevealsItsProjectOnTheSelectedNode() {
        let model = MobileModel()
        let space = CompanionWorkspace(path: "/app", label: "app", source: .recent, nodeId: "mini", nodeName: "mini")
        let other = DesktopTarget("/app", nodeId: "other")
        model.collapsedProjects = [DesktopTarget("/app", nodeId: "mini"), other]
        model.newSession(in: space)
        model.submitted(DesktopTarget("new", nodeId: "mini"), draft: model.draft, accepted: true)
        XCTAssertEqual(model.collapsedProjects, [other])
    }

    func testOnlySharedBranchesMoveToProjectHeader() {
        let git = NativeGitContext(branch: "main", repoName: "app", isWorktree: false, path: "/app")
        let a = NativeSession(archived: false, canArchive: true, terminalOpen: false, id: "a", at: 1,
                              workspace: ["/app"], git: git, state: .idle)
        var b = a
        b.id = "b"
        XCTAssertEqual(SessionProject.groups([a, b], lang: .en).first?.branch, "⎇ main")
        b.git?.isWorktree = true
        let groups = SessionProject.groups([a, b], lang: .en)
        XCTAssertEqual(groups.count, 1)
        XCTAssertNil(groups.first?.branch)
    }
}
