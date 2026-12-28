import MagicKit
import SwiftUI

enum MobileLink: Equatable {
    case session(DesktopTarget), report(DesktopTarget), schedule(DesktopTarget)

    init?(_ url: URL) {
        guard url.scheme == "magiccode", let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              !url.lastPathComponent.isEmpty else { return nil }
        let target = DesktopTarget(url.lastPathComponent, nodeId: parts.queryItems?.first { $0.name == "node" }?.value)
        switch url.host {
        case "session": self = .session(target)
        case "report": self = .report(target)
        case "schedule": self = .schedule(target)
        default: return nil
        }
    }
}

extension NativeSession {
    var key: DesktopTarget { DesktopTarget(id, nodeId: origin?.nodeId) }
}

extension CompanionReport {
    var key: DesktopTarget { DesktopTarget(id, nodeId: nodeId) }
}

extension CompanionSchedule {
    var key: DesktopTarget { DesktopTarget(id, nodeId: nodeId) }
}

private extension CompanionWorkspace {
    var draftKey: DesktopTarget { DesktopTarget(path, nodeId: nodeId) }
}

enum MobileSheet: String, Identifiable {
    case settings, inbox, schedules, workspace
    var id: String { rawValue }
}

enum Artifact: Identifiable {
    case patch(FilePatch), log(RichStep)
    var id: String {
        switch self {
        case .patch(let patch): "diff:\(patch.path ?? "")"
        case .log(let step): "log:\(step.id)"
        }
    }
}

@Observable @MainActor final class MobileModel {
    enum Pairing: Equatable {
        case confirm(CompanionInvite)
        case connecting(CompanionInvite)
        case failed(CompanionInvite)
        case rejected
    }

    let store = CompanionStore()
    var invite: CompanionInvite?
    var pairing: Pairing?
    var sheet: MobileSheet?
    var drawer = false
    var collapsedProjects = Set<DesktopTarget>()
    var artifact: Artifact?
    var draft = MobileDraft()
    private var drafts: [DesktopTarget: MobileDraft] = [:]
    // nil 对应选择工作区前输入的草稿。
    private var unsent: [DesktopTarget?: MobileDraft] = [:]
    var hasDraft: Bool { !draft.isEmpty || drafts.values.contains { !$0.isEmpty } || !unsent.isEmpty || store.hasFeedbackDraft }
    var hasUnassignedDraft: Bool { unsent[nil] != nil }

    func workspaceDraft(in space: CompanionWorkspace) -> MobileDraft? {
        if workspace?.draftKey == space.draftKey { return draft.isEmpty ? nil : draft }
        return unsent[space.draftKey]
    }

    var session: DesktopTarget?
    private var openedReport: CompanionReport?
    var report: CompanionReport? {
        // 转正后才会进入会话目录。单计划记录可能不在收件箱最近一页。
        row == nil ? openedReport : nil
    }
    var workspace: CompanionWorkspace?
    private(set) var streamJump = 0
    var schedule: DesktopTarget?
    var undo: CompanionReport?
    var linkedReport: DesktopTarget?
    private var inspected: NativeWork?
    private var expiry: Task<Void, Never>?

    var searchResults = [NativeSession]()
    private var selectedResult: NativeSession?
    var row: NativeSession? {
        searchResults.first { $0.key == session } ?? selectedResult ?? store.sessions.first { $0.key == session }
    }
    func title(_ lang: MagicLanguage) -> String? { report?.title ?? row?.displayTitle(lang) ?? work?.title }
    var work: NativeWork? {
        guard let session else { return nil }
        return work(for: session) ?? inspected
    }
    func work(for key: DesktopTarget) -> NativeWork? {
        store.projection?.works.first {
            $0.session == key.id && ($0.origin?.nodeId ?? store.identity?.nodeId) == (key.nodeId ?? store.identity?.nodeId)
        }
    }

    var node: String? { session?.nodeId ?? workspace?.nodeId }
    var roots: [String] {
        if let report { return [report.workspace] }
        return work?.workspace ?? row?.workspace ?? workspace.map { [$0.path] } ?? []
    }
    var location: String {
        let origin = work?.origin ?? row?.origin
        let name = report?.nodeName ?? (origin?.isRemote == true ? origin?.nodeName : nil) ?? workspace?.nodeName
        return store.workspaceLabel(roots.first, nodeId: node, name: name)
    }
    var pending: [NativeWork] { store.needsAttention }
    var hasFault: Bool { (store.projection?.scheduleSummary?.faultedCount ?? 0) > 0 }
    var unreadCount: Int { Int(store.projection?.scheduleSummary?.unreadCount ?? 0) + pending.count }

    func present(_ page: MobileSheet) {
        linkedReport = nil
        drawer = false
        sheet = page
    }

    private func saveDraft() {
        guard !draft.isEmpty || draft.switchingTier != nil else { return }
        if let session { drafts[session] = draft }
        else { unsent[workspace?.draftKey] = draft }
    }

    func open(_ key: DesktopTarget, report: CompanionReport? = nil) {
        drawer = false
        sheet = nil
        artifact = nil
        if key != session {
            saveDraft()
            draft = drafts.removeValue(forKey: key) ?? MobileDraft()
            inspected = nil
            selectedResult = nil
        }
        if let result = searchResults.first(where: { $0.key == key }) { selectedResult = result }
        session = key
        if let row { collapsedProjects.remove(row.projectKey) }
        workspace = nil
        openedReport = report
        linkedReport = nil
    }

