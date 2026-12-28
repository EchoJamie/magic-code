#if os(iOS)
import SwiftUI

struct InlineApprovalWidget: View {
    let work: NativeWork
    @Binding var feedback: String?
    let failure: String?
    let answer: (QuestionAnswer) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @FocusState private var editingFeedback: Bool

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
                if let text = Binding($feedback) {
                    TextField(lang("附言调整", "Adjust instructions"), text: text, axis: .vertical)
                        .focused($editingFeedback)
                        .lineLimit(1...4).padding(.horizontal, 14).padding(.top, 12)
                }
                HStack(spacing: 8) {
                    if let text = Binding($feedback) {
                        Button {
                            answer(.choiceInput(.feedback(.init(requestId: question.requestId, text: text.wrappedValue))))
                        } label: { action(lang("发送反馈", "Send Feedback"), primary: true) }
                            .disabled(text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button { feedback = nil } label: { action(lang("返回", "Back")) }
                    } else {
                        Button {
                            answer(.choiceInput(.approve(.init(requestId: question.requestId))))
                        } label: { action(lang("批准并继续", "Approve & Continue"), primary: true) }
                        Button { feedback = ""; editingFeedback = true } label: { action(lang("附言调整…", "Modify with Feedback")) }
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
