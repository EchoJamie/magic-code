#if os(iOS)
import SwiftUI

struct InboxReportOriginCard: View {
    let store: CompanionStore
    let report: CompanionReport
    let showSummary: Bool
    let onArchive: (CompanionReport) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    init(store: CompanionStore, report: CompanionReport, showSummary: Bool = false,
         onArchive: @escaping (CompanionReport) -> Void) {
        self.store = store
        self.report = report
        self.showSummary = showSummary
        self.onArchive = onArchive
    }

    var body: some View {
        let faulted = report.faulted == true
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "clock").foregroundStyle(style.brand)
                Text(report.title).font(.system(size: 14, weight: .semibold))
                Spacer()
                Text(report.outcome.title(lang)).foregroundStyle(report.outcome.color(style)).fixedSize()
            }.padding(.horizontal, 14).padding(.vertical, 10)
            style.hairline.frame(height: 0.5)
            VStack(alignment: .leading, spacing: 6) {
                Text([date, duration, workspace, report.modelLabel].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(style.muted)
                if let error = report.error {
                    Text(error).font(.system(size: 14)).lineSpacing(3)
                        .foregroundStyle(report.outcome.color(style)).textSelection(.enabled)
                } else if showSummary, let summary = report.summary {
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
                        if report.inboxStatus == .unread {
                            Button { onArchive(report) } label: {
                                Label(lang("归档", "Archive"), systemImage: "archivebox")
                                    .padding(.horizontal, 10).frame(height: 32).background(style.bg, in: .rect(cornerRadius: 8))
                            }
                        }
                    }.padding(.top, 6)
                }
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
            } catch { store.error = error.localizedDescription }
        }
    }
}
#endif
