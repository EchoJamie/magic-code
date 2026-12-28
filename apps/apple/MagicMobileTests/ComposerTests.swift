import SwiftUI
import MagicKit
import XCTest

@MainActor
final class ComposerTests: XCTestCase {
    func testNewConversationUsesNodeDefaultUntilAnExplicitChoice() {
        let draft = MobileDraft()
        draft.text = "继续"
        draft.selectedTier = .spell
        XCTAssertNil(draft.modelChoice(session: nil, tier: nil))
        guard case .companionSessionCreate(let request) = draft.submission(session: nil, nodeId: nil, workspace: "/app",
                                                                          running: false, lang: .zhHans) else {
            return XCTFail("应创建新会话")
        }
        XCTAssertNil(request.input.model)
        draft.tier = .arcane
        XCTAssertEqual(draft.modelChoice(session: nil, tier: nil), .arcane)
    }

    func testCancellingDictationRestoresDraftAndAttachments() {
        let draft = MobileDraft()
        draft.text = "先看接口，再看界面"
        draft.attachments = [.capability(.review)]
        draft.selection = (draft.text as NSString).range(of: "接口")
        let recording = draft.beginDictation()
        draft.transcribe("工作台", from: recording)
        XCTAssertEqual(draft.text, "先看工作台，再看界面")
        draft.cancelDictation()
        draft.transcribe("过期结果", from: recording)
        XCTAssertEqual(draft.text, "先看接口，再看界面")
        XCTAssertEqual(draft.selection, NSRange(location: 2, length: 2))
        XCTAssertEqual(draft.attachments, [.capability(.review)])
        XCTAssertNil(draft.dictation)
    }

    func testNewDictationContinuesAtCursorAndIgnoresPreviousFinalResult() {
        let draft = MobileDraft()
        draft.text = "先看，再修改"
        draft.selection = NSRange(location: 2, length: 0)
        let first = draft.beginDictation()
        draft.transcribe("界面", from: first)
        let second = draft.beginDictation()
        draft.transcribe("界面。", from: first)
        XCTAssertEqual(draft.text, "先看界面，再修改")
        draft.transcribe("布局", from: second)
        XCTAssertEqual(draft.text, "先看界面布局，再修改")
    }

    func testDictationTracksTheNativeSelectionAcrossPartialResults() {
        let draft = MobileDraft()
        let prefix = "先查𠮷.swift，"
        draft.edit(prefix + "再测。", selection: NSRange(location: prefix.utf16.count, length: 0))
        let recording = draft.beginDictation()
        draft.transcribe("补", from: recording)
        draft.transcribe("补上𠮷的用例，", from: recording)
        XCTAssertEqual(draft.text, prefix + "补上𠮷的用例，再测。")
        XCTAssertEqual(draft.selection, NSRange(location: (prefix + "补上𠮷的用例，").utf16.count, length: 0))
        draft.cancelDictation()
        XCTAssertEqual(draft.selection, NSRange(location: prefix.utf16.count, length: 0))
        XCTAssertEqual(draft.text, prefix + "再测。")
    }

    func testEditorKeepsFullWidthAndGrowsUpToFiveLines() {
        func size(_ text: String, width: CGFloat = 335) -> CGSize {
            let draft = MobileDraft()
            draft.text = text
            let host = UIHostingController(rootView: DraftEditor(draft: draft, focused: .constant(false)))
            return host.sizeThatFits(in: CGSize(width: width, height: 500))
        }
        let short = size("检查一下")
        XCTAssertEqual(short.width, 335)
        XCTAssertGreaterThan(size("检查一下\n").height, short.height)
        let message = "先看 iPhone 上的文件预览，尤其是第一行很短的情况。"
        XCTAssertGreaterThan(size(message).height, short.height)
        XCTAssertEqual(size(message, width: 648).height, short.height)
        XCTAssertEqual(size(String(repeating: "长指令\n", count: 5)), size(String(repeating: "长指令\n", count: 15)))
    }

    func testTypingTakesOverDictationAndSendingKeepsTheLastVisibleText() {
        let draft = MobileDraft()
        draft.text = "检查"
        let recording = draft.beginDictation()
        draft.transcribe("模型", from: recording)
        draft.transcribe("模型配置", from: recording)
        XCTAssertEqual(draft.text, "检查模型配置")

        draft.text += "，先看本地"
        XCTAssertNil(draft.dictation)
        draft.transcribe("模型配置。", from: recording)
        XCTAssertEqual(draft.text, "检查模型配置，先看本地")

        let next = draft.beginDictation()
        draft.transcribe("日志", from: next)
        draft.dictation = nil
        draft.transcribe("日志。", from: next)
        guard case .companionSessionSubmit(let request) = draft.submission(session: "chat", nodeId: nil,
            workspace: "/app", running: false, lang: .zhHans) else { return XCTFail() }
        XCTAssertEqual(request.input.text, "检查模型配置，先看本地日志")
    }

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
        var work = NativeWork(session: "chat", title: "Review", workspace: ["/app"], state: .waiting,
                              since: 1, gen: 1, affected: true, archived: false, canArchive: false, terminalOpen: false)
        XCTAssertFalse(work.acceptsFollowUp)
        work.pendingQuestion = .choiceInput(.init(requestId: "ask", session: work.session, title: "Review",
            summary: [], approveLabel: "Approve", feedbackLabel: "Adjust"))
        XCTAssertTrue(work.acceptsFollowUp)
        let approval = AttentionItem(id: "ack", session: work.session, kind: .needsYou, at: 0,
                                     unread: true, deliveredTo: [], fact: "question:ask")
        XCTAssertFalse(approval.showsInlineDetail(alongside: work.pendingQuestion))
        XCTAssertTrue(approval.showsInlineDetail(alongside: nil))
        work.members = [.init(session: work.session, name: "coordinator", state: .waiting),
                        .init(session: "member", name: "worker", state: .running)]
        work.pendingQuestion = .choiceInput(.init(requestId: "member-ask", session: "member", title: "Review",
            summary: [], approveLabel: "Approve", feedbackLabel: "Adjust"))
        XCTAssertFalse(work.acceptsFollowUp)
        work.pendingQuestion = nil
        work.state = .running
        XCTAssertFalse(work.acceptsFollowUp)
        work.members?[0].state = .running
        XCTAssertTrue(work.acceptsFollowUp)
        work.members = nil
        work.state = .idle
        XCTAssertFalse(work.acceptsFollowUp)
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
