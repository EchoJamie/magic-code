import MagicKit
import SwiftUI

struct MobileNavigationDrawer: View {
    let model: MobileModel
    @State private var query = ""

    var body: some View {
        DrawerContent(query: $query, rows: query.isEmpty ? model.store.sessions : model.searchResults,
                      selected: model.session, count: model.unreadCount, urgent: !model.pending.isEmpty,
                      faulted: model.hasFault, select: { model.open($0) }, show: model.present)
            .onDisappear { model.searchResults = [] }
            .onChange(of: query) { model.searchResults = [] }
            .projectionTask(model.store, query: query) {
                guard !query.isEmpty else { await model.store.refreshSessions(); return }
                do {
                    let response = try await model.store.call(.nativeSessions(.init(request: UUID().uuidString, search: query)))
                    if case .nativeSessionsResult(let page) = response, !Task.isCancelled {
                        model.searchResults = page.sessions ?? []
                        if let error = page.error { model.store.error = error }
                    }
                } catch { if !Task.isCancelled { model.store.error = error.localizedDescription } }
            }
    }
}

struct DrawerContent: View {
    @Binding var query: String
    let rows: [NativeSession]
    let selected: DesktopTarget?
    let count: Int
    let urgent: Bool
    let faulted: Bool
    let select: (DesktopTarget) -> Void
    let show: (MobileSheet) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    enum Bucket: CaseIterable {
        case running, today, earlier

        static func group(_ session: NativeSession) -> Bucket {
            if [.running, .waiting, .stopping].contains(session.state) { return .running }
            return Calendar.current.isDateInToday(Date(timeIntervalSince1970: session.at / 1000)) ? .today : .earlier
        }
    }

    private func section(_ bucket: Bucket) -> String {
        switch bucket {
        case .running: lang("正在运行", "Active Now")
        case .today: lang("今天", "Today")
        case .earlier: lang("更早", "Earlier")
        }
    }

    var body: some View {
        let groups = Dictionary(grouping: rows, by: Bucket.group)
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(style.muted)
                TextField(lang("搜索对话…", "Search conversations…"), text: $query)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
            }.font(.system(size: 13)).padding(.horizontal, 10).frame(height: 32)
                .background(style.elevated, in: .rect(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(style.hairline, lineWidth: 0.5))
                .padding(12)
            divider
            VStack(spacing: 0) {
                item(.inbox, lang("收件箱", "Inbox"), "tray") {
                    if count > 0 {
                        Text("\(count)").font(.system(size: 12, weight: .semibold)).foregroundStyle(urgent ? style.warn : style.secondary)
                            .padding(.horizontal, 6).frame(height: 18).background(urgent ? style.warn.opacity(0.12) : style.badge, in: Capsule())
                    }
                }
                item(.schedules, lang("定时计划", "Schedules"), "calendar") {
                    if faulted { Circle().fill(style.danger).frame(width: 6, height: 6) }
                }
            }.padding(.vertical, 5)
            divider
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(Bucket.allCases, id: \.self) { bucket in
                        if let entries = groups[bucket] {
                            Text(section(bucket)).foregroundStyle(style.muted)
                                .font(.system(size: 13, weight: .medium)).padding(.leading, 10).padding(.top, 9)
                            ForEach(entries, id: \.key) { row in
                                conversation(row, active: bucket == .running)
                            }
                        }
                    }
                }.padding(.horizontal, 8)
            }.scrollDismissesKeyboard(.interactively)
            divider
            item(.settings, lang("设置", "Settings"), "gearshape") {
                Image(systemName: "chevron.right").foregroundStyle(style.muted)
            }
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(style.hairline, lineWidth: 0.5))
            .padding(12)
        }
        .font(.system(size: 13.5, weight: .medium)).buttonStyle(.plain)
        .frame(maxHeight: .infinity).background(style.sidebar)
        .overlay(alignment: .trailing) { style.hairline.frame(width: 0.5).ignoresSafeArea() }
    }

    private var divider: some View { style.hairline.frame(height: 0.5) }

    private func item<Badge: View>(_ sheet: MobileSheet, _ text: String, _ icon: String,
                                    @ViewBuilder badge: () -> Badge) -> some View {
        Button { show(sheet) } label: {
            HStack(spacing: 9) {
                Image(systemName: icon).frame(width: 16)
                Text(text)
                Spacer()
                badge()
            }.padding(.horizontal, 16).frame(height: 38).contentShape(Rectangle())
        }
    }

    private func conversation(_ row: NativeSession, active: Bool) -> some View {
        Button { select(row.key) } label: {
            HStack(spacing: 6) {
                Circle().fill(row.state == .waiting ? style.warn : active ? style.brand : .clear).frame(width: 6, height: 6)
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(row.title ?? row.recentInput ?? lang("未命名会话", "Untitled Session"))
                        Spacer()
                        Text(Date(timeIntervalSince1970: row.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                            .font(.system(size: 11)).foregroundStyle(style.muted).fixedSize()
                    }
                    HStack(spacing: 5) {
                        let folder = row.workspace?.first.map { URL(fileURLWithPath: $0).lastPathComponent }
                        Text([folder, row.origin?.isRemote == true ? row.origin?.nodeName : nil].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(style.muted)
                        if let git = row.git, let name = git.branch ?? git.shortSha {
                            Text((git.isWorktree ? "⑂ " : "⎇ ") + name).foregroundStyle(style.purple)
                        }
                    }.font(.system(size: 12))
                }
            }.lineLimit(1).padding(.horizontal, 8).frame(height: 54)
                .background(row.key == selected ? style.selected : .clear, in: .rect(cornerRadius: 10))
                .contentShape(Rectangle())
        }
    }
}
