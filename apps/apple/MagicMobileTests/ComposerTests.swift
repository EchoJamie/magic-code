import MagicKit
import XCTest

@MainActor
final class ComposerTests: XCTestCase {
    func testNewConversationUsesSelectedNodeWorkspaceGoalAndTierWithRemoteReferences() throws {
        let draft = MobileDraft()
        let file = PathCatalogRow(path: "/app/源码/𠮷.swift", display: "源码/𠮷.swift", kind: .file, external: false)
        let skill = SkillCatalogRow(name: "review", description: "Review changes", path: "/app/skills/review/SKILL.md",
                                    label: "Review", source: .project, origin: .magic)
        draft.tier = .arcane
        draft.text = "请走查这次变更"
        draft.attachments = [.file(file), .skill(skill), .capability(.goal)]
        guard case .companionSessionCreate(let request) = draft.submission(session: nil, nodeId: "mini", workspace: "/app",
                                                                          running: false, lang: .zhHans) else {
            return XCTFail("应在目标工作区新建对话")
        }
        XCTAssertEqual(request.nodeId, "mini")
        XCTAssertEqual(request.workspace, "/app")
        XCTAssertEqual(request.input.model?.choice, .arcane)
        XCTAssertEqual(request.input.goal, true)
        XCTAssertEqual(request.input.annotations?.first?.label, "目标监督")
        XCTAssertEqual(request.input.annotations?.first?.length, 0)
        let refs = try XCTUnwrap(request.input.refs)
        guard case .file(let selectedFile) = refs.first, case .skill(let selectedSkill) = refs.last else {
            return XCTFail("文件和技能应作为结构化引用发送")
        }
        XCTAssertEqual(selectedFile.source, file.path)
        XCTAssertEqual(selectedSkill.source, skill.path)
        let body = request.input.text as NSString
        XCTAssertEqual(body.substring(with: NSRange(location: Int(selectedSkill.at), length: selectedSkill.marker.utf16.count)), selectedSkill.marker)
        XCTAssertTrue(request.input.text.hasSuffix(draft.text))
    }

    func testReportReplyKeepsOriginalSessionAndQuotedRemovedLine() {
        let draft = MobileDraft()
        let old = RichDiffLine(kind: .del, row: 2, oldLine: 41, tokens: [.init(text: "return old", role: .plain)])
        let patch = FilePatch(path: "src/guard.ts", lines: [old])
        draft.attach(patch: patch, line: old)
        draft.text = "请解释这一行"
        draft.insert = true
        draft.tier = .spell
        guard case .companionSessionSubmit(let request) = draft.submission(session: "run", nodeId: "mini", workspace: "/app",
                                                                          running: false, lang: .zhHans) else {
            return XCTFail("战报续聊需要向原会话提交")
        }
        XCTAssertEqual(request.session, "run")
        XCTAssertEqual(request.nodeId, "mini")
        XCTAssertNil(request.input.model)
        XCTAssertEqual(request.input.insert, false)
        XCTAssertEqual(request.input.annotations?.first?.label, "guard.ts:41")
        XCTAssertEqual(request.input.annotations?.first?.kind, .line)
        XCTAssertEqual(request.input.text, "src/guard.ts:41\n> return old\n请解释这一行")
    }

    func testCapabilityLabelsKeepTheirIdentityAfterSubmit() {
        let draft = MobileDraft()
        draft.attachments = [.capability(.review), .capability(.schedule), .capability(.swarm)]
        draft.text = "检查变更"
        guard case .companionSessionSubmit(let request) = draft.submission(session: "one", nodeId: nil,
                workspace: "/app", running: false, lang: .zhHans) else { return XCTFail() }
        XCTAssertEqual(request.input.annotations?.map(\.label), ["代码走查", "创建定时计划", "启动协作"])
        XCTAssertEqual(request.input.text, "代码走查\n创建定时计划\n启动协作\n检查变更")
    }

    func testCompactionDoesNotAddAMessageToTheFollowUp() {
        let draft = MobileDraft()
        draft.toggle(.capability(.compact))
        XCTAssertFalse(draft.hasMessage)
        draft.text = "继续"
        XCTAssertTrue(draft.hasMessage)
        guard case .companionSessionSubmit(let request) = draft.submission(session: "s", nodeId: nil, workspace: "/app",
                                                                          running: false, lang: .zhHans) else { return XCTFail() }
        XCTAssertEqual(request.input.text, draft.text)
        XCTAssertNil(request.input.annotations)
    }

    func testApprovalKeepsFollowUpControlsOnTheCurrentTurn() {
        let draft = MobileDraft()
        let store = CompanionStore()
        var work = NativeWork(session: "chat", title: "Review", workspace: ["/app"], state: .waiting,
                              since: 1, gen: 1, affected: true, archived: false, canArchive: false, terminalOpen: false)
        func composer() -> MobileComposer {
            MobileComposer(store: store, draft: draft, session: work.session, nodeId: nil,
                          workspace: work.workspace, work: work, report: nil, onSubmitted: { _, _ in })
        }
        XCTAssertFalse(composer().running)
        work.pendingQuestion = .choiceInput(.init(requestId: "ask", session: work.session, title: "Review",
            summary: [], approveLabel: "Approve", feedbackLabel: "Adjust"))
        XCTAssertTrue(composer().running)
        let approval = AttentionItem(id: "ack", session: work.session, kind: .needsYou, at: 0,
                                     unread: true, deliveredTo: [], fact: "question:ask")
        XCTAssertFalse(approval.showsInlineDetail(alongside: work.pendingQuestion))
        XCTAssertTrue(approval.showsInlineDetail(alongside: nil))
        work.pendingQuestion = nil
        work.state = .running
        XCTAssertTrue(composer().running)
        work.state = .idle
        XCTAssertFalse(composer().running)
    }

    func testRunningSessionUsesInsertAndOmitsRemovedAttachments() {
        let draft = MobileDraft()
        draft.text = "换个方向"
        draft.insert = true
        let item = MobileAttachment.file(.init(path: "/app/lib", display: "lib", kind: .directory, external: false))
        draft.toggle(item)
        draft.toggle(item)
        guard case .companionSessionSubmit(let request) = draft.submission(session: "live", nodeId: nil, workspace: "/app",
                                                                          running: true, lang: .zhHans) else {
            return XCTFail("运行中的对话需要追加引导")
        }
        XCTAssertEqual(request.input.insert, true)
        XCTAssertEqual(request.input.text, draft.text)
        XCTAssertNil(request.input.refs)
    }
}
