import SwiftUI

public extension AttentionItem {
    func showsInlineDetail(alongside question: QuestionRequest?) -> Bool {
        if case .choiceInput(let prompt) = question, fact == "question:\(prompt.requestId)" { return false }
        return source?.entry == nil && (unread || kind == .failed)
    }
}

extension CompanionStore {
    public func answer(_ value: QuestionAnswer, nodeId: String?) async throws {
        guard let identity else { throw URLError(.notConnectedToInternet) }
        let response = try await call(.nativeQuestionAnswer(.init(request: UUID().uuidString,
            serviceInstance: identity.serviceInstance, nodeId: nodeId, answer: value)))
        if case .nativeActionResult(let result) = response, let error = result.error { throw CompanionFailure(error) }
    }
}

public struct ApprovalView: View {
    let work: NativeWork
    let store: CompanionStore
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    // nil 显示审批选项，空串表示刚刚开始写附言。认证输入只在当前视图内保留。
    private var feedback: Binding<String?> {
        guard case .choiceInput(let question) = work.pendingQuestion else { return .constant(nil) }
        let key = question.feedbackKey, drafts = store.feedback
        return Binding(get: { drafts.entries[key] }, set: { drafts.entries[key] = $0 })
    }
    #if os(macOS)
    @State private var password = ""
    @FocusState private var editingFeedback: Bool
    #endif
    @State private var failure = TransientNotice()
    @State private var answering = false

    public init(work: NativeWork, store: CompanionStore) {
        self.work = work
        self.store = store
    }

    private func answer(_ value: QuestionAnswer) {
        #if os(macOS)
        password = ""
        #endif
        answering = true
        failure.clear()
        Task {
            defer { answering = false }
            do {
                try await store.answer(value, nodeId: work.origin?.nodeId)
                feedback.wrappedValue = nil
            } catch { failure.show(error.localizedDescription, isError: true) }
        }
    }

    public var body: some View {
        prompt.disabled(answering)
            .onChange(of: work.pendingQuestion) {
                failure.clear()
                #if os(macOS)
                password = ""
                #endif
            }
            .onChange(of: feedback.wrappedValue != nil) { failure.clear() }
    }

    private var prompt: some View {
        #if os(iOS)
        InlineApprovalWidget(work: work, feedback: feedback, failure: failure.text, answer: answer)
        #else
        VStack(alignment: .leading, spacing: 6) {
            if let origin = work.origin, origin.isRemote || store.isRemote {
                Text(origin.nodeName).font(.caption).foregroundStyle(style.muted)
            }
            switch work.pendingQuestion {
            case .choiceInput(let question):
                Label(question.title, systemImage: "diamond.fill").fontWeight(.medium).foregroundStyle(style.warn)
                details(question.summary.joined(separator: "\n")).foregroundStyle(style.muted)
                if let text = Binding(feedback) {
                    TextField(lang("附言调整", "Adjust instructions"), text: text, axis: .vertical).lineLimit(1...4)
                        .focused($editingFeedback)
                    HStack {
                        Button(lang("发送反馈", "Send Feedback")) {
                            answer(.choiceInput(.feedback(.init(requestId: question.requestId, text: text.wrappedValue))))
                        }.disabled(text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button(lang("返回", "Back")) { feedback.wrappedValue = nil }
                    }
                } else {
                    HStack {
                        Button(lang("批准", "Approve")) { answer(.choiceInput(.approve(.init(requestId: question.requestId)))) }
                            .buttonStyle(.plain).padding(.horizontal, 10).frame(height: 24)
                            .background(style.brand, in: .rect(cornerRadius: 5)).foregroundStyle(style.onAccent)
                        Button(lang("附言调整…", "Modify with Feedback")) { feedback.wrappedValue = ""; editingFeedback = true }
                            .buttonStyle(.plain).padding(.horizontal, 10).frame(height: 24)
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(style.hairline, lineWidth: 0.5))
                    }
                }
            case .secretAuth(let question):
                details(question.command)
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
            if let failure = failure.text { Text(failure).foregroundStyle(style.danger) }
        }.font(.system(size: 12)).onDisappear { password = "" }
        #endif
    }

    #if os(macOS)
    private func details(_ text: String) -> some View {
        let content = Text(text).textSelection(.enabled)
        return ViewThatFits(in: .vertical) {
            content.fixedSize(horizontal: false, vertical: true)
            ScrollView { content.frame(maxWidth: .infinity, alignment: .leading) }
        }
    }
    #endif
}
