import MagicKit
import SwiftUI

struct StatusSentinelPanel: View {
    let model: AppModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var hovering: CompanionReport?
    @State private var height = CGFloat(360)

    var body: some View {
        VStack(spacing: 0) {
            header.background(style.sidebar)
            line
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let error = model.sentinel.error {
                        Text(error).foregroundStyle(style.danger).padding(10)
                    }
                    if case .fault(let error) = model.phase { Text(error).foregroundStyle(style.danger).padding(10) }
                    requests
                    inbox
                    active
                }.padding(.bottom, 6)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = min(440, max(360, $0 + 82)) }
            }
            line
            HStack {
                Button(lang("打开工作台", "Open Workbench") + "  ⌘0") { model.openWorkbench() }.keyboardShortcut("0")
                Spacer()
                Button(lang("设置", "Settings") + "  ⌘,") { model.openSettings() }.keyboardShortcut(",")
                Menu {
                    Button(lang("退出 Magic Code", "Quit Magic Code")) { NSApp.perform(#selector(NSApplication.terminate(_:)), with: nil, afterDelay: 0) }.keyboardShortcut("q")
                } label: { Image(systemName: "ellipsis") }.menuIndicator(.hidden).menuStyle(.borderlessButton).fixedSize()
            }.padding(.horizontal, 12).frame(height: 36).background(style.sidebar)
        }
        .font(.system(size: 12, weight: .medium)).buttonStyle(.plain)
        .frame(width: 336, height: height).background(style.bg)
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
                Button(lang("重新连接", "Reconnect")) { model.connectLocal() }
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
                if work.pendingQuestion != nil {
                    ApprovalView(work: work, store: model.sentinel).padding(.horizontal, 12).padding(.bottom, 8)
                } else {
                    workButton(work).padding(.horizontal, 12).padding(.bottom, 8)
                }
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
                            model.returnToSentinel()
                            model.workbench.schedule = DesktopTarget(plan.id, nodeId: plan.nodeId)
                            model.workbench.showSchedules()
                            model.openWorkbench()
                        }.foregroundStyle(style.muted)
                    }
                }.padding(.horizontal, 12).padding(.vertical, 5)
                line
            }
        }
    }

    private var inbox: some View {
        Group {
            heading(lang("收件箱待阅", "INBOX UNREAD"), model.unread.count)
            ForEach(model.unread.prefix(3), id: \.self) { report in
                HStack(spacing: 7) {
                    Circle().fill(style.brand).frame(width: 6, height: 6)
                    Button {
                        model.returnToSentinel()
                        model.workbench.showReport(report.id, nodeId: report.nodeId)
                        model.openWorkbench()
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
                        Button { update(.scheduleInboxSetStatus(.init(runId: report.id, status: .archived)), node: report.nodeId) } label: {
                            Image(systemName: "checkmark").frame(width: 28, height: 24)
                        }.accessibilityLabel(lang("归档", "Archive"))
                    } else {
                        Text(Date(timeIntervalSince1970: report.startedAt / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                            .foregroundStyle(style.muted)
                    }
                }.frame(height: 27).padding(.horizontal, 12).onHover { hovering = $0 ? report : nil }
            }
            line.padding(.top, 3)
        }
    }

    private var active: some View {
        Group {
            heading(lang("进行中", "ACTIVE RUNS"), model.active.count)
            ForEach(model.active, id: \.routingKey) { work in
                HStack(spacing: 7) {
                    if model.active.first == work { MagicProgressArc() }
                    else { Circle().stroke(style.brand, lineWidth: 1).frame(width: 12, height: 12) }
                    workButton(work).lineLimit(1)
                    Spacer()
                    Button {
                        let target = model.sentinel.target(work.session, nodeId: work.origin?.nodeId)
                        model.openTerminal(target.id, nodeId: target.nodeId, workspace: work.workspace)
                    } label: { Image(systemName: "terminal") }.accessibilityLabel(lang("终端", "Terminal"))
                    Text(Date(timeIntervalSince1970: work.since / 1000), style: .timer)
                        .foregroundStyle(style.muted).frame(width: 48, alignment: .trailing)
                }.frame(height: 27).padding(.horizontal, 12)
            }
        }
    }

    private func workButton(_ work: NativeWork) -> some View {
        Button { open(work) } label: {
            HStack(spacing: 4) {
                Text(work.title).lineLimit(1)
                if let origin = work.origin, origin.isRemote || model.sentinel.isRemote {
                    Text("· " + origin.nodeName).foregroundStyle(style.muted)
                }
            }
        }
    }

    private func open(_ work: NativeWork) {
        model.returnToSentinel()
        model.workbench.showSession(model.sentinel.target(work.session, nodeId: work.origin?.nodeId))
        model.openWorkbench()
    }

    private func update(_ command: ScheduleCommand, node: String?) {
        Task {
            do {
                _ = try await model.sentinel.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: node, command: command)))
            } catch { model.sentinel.error = error.localizedDescription }
        }
    }
}
