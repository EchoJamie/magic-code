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
            let inspect = wide && model.artifact != nil
            Group {
                if wide {
                    let collapse = inspect && proxy.size.width < 250 + 320 + 380
                    NavigationSplitView(columnVisibility: .constant(collapse ? .detailOnly : .all)) {
                        MobileNavigationDrawer(model: model)
                            .navigationSplitViewColumnWidth(min: 250, ideal: 260, max: 280)
                            .toolbar(.hidden, for: .navigationBar)
                    } detail: {
                        HStack(spacing: 0) {
                            MobileConversationView(model: model, wide: true)
                            if let artifact = model.artifact {
                                style.hairline.frame(width: 0.5)
                                inspector(artifact)
                                    .frame(width: min(460, max(380, proxy.size.width * 0.33)))
                            }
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
                    .animation(.easeOut(duration: 0.2), value: model.drawer)
                    .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { value in
                        let dx = value.translation.width
                        if dx > abs(value.translation.height), value.startLocation.x < 24 { model.drawer = true }
                        if -dx > max(48, abs(value.translation.height)) { model.drawer = false }
                    })
                }
            }
            .onChange(of: wide) { _, value in if value { model.drawer = false } }
            .sheet(item: Binding(get: { inspect ? nil : model.artifact }, set: { model.artifact = $0 })) { artifact in
                inspector(artifact).presentationDragIndicator(.visible)
                    .presentationDetents(isLog(artifact) ? [.medium, .large] : [.large])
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
        .onChange(of: model.store.sessions, initial: true) { _, _ in model.selectInitialSession() }
        .task(id: model.store.connected ? model.linkedReport : nil) {
            if let key = model.linkedReport, model.store.connected { await model.resolveReport(key, language: lang) }
        }
        .task(id: model.store.connected ? model.session : nil) { if model.store.connected { await model.inspect() } }
        .task(id: model.drawer) { if model.drawer { await model.store.refreshDirectory() } }
    }

    private func isLog(_ item: Artifact) -> Bool {
        if case .log = item { return true }
        return false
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
                if model.invite != nil && !model.store.connected {
                    Button(lang("重新连接", "Reconnect")) { model.reconnect() }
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
        .navigationTitle(lang("在工作区新建对话", "New Chat in Workspace"))
    }
}
