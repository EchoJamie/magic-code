import MagicKit
import SwiftUI

@MainActor @Observable
final class WorkbenchState {
    enum Page: Int, CaseIterable { case inbox = 1, sessions, schedules, engines }

    var page = Page.inbox {
        didSet { if oldValue != page { terminal = nil } }
    }
    var report: DesktopTarget?
    var archived = false
    var savingReport: DesktopTarget?
    var filter = SessionFilter() {
        didSet { if oldValue != filter { selection = [] } }
    }
    var collapsedProjects = Set<DesktopTarget>()
    var selection: Set<DesktopTarget> = [] {
        didSet {
            source = nil
            if page == .sessions && terminal?.session != session { terminal = nil }
        }
    }
    var session: DesktopTarget? { selection.count == 1 ? selection.first : nil }
    var source: AttentionItemSource?
    var memberSource: AttentionItemSource? {
        guard page == .sessions, let session, let source, source.session != session.id else { return nil }
        return source
    }
    var schedule: DesktopTarget?
    var inspector = false
    var hasSwarm = false
    var composing = false {
        didSet { if !composing { newSessionText = "" } }
    }
    var newSessionText = ""
    var hasDrafts: Bool { !newSessionText.isEmpty || drafts.values.contains { !$0.isEmpty } }
    var hasLocalDrafts: Bool { !newSessionText.isEmpty || drafts.contains { $0.key.nodeId == nil && !$0.value.isEmpty } }
    var drafts: [DesktopTarget: String] = [:]
    var sending: Set<DesktopTarget> = []
    var terminal: (session: DesktopTarget, roots: [String])?
    @ObservationIgnored var launch: ((DesktopTarget, [String]) -> Void)?

    func showInbox() { page = .inbox }
    func showSessions() { page = .sessions }
    func showSchedules() { page = .schedules }
    func showEngines() { page = .engines }
    func toggleInspector() { inspector.toggle() }
    func createSession() { showSessions(); composing = true }

    func beginSubmission(to target: DesktopTarget) -> String? {
        guard let text = drafts[target], !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              sending.insert(target).inserted else { return nil }
        return text
    }

    func acceptSubmission(to target: DesktopTarget, text: String, from member: AttentionItemSource?) {
        if drafts[target] == text { drafts.removeValue(forKey: target) }
        if let member, session == target, memberSource == member { source = nil }
    }

    func clearSession() {
        filter = SessionFilter()
        collapsedProjects.removeAll()
        selection = []
    }

    func changeLocalBase() {
        composing = false
        drafts = drafts.filter { $0.key.nodeId != nil }
        terminal = nil
        report = nil
        schedule = nil
    }

    func visibleSessions(in projects: [SessionProject]) -> [NativeSession] {
        projects.filter { !filter.search.isEmpty || !collapsedProjects.contains($0.id) }.flatMap(\.sessions)
    }

    func select(_ target: DesktopTarget, extending: Bool = false) {
        if !extending { selection = [target] }
        else if selection.count > 1 && selection.contains(target) { selection.remove(target) }
        else { selection.insert(target) }
    }

    func retainVisibleSelection(in keys: [DesktopTarget]) {
        // 通知直达的会话可能不在默认目录的最近一页。
        if filter != SessionFilter() || selection.count > 1 {
            selection.formIntersection(keys)
        }
    }

    func showSession(_ target: DesktopTarget, source: AttentionItemSource? = nil) {
        showSessions()
        filter = SessionFilter()
        select(target)
        self.source = source
    }

    func showReport(_ runId: String, nodeId: String? = nil) {
        report = DesktopTarget(runId, nodeId: nodeId)
        archived = false
        showInbox()
    }

    func restoreReportSelection(replacing previous: DesktopTarget?, fromArchive: Bool) {
        guard let savingReport, page == .inbox, archived == fromArchive, report == previous else { return }
        showReport(savingReport.id, nodeId: savingReport.nodeId)
    }

    func updateReportSelection(in current: [DesktopTarget], replacing previous: [DesktopTarget] = [], moved: DesktopTarget? = nil) {
        guard let report else {
            self.report = current.first
            return
        }
        // 分页和暂时离线也会让战报离开当前列表。只有确认移到了另一目录，才替用户换项。
        guard report == moved else { return }
        // 自己恢复的战报可能先出现在未读投影中，不能抢先选中相邻项。
        if archived, report == savingReport {
            archived = false
            return
        }
        let remaining = Set(current)
        let neighbors = previous.filter { $0 == report || remaining.contains($0) }
        self.report = Self.afterArchive(report, in: neighbors) ?? current.first
    }

