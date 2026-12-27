import MagicKit
import SwiftUI

struct MobileInboxListSheet: View {
    let model: MobileModel
    @State private var archived = false
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        let rows = model.store.reports.filter { $0.inboxStatus == (archived ? .archived : .unread) }
        VStack(spacing: 0) {
            Picker(lang("收件箱", "Inbox"), selection: $archived) {
                Text(lang("未读", "Unread")).tag(false)
                Text(lang("已归档", "Archived")).tag(true)
            }.pickerStyle(.segmented).padding(.horizontal).padding(.bottom, 8)
            List {
                if !archived {
                    ForEach(model.pending, id: \.self) { work in
                        Button {
                            model.open(.init(work.session, nodeId: work.origin?.nodeId))
                        } label: {
                            row(title: work.title, subtitle: work.currentNotice?.detail ?? lang("待你确认", "Needs You"),
                                symbol: "exclamationmark.diamond", color: style.warn)
                        }
                    }
                }
                ForEach(rows, id: \.key) { item in
                    Button { model.show(item) } label: {
                        let failed = item.outcome != .succeeded
                        row(title: item.title, subtitle: model.store.workspaceLabel(item.workspace, nodeId: item.nodeId, name: item.nodeName),
                            symbol: failed ? "exclamationmark.triangle" : "checkmark.circle",
                            color: failed ? style.danger : style.ok)
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button(archived ? lang("恢复", "Restore") : lang("归档", "Archive"),
                               systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
                            model.archive(item, restore: archived)
                        }.tint(style.brand)
                    }
                }
            }
            .overlay {
                if rows.isEmpty && (archived || model.pending.isEmpty) {
                    ContentUnavailableView(lang("暂无战报", "No reports"), systemImage: "tray")
                }
            }
            .listStyle(.plain).scrollContentBackground(.hidden)
            .buttonStyle(.plain)
            .refreshable { await model.store.refresh() }
        }.background(style.bg).navigationTitle(lang("收件箱", "Inbox"))
    }

    private func row(title: String, subtitle: String, symbol: String, color: Color) -> some View {
        HStack(spacing: 0) {
            Image(systemName: symbol).foregroundStyle(color).frame(width: 36)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.system(size: 15, weight: .medium)).foregroundStyle(style.primary)
                Text(subtitle).font(.system(size: 13)).foregroundStyle(style.muted)
            }
            Spacer()
        }.lineLimit(1).frame(minHeight: 48).contentShape(Rectangle())
    }
}
