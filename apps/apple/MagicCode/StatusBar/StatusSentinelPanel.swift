import MagicKit
import SwiftUI

struct StatusSentinelPanel: View {
    let model: AppModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var hovering: CompanionReport?
    @State private var undo: CompanionReport?
    @State private var height = CGFloat(360)
    @State private var notice = TransientNotice()
    @State private var appeared = false
    @State private var hostVisible = false
    private var panelVisible: Bool { appeared && hostVisible }

    var body: some View {
        VStack(spacing: 0) {
            header.background(style.sidebar)
            line
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if case .fault(let error) = model.phase { Text(error).foregroundStyle(style.danger).padding(10) }
                    if let req = model.nearbyPairing.pendingRequest {
                        NearbyPairingApprovalCard(
                            request: req,
                            busy: model.nearbyPairingBusy,
                            error: model.nearbyPairingError,
                            approve: model.approveNearbyPairing,
                            reject: model.rejectNearbyPairing
                        )
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        line
                    }
                    requests
                    inbox
                    active
                }.padding(.bottom, 6)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = min(440, max(360, $0 + 82)) }
            }
            if let message = notice.text {
                Text(message).foregroundStyle(notice.isError ? style.danger : style.primary)
                    .padding(10).frame(maxWidth: .infinity).background(style.elevated)
            }
            if let undo {
                HStack {
                    Text(lang("已归档“\(undo.title)”", "Archived “\(undo.title)”")).lineLimit(1)
                    Spacer()
                    Button(lang("撤销", "Undo")) {
                        self.undo = nil
                        update(.scheduleInboxSetStatus(.init(runId: undo.id, status: .unread)), node: undo.nodeId)
                    }.foregroundStyle(style.brand)
                }.padding(10).background(style.elevated)
                .task(id: undo) {
                    try? await Task.sleep(for: .seconds(4))
                    if self.undo == undo { self.undo = nil }
                }
            }
            line
            HStack {
                Button(action: model.openWorkbench) {
                    HStack(spacing: 6) {
                        Text(lang("打开工作台", "Open Workbench"))
                        WorkbenchKey(label: "⌘0")
                    }
                }.keyboardShortcut("0").help(lang("打开工作台 · ⌘ + 数字 0", "Open Workbench · ⌘ + zero"))
                Spacer()
                Button(lang("设置", "Settings") + "  ⌘,") { model.openSettings() }.keyboardShortcut(",")
                Menu {
                    Button(lang("退出 Magic Code", "Quit Magic Code")) { NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0) }.keyboardShortcut("q")
                } label: { Image(systemName: "ellipsis") }.menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
            }.padding(.horizontal, 12).frame(height: 36).background(style.sidebar)
        }
        .font(.system(size: 12, weight: .medium)).buttonStyle(.plain)
        .frame(width: 336, height: height).background(style.bg)
        .background(WindowVisibilityObserver { hostVisible = $0 }.frame(width: 0, height: 0))
        .environment(\.magicWindowVisible, panelVisible)
        .onAppear { appeared = true }
        .onDisappear { appeared = false }
    }

    private var line: some View { style.hairline.frame(height: 0.5) }

    private var header: some View {
        HStack(spacing: 7) {
            MagicBrandMark().frame(width: 15, height: 13.75)
            Text("Magic Engine").fontWeight(.semibold)
            switch model.phase {
            case .ready:
                Circle().fill(style.ok).frame(width: 6, height: 6)
                Text(lang("运行中", "Running")).foregroundStyle(style.ok)
                Spacer()
                Button(lang("停止", "Stop")) { model.stop() }.buttonStyle(.plain).padding(.horizontal, 8).frame(height: 24).overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(style.hairline, lineWidth: 0.5))
            case .starting, .stopping:
                Text(model.phase == .starting ? lang("启动中", "Starting") : lang("停止中", "Stopping")).foregroundStyle(style.muted)
                Spacer()
            case .unreachable:
                Spacer()
                Button(lang("重新连接", "Reconnect")) { Task { await model.connectLocal() } }
            case .stopped, .fault:
                Text(lang("已停止", "Stopped")).foregroundStyle(style.muted)
                Spacer()
                Button(lang("启动", "Start")) { model.startEngine() }.foregroundStyle(style.brand)
            }
            Button { model.openSettings() } label: { Image(systemName: "gearshape") }
                .accessibilityLabel(lang("设置", "Settings")).foregroundStyle(style.muted)
        }.padding(.horizontal, 12).frame(height: model.engineReady ? 40 : 32)
    }

    private func heading(_ text: String, _ count: Int, tint: Color? = nil) -> some View {
        Text("\(text) · \(count)").font(.system(size: 11.5, weight: .semibold))
            .tracking(0.6).foregroundStyle(tint ?? style.muted).padding(.horizontal, 12).padding(.vertical, 5)
    }

    @ViewBuilder private var requests: some View {
        let count = model.urgent.count + model.faults.count
        if count > 0 {
            heading(lang("需要你拍板", "NEEDS YOU"), count, tint: style.warn)
            ForEach(model.urgent, id: \.routingKey) { work in
                VStack(alignment: .leading, spacing: 6) {
                    workButton(work, source: work.currentNotice?.source)
                        .help(lang("在工作台查看会话", "View conversation in Workbench"))
                    if work.pendingQuestion != nil {
                        ApprovalView(work: work, store: model.sentinel)
                    }
                }.padding(.horizontal, 12).padding(.bottom, 8)
                line
            }
            ForEach(model.faults, id: \.self) { plan in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Image(systemName: "exclamationmark").foregroundStyle(style.danger)
                        Text(plan.title).lineLimit(1)
                        Spacer()
                        Text(lang("已熔断", "Faulted")).foregroundStyle(style.danger)
                    }
                    let node = model.sentinel.workspaceLabel(nil, nodeId: plan.nodeId, name: plan.nodeName)
                    Text((node.isEmpty ? "" : node + " · ") + plan.faultReason(lang))
                        .font(.caption).foregroundStyle(style.muted)
                    HStack {
                        Button(lang("恢复计划", "Resume Schedule")) {
                            update(.scheduleResume(.init(id: plan.id)), node: plan.nodeId)
                        }.buttonStyle(.plain).padding(.horizontal, 8).frame(height: 24).overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(style.hairline, lineWidth: 0.5))
                        Button(lang("查看记录", "View Log")) {
                            model.openFromSentinel {
                                $0.schedule = DesktopTarget(plan.id, nodeId: plan.nodeId)
                                $0.showSchedules()
                            }
                        }.foregroundStyle(style.muted)
                    }
                }.padding(.horizontal, 12).padding(.vertical, 5)
                line
            }
        }
    }

    private var inbox: some View {
        Group {
            let results = model.unreadResults
            heading(lang("收件箱待阅", "INBOX UNREAD"), model.unreadCount + results.count)
            ForEach(results, id: \.routingKey) { work in
                let failed = work.currentNotice?.kind == .failed
                HStack(spacing: 7) {
                    Circle().fill(failed ? style.danger : style.brand).frame(width: 6, height: 6)
                    workButton(work, source: work.currentNotice?.source)
                    Spacer()
                    Text(failed ? lang("执行失败", "Failed") : lang("结果待查看", "Result ready"))
                        .foregroundStyle(failed ? style.danger : style.muted)
                }.frame(height: 27).padding(.horizontal, 12)
            }
            ForEach(model.unread.prefix(3), id: \.self) { report in
                HStack(spacing: 7) {
                    Circle().fill(style.brand).frame(width: 6, height: 6)
                    Button {
                        model.openFromSentinel { $0.showReport(report.id, nodeId: report.nodeId) }
                    } label: {
                        HStack(spacing: 4) {
                            Text(report.title).lineLimit(1)
                            if report.nodeId != nil {
                                Text("· " + report.nodeName).foregroundStyle(style.muted)
                            }
                            Spacer()
                        }.contentShape(Rectangle())
                    }
                    if hovering == report && model.sentinel.canAccessReport(nodeId: report.nodeId) {
                        Button {
                            update(.scheduleInboxSetStatus(.init(runId: report.id, status: .archived)), node: report.nodeId) {
                                undo = report
                            }
                        } label: {
                            Image(systemName: "checkmark").frame(width: 28, height: 24)
                        }.accessibilityLabel(lang("归档", "Archive")).help(lang("归档", "Archive"))
                    } else {
                        MagicRelativeTimeText(date: Date(timeIntervalSince1970: report.startedAt / 1000))
                            .foregroundStyle(style.muted)
                    }
                }.frame(height: 27).padding(.horizontal, 12).onHover { hovering = $0 ? report : nil }
            }
            line.padding(.top, 3)
        }
    }

    private var active: some View {
        Group {
            let active = model.active
            let terminals = model.idleTerminals
            heading(terminals.isEmpty ? lang("进行中", "ACTIVE RUNS") : lang("进行中与已连接", "ACTIVE & CONNECTED"), active.count + terminals.count)
            ForEach(active + terminals, id: \.routingKey) { work in
                HStack(spacing: 7) {
                    if work.state == .idle { Image(systemName: "terminal").foregroundStyle(style.muted) }
                    else if active.first == work { MagicProgressArc() }
                    else { Circle().stroke(style.brand, lineWidth: 1).frame(width: 12, height: 12) }
                    workButton(work).lineLimit(1)
                    Spacer()
                    if work.state == .idle {
                        Text(lang("终端已连接", "Terminal connected")).foregroundStyle(style.muted)
                    } else {
                        Button {
                            let target = model.sentinel.target(work.session, origin: work.origin)
                            model.openTerminal(target.id, nodeId: target.nodeId, workspace: work.workspace, notice: notice)
                        } label: { Image(systemName: "terminal").frame(width: 24, height: 24) }
                        .accessibilityLabel(model.terminalActionTitle).help(model.terminalActionTitle)
                        MagicElapsedTimerText(since: Date(timeIntervalSince1970: work.since / 1000))
                            .foregroundStyle(style.muted).frame(width: 48, alignment: .trailing)
                    }
                }.frame(height: 27).padding(.horizontal, 12)
            }
        }
    }

    private func workButton(_ work: NativeWork, source: AttentionItemSource? = nil) -> some View {
        Button {
            model.openFromSentinel {
                $0.showSession(model.sentinel.target(work.session, origin: work.origin), source: source)
            }
        } label: {
            HStack(spacing: 4) {
                Text(work.title).lineLimit(1)
                if work.pendingQuestion != nil {
                    if let path = work.workspace.first {
                        Text(URL(fileURLWithPath: path).lastPathComponent).foregroundStyle(style.muted).lineLimit(1)
                    }
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(style.muted)
                } else if let origin = work.origin, origin.isRemote || model.sentinel.isRemote {
                    Text("· " + origin.nodeName).foregroundStyle(style.muted).lineLimit(1)
                }
            }
        }
    }

    private func update(_ command: ScheduleCommand, node: String?, onSuccess: @escaping () -> Void = {}) {
        Task {
            do {
                _ = try await model.sentinel.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: node, command: command)))
                onSuccess()
            } catch { notice.show(error.localizedDescription, isError: true) }
        }
    }
}