    static func afterArchive(_ selected: DesktopTarget, in reports: [DesktopTarget]) -> DesktopTarget? {
        guard let index = reports.firstIndex(of: selected) else { return nil }
        if index + 1 < reports.count { return reports[index + 1] }
        return index == 0 ? nil : reports[index - 1]
    }

    func openTerminal() {
        if let terminal, page == .inbox || page == .sessions {
            launch?(terminal.session, terminal.roots)
        }
    }
}

extension CompanionStore {
    var runningSessionCount: Int {
        guard let projection else { return 0 }
        // 未转正的计划运行会计入停机影响，但不在会话目录中。
        return projection.works.count { $0.state == .running } - Int(projection.scheduleSummary?.runningCount ?? 0)
    }

    var unreadCount: Int {
        guard let summary = projection?.scheduleSummary else { return reports.count { $0.inboxStatus == .unread } }
        let cached = isRemote ? reports.count { $0.nodeId == nil && $0.inboxStatus == .unread } : 0
        return Int(summary.unreadCount) + cached
    }

    func target(_ id: String, nodeId: String?) -> DesktopTarget {
        DesktopTarget(id, nodeId: isRemote ? nodeId ?? identity?.nodeId : nodeId == identity?.nodeId ? nil : nodeId)
    }

    func target(_ id: String, origin: WorkOrigin?) -> DesktopTarget {
        // 断线时仍可浏览缓存目录，本机条目的标识不依赖在线握手。
        let node = isRemote || origin?.isRemote == true ? origin?.nodeId : nil
        return target(id, nodeId: node)
    }

    func inspect(_ target: DesktopTarget) async throws -> NativeWork? {
        let reply = try await call(.nativeInspect(.init(request: UUID().uuidString, session: target.id, nodeId: target.nodeId)))
        guard case .nativeInspected(let result) = reply else { throw URLError(.badServerResponse) }
        if let error = result.error { throw WireError.invalid(error) }
        return result.work
    }

    func work(_ key: DesktopTarget) -> NativeWork? {
        projection?.works.first { target($0.session, origin: $0.origin) == key }
    }
}

struct MacWorkbenchWindow: View {
    @Bindable var model: AppModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    private var store: CompanionStore { model.store }
    private var state: WorkbenchState { model.workbench }
    private var unread: Int { store.unreadCount + store.needsAttention.count }

    var body: some View {
        @Bindable var state = state
        HStack(spacing: 0) {
            sidebar
            VStack(spacing: 0) {
                switch state.page {
                case .inbox: WorkbenchInbox(model: model).id(model.base)
                case .sessions: WorkbenchSessions(model: model).id(store.cacheSource)
                case .schedules:
                    ScheduleCatalogView(store: store, selected: $state.schedule) { run in
                        if run.inboxStatus == .promoted || run.outcome == .running {
                            state.showSession(store.target(run.sessionId, nodeId: run.nodeId))
                        } else {
                            state.showReport(run.id, nodeId: store.target(run.id, nodeId: run.nodeId).nodeId)
                            state.archived = run.inboxStatus == .archived
                        }
                    }
                case .engines: EnginesView(model: model)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if state.page == .schedules { EngineStartBar(model: model) }
            }
            .overlay(alignment: .top) {
                if let message = store.notice.text {
                    Text(message)
                        .foregroundStyle(store.notice.isError ? style.danger : style.primary)
                        .padding(10)
                        .background(style.badge, in: RoundedRectangle(cornerRadius: 8))
                        .padding(.horizontal, 16).padding(.top, 48).allowsHitTesting(false)
                }
            }
            .animation(.easeOut(duration: 0.16), value: store.notice.text)
        }
        .font(.system(size: 12)).background(style.bg)
        .ignoresSafeArea(.container, edges: .top)
        .onAppear {
            state.launch = { [weak model] key, roots in
                guard let model else { return }
                model.openTerminal(key.id, nodeId: key.nodeId, workspace: roots, notice: model.store.notice)
            }
        }
        .sheet(isPresented: $state.composing) { NewSessionSheet(store: store, state: state) }
    }

    private var sidebar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Spacer()
                MagicBrandMark().fill(style.brand).frame(width: 13, height: 12)
                Text("Magic").foregroundStyle(style.muted)
            }.padding(.horizontal, 14).frame(height: 40).background(DesktopTitleBar()).desktopRule(style.hairline)
            VStack(spacing: 2) {
                nav(.inbox, "tray", lang("收件箱", "Inbox")) {
                    if unread > 0 {
                        let urgent = !store.needsAttention.isEmpty
                        Text("\(unread)").foregroundStyle(urgent ? style.warn : style.muted)
                            .padding(.horizontal, 6).padding(.vertical, 1)
                            .background(urgent ? style.warn.opacity(0.12) : .clear, in: RoundedRectangle(cornerRadius: 4))
                    }
                }
                nav(.sessions, "bubble.left", lang("会话", "Sessions")) {
                    let active = store.runningSessionCount
                    if active > 0 { Text("\(active)").foregroundStyle(style.muted) }
                }
                nav(.schedules, "clock", lang("定时计划", "Schedules")) {
                    if store.schedules.contains(where: { $0.status == .faulted }) {
                        Circle().fill(style.danger).frame(width: 6, height: 6)
                    }
                }
                nav(.engines, "server.rack", lang.enginesTitle) {
                    if model.engineReady { Circle().fill(style.ok).frame(width: 6, height: 6) }
                    else { Circle().stroke(style.subtle).frame(width: 6, height: 6) }
                }
            }.padding(.horizontal, 8).padding(.vertical, 10)
            Spacer()
            Button(action: model.openSettings) {
                HStack {
                    Image(systemName: "gearshape")
                    Text(lang("设置…", "Settings"))
                    Spacer()
                    Text("⌘,").foregroundStyle(style.muted)
                }
            }.buttonStyle(DesktopButtonStyle()).padding(10).desktopRule(style.hairline, edge: .top)
        }
        .frame(width: 200).background(style.sidebar).desktopRule(style.hairline, edge: .trailing)
    }

    private func nav<Badge: View>(_ page: WorkbenchState.Page, _ symbol: String, _ label: String,
                                  @ViewBuilder badge: () -> Badge) -> some View {
        let selected = state.page == page
        return Button { state.page = page } label: {
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.system(size: 13, weight: .medium))
                    .foregroundStyle(selected ? style.brand : style.secondary).frame(width: 16)
                Text(label).foregroundStyle(selected ? style.primary : style.secondary)
                Spacer()
                badge()
            }
            .padding(.horizontal, 10).frame(height: 28)
            .background(selected ? style.selected : .clear, in: RoundedRectangle(cornerRadius: 6)).contentShape(Rectangle())
        }.buttonStyle(.plain).help("\(label) · ⌘\(page.rawValue)").accessibilityAddTraits(selected ? .isSelected : [])
    }
}

