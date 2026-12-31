import MagicKit
import SwiftUI

struct MobileConversationView: View {
    @Bindable var model: MobileModel
    let wide: Bool
    @Binding var composing: Bool
    @State private var panel: MobileComposer.Panel?
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style

    var body: some View {
        let draft = model.draft
        VStack(spacing: 0) {
            MobileHeader(title: model.title(lang) ?? (model.session == nil ? lang("新对话", "New Chat") : lang("未命名会话", "Untitled Session")),
                         location: model.location, wide: wide,
                         attention: model.hasFault || !model.pending.isEmpty ? style.warn : model.unreadCount > 0 ? style.brand : nil,
                         tier: draft.modelChoice(session: model.session?.id, tier: model.row?.modelChoice),
                         draft: draft, chooseTier: { panel = .tier },
                         openDrawer: { model.drawer = true }, choose: choose, create: model.startNewChat)
                .disabled(draft.dictation?.listening == true)
            style.hairline.frame(height: 0.5)
            Group {
                if let session = model.session {
                    MobileConversationStream(store: model.store, session: session.id, nodeId: model.node,
                        work: model.report == nil ? model.work : nil, report: model.report, jump: model.streamJump,
                        onModelChoice: { draft.selectedTier = $0 },
                        onPatch: { model.artifact = .patch($0) },
                        onLog: { model.artifact = .log($0) },
                        onArchive: { model.archive($0) })
                        .id("\(model.activeNodeId ?? "")\u{0}\(session.nodeId ?? "")\u{0}\(session.id)")
                        .disabled(panel != nil)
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
            .contentShape(Rectangle())
            .simultaneousGesture(TapGesture().onEnded { composing = false })
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if model.sheet == nil && !model.drawer { MobileNotice(model: model) }
                let newConversation = model.session == nil || model.report != nil
                let node = model.node
                MobileComposer(store: model.store, draft: draft, focused: $composing, panel: $panel,
                               session: model.session?.id, nodeId: node, workspace: model.roots,
                               work: model.work, report: model.report, sessionTier: model.row?.modelChoice,
                               chooseWorkspace: choose) { id, accepted in
                    model.submitted(.init(id, nodeId: node), draft: draft, accepted: accepted)
                    if !wide && newConversation { Task { await model.store.refreshSessions() } }
                }.id(ObjectIdentifier(draft))
            }.background(style.bg)
        }
        .frame(maxWidth: 680).frame(maxWidth: .infinity).background(style.bg)
        .disabled(model.drawer || model.sheet != nil || (!wide && model.artifact != nil))
    }
    private func choose() { model.present(.workspace) }
}

struct MobileHeader: View {
    let title: String
    let location: String
    let wide: Bool
    let attention: Color?
    let tier: ModelChoice?
    let draft: MobileDraft
    let chooseTier: () -> Void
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
            Button(action: chooseTier) {
                HStack(spacing: 4) {
                    Text((draft.switchingTier ?? tier)?.rawValue.capitalized ?? lang("默认", "Default"))
                    if draft.switchingTier != nil { ProgressView().controlSize(.mini) }
                    else { Image(systemName: "chevron.down").font(.system(size: 10)) }
                }
                .font(.system(size: 12, weight: .medium))
                .padding(.horizontal, 10).frame(height: 30).background(style.elevated, in: Capsule())
                .fixedSize().frame(height: 44).contentShape(Rectangle())
            }.disabled(draft.sending || draft.switchingTier != nil)
            Button(action: create) {
                Image(systemName: "square.and.pencil").frame(width: 36, height: 36)
                    .background(style.elevated, in: Circle()).frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(lang("新建对话", "New Chat"))
        }
        .buttonStyle(.plain).font(.system(size: 15, weight: .medium))
        .padding(.horizontal, 8).frame(height: 44).background(style.bg)
    }
}
