import MagicKit
import SwiftUI

struct MobileRoot: View {
    @Bindable var model: MobileModel
    @State private var composing = false
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        GeometryReader { proxy in
            let wide = sizeClass == .regular && proxy.size.width >= 768
            Group {
                if model.activeEngine == nil {
                    MobilePairingSection(model: model)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .overlay(alignment: .topTrailing) {
                            Button { model.present(.settings) } label: {
                                Image(systemName: "gearshape").frame(width: 44, height: 44).contentShape(Rectangle())
                            }.buttonStyle(.plain).padding(8).accessibilityLabel(lang("设置", "Settings"))
                        }
                        .overlay(alignment: .bottom) { MobileNotice(model: model) }
                } else if wide {
                    NavigationSplitView(columnVisibility: .constant(.all)) {
                        MobileNavigationDrawer(model: model)
                            .id(model.activeNodeId)
                            .navigationSplitViewColumnWidth(min: 250, ideal: 260, max: 280)
                            .toolbar(.hidden, for: .navigationBar)
                    } detail: {
                        GeometryReader { detail in
                            let sideBySide = detail.size.width >= 320 + 380
                            let layout = sideBySide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
                            layout {
                                MobileConversationView(model: model, wide: true, composing: $composing)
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
                        MobileConversationView(model: model, wide: false, composing: $composing)
                            .accessibilityHidden(model.drawer)
                        if model.drawer {
                            Color.black.opacity(0.45).ignoresSafeArea()
                                .onTapGesture { model.drawer = false }
                            MobileNavigationDrawer(model: model)
                                .id(model.activeNodeId)
                                .safeAreaInset(edge: .bottom, spacing: 0) { MobileNotice(model: model) }
                                .frame(width: 300).transition(.move(edge: .leading))
                        }
                    }
                    .projectionTask(model.store, live: false, query: model.store.projection?.directoryNodes) {
                        if !model.drawer { await model.store.refreshSessions() }
                    }
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: model.drawer)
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
        .sheet(isPresented: $model.addingEngine, onDismiss: { model.preselectedNearbyHost = nil }) {
            AddEngineSheet(model: model, initialHost: model.preselectedNearbyHost)
        }
        .sheet(item: $model.sheet, onDismiss: {
            if model.pendingAddEngine {
                model.pendingAddEngine = false
                model.addingEngine = true
            }
        }) { page in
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
        .onChange(of: model.store.sessions, initial: true) { _, rows in
            model.updateDirectory(rows, composing: composing)
        }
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
            MobileDiffInspector(patch: patch, onLine: model.draft.sending ? nil : { line in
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            if let item = model.undo {
                HStack {
                    Text(lang("已归档“\(item.title)”", "Archived “\(item.title)”")).lineLimit(1)
                    Spacer()
                    Button(lang("撤销", "Undo")) { model.archive(item, restore: true) }
                        .frame(minWidth: 44, minHeight: 44).fixedSize()
                }.padding(.horizontal, 12)
            }
            if model.activeEngine != nil, !model.store.connected, model.sheet != .settings {
                HStack {
                    if model.store.connecting {
                        ProgressView().controlSize(.small)
                        Text(lang("连接中…", "Connecting…"))
                    } else if model.store.pairingRejected {
                        Text(lang("设备授权已失效", "Device access revoked"))
                        Spacer()
                        Button(lang("重新配对", "Pair Again")) { model.openAddEngine() }
                    } else {
                        Text(lang("引擎离线 · 离线缓存", "Engine offline · Cached"))
                        Spacer()
                        Button(lang("重新连接", "Reconnect")) { model.connectActiveEngine() }
                    }
                }.foregroundStyle(style.secondary).frame(minHeight: 44).padding(.horizontal, 12)
            }
        }
        .frame(maxWidth: .infinity).background(style.elevated, ignoresSafeAreaEdges: [])
        .overlay(alignment: .top) {
            if let message = model.store.notice.text {
                HStack(spacing: 0) {
                    Text(message).foregroundStyle(model.store.notice.isError ? style.danger : style.primary)
                        .lineLimit(3).padding(.leading, 14).padding(.vertical, 8)
                    Button { model.store.notice.clear() } label: {
                        Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityLabel(lang("关闭", "Close"))
                }
                .frame(maxWidth: 440).fixedSize(horizontal: false, vertical: true)
                .background(style.elevated, in: .rect(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(style.hairline, lineWidth: 0.5))
                .padding(.horizontal, 12).padding(.bottom, 8)
                .alignmentGuide(.top) { $0[.bottom] }
                .transition(.opacity)
            }
        }
        .font(.system(size: 13))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: model.store.notice.text)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: model.undo?.key)
    }
}

private struct WorkspaceSheet: View {
    let model: MobileModel
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        List {
            if model.hasUnassignedDraft {
                Button(lang("继续未选工作区的草稿", "Resume draft without a workspace")) {
                    model.newSession(in: nil)
                }
            }
            ForEach(model.store.workspaces, id: \.self) { space in
                let current = model.isCurrent(space)
                Button {
                    model.newSession(in: space, keepInput: true)
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(model.store.workspaceLabel(space.path, nodeId: space.nodeId, name: space.nodeName))
                            Text(space.path).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if let draft = model.workspaceDraft(in: space) {
                            Text(draft.sending ? lang("发送中…", "Sending…") : lang("草稿", "Draft"))
                                .font(.caption).fixedSize()
                        }
                        if current { Image(systemName: "checkmark") }
                    }
                }
                .accessibilityAddTraits(current ? .isSelected : [])
            }
        }
        .safeAreaInset(edge: .top) {
            if let note = model.store.workspaceNote {
                PartialResultsButton(note) { await model.store.refreshWorkspaces() }.padding(8)
            }
        }
        .overlay {
            if model.store.workspaces.isEmpty && model.store.workspaceNote == nil && !model.hasUnassignedDraft {
                ContentUnavailableView(lang("暂无工作区", "No workspaces"), systemImage: "folder")
            }
        }
        .navigationTitle(lang("选择工作区", "Choose Workspace"))
        .task { await model.store.refreshWorkspaces() }
    }
}