extension AppModel.Phase {
    var offersStart: Bool {
        switch self {
        case .stopped, .fault: true
        case .starting, .ready, .stopping, .unreachable: false
        }
    }
}

struct EngineStartBar: View {
    let model: AppModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        if model.phase.offersStart {
            HStack {
                Circle().stroke(style.subtle).frame(width: 6, height: 6)
                if case .fault(let reason) = model.phase {
                    Text(lang("本机引擎启动失败", "Local Engine failed to start") + " · " + reason)
                        .lineLimit(1).help(reason)
                } else {
                    Text(lang("本机引擎已停止，仍可查看缓存或修改设置。", "Local Engine stopped. Cached Inbox and Settings remain available."))
                }
                Spacer()
                Button(lang("启动", "Start"), action: model.startEngine).buttonStyle(.borderedProminent)
            }.padding(.horizontal, 16).frame(height: 32).background(style.elevated).desktopRule(style.hairline)
        }
    }
}

struct WorkbenchHeader<Actions: View>: View {
    let model: AppModel
    let title: String
    let subtitle: String
    @ViewBuilder var actions: Actions
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        HStack(spacing: 8) {
            Text(title).font(.system(size: 14, weight: .semibold))
            Text(subtitle).foregroundStyle(style.muted).lineLimit(1)
            Spacer(minLength: 0)
            actions
        }.padding(.horizontal, 16).frame(height: 40).background(DesktopTitleBar()).background(style.sidebar).desktopRule(style.hairline)
        if model.workbench.page != .engines { EngineStartBar(model: model) }
    }
}

struct TerminalButton: View {
    let model: AppModel
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        Button(action: model.workbench.openTerminal) {
            HStack(spacing: 6) {
                Image(systemName: "terminal")
                Text(model.terminalActionTitle)
                WorkbenchKey(label: "⌘O")
            }
        }.buttonStyle(DesktopButtonStyle()).disabled(model.workbench.terminal == nil)
            .help(model.terminalActionTitle + lang(" · ⌘ + 字母 O", " · ⌘ + letter O"))
    }
}

struct WorkbenchKey: View {
    let label: String
    @Environment(\.magicStyle) private var style

    var body: some View {
        Text(label).font(.system(size: 11, design: .monospaced)).foregroundStyle(style.muted)
            .padding(.horizontal, 4).padding(.vertical, 1)
            .background(style.badge, in: RoundedRectangle(cornerRadius: 4))
    }
}
