import SwiftUI

public struct ApprovalView: View {
    let work: NativeWork
    let store: CompanionStore
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var adjusting = false
    @State private var text = ""
    #if os(macOS)
    @State private var password = ""
    #endif
    @State private var failure: String?

    public init(work: NativeWork, store: CompanionStore) {
        self.work = work
        self.store = store
    }

    private func answer(_ value: QuestionAnswer) {
        guard let identity = store.identity else { return }
        #if os(macOS)
        password = ""
        #endif
        Task {
            do {
                let response = try await store.call(.nativeQuestionAnswer(.init(request: UUID().uuidString,
                    serviceInstance: identity.serviceInstance, nodeId: work.origin?.nodeId, answer: value)))
                if case .nativeActionResult(let result) = response {
                    failure = result.error
                    if result.ok { text = ""; adjusting = false }
                }
            } catch { failure = error.localizedDescription }
        }
    }

    public var body: some View {
        #if os(iOS)
        InlineApprovalWidget(work: work, adjusting: $adjusting, text: $text, failure: failure, answer: answer)
        #else
        VStack(alignment: .leading, spacing: 6) {
            switch work.pendingQuestion {
            case .choiceInput(let question):
                Label(question.title, systemImage: "diamond.fill").fontWeight(.medium).foregroundStyle(style.warn)
                ForEach(question.summary.indices, id: \.self) { i in
                    Text(question.summary[i]).foregroundStyle(style.muted).lineLimit(3)
                }
                if adjusting {
                    TextField(lang("附言调整", "Adjust instructions"), text: $text, axis: .vertical).lineLimit(1...4)
                    HStack {
                        Button(lang("提交调整", "Apply changes")) {
                            answer(.choiceInput(.feedback(.init(requestId: question.requestId, text: text))))
                        }.disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button(lang("取消", "Cancel")) { adjusting = false; text = "" }
                    }
                } else {
                    HStack {
                        Button(lang("批准", "Approve")) { answer(.choiceInput(.approve(.init(requestId: question.requestId)))) }
                            .buttonStyle(.plain).padding(.horizontal, 10).frame(height: 24)
                            .background(style.brand, in: .rect(cornerRadius: 5)).foregroundStyle(style.onAccent)
                        Button(lang("调整…", "Adjust…")) { adjusting = true }
                            .buttonStyle(.plain).padding(.horizontal, 10).frame(height: 24)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(style.hairline, lineWidth: 0.5))
                    }
                }
            case .secretAuth(let question):
                Text(question.command).lineLimit(2)
                if !store.isRemote && work.origin?.isRemote != true {
                    SecureField(lang("密码", "Password"), text: $password)
                    HStack {
                        Button(lang("授权", "Authorize")) { answer(.secretAuth(.init(requestId: question.requestId, secret: password))) }
                            .disabled(password.isEmpty)
                        Button(lang("取消", "Cancel")) { answer(.secretAuth(.init(requestId: question.requestId, cancelled: true))) }
                    }
                } else { Text(lang("请在本机授权", "Authorize on the host Mac")) }
            case nil: EmptyView()
            }
            if let failure { Text(failure).foregroundStyle(style.danger) }
        }.font(.system(size: 12)).onDisappear { password = "" }
            .onChange(of: work.pendingQuestion) { _, _ in
                password = ""
                text = ""
                failure = nil
                adjusting = false
            }
        #endif
    }
}
