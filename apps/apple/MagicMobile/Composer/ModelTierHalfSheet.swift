import MagicKit
import SwiftUI

struct ModelTierHalfSheet: View {
    let selection: ModelChoice?
    let choose: (ModelChoice) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(lang("模型能力", "Model Capability")).fontWeight(.semibold)
                Spacer()
                Button { dismiss() } label: {
                    Text(lang("关闭", "Close")).padding(.horizontal, 10).frame(height: 28)
                        .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
            }.padding(.top, 12).padding(.bottom, 2).padding(.horizontal, 16)
            style.hairline.frame(height: 0.5)
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(ModelChoice.allCases, id: \.self) { choice in
                        Button { choose(choice) } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(choice.rawValue.capitalized).font(.system(size: 15, weight: .semibold))
                                    Text(detail(choice)).foregroundStyle(style.muted)
                                }
                                Spacer()
                                if choice == selection { Image(systemName: "checkmark").foregroundStyle(style.brand) }
                            }.padding(16).contentShape(Rectangle())
                        }
                        style.hairline.frame(height: 0.5)
                    }
                }
            }.scrollBounceBehavior(.basedOnSize)
        }.buttonStyle(.plain).font(.system(size: 12)).foregroundStyle(style.primary)
            .presentationBackground(style.bg)
    }

    private func detail(_ choice: ModelChoice) -> String {
        switch choice {
        case .cantrip: lang("快速 · 小改动与探索", "Fast · Quick edits and exploration")
        case .spell: lang("均衡 · 日常编码与验证", "Balanced · Daily coding and verification")
        case .arcane: lang("深度推理 · 复杂架构", "Deep reasoning · Complex architecture")
        }
    }

}
