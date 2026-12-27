import MagicKit
import SwiftUI

struct MobileConversationView: View {
    @Bindable var model: MobileModel
    let wide: Bool
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        VStack(spacing: 0) {
            MobileHeader(title: model.title ?? (model.session == nil ? lang("新对话", "New Chat") : lang("未命名会话", "Untitled Session")),
                         location: model.location, wide: wide,
                         attention: model.hasFault || !model.pending.isEmpty ? style.warn : model.unreadCount > 0 ? style.brand : nil,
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
                } else if let session = model.session {
                    MobileConversationStream(store: model.store, session: session.id, nodeId: model.node,
                        work: model.work, report: model.report, jump: model.streamJump,
                        onPatch: { model.artifact = .patch($0) },
                        onLog: { model.artifact = .log($0) },
                        onArchive: { model.archive($0) })
                        .id(session)
                        .disabled(model.drawer || model.sheet != nil || (!wide && model.artifact != nil))
                } else {
                    VStack(spacing: 12) {
                        MagicBrandMark().fill(style.brand).frame(width: 20, height: 18)
                            .frame(width: 44, height: 44).background(style.elevated, in: .rect(cornerRadius: 16))
                        Text(lang("想构建什么？", "What should we build?")).font(.system(size: 16, weight: .semibold))
                        Button(model.location.isEmpty ? lang("选择工作区", "Choose workspace") : model.location, action: choose)
                            .font(.system(size: 13)).foregroundStyle(style.muted)
                    }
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
                                   work: model.work, report: model.report, sessionTier: model.row?.modelChoice) { id, accepted in
                        let newConversation = model.session == nil || model.report != nil
                        model.submitted(.init(id, nodeId: node), draft: draft, accepted: accepted)
                        if !wide && newConversation { Task { await model.store.refreshSessions() } }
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
    let attention: Color?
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
                            if let attention { Circle().fill(attention).frame(width: 6, height: 6).padding(5) }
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
