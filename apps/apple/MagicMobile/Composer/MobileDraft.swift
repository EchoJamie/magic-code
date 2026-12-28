import Foundation
import MagicKit
import Observation

enum MobileCapability: CaseIterable {
    case goal, review, schedule, swarm, compact

    var icon: String {
        switch self {
        case .goal: "target"
        case .review: "magnifyingglass"
        case .schedule: "clock"
        case .swarm: "point.3.connected.trianglepath.dotted"
        case .compact: "archivebox"
        }
    }

    func title(_ lang: MagicLanguage) -> String {
        switch self {
        case .goal: lang("目标监督", "Goal Mode")
        case .review: lang("代码走查", "Code Review")
        case .schedule: lang("创建定时计划", "Create Schedule")
        case .swarm: lang("启动协作", "Start Swarm")
        case .compact: lang("压缩上下文", "Compact Context")
        }
    }

    func detail(_ lang: MagicLanguage) -> String {
        switch self {
        case .goal: lang("跟踪多步目标直至完成", "Multi-step outcome supervisor")
        case .review: lang("审查变更和边界情况", "Audit diffs and edge cases")
        case .schedule: lang("委托助手安排周期任务", "Configure a recurring check")
        case .swarm: lang("并行委派子任务", "Delegate to parallel subagents")
        case .compact: lang("总结当前会话并压缩上下文", "Summarize and checkpoint")
        }
    }
}

enum MobileAttachment: Hashable {
    case file(PathCatalogRow)
    case skill(SkillCatalogRow)
    case line(path: String, number: Int?, code: String)
    case capability(MobileCapability)

    var icon: String {
        switch self {
        case .file(let row): row.kind == .directory ? "folder" : "doc.text"
        case .line: "doc.text"
        case .skill: "slider.horizontal.3"
        case .capability(let action): action.icon
        }
    }

    func label(_ lang: MagicLanguage) -> String {
        switch self {
        case .file(let row): (row.display as NSString).lastPathComponent
        case .skill(let row): row.name
        case let .line(path, number, _): (path as NSString).lastPathComponent + (number.map { ":\($0)" } ?? "")
        case .capability(let action): action.title(lang)
        }
    }
}

@MainActor @Observable
final class MobileDictation {
    let original: String
    let range: NSRange
    var started: Date?
    var levels = Array(repeating: Float.zero, count: 46)
    var endAudio: (() -> Void)?
    var listening: Bool { started == nil || endAudio != nil }

    init(_ text: String, selection: NSRange) {
        original = text
        range = selection
    }

    // 松手只结束采音，识别器仍需消费最后一段声音。
    func finish() {
        endAudio?()
        endAudio = nil
    }
}

@MainActor @Observable
final class MobileDraft {
    private var content = ""
    var selection = NSRange()
    var dictation: MobileDictation?
    var text: String {
        get { content }
        set {
            edit(newValue, selection: NSRange(location: newValue.utf16.count, length: 0))
        }
    }

    func edit(_ text: String, selection: NSRange) {
        dictation = nil
        content = text
        self.selection = selection
    }

    @discardableResult
    func beginDictation() -> MobileDictation {
        let recording = MobileDictation(content, selection: selection)
        dictation = recording
        return recording
    }

    func transcribe(_ result: String, from recording: MobileDictation) {
        guard recording === dictation else { return }
        content = (recording.original as NSString).replacingCharacters(in: recording.range, with: result)
        selection = NSRange(location: recording.range.location + result.utf16.count, length: 0)
    }

    func cancelDictation() {
        if let dictation {
            edit(dictation.original, selection: dictation.range)
        }
    }

    func modelChoice(session: String?, tier sessionTier: ModelChoice?) -> ModelChoice? {
        session == nil ? tier : selectedTier ?? sessionTier
    }

    var attachments: [MobileAttachment] = []
    var tier: ModelChoice?
    var selectedTier: ModelChoice?
    var switchingTier: ModelChoice?
    var insert = false
    var sending = false
    var isEmpty: Bool { text.isEmpty && attachments.isEmpty && tier == nil }

    func attach(patch: FilePatch, line: RichDiffLine) {
        let reference = MobileAttachment.line(path: patch.path ?? "Diff",
            number: (line.newLine ?? line.oldLine).map(Int.init), code: line.tokens.map(\.text).joined())
        if !attachments.contains(reference) { attachments.append(reference) }
    }

    func toggle(_ item: MobileAttachment) {
        if let index = attachments.firstIndex(of: item) { attachments.remove(at: index) }
        else { attachments.append(item) }
    }

    var hasMessage: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            attachments.contains { $0 != .capability(.goal) && $0 != .capability(.compact) }
    }

    func submission(session: String?, nodeId: String?, workspace: String, running: Bool, lang: MagicLanguage) -> CompanionRequest {
        var body = ""
        var refs = [InputRef]()
        var annotations = [InputAnnotation]()
        for item in attachments {
            // 引用偏移与引擎的 String.slice 共用 UTF-16 码元下标。
            let at = Double(body.utf16.count)
            switch item {
            case .file(let row):
                let marker = "@" + row.display + (row.kind == .directory ? "/" : "")
                refs.append(row.kind == .directory
                    ? .dir(.init(at: at, marker: marker, source: row.path, external: row.external))
                    : .file(.init(at: at, marker: marker, source: row.path, external: row.external)))
                body += marker + "\n"
            case .skill(let row):
                let marker = "/" + row.name
                refs.append(.skill(.init(at: at, marker: marker, name: row.name, source: row.path)))
                body += marker + "\n"
            case let .line(path, number, code):
                // 引用的是点击时看到的变更，删除行不能再从当前文件中读取。
                body += path + (number.map { ":\($0)" } ?? "") + "\n> " + code + "\n"
                annotations.append(.init(at: at, length: Double(body.utf16.count) - at, kind: .line, label: item.label(lang)))
            case .capability(.compact): continue
            case .capability(let mode):
                if mode != .goal { body += mode.title(lang) + "\n" }
                annotations.append(.init(at: at, length: Double(body.utf16.count) - at, kind: .capability, label: mode.title(lang)))
            }
        }
        var input = CompanionInput(insert: running && insert, text: body + text,
                                   annotations: annotations.isEmpty ? nil : annotations, refs: refs.isEmpty ? nil : refs)
        if attachments.contains(.capability(.goal)) { input.goal = true }
        let request = UUID().uuidString
        if let session {
            return .companionSessionSubmit(.init(request: request, nodeId: nodeId, session: session, input: input))
        }
        input.model = tier.map { .init(choice: $0) }
        return .companionSessionCreate(.init(request: request, nodeId: nodeId, workspace: workspace, input: input))
    }
}
