#if os(iOS)
import SwiftUI

struct InlineApprovalWidget: View {
    let work: NativeWork
    @Binding var adjusting: Bool
    @Binding var text: String
    let failure: String?
    let answer: (QuestionAnswer) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch work.pendingQuestion {
            case .choiceInput(let question):
                Label(question.title, systemImage: "exclamationmark.triangle")
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(style.warn)
                    .padding(.horizontal, 14).padding(.vertical, 10)
                ForEach(question.summary.indices, id: \.self) { index in
                    style.hairline.frame(height: 0.5)
                    let line = question.summary[index]
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        if let separator = line.firstIndex(where: { $0 == "：" || $0 == ":" }) {
                            Text(line[..<separator]).foregroundStyle(style.muted).fixedSize()
                            Spacer(minLength: 0)
                            Text(line[line.index(after: separator)...]).multilineTextAlignment(.trailing)
                        } else { Text(line) }
                    }.font(.system(size: 13.5)).textSelection(.enabled)
                        .padding(.horizontal, 14).padding(.vertical, 8)
                }
                style.hairline.frame(height: 0.5)
                if adjusting {
                    TextField(lang("附言调整", "Adjust instructions"), text: $text, axis: .vertical)
                        .lineLimit(1...4).padding(.horizontal, 14).padding(.top, 12)
                }
                HStack(spacing: 8) {
                    if adjusting {
                        Button {
                            answer(.choiceInput(.feedback(.init(requestId: question.requestId, text: text))))
                        } label: { action(lang("提交调整", "Apply Changes"), primary: true) }
                            .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button { adjusting = false; text = "" } label: { action(lang("取消", "Cancel")) }
                    } else {
                        Button {
                            answer(.choiceInput(.approve(.init(requestId: question.requestId))))
                        } label: { action(lang("批准并继续", "Approve & Continue"), primary: true) }
                        Button { adjusting = true } label: { action(lang("附言调整…", "Modify with Feedback")) }
                    }
                }.padding(10)
            case .secretAuth:
                Label(lang("请在引擎所在的 Mac 上完成认证", "Authenticate on the Mac running the engine"),
                      systemImage: "lock").foregroundStyle(style.warn).padding(14)
            case nil: EmptyView()
            }
            if let failure { Text(failure).foregroundStyle(style.danger).padding(12) }
        }.frame(maxWidth: .infinity, alignment: .leading).agentCard(style, border: style.warn.opacity(0.35))
    }

    private func action(_ title: String, primary: Bool = false) -> some View {
        Text(title).font(.system(size: 14, weight: primary ? .semibold : .medium))
            .lineLimit(2).multilineTextAlignment(.center)
            .foregroundStyle(primary ? style.onAccent : style.primary)
            .frame(maxWidth: .infinity).frame(height: 44)
            .background(primary ? style.brand : style.bg, in: .rect(cornerRadius: 8))
    }
}
#endif
