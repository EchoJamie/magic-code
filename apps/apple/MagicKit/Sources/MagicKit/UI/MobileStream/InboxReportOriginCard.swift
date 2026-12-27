#if os(iOS)
import SwiftUI

struct InboxReportOriginCard: View {
    let store: CompanionStore
    let report: CompanionReport
    let onArchive: (() -> Void)?
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var failure: String?

    private var status: (String, Color) {
        switch report.outcome {
        case .succeeded: (lang("已完成", "Succeeded"), style.ok)
        case .failed: (lang("运行失败", "Failed"), style.danger)
        case .running: (lang("进行中", "Running"), style.brand)
        case .interrupted: (lang("已中断", "Interrupted"), style.muted)
        }
    }

    private var faulted: Bool {
        store.schedules.contains {
            $0.id == report.scheduleId && $0.nodeId == report.nodeId && $0.status == .faulted
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "clock").foregroundStyle(style.brand)
                Text(report.title).font(.system(size: 14, weight: .semibold))
                Spacer()
                Text(status.0).foregroundStyle(status.1).fixedSize()
            }.padding(.horizontal, 14).padding(.vertical, 10)
            style.hairline.frame(height: 0.5)
            VStack(alignment: .leading, spacing: 6) {
                Text([date, duration, workspace].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(style.muted)
                if let summary = report.summary ?? report.error {
                    Text(summary).font(.system(size: 14)).lineSpacing(3).textSelection(.enabled)
                }
                if report.inboxStatus == .unread || faulted {
                    HStack(spacing: 12) {
                        if faulted {
                            Button(lang("恢复调度", "Resume Schedule"), action: resume).foregroundStyle(style.brand)
                        } else {
                            Text(lang("在下方回复即可继续对话", "Reply below to continue as live chat")).foregroundStyle(style.muted)
                        }
                        Spacer()
                        if report.inboxStatus == .unread, let onArchive {
                            Button(action: onArchive) {
                                Label(lang("归档", "Archive"), systemImage: "archivebox")
                                    .padding(.horizontal, 10).frame(height: 32).background(style.bg, in: .rect(cornerRadius: 8))
                            }
                        }
                    }.padding(.top, 6)
                }
                if let failure { Text(failure).foregroundStyle(style.danger) }
            }.padding(.horizontal, 14).padding(.vertical, 10)
        }.font(.system(size: 12.5)).agentCard(style)
    }

    private var date: String {
        Date(timeIntervalSince1970: report.scheduledFor / 1000).formatted(date: .abbreviated, time: .shortened)
    }
    private var duration: String? {
        report.endedAt.map { Duration.milliseconds($0 - report.startedAt).formatted(.time(pattern: .minuteSecond)) }
    }
    private var workspace: String {
        store.workspaceLabel(report.workspace, nodeId: report.nodeId, name: report.nodeName)
    }

    private func resume() {
        Task {
            do {
                _ = try await store.rpc(.companionSchedule(.init(request: UUID().uuidString, nodeId: report.nodeId,
                    command: .scheduleResume(.init(id: report.scheduleId)))))
                failure = nil
                store.refreshInbox()
            } catch { failure = error.localizedDescription }
        }
    }
}
#endif
