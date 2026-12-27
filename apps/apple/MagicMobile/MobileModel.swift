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
    let store = CompanionStore()
    var invite: CompanionInvite?
    var sheet: MobileSheet?
    var drawer = false
    var artifact: Artifact?
    var draft = MobileDraft()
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
    var row: NativeSession? {
        searchResults.first { $0.key == session } ?? store.sessions.first { $0.key == session }
    }
    var title: String? { report?.title ?? row?.title ?? work?.title ?? row?.recentInput }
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
        drawer = false
        sheet = page
    }

    func open(_ key: DesktopTarget, report: CompanionReport? = nil) {
        drawer = false
        sheet = nil
        artifact = nil
        if key != session { draft = MobileDraft(); inspected = nil }
        session = key
        workspace = nil
        openedReport = report
        linkedReport = nil
    }

    func submitted(_ key: DesktopTarget, draft: MobileDraft, accepted: Bool) {
        guard self.draft === draft else { return }
        if session == nil {
            session = key
            workspace = nil
            draft.tier = nil
        }
        guard accepted else { return }
        if openedReport != nil {
            openedReport = nil
            streamJump += 1
        }
        draft.text = ""
        draft.attachments = []
        draft.insert = false
    }

    func newSession(in space: CompanionWorkspace?, keepInput: Bool = false) {
        if keepInput, space?.nodeId == node, space?.path == roots.first {
            sheet = nil
            return
        }
        let next = MobileDraft()
        if keepInput { next.text = draft.text }
        if keepInput, session == nil {
            next.tier = draft.tier
            next.attachments = draft.attachments.filter { if case .capability = $0 { return true }; return false }
        }
        draft = next
        inspected = nil
        session = nil
        openedReport = nil
        linkedReport = nil
        artifact = nil
        sheet = nil
        drawer = false
        workspace = space
    }

    func changePairing(_ code: CompanionInvite?) {
        if invite?.nodeId != code?.nodeId {
            newSession(in: nil)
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
            linkedReport = nil
            present(.schedules)
        }
    }

    func selectInitialSession(_ first: DesktopTarget?) {
        if linkedReport == nil, workspace == nil, session == nil, draft.text.isEmpty, draft.attachments.isEmpty, draft.tier == nil {
            session = first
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
        } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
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
