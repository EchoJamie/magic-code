import MagicKit
import SwiftUI

enum MobileAppearance: String, CaseIterable {
    case system, light, dark
    var scheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

struct MobileSettingsSheet: View {
    @Bindable var model: MobileModel
    @AppStorage("language") private var language = MagicLanguage.system
    @AppStorage("theme") private var theme = MagicTheme.obsidian
    @AppStorage("appearance") private var appearance = MobileAppearance.system
    @State private var addingEngine = false
    @State private var removingEngine: PairedEngine?

    var body: some View {
        List {
            if model.activeEngine != nil {
                MobilePairingSection(
                    model: model,
                    openAddEngine: { addingEngine = true },
                    requestRemoveEngine: { removingEngine = $0 }
                )
            }
            Section {
                Picker(language("界面语言", "Language"), selection: $language) {
                    ForEach(MagicLanguage.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                Picker(language("外观", "Appearance"), selection: $appearance) {
                    Text(language("跟随系统", "System")).tag(MobileAppearance.system)
                    Text(language("浅色", "Light")).tag(MobileAppearance.light)
                    Text(language("深色", "Dark")).tag(MobileAppearance.dark)
                }.pickerStyle(.segmented)
                Picker(language("主题", "Theme"), selection: $theme) {
                    ForEach(MagicTheme.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                }
            }
            Section {
                LabeledContent(language("版本", "Version"),
                               value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(language("设置", "Settings"))
        .sheet(isPresented: $addingEngine) {
            AddEngineSheet(model: model)
        }
        .confirmationDialog(
            language("从本设备移除「\(removingEngine?.name ?? "")」？",
                     "Remove “\(removingEngine?.name ?? "")” from this device?"),
            isPresented: Binding(
                get: { removingEngine != nil },
                set: { if !$0 { removingEngine = nil } }
            ),
            titleVisibility: .visible,
            presenting: removingEngine
        ) { engine in
            Button(language("移除", "Remove"), role: .destructive) {
                model.removeEngine(engine.nodeId)
            }
            Button(language("取消", "Cancel"), role: .cancel) {}
        } message: { engine in
            if engine.nodeId == model.activeEngine?.nodeId && model.hasDraft {
                Text(language("未发送的草稿与本地离线缓存将被清除。Mac 上的授权仍然有效，重新连接需再次配对。",
                              "Unsent drafts and local offline cache will be cleared. The Mac keeps its authorization; pair again to reconnect."))
            } else {
                Text(language("将同时清除此引擎的本地离线缓存。Mac 上的授权仍然有效，重新连接需再次配对。",
                              "Local offline cache for this engine will also be cleared. The Mac keeps its authorization; pair again to reconnect."))
            }
        }
    }
}
