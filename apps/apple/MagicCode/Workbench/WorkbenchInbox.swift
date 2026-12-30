import MagicKit
import SwiftUI

struct WorkbenchInbox: View {
    let model: AppModel
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var reportGit: NativeGitContext?
    @State private var scope = Scope.all
    @State private var undo: CompanionReport?
    @State private var question: DesktopTarget?
    @State private var linkedReport: CompanionReport?

    private enum Scope { case all, local, remote }
    private var store: CompanionStore { model.store }
    private var state: WorkbenchState { model.workbench }
    private var status: ScheduleInboxStatus { state.archived ? .archived : .unread }
    private var reports: [CompanionReport] {
        store.reports.filter { matches($0.nodeId) && $0.inboxStatus == status }
    }
    private var urgent: [NativeWork] { store.needsAttention.filter { matches(key($0).nodeId) } }
    private var visible: [NativeWork] { state.archived ? [] : urgent }
    private var unread: Int {
        let count = scope == .all ? store.unreadCount : store.reports.count { matches($0.nodeId) && $0.inboxStatus == .unread }
        return count + urgent.count
    }
    private var archived: String {
        String(store.reports.count { matches($0.nodeId) && $0.inboxStatus == .archived }) + (store.nextReports[.archived] == nil ? "" : "+")
    }
    private var missingReport: DesktopTarget? {
        state.report.flatMap { target in store.reports.contains { key($0) == target } ? nil : target }
    }
    private var initialItem: DesktopTarget? {
        guard state.report == nil, question == nil else { return nil }
        return reports.first.map(key) ?? visible.first.map(key)
    }
    private var selected: CompanionReport? {
        guard let report = state.report else { return nil }
        if let row = reports.first(where: { key($0) == report }) { return row }
        return linkedReport.flatMap { key($0) == report && $0.inboxStatus == status ? $0 : nil }
    }
    private var activeWork: NativeWork? {
        guard state.report == nil, let question else { return nil }
        return visible.first { key($0) == question }
    }
    private var target: DesktopTarget? {
        if let selected { return DesktopTarget(selected.sessionId, nodeId: selected.nodeId) }
        return activeWork.map(key)
    }

    private func matches(_ node: String?) -> Bool {
        let remote = node != nil
        return scope == .all || (scope == .remote) == remote
    }

    private func key(_ row: CompanionReport) -> DesktopTarget { DesktopTarget(row.id, nodeId: row.nodeId) }
    private func folder(_ row: CompanionReport) -> String {
        let path = URL(fileURLWithPath: row.workspace).lastPathComponent
        return row.nodeId == nil ? path : path + " · " + row.nodeName
    }
    private func key(_ work: NativeWork) -> DesktopTarget { store.target(work.session, origin: work.origin) }

