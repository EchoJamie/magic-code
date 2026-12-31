import MagicKit
import SwiftUI

private extension NativeWork {
    var target: DesktopTarget { .init(session, nodeId: origin?.nodeId) }
}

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
            if let note = history.note {
                PartialResultsButton(note) { await history.read(model.store, status: status) }
            }
            if !archived {
                ForEach(model.pending, id: \.target) { work in
                    pendingRow(work)
                        .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                }
            }
            ForEach(history.rows, id: \.key) { item in
                Button { model.show(item) } label: { reportRow(item) }
                    .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                    .swipeActions(edge: .trailing, allowsFullSwipe: model.store.connected) {
                        Button(archived ? lang("恢复", "Restore") : lang("归档", "Archive"),
                               systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
                            model.archive(item, restore: archived)
                        }
                        .tint(style.brand)
                        .disabled(!model.store.connected)
                    }
            }
            if let next = history.next {
                Color.clear.frame(height: 1).task(id: next) { await history.read(model.store, status: status, after: next) }
            }
        }
        .overlay {
            if history.note == nil && history.rows.isEmpty && (archived || model.pending.isEmpty) {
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
        return Button {
            model.route(.session(work.target))
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.diamond").font(.caption).foregroundStyle(style.warn).frame(width: 12)
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text(model.store.workspaceLabel(work.workspace.first, nodeId: node, name: work.origin?.nodeName))
                            .foregroundStyle(style.muted).lineLimit(1)
                        Spacer()
                        Text(lang("待你确认", "Needs You")).foregroundStyle(style.warn)
                    }.font(.caption)
                    Text(work.title).font(.system(size: 15, weight: .semibold)).lineLimit(1)
                    if case .choiceInput(let question) = work.pendingQuestion {
                        Text(question.title).font(.caption).foregroundStyle(style.secondary).lineLimit(2)
                    } else if let detail = work.currentNotice?.detail {
                        Text(detail).font(.caption).foregroundStyle(style.secondary).lineLimit(2)
                    }
                }
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(style.muted)
            }.frame(minHeight: 58).contentShape(Rectangle())
        }
    }

    private func reportRow(_ item: CompanionReport) -> some View {
        let unreadColor = archived ? Color.clear : style.brand
        return HStack(alignment: .top, spacing: 8) {
            Circle().fill(item.outcome == .succeeded ? unreadColor : item.outcome.color(style))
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
