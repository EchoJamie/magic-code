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

    var body: some View {
        List {
            MobilePairingSection(store: model.store, invite: Binding(get: { model.invite }, set: { model.changePairing($0) }))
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
    }
}
