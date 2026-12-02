import Foundation
import SwiftUI

extension AppAppearance {
    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    func title(language: AppLanguage) -> String {
        switch self {
        case .system: return L10n.t("跟随系统", "Follow System", language: language)
        case .light: return L10n.t("浅色", "Light", language: language)
        case .dark: return L10n.t("深色", "Dark", language: language)
        }
    }
}

extension AppLanguage {
    var effectiveLocale: Locale {
        switch self {
        case .system: return .autoupdatingCurrent
        case .zhHans: return Locale(identifier: "zh-Hans")
        case .en: return Locale(identifier: "en")
        }
    }

    var prefersEnglish: Bool {
        switch self {
        case .en:
            return true
        case .zhHans:
            return false
        case .system:
            guard let preferred = Locale.preferredLanguages.first?.lowercased() else { return false }
            return !preferred.hasPrefix("zh")
        }
    }

    var title: String {
        switch self {
        case .system: return "跟随系统 / Follow System"
        case .zhHans: return "简体中文"
        case .en: return "English"
        }
    }
}

enum L10n {
    static func t(_ zh: String, _ en: String, language: AppLanguage) -> String {
        language.prefersEnglish ? en : zh
    }
}
