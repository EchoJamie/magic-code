import MagicKit
import SwiftUI

struct MobileNavigationDrawer: View {
    @Bindable var model: MobileModel
    @State private var query = ""
    @State private var search = DrawerContent.Search.ready

    var body: some View {
        DrawerContent(query: $query, collapsed: $model.collapsedProjects, search: search,
                      rows: query.isEmpty ? model.store.sessions : model.searchResults,
                      selected: model.session, count: model.unreadCount, urgent: !model.pending.isEmpty,
                      faulted: model.hasFault, select: { model.open($0) }, show: model.present)
            .onDisappear { model.searchResults = [] }
            .onChange(of: query) {
                model.searchResults = []
                search = query.isEmpty ? .ready : .loading
            }
            .projectionTask(model.store, query: query) {
                guard !query.isEmpty else { await model.store.refreshSessions(); return }
                do {
                    let response = try await model.store.call(.nativeSessions(.init(request: UUID().uuidString, search: query)))
                    if case .nativeSessionsResult(let page) = response, !Task.isCancelled {
                        model.searchResults = page.sessions ?? []
                        search = page.error == nil ? .ready : .failed
                        if let error = page.error { model.store.error = error }
                    }
                } catch {
                    if !Task.isCancelled {
                        search = .failed
                        model.store.error = error.localizedDescription
                    }
                }
            }
    }
}

struct DrawerContent: View {
    enum Search { case loading, ready, failed }

    @Binding var query: String
    @Binding var collapsed: Set<DesktopTarget>
    let search: Search
    let rows: [NativeSession]
    let selected: DesktopTarget?
    let count: Int
    let urgent: Bool
    let faulted: Bool
    let select: (DesktopTarget) -> Void
    let show: (MobileSheet) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(style.muted)
                let prompt = lang("搜索对话…", "Search conversations…")
                TextField(prompt, text: $query, prompt: Text(prompt).foregroundStyle(style.muted))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(style.muted)
                            .frame(width: 32, height: 44).contentShape(Rectangle())
                    }.accessibilityLabel(lang("清除搜索", "Clear search"))
                }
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
                SessionProjectList(projects: SessionProject.groups(rows, lang: lang), collapsed: $collapsed, searching: !query.isEmpty) { project in
                    ForEach(project.sessions, id: \.key) { row in
                        conversation(row, in: project)
                    }
                }.padding(.horizontal, 8)
            }.scrollDismissesKeyboard(.interactively)
                .overlay {
                    if !query.isEmpty && rows.isEmpty {
                        switch search {
                        case .loading: ProgressView()
                        case .failed: Text(lang("搜索暂不可用", "Search unavailable")).foregroundStyle(style.muted)
                        case .ready: Text(lang("没有匹配的对话", "No matching conversations")).foregroundStyle(style.muted)
                        }
                    }
                }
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

    private func conversation(_ row: NativeSession, in project: SessionProject) -> some View {
        Button { select(row.key) } label: {
            HStack(spacing: 6) {
                Circle().fill(row.state == .waiting ? style.warn : row.active ? style.brand : .clear)
                    .frame(width: 6, height: 6).frame(width: 10)
                VStack(alignment: .leading, spacing: 2) {
                    if project.branch == nil, let branch = row.branchLabel {
                        Text(branch).font(.system(size: 11)).foregroundStyle(style.purple).truncationMode(.middle)
                    }
                    Text(row.displayTitle(lang))
                }
                Spacer(minLength: 0)
                Text(Date(timeIntervalSince1970: row.at / 1000), format: .relative(presentation: .numeric, unitsStyle: .narrow))
                    .font(.system(size: 11)).foregroundStyle(style.muted).fixedSize()
            }.lineLimit(1).padding(.leading, 16).padding(.trailing, 8).frame(height: 44)
                .background(row.key == selected ? style.selected : .clear, in: .rect(cornerRadius: 10))
                .contentShape(Rectangle())
        }
    }
}
