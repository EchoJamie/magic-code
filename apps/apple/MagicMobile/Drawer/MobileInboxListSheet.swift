import MagicKit
import SwiftUI

struct MobileInboxListSheet: View {
    let model: MobileModel
    @State private var archived = false
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        VStack(spacing: 0) {
            Picker(lang("收件箱", "Inbox"), selection: $archived) {
                Text(lang("未读", "Unread")).tag(false)
                Text(lang("已归档", "Archived")).tag(true)
            }.pickerStyle(.segmented).padding(.horizontal).padding(.bottom, 8)
            MobileInboxRows(model: model, archived: archived).id(archived)
        }.background(style.bg).navigationTitle(lang("收件箱", "Inbox"))
    }
}

private struct MobileInboxRows: View {
    let model: MobileModel
    let archived: Bool
    @State private var history = ScheduleHistory()
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        let status: ScheduleInboxStatus = archived ? .archived : .unread
        List {
            if !archived {
                ForEach(model.pending, id: \.self) { work in
                    pendingRow(work)
                        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                }
            }
            ForEach(history.rows, id: \.key) { item in
                Button { model.show(item) } label: { reportRow(item) }
                    .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button(archived ? lang("恢复", "Restore") : lang("归档", "Archive"),
                               systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
                            model.archive(item, restore: archived)
                        }.tint(style.brand)
                    }
            }
            if let next = history.next {
                Color.clear.frame(height: 1).task(id: next) { await history.read(model.store, status: status, after: next) }
            }
        }
        .overlay {
            if history.rows.isEmpty && (archived || model.pending.isEmpty) {
                ContentUnavailableView(lang("暂无战报", "No reports"), systemImage: "tray")
            }
        }
        .listStyle(.plain).scrollContentBackground(.hidden)
        .buttonStyle(.plain)
        .task(id: ScheduleHistory.Query(store: model.store)) { await history.read(model.store, status: status) }
        .refreshable { await history.read(model.store, status: status) }
    }

    private func pendingRow(_ work: NativeWork) -> some View {
        let node = work.origin?.nodeId
        return HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.diamond").font(.caption).foregroundStyle(style.warn).frame(width: 12)
            VStack(alignment: .leading, spacing: 5) {
                Button { model.open(.init(work.session, nodeId: node)) } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(model.store.workspaceLabel(work.workspace.first, nodeId: node, name: work.origin?.nodeName))
                                .foregroundStyle(style.muted)
                            Spacer()
                            Text(lang("待你确认", "Needs You")).foregroundStyle(style.warn)
                        }.font(.caption)
                        if case .choiceInput(let question) = work.pendingQuestion {
                            Text(([question.title] + question.summary.prefix(1)).joined(separator: " · "))
                        } else { Text(work.title) }
                    }.font(.system(size: 15, weight: .semibold)).contentShape(Rectangle())
                }
                if case .choiceInput(let question) = work.pendingQuestion {
                    Button(lang("批准并继续", "Approve & Continue")) {
                        Task {
                            do {
                                try await model.store.answer(.choiceInput(.approve(.init(requestId: question.requestId))), nodeId: node)
                            } catch { model.store.error = error.localizedDescription }
                        }
                    }
                    .font(.system(size: 12, weight: .semibold)).foregroundStyle(style.onAccent)
                    .padding(.horizontal, 12).frame(height: 28).background(style.brand, in: .rect(cornerRadius: 8))
                } else if let detail = work.currentNotice?.detail {
                    Text(detail).font(.caption).foregroundStyle(style.secondary)
                }
            }
        }
    }

    private func reportRow(_ item: CompanionReport) -> some View {
        let failed = item.outcome != .succeeded
        return HStack(alignment: .top, spacing: 8) {
            Circle().fill(failed ? style.danger : archived ? .clear : style.brand)
                .frame(width: 8, height: 8).frame(width: 12, height: 16)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(model.store.workspaceLabel(item.workspace, nodeId: item.nodeId, name: item.nodeName))
                    Spacer()
                    Text(Date(timeIntervalSince1970: (item.endedAt ?? item.startedAt) / 1000),
                         format: .relative(presentation: .numeric, unitsStyle: .narrow)).fixedSize()
                }.font(.caption).foregroundStyle(style.muted)
                Text(item.title).font(.system(size: 15, weight: .semibold)).foregroundStyle(style.primary)
                if let summary = item.error ?? item.summary {
                    Text(summary).font(.caption).foregroundStyle(style.secondary).lineLimit(2)
                }
            }.lineLimit(1)
        }.frame(minHeight: 58).contentShape(Rectangle())
    }
}
