import MagicKit
import SwiftUI

struct ModelTierHalfSheet: View {
    let store: CompanionStore
    let nodeId: String?
    let session: String?
    @Binding var selection: ModelChoice?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var saving = false
    @State private var problem: String?

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(lang("模型能力", "Model Capability")).fontWeight(.semibold)
                Spacer()
                Button(lang("关闭", "Close")) { dismiss() }
                    .padding(.horizontal, 10).frame(height: 28)
                    .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
            }.padding(.top, 20).padding(.bottom, 10).padding(.horizontal, 16)
            style.hairline.frame(height: 0.5)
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
                }.disabled(saving)
                style.hairline.frame(height: 0.5)
            }
            if let problem { Text(problem).foregroundStyle(style.danger).padding(12) }
            Spacer(minLength: 0)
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

    private func choose(_ choice: ModelChoice) {
        saving = true
        Task {
            defer { saving = false }
            do {
                if let session {
                    _ = try await store.rpc(.companionModelSwitch(.init(request: UUID().uuidString,
                        nodeId: nodeId, session: session, model: .init(choice: choice))))
                }
                selection = choice
                dismiss()
            } catch { problem = error.localizedDescription }
        }
    }
}
