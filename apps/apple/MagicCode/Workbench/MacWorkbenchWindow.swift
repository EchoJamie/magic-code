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
    var session: DesktopTarget?
    var source: AttentionItemSource?
    var schedule: DesktopTarget?
    var inspector = false
    var composing = false
    var drafts: [DesktopTarget: String] = [:]
    var terminal: (session: DesktopTarget, roots: [String])?
    @ObservationIgnored var launch: ((DesktopTarget, [String]) -> Void)?

    func showInbox() { page = .inbox }
    func showSessions() { page = .sessions }
    func showSchedules() { page = .schedules }
    func showEngines() { page = .engines }
    func toggleInspector() { inspector.toggle() }
    func createSession() { showSessions(); composing = true }

    func clearSession() {
        session = nil
        source = nil
        if page == .sessions { terminal = nil }
    }

    func showSession(_ target: DesktopTarget, source: AttentionItemSource? = nil) {
        if terminal?.session != target { terminal = nil }
        session = target
        self.source = source
        showSessions()
    }

    func showReport(_ runId: String, nodeId: String? = nil) {
        report = DesktopTarget(runId, nodeId: nodeId)
        archived = false
        showInbox()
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
    var unreadCount: Int {
        guard let summary = projection?.scheduleSummary else { return reports.count { $0.inboxStatus == .unread } }
        let cached = isRemote ? reports.count { $0.nodeId == nil && $0.inboxStatus == .unread } : 0
        return Int(summary.unreadCount) + cached
    }

    func target(_ id: String, nodeId: String?) -> DesktopTarget {
        DesktopTarget(id, nodeId: isRemote ? nodeId ?? identity?.nodeId : nodeId == identity?.nodeId ? nil : nodeId)
    }

    func inspect(_ target: DesktopTarget) async throws -> NativeWork? {
        let reply = try await call(.nativeInspect(.init(request: UUID().uuidString, session: target.id, nodeId: target.nodeId)))
        if case .nativeInspected(let result) = reply { return result.work }
        return nil
    }

    func work(_ key: DesktopTarget) -> NativeWork? {
        projection?.works.first { target($0.session, nodeId: $0.origin?.nodeId) == key }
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
                if state.page != .engines {
                    VStack(spacing: 0) {
                        if let message = model.terminalLaunchNotice ?? store.error {
                            HStack {
                                Text(message).foregroundStyle(style.danger).textSelection(.enabled)
                                Spacer()
                                Button(lang("关闭", "Close")) {
                                    if model.terminalLaunchNotice != nil { model.terminalLaunchNotice = nil }
                                    else { store.error = nil }
                                }
                            }.padding(10).background(style.elevated)
                        }
                        if state.page == .schedules { EngineStartBar(model: model) }
                    }
                }
            }
        }
        .font(.system(size: 12)).background(style.bg)
        .ignoresSafeArea(.container, edges: .top)
        .onAppear {
            state.launch = { [weak model] key, roots in
                model?.openTerminal(key.id, nodeId: key.nodeId, workspace: roots)
            }
        }
        .projectionTask(store, live: false) {
            if state.page != .sessions { await store.refreshSessions() }
        }
        .sheet(isPresented: $state.composing) { NewSessionSheet(store: store, state: state) }
    }

    private var sidebar: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Spacer()
                MagicBrandMark().fill(style.brand).frame(width: 13, height: 12)
                Text("Magic").foregroundStyle(style.muted)
            }.padding(.horizontal, 14).frame(height: 40).desktopRule(style.hairline)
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
                    let active = store.sessions.count { $0.state == .running }
                    if active > 0 { Text("\(active)").foregroundStyle(style.muted) }
                }
                nav(.schedules, "clock", lang("定时计划", "Schedules")) {
                    if store.schedules.contains(where: { $0.status == .faulted }) {
                        Circle().fill(style.danger).frame(width: 6, height: 6)
                    }
                }
                nav(.engines, "server.rack", lang("引擎与节点", "Engines")) {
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
        }.padding(.horizontal, 16).frame(height: 40).background(style.sidebar).desktopRule(style.hairline)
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
                Text(lang("用 \(model.terminalName) 打开", "Open in \(model.terminalName)"))
                WorkbenchKey(label: "⌘O")
            }
        }.buttonStyle(DesktopButtonStyle()).disabled(model.workbench.terminal == nil)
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
