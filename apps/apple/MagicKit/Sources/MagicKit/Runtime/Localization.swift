import SwiftUI

public enum MagicLanguage: String, CaseIterable, Sendable {
    case system, zhHans = "zh-Hans", en

    public var title: String {
        switch self {
        case .system: self("跟随系统", "System")
        case .zhHans: "简体中文"
        case .en: "English"
        }
    }

    public var chinese: Bool {
        self == .zhHans || (self == .system && Locale.preferredLanguages.first?.hasPrefix("zh") == true)
    }

    public func callAsFunction(_ zh: String, _ en: String) -> String {
        chinese ? zh : en
    }
}

extension EnvironmentValues {
    @Entry public var magicLanguage: MagicLanguage = .system
}