    var body: some View {
        VStack(spacing: 0) {
            let subtitle = urgent.isEmpty ? "" : lang("\(urgent.count) 项待拍板 · ", "\(urgent.count) Needs You · ")
            WorkbenchHeader(model: model, title: lang("收件箱", "Inbox"), subtitle: subtitle + lang("\(unread) 未读", "\(unread) unread")) {
                if let selected { archiveButton(selected) }
                TerminalButton(model: model)
            }
            HStack(spacing: 0) {
                catalog.frame(width: 310).desktopRule(style.hairline, edge: .trailing)
                reader.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .onChange(of: target, initial: true) { _, value in
            state.terminal = value.map { ($0, selected.map { [$0.workspace] } ?? activeWork?.workspace ?? []) }
        }
        .onChange(of: visible.map(key)) { _, items in
            if let question, !items.contains(question) { self.question = nil }
        }
        .onChange(of: initialItem, initial: true) { _, first in
            guard let first else { return }
            if reports.isEmpty { question = first }
            else { state.updateReportSelection(in: reports.map(key)) }
        }
        .onChange(of: store.reports, initial: true) { previous, current in
            guard let report = state.report,
                  current.contains(where: { key($0) == report && $0.inboxStatus != status }) else { return }
            let oldKeys = previous.filter { matches($0.nodeId) && $0.inboxStatus == status }.map(key)
            state.updateReportSelection(in: reports.map(key), replacing: oldKeys, moved: report)
        }
        .onChange(of: state.report, initial: true) { _, report in
            if let report {
                question = nil
                if !matches(report.nodeId) { scope = .all }
            }
        }
        .task(id: ScheduleHistory.Query(target: missingReport, store: store)) {
            guard let target = missingReport else { linkedReport = nil; return }
            guard store.canAccessReport(nodeId: target.nodeId) else { return }
            do {
                let result = try await store.rpc(.companionReport(.init(request: UUID().uuidString,
                    nodeId: target.nodeId, runId: target.id)))
                try Task.checkCancellation()
                linkedReport = result.report
                linkedReport?.nodeId = target.nodeId
                if let blocks = result.reportBlocks {
                    store.viewedReports[target] = blocks
                }
                if let linkedReport, linkedReport.inboxStatus != status {
                    state.updateReportSelection(in: reports.map(key), moved: target)
                }
            } catch { if !Task.isCancelled { store.error = error.localizedDescription } }
        }
        .background(InboxKeyboard(handle: handleKey))
        .overlay(alignment: .bottom) {
            if let undo {
                HStack {
                    Text(lang("已归档“\(undo.title)”", "Archived “\(undo.title)”")).lineLimit(1)
                    Button(lang("撤销  ⌘Z", "Undo  ⌘Z")) { archive(undo, restore: true) }
                        .buttonStyle(.plain).foregroundStyle(style.brand)
                }
                .padding(10).background(style.badge, in: RoundedRectangle(cornerRadius: 8)).padding(.bottom, 60)
                .task(id: undo) {
                    try? await Task.sleep(for: .seconds(4))
                    if !Task.isCancelled { self.undo = nil }
                }
            }
        }
    }

    private var catalog: some View {
        return VStack(spacing: 0) {
            HStack(spacing: 6) {
                DesktopTabs([(false, lang("未读 (\(unread))", "Unread (\(unread))")),
                             (true, lang("已归档 (\(archived))", "Archived (\(archived))"))], selection: Binding(get: { state.archived }, set: selectFolder))
                    .help(lang("F 切换未读与已归档 · J 下一项 · K 上一项", "F switches between Unread and Archived · J next · K previous"))
                Spacer(minLength: 0)
                Button {
                    state.report = nil
                    question = nil
                    scope = scope == .all ? .local : scope == .local ? .remote : .all
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "slider.horizontal.3")
                        Text(scope == .all ? lang("全部", "All") : scope == .local ? lang("本机", "Local") : lang("远端", "Remote"))
                    }.lineLimit(1).foregroundStyle(style.muted)
                }.buttonStyle(.plain).help(lang("全部 / 本机 / 远端", "All / Local / Remote"))
            }.padding(.horizontal, 12).frame(height: 40).desktopRule(style.hairline)
            if let note = store.reportNotes[status] {
                PartialResultsButton(note) { store.refreshInbox() }.padding(8)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        if !visible.isEmpty {
                            section(lang("待拍板", "NEEDS YOU"), count: visible.count, color: style.warn)
                            ForEach(visible, id: \.self) { work in
                                Button {
                                    question = key(work)
                                    state.report = nil
                                } label: {
                                    InboxRowView(title: title(work),
                                                 subtitle: store.workspaceLabel(work.workspace.first, nodeId: work.origin?.nodeId, name: work.origin?.nodeName),
                                                 at: work.since, selected: activeWork == work, status: nil, unread: true)
                                }.buttonStyle(.plain).id(key(work))
                            }
                        }
                        section(lang("战报", "REPORTS"), count: reports.count, color: style.muted)
                        ForEach(reports, id: \.self) { report in
                            Button {
                                question = nil
                                state.report = key(report)
                            } label: {
                                InboxRowView(title: report.title,
                                             subtitle: [folder(report), report.error ?? report.summary].compactMap { $0 }.joined(separator: " · "),
                                             at: report.endedAt ?? report.startedAt, selected: report == selected,
                                             status: report.outcome, unread: report.inboxStatus == .unread)
                            }.buttonStyle(.plain).id(key(report))
                        }
                        if let next = store.nextReports[status] {
                            Color.clear.frame(height: 1).task(id: next) { await store.moreReports(status) }
                        }
                    }
                }.onChange(of: selected.map(key) ?? activeWork.map(key)) { _, id in
                    if let id { proxy.scrollTo(id) }
                }
            }
        }
    }

    private func section(_ title: String, count: Int, color: Color) -> some View {
        Text("\(title) · \(count)").font(.system(size: 11, weight: .semibold)).tracking(1)
            .foregroundStyle(color).padding(.horizontal, 12).frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 28).background(style.elevated).desktopRule(style.hairline)
    }

    private func title(_ work: NativeWork) -> String {
        if case .choiceInput(let question) = work.pendingQuestion { return question.title }
        return work.title
    }

    @ViewBuilder
    private var reader: some View {
        if let selected, let target {
            VStack(spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        reportHeader(selected)
                            .task(id: store.identity?.serviceInstance) {
                                reportGit = nil
                                if store.canAccessReport(nodeId: target.nodeId) {
                                    reportGit = try? await store.inspect(target)?.git
                                }
                            }
                        if let message = selected.error {
                            Text(message).foregroundStyle(selected.outcome.color(style)).textSelection(.enabled)
                        }
                        if let fault = store.schedules.first(where: {
                            $0.status == .faulted && $0.id == selected.scheduleId
                                && store.target($0.id, nodeId: $0.nodeId).nodeId == selected.nodeId
                        }) {
                            Button(lang("计划已熔断，查看和恢复", "Review and recover schedule")) {
                                state.schedule = DesktopTarget(fault.id, nodeId: fault.nodeId)
                                state.showSchedules()
                            }.foregroundStyle(style.danger)
                        }
                        DesktopReportBodyView(store: store, report: selected).id(key(selected))
                    }.frame(maxWidth: 680, alignment: .leading).padding(.horizontal, 28).padding(.vertical, 20)
                }
                WorkbenchComposer(model: model, target: target, report: true)
                    .padding(.horizontal, 20).frame(height: 52).background(style.sidebar).desktopRule(style.hairline, edge: .top)
            }.id(target)
        } else if let work = activeWork {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(title(work)).font(.system(size: 17, weight: .semibold))
                    if work.pendingQuestion != nil { ApprovalView(work: work, store: store) }
                    else if let detail = work.currentNotice?.detail { Text(detail).textSelection(.enabled) }
                    Button(lang("打开会话", "Open Session")) {
                        state.showSession(key(work), source: work.currentNotice?.source)
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(28)
            }.id(key(work))
        } else {
            Text(state.report == nil && question == nil ? lang("暂无战报", "No reports") : lang("所选事项不可用", "Selected item unavailable"))
                .foregroundStyle(style.muted)
        }
    }

    private func reportHeader(_ report: CompanionReport) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(folder(report))
                    if let git = reportGit, let name = git.branch ?? git.shortSha {
                        Text((git.isWorktree ? "⑂ " : "⎇ ") + name).foregroundStyle(style.purple)
                    }
                    if let modelLabel = report.modelLabel {
                        Text(modelLabel)
                    }
                    Text(Date(timeIntervalSince1970: report.scheduledFor / 1000), format: .dateTime.month().day().hour().minute())
                    if let end = report.endedAt {
                        let duration = Int((end - report.startedAt) / 1000)
                        Text(lang("耗时", "Duration") + " \(duration / 60)m \(duration % 60)s")
                    }
                }.lineLimit(1).foregroundStyle(style.muted)
                Text(report.title).font(.system(size: 17, weight: .semibold)).tracking(-0.2).textSelection(.enabled)
            }
            Spacer()
            if !store.canAccessReport(nodeId: report.nodeId) {
                Text(lang("离线缓存", "Cached")).foregroundStyle(style.muted)
            }
            Text(report.outcome.title(lang))
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(report.outcome.color(style))
                .padding(.horizontal, 8).padding(.vertical, 3).background(style.badge, in: RoundedRectangle(cornerRadius: 4))
        }.padding(.bottom, 14).desktopRule(style.hairline)
    }

    private func archiveButton(_ report: CompanionReport) -> some View {
        let restore = state.archived
        let start = report.nodeId == nil && !store.canAccessReport(nodeId: nil)
        return Button { archive(report, restore: restore) } label: {
            HStack(spacing: 6) {
                if restore {
                    Image(systemName: "tray.and.arrow.up")
                    Text(start ? lang("启动并恢复未读", "Start & Mark Unread") : lang("恢复未读", "Mark Unread"))
                } else {
                    Image(systemName: "archivebox")
                    Text(start ? lang("启动并归档", "Start & Archive") : lang("归档", "Archive"))
                    WorkbenchKey(label: "E")
                }
            }
        }.buttonStyle(DesktopButtonStyle()).disabled(state.savingReport != nil || report.nodeId != nil && !store.connected)
    }

    private func archive(_ report: CompanionReport, restore: Bool = false) {
        guard state.savingReport == nil, report.nodeId == nil || store.connected else { return }
        let base = model.base
        let selection = key(report)
        let previous = (report: state.report, archived: state.archived, question: question, scope: scope)
        state.savingReport = selection
        Task {
            defer { state.savingReport = nil }
            do {
                if report.nodeId == nil && !store.canAccessReport(nodeId: nil) {
                    try await model.startForReport()
                }
                guard model.base == base else { return }
                _ = try await store.rpc(.companionSchedule(.init(
                    request: UUID().uuidString, nodeId: report.nodeId,
                    command: .scheduleInboxSetStatus(.init(runId: report.id, status: restore ? .unread : .archived)))))
                if restore {
                    undo = nil
                    if question == previous.question, scope == previous.scope {
                        state.restoreReportSelection(replacing: previous.report, fromArchive: previous.archived)
                    }
                } else {
                    if selected.map(key) == selection {
                        state.report = WorkbenchState.afterArchive(selection, in: reports.map(key))
                    }
                    undo = report
                }
            } catch { store.error = error.localizedDescription }
        }
    }

    private func selectFolder(_ archived: Bool) {
        guard state.archived != archived else { return }
        state.archived = archived
        state.report = nil
        question = nil
    }

    private func handleKey(_ key: String) -> Bool {
        switch key {
        case "⌘z":
            guard let undo else { return false }
            archive(undo, restore: true)
        case "f": selectFolder(!state.archived)
        case "e":
            guard let selected, !state.archived else { return false }
            archive(selected)
        case "j", "k":
            let keys = visible.map(self.key) + reports.map(self.key)
            guard let current = selected.map(self.key) ?? activeWork.map(self.key),
                  let index = keys.firstIndex(of: current) else { return false }
            let next = min(keys.count - 1, max(0, index + (key == "j" ? 1 : -1)))
            question = next < visible.count ? keys[next] : nil
            state.report = question == nil ? keys[next] : nil
        default: return false
        }
        return true
    }
}