    func submitted(_ key: DesktopTarget, draft: MobileDraft, accepted: Bool) {
        if self.draft !== draft {
            if let entry = unsent.first(where: { $0.value === draft }) {
                if !accepted {
                    // 新会话可能先于首条消息回执出现在侧栏。已有后续草稿时，首条原文仍留在工作区。
                    if session == key || drafts[key] != nil { return }
                    draft.tier = nil
                    drafts[key] = draft
                }
                unsent[entry.key] = nil
            } else if accepted, drafts[key] === draft { drafts[key] = nil }
            return
        }
        if session == nil {
            session = key
            if let workspace { collapsedProjects.remove(workspace.draftKey) }
            workspace = nil
            draft.tier = nil
        }
        guard accepted else { return }
        openedReport = nil
        streamJump += 1
        draft.text = ""
        draft.attachments = []
        draft.insert = false
    }

    func isCurrent(_ space: CompanionWorkspace?) -> Bool {
        space?.nodeId == node && space?.path == roots.first
    }

    func startNewChat() {
        guard session != nil, let path = roots.first, !path.isEmpty else { present(.workspace); return }
        if let current = store.workspaces.first(where: { isCurrent($0) }) {
            newSession(in: current)
        } else if let name = report?.nodeName ?? work?.origin?.nodeName ?? row?.origin?.nodeName {
            // 最近工作区列表有数量上限，也可能尚未包含刚从终端打开的项目。
            newSession(in: .init(path: path, label: URL(fileURLWithPath: path).lastPathComponent,
                                 source: .recent, nodeId: node, nodeName: name))
        } else { present(.workspace) }
    }

    func newSession(in space: CompanionWorkspace?, keepInput: Bool = false) {
        let saved = unsent.removeValue(forKey: space?.draftKey)
        if keepInput, saved == nil, isCurrent(space) {
            sheet = nil
            return
        }
        // 首次指定工作区时直接带入输入。若目标已有草稿，原输入仍可单独恢复。
        if session != nil || saved != nil || (keepInput && workspace != nil) { saveDraft() }
        if let saved {
            draft = saved
        } else {
            let next = MobileDraft()
            if keepInput && !draft.sending {
                next.text = draft.text
                if session == nil {
                    next.tier = draft.tier
                    next.attachments = draft.attachments.filter { if case .capability = $0 { return true }; return false }
                }
            }
            draft = next
        }
        selectedResult = nil
        inspected = nil
        session = nil
        openedReport = nil
        linkedReport = nil
        artifact = nil
        sheet = nil
        drawer = false
        workspace = space
    }

    func beginPairing(_ code: CompanionInvite) {
        pairing = invite?.nodeId != code.nodeId && hasDraft ? .confirm(code) : .connecting(code)
    }

    func changePairing(_ code: CompanionInvite?) {
        pairing = nil
        if invite?.nodeId != code?.nodeId {
            unsent.removeAll()
            newSession(in: nil)
            drafts.removeAll()
            searchResults = []
            collapsedProjects.removeAll()
            schedule = nil
            expiry?.cancel()
            undo = nil
            if code == nil { store.forgetPairing() }
        }
        invite = code
    }

    func show(_ item: CompanionReport) {
        let key = DesktopTarget(item.sessionId, nodeId: item.nodeId)
        open(key, report: item.inboxStatus == .promoted || item.outcome == .running ? nil : item)
        streamJump += 1
    }

    func route(_ link: MobileLink) {
        switch link {
        case .session(let key):
            open(key)
            streamJump += 1
        case .report(let key):
            if let report, report.key == key { show(report) }
            else { linkedReport = key }
        case .schedule(let key):
            schedule = key
            present(.schedules)
        }
    }

    func updateDirectory(_ rows: [NativeSession], composing: Bool = false) {
        if let selectedResult, rows.contains(where: { $0.key == selectedResult.key }) {
            self.selectedResult = nil
        }
        if linkedReport == nil, workspace == nil, session == nil, sheet != .workspace,
           draft.isEmpty, draft.dictation == nil, !composing {
            session = rows.first?.key
        }
    }

    func resolveReport(_ key: DesktopTarget, language: MagicLanguage) async {
        do {
            let result = try await store.rpc(.companionReport(.init(request: UUID().uuidString,
                nodeId: key.nodeId, runId: key.id)))
            try Task.checkCancellation()
            if linkedReport != key {
                guard report?.key == key else { return }
                openedReport = result.report?.inboxStatus == .promoted ? nil : result.report
                return
            }
            linkedReport = nil
            if let item = result.report {
                show(item)
            } else { store.error = language("找不到这份战报", "Report not found") }
        } catch {
            if Task.isCancelled { return }
            if linkedReport == key { linkedReport = nil }
            store.error = error.localizedDescription
        }
    }

    func inspect() async {
        guard let session, report == nil, work(for: session) == nil else { return }
        do {
            let result = try await store.call(.nativeInspect(.init(request: UUID().uuidString, session: session.id, nodeId: session.nodeId)))
            if case .nativeInspected(let response) = result, self.session == session {
                inspected = response.work
                if let error = response.error { store.error = error }
            }
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
    }

    func archive(_ item: CompanionReport, restore: Bool = false) {
        Task {
            do {
                _ = try await store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: item.nodeId,
                    command: .scheduleInboxSetStatus(.init(runId: item.id, status: restore ? .unread : .archived)))))
                expiry?.cancel()
                undo = restore ? nil : item
                if !restore {
                    expiry = Task {
                        try? await Task.sleep(for: .seconds(4))
                        if !Task.isCancelled { undo = nil }
                    }
                }
            } catch { store.error = error.localizedDescription }
        }
    }
}
