import MagicKit
import SwiftUI

struct MobileRoot: View {
    @Bindable var model: MobileModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @Environment(\.horizontalSizeClass) private var sizeClass

    var body: some View {
        GeometryReader { proxy in
            let wide = sizeClass == .regular && proxy.size.width >= 768
            Group {
                if wide {
                    NavigationSplitView(columnVisibility: .constant(.all)) {
                        MobileNavigationDrawer(model: model)
                            .id(model.invite?.nodeId)
                            .navigationSplitViewColumnWidth(min: 250, ideal: 260, max: 280)
                            .toolbar(.hidden, for: .navigationBar)
                    } detail: {
                        GeometryReader { detail in
                            let sideBySide = detail.size.width >= 320 + 380
                            let layout = sideBySide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
                            layout {
                                MobileConversationView(model: model, wide: true)
                                if let artifact = model.artifact {
                                    style.hairline.frame(width: sideBySide ? 0.5 : nil, height: sideBySide ? nil : 0.5)
                                    inspector(artifact)
                                        .frame(width: sideBySide ? min(460, max(380, proxy.size.width * 0.33)) : nil)
                                }
                            }.frame(maxWidth: .infinity, maxHeight: .infinity)
                        }.background(style.bg).toolbar(.hidden, for: .navigationBar)
                    }.navigationSplitViewStyle(.balanced)
                } else {
                    ZStack(alignment: .leading) {
                        MobileConversationView(model: model, wide: false)
                            .accessibilityHidden(model.drawer)
                        if model.drawer {
                            Color.black.opacity(0.45).ignoresSafeArea()
                                .onTapGesture { model.drawer = false }
                            MobileNavigationDrawer(model: model)
                                .frame(width: 300).transition(.move(edge: .leading))
                        }
                    }
                    .projectionTask(model.store, live: false, query: model.store.projection?.directoryNodes) {
                        if !model.drawer { await model.store.refreshSessions() }
                    }
                    .animation(.easeOut(duration: 0.2), value: model.drawer)
                    .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { value in
                        let dx = value.translation.width
                        if dx > abs(value.translation.height), value.startLocation.x < 24 { model.drawer = true }
                        if -dx > max(48, abs(value.translation.height)) { model.drawer = false }
                    })
                }
            }
            .onChange(of: wide) { _, value in if value { model.drawer = false } }
            .sheet(item: Binding(get: { wide ? nil : model.artifact }, set: { model.artifact = $0 })) { artifact in
                inspector(artifact).presentationDragIndicator(.visible)
                    .presentationDetents([.medium, .large])
                    .presentationBackground(style.bg)
            }
        }
        .font(.system(size: 15)).background(style.bg)
        .sheet(item: $model.sheet) { page in
            NavigationStack {
                Group {
                    switch page {
                    case .settings: MobileSettingsSheet(model: model)
                    case .inbox: MobileInboxListSheet(model: model)
                    case .schedules: MobileSchedules(model: model)
                    case .workspace: WorkspaceSheet(model: model)
                    }
                }
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(lang("关闭", "Close")) { model.sheet = nil }
                    }
                }
                .safeAreaInset(edge: .bottom) { MobileNotice(model: model) }
            }.presentationBackground(style.bg)
        }
        .onChange(of: model.store.sessions.first?.key, initial: true) { _, first in model.selectInitialSession(first) }
        .task(id: model.linkedReport.map { ScheduleHistory.Query(target: $0, store: model.store) }) {
            if let key = model.linkedReport, model.store.connected { await model.resolveReport(key, language: lang) }
        }
        .task(id: ScheduleHistory.Query(store: model.store)) {
            if let key = model.report?.key, model.store.connected { await model.resolveReport(key, language: lang) }
        }
        .task(id: model.session.flatMap { model.store.connected && model.work(for: $0) == nil ? $0 : nil }) {
            if model.store.connected { await model.inspect() }
        }
    }

    @ViewBuilder private func inspector(_ item: Artifact) -> some View {
        switch item {
        case .patch(let patch):
            MobileDiffInspector(patch: patch, onLine: { line in
                model.draft.attach(patch: patch, line: line)
                model.artifact = nil
            }, onClose: { model.artifact = nil })
        case .log(let step):
            MobileLogInspector(step: step) { model.artifact = nil }
        }
    }
}

struct MobileNotice: View {
    let model: MobileModel
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        if let error = model.store.error {
            HStack {
                Text(error).foregroundStyle(style.danger).textSelection(.enabled)
                Spacer()
                if let invite = model.invite, !model.store.connected {
                    Button(lang("重新连接", "Reconnect")) { model.store.connect(invite: invite) }
                } else {
                    Button(lang("关闭", "Close")) { model.store.error = nil }
                }
            }.font(.system(size: 13)).padding(12).background(style.elevated)
        } else if let item = model.undo {
            HStack {
                Text(lang("已归档", "Archived"))
                Spacer()
                Button(lang("撤销", "Undo")) { model.archive(item, restore: true) }
            }.padding(12).background(style.elevated)
        }
    }
}

private struct WorkspaceSheet: View {
    let model: MobileModel
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        List(model.store.workspaces, id: \.self) { space in
            Button {
                model.newSession(in: space, keepInput: true)
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(model.store.workspaceLabel(space.path, nodeId: space.nodeId, name: space.nodeName))
                    Text(space.path).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .overlay {
            if model.store.workspaces.isEmpty {
                ContentUnavailableView(lang("暂无工作区", "No workspaces"), systemImage: "folder")
            }
        }
        .navigationTitle(lang("选择工作区", "Choose Workspace"))
    }
}