/// Renders only the report's final assistant reply (`RichBlock[]`), with offline cache fallback.
private struct DesktopReportBodyView: View {
    let store: CompanionStore
    let report: CompanionReport
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var content = ReportContent()

    private var query: ReportContent.Query {
        ReportContent.Query(
            report: report,
            nodeId: report.nodeId,
            accessible: store.canAccessReport(nodeId: report.nodeId),
            serviceInstance: store.identity?.serviceInstance
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !content.blocks.isEmpty {
                RichBlockView(blocks: content.blocks)
            } else if let failure = content.failure {
                HStack {
                    Text(failure).foregroundStyle(style.danger).textSelection(.enabled)
                    Button(lang("重试", "Retry")) {
                        Task { await content.read(store: store, report: report, nodeId: report.nodeId) }
                    }
                }.padding(.vertical, 10)
            } else if !content.loaded {
                ProgressView().controlSize(.small).padding(.vertical, 10)
            } else if report.error == nil, !content.hasCachedBody, let summary = report.summary {
                Text(summary).font(.system(size: 14)).lineSpacing(4).textSelection(.enabled)
            }
        }
        .task(id: query) {
            await content.read(store: store, report: report, nodeId: report.nodeId)
        }
    }
}

/// Plain-letter shortcuts must not consume text input, IME composition, or the editor’s own undo.
private struct InboxKeyboard: NSViewRepresentable {
    let handle: (String) -> Bool

    final class Anchor: NSView {
        var monitor: Any?
        var handle: ((String) -> Bool)?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
            guard let window else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self, weak window] event in
                guard let window, window.isKeyWindow, event.window === window,
                      !(window.firstResponder is NSTextView), let key = event.charactersIgnoringModifiers else { return event }
                let flags = event.modifierFlags.intersection([.command, .control, .option, .shift])
                guard flags.isEmpty || flags == .command && key == "z" else { return event }
                return self?.handle?(flags.isEmpty ? key : "⌘z") == true ? nil : event
            }
        }
    }

    func makeNSView(context: Context) -> Anchor { Anchor() }
    func updateNSView(_ view: Anchor, context: Context) { view.handle = handle }
}
