import SwiftUI

public enum MagicTheme: String, CaseIterable, Sendable {
    case obsidian = "Crisp Obsidian"
    case carbon = "Warm Carbon"
    case ink = "Deep Ink"
}

public struct MagicStyle: Sendable {
    public let theme: MagicTheme
    public let dark: Bool

    public init(_ theme: MagicTheme = .obsidian, dark: Bool) {
        self.theme = theme
        self.dark = dark
    }

    private func color(_ obsidian: UInt32, _ light: UInt32, _ carbon: UInt32, _ warm: UInt32, _ ink: UInt32, _ cool: UInt32) -> Color {
        let value = switch theme {
        case .obsidian: dark ? obsidian : light
        case .carbon: dark ? carbon : warm
        case .ink: dark ? ink : cool
        }
        return Color(.sRGB, red: Double(value >> 16) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }

    public var bg: Color { color(0x11141A, 0xFFFFFF, 0x161513, 0xFCFBF8, 0x0D1117, 0xF8FAFC) }
    public var sidebar: Color { color(0x151922, 0xF6F8FA, 0x1B1A17, 0xF5F3EE, 0x121720, 0xF1F5F9) }
    public var elevated: Color { color(0x171C26, 0xF8FAFC, 0x1E1D1A, 0xF7F5F0, 0x151B24, 0xF1F5F9) }
    #if os(iOS)
    public var user: Color { color(0x192833, 0xEFF8FA, 0x1E2528, 0xEFF7F7, 0x13232F, 0xECFEFF) }
    #else
    public var user: Color { color(0x172630, 0xEFF8FA, 0x1E2528, 0xEFF7F7, 0x13232F, 0xECFEFF) }
    #endif
    public var selected: Color { color(0x1E2E3D, 0xE0F2F7, 0x262C30, 0xE1F1F2, 0x1B2D3E, 0xE0F2FE) }
    public var badge: Color { color(0x1D2430, 0xF1F5F9, 0x23211E, 0xF5F2EB, 0x161B22, 0xE2E8F0) }
    public var tabActive: Color { color(0xEEF2F7, 0x0F172A, 0xF0EEE9, 0x1C1917, 0xEEF2F7, 0x0F172A) }
    public var diffAdd: Color { color(0x112B20, 0xDCFCE7, 0x132C1E, 0xDCFCE7, 0x0E291B, 0xDCFCE7) }
    public var diffDel: Color { color(0x30161B, 0xFEE2E2, 0x32181C, 0xFEE2E2, 0x2E1418, 0xFEE2E2) }
    public var diffAddStrong: Color { color(0x1A4733, 0xBBF7D0, 0x1D4931, 0xBBF7D0, 0x17442B, 0xBBF7D0) }
    public var diffDelStrong: Color { color(0x4F2129, 0xFECACA, 0x52242B, 0xFECACA, 0x4D1F26, 0xFECACA) }
    public var primary: Color { color(0xEEF2F7, 0x0F172A, 0xF0EEE9, 0x1C1917, 0xEEF2F7, 0x0F172A) }
    public var secondary: Color { color(0xCBD5E1, 0x334155, 0xD6D2C9, 0x44403C, 0xC9D1D9, 0x334155) }
    public var muted: Color { color(0x94A3B8, 0x64748B, 0x9C978E, 0x78716C, 0x94A3B8, 0x64748B) }
    public var subtle: Color { color(0x5C677A, 0x94A3B8, 0x645F57, 0xA8A29E, 0x586475, 0x94A3B8) }
    public var onAccent: Color { color(0x0F172A, 0xFFFFFF, 0x161513, 0xFCFBF8, 0x0D1117, 0xF8FAFC) }
    public var brand: Color { color(0x38D2E0, 0x0891B2, 0x40D0D6, 0x0E9AA0, 0x39C5CF, 0x0891B2) }
    public var ref: Color { color(0x60A5FA, 0x2563EB, 0x7AA2F7, 0x2563EB, 0x58A6FF, 0x1D4ED8) }
    public var purple: Color { color(0xB392F0, 0x7C3AED, 0xC099FF, 0x7C3AED, 0xBC8CFF, 0x6D28D9) }
    public var ok: Color { color(0x4ADE80, 0x16A34A, 0x5CE08B, 0x15803D, 0x3FB950, 0x16A34A) }
    public var warn: Color { color(0xFBBF24, 0xD97706, 0xF5C451, 0xB45309, 0xD29922, 0xD97706) }
    public var danger: Color { color(0xF87171, 0xDC2626, 0xF7768E, 0xB91C1C, 0xF85149, 0xDC2626) }
    public var hairline: Color { color(0x293241, 0xE2E8F0, 0x302D29, 0xE7E2D8, 0x262E3B, 0xCBD5E1) }
    public var edge: Color { color(0x7D92B8, 0x8496AE, 0x94856D, 0x94866F, 0x778CB5, 0x748EA9) }

    public func syntax(_ role: RichTokenRole) -> Color {
        switch role {
        case .keyword: purple
        case .string: ok
        case .number: warn
        case .comment: subtle
        case .function: ref
        case .type: brand
        case .variable: secondary
        case .operator: muted
        case .plain: primary
        }
    }
}

extension EnvironmentValues {
    @Entry public var magicStyle = MagicStyle(dark: true)
    @Entry public var magicWindowVisible = true
}

private struct MagicAppearance: ViewModifier {
    @Environment(\.colorScheme) var scheme
    let theme: MagicTheme
    let language: MagicLanguage

    func body(content: Content) -> some View {
        let style = MagicStyle(theme, dark: scheme == .dark)
        content
            .environment(\.magicStyle, style)
            .environment(\.magicLanguage, language)
            .environment(\.locale, language == .system ? .autoupdatingCurrent : Locale(identifier: language.rawValue))
            .foregroundStyle(style.primary)
            .tint(style.brand)
            .symbolRenderingMode(.monochrome)
            .monospacedDigit()
    }
}

extension View {
    public func magicAppearance(theme: MagicTheme, language: MagicLanguage) -> some View {
        modifier(MagicAppearance(theme: theme, language: language))
    }
}
