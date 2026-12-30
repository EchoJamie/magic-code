import SwiftUI
import MagicKit

@main struct MagicMobileApp: App {
    @UIApplicationDelegateAdaptor(MobilePushDeepLinkRouter.self) private var push
    @State private var model = MobileModel()
    @AppStorage("language") private var language = MagicLanguage.system
    @AppStorage("theme") private var theme = MagicTheme.obsidian
    @AppStorage("appearance") private var appearance = MobileAppearance.system
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            MobileRoot(model: model)
                .magicAppearance(theme: theme, language: language)
                .preferredColorScheme(appearance.scheme)
                .environmentObject(push)
                .task {
                    do {
                        model.invite = try PairingKeychain.load()
                        if let invite = model.invite { model.store.connect(invite: invite) }
                    } catch { model.store.error = error.localizedDescription }
                }
                .task(id: scenePhase == .active && model.store.connected ? model.invite : nil) {
                    if scenePhase == .active && model.store.connected { await push.sync(store: model.store) }
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active, let invite = model.invite {
                        if model.store.connected { Task { await model.store.refresh() } }
                        else if !model.store.pairingRejected && !model.store.connecting { model.store.connect(invite: invite) }
                    }
                }
                .onChange(of: push.url, initial: true) { _, url in
                    if let url, let link = MobileLink(url) { model.route(link); push.url = nil }
                }
                .onOpenURL { if let link = MobileLink($0) { model.route(link) } }
        }
    }
}
