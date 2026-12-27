import MagicKit
import SwiftUI

struct MobileConversationView: View {
    @Bindable var model: MobileModel
    let wide: Bool
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        VStack(spacing: 0) {
            MobileHeader(title: model.report?.title ?? model.work?.title ?? model.row?.title ?? lang("新对话", "New Chat"),
                         location: model.location, wide: wide, attention: model.unreadCount > 0 || model.hasFault,
                         openDrawer: { model.drawer = true }, choose: choose, create: create)
            style.hairline.frame(height: 0.5)
            Group {
                if model.invite == nil {
                    VStack(spacing: 18) {
                        MagicBrandMark().fill(style.brand).frame(width: 40, height: 37)
                        Text(lang("连接你的 Magic Engine", "Connect your Magic Engine")).font(.headline)
                        Button(lang("引擎与配对", "Engines & Pairing"), systemImage: "qrcode.viewfinder") {
                            model.present(.settings)
                        }.buttonStyle(.bordered)
                    }
                } else if model.session == nil {
                    VStack(spacing: 12) {
                        MagicBrandMark().fill(style.brand).frame(width: 20, height: 18)
                            .frame(width: 44, height: 44).background(style.elevated, in: .rect(cornerRadius: 16))
                        Text(lang("想构建什么？", "What should we build?")).font(.system(size: 16, weight: .semibold))
                        Button(model.location.isEmpty ? lang("选择工作区", "Choose workspace") : model.location, action: choose)
                            .font(.system(size: 13)).foregroundStyle(style.muted)
                    }
                } else {
                    MobileConversationStream(store: model.store, session: model.session?.id, nodeId: model.node,
                        work: model.work, report: model.report, entry: model.entry,
                        onPatch: { model.artifact = .patch($0) },
                        onEvidence: { ref in model.open(.init(ref.sessionId, nodeId: model.node), entry: ref.entryId) },
                        onLog: { model.artifact = .log($0) },
                        onArchive: model.report.map { item in { model.archive(item) } })
                        .id(model.session)
                        .disabled(model.drawer || model.sheet != nil)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .scrollDismissesKeyboard(.interactively)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                MobileNotice(model: model)
                if model.invite != nil {
                    let draft = model.draft
                    let node = model.node
                    MobileComposer(store: model.store, draft: draft, session: model.session?.id, nodeId: node, workspace: model.roots,
                                   work: model.work, report: model.report) { id in
                        if model.draft === draft { model.open(.init(id, nodeId: node)) }
                    }.id(ObjectIdentifier(draft))
                }
            }.background(style.bg)
        }
        .frame(maxWidth: 680).frame(maxWidth: .infinity).background(style.bg)
    }
    private func choose() { model.present(model.invite == nil ? .settings : .workspace) }
    private func create() {
        if let current = model.store.workspaces.first(where: { $0.nodeId == model.node && $0.path == model.roots.first }) {
            model.newSession(in: current)
        } else { choose() }
    }
}

struct MobileHeader: View {
    let title: String
    let location: String
    let wide: Bool
    let attention: Bool
    let openDrawer: () -> Void
    let choose: () -> Void
    let create: () -> Void
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        HStack(spacing: 6) {
            if wide { Color.clear.frame(width: 44) }
            else {
                Button(action: openDrawer) {
                    Image(systemName: "line.3.horizontal").frame(width: 36, height: 36)
                        .background(style.elevated, in: Circle())
                        .overlay(alignment: .topTrailing) {
                            if attention { Circle().fill(style.warn).frame(width: 6, height: 6).padding(5) }
                        }
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel(lang("导航", "Navigation"))
            }
            Button(action: choose) {
                VStack(spacing: 1) {
                    Text(title).font(.system(size: 15.5, weight: .semibold))
                    HStack(spacing: 5) {
                        Text(location.isEmpty ? lang("选择工作区", "Choose workspace") : location)
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .medium))
                    }.font(.system(size: 12)).foregroundStyle(style.muted)
                }.lineLimit(1).frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
            }
            Button(action: create) {
                Image(systemName: "square.and.pencil").frame(width: 36, height: 36)
                    .background(style.elevated, in: Circle()).frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(lang("新建对话", "New Chat"))
        }
        .buttonStyle(.plain).font(.system(size: 15, weight: .medium))
        .padding(.horizontal, 8).frame(height: 44).background(style.bg)
    }
}
