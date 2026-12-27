import MagicKit
import SwiftUI

struct MemoryReader: View {
    let store: CompanionStore
    let target: DesktopTarget
    let root: NoteState
    @Environment(\.dismiss) private var dismiss
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var pages: [CompanionResponseNativeMemoryResult] = []
    @State private var sourceRequest: CompanionRequestNativeMemorySource?
    @State private var failure: String?
    @State private var busy = false

    private var note: NoteState { pages.last?.notes ?? root }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button { pages.removeLast(); failure = nil } label: { Image(systemName: "chevron.left") }
                    .disabled(pages.isEmpty).accessibilityLabel(lang("返回", "Back"))
                Menu("MEMORY.md") {
                    ForEach(root.files, id: \.self) { path in
                        Button(path) { read(path) }
                    }
                }.fixedSize()
                Spacer()
                Button(lang("关闭", "Close")) { dismiss() }.keyboardShortcut(.cancelAction)
            }.padding(12).desktopRule(style.hairline)
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let material = pages.last?.material {
                        Text("\(material.speaker) · \(material.kind) · \(material.source.session)#\(Int(material.source.entry))")
                            .foregroundStyle(style.muted)
                        Text(material.text).textSelection(.enabled)
                        if let offset = material.next, var request = sourceRequest {
                            Button(lang("下一页", "Next page")) {
                                request.request = UUID().uuidString
                                request.source.offset = offset
                                fetch(.nativeMemorySource(request))
                            }
                        }
                    } else if let page = note.page {
                        Text("\(page.path) · \(Int(page.from))–\(Int(page.through)) / \(Int(page.totalLines))")
                            .foregroundStyle(style.muted).textSelection(.enabled).help(page.absolute)
                        Text(page.text).font(.system(size: 14)).lineSpacing(4).textSelection(.enabled)
                        ForEach(page.links.indices, id: \.self) { index in
                            link(page.links[index], page: page)
                        }
                        if let next = page.next {
                            Button(lang("下一页", "Next page")) { read(page.path, from: next, cursor: page.cursor) }
                        }
                    } else {
                        Text(lang("此页已更改或不存在，请从目录重新选择。", "Page changed or missing. Choose a file again."))
                    }
                    if let failure { Text(failure).foregroundStyle(style.danger).textSelection(.enabled) }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(18)
            }.id(pages.count)
        }.frame(width: 640, height: 480).background(style.bg).disabled(busy)
    }

    @ViewBuilder
    private func link(_ link: NoteLink, page: NotePage) -> some View {
        switch link {
        case .note(let note):
            Button(note.label) { read(note.path) }
        case .source(let ref):
            Button(ref.label) {
                let request = CompanionRequestNativeMemorySource(request: UUID().uuidString, session: target.id,
                    nodeId: target.nodeId, source: ref.source, path: ref.inputRef == nil ? page.path : nil, inputRef: ref.inputRef)
                fetch(.nativeMemorySource(request))
            }
        case .unavailable(let ref):
            Text("\(ref.label) · \(ref.target) · \(ref.reason)").foregroundStyle(style.muted).textSelection(.enabled)
        }
    }

    private func read(_ path: String, from: Double? = nil, cursor: String? = nil) {
        fetch(.nativeMemory(.init(request: UUID().uuidString, session: target.id, nodeId: target.nodeId,
                                 path: path, from: from, cursor: cursor)))
    }

    private func fetch(_ request: CompanionRequest) {
        busy = true
        Task {
            defer { busy = false }
            do {
                guard case .nativeMemoryResult(let result) = try await store.call(request) else { throw URLError(.badServerResponse) }
                failure = result.error
                if result.error == nil {
                    if case .nativeMemorySource(let source) = request { sourceRequest = source }
                    pages.append(result)
                }
            } catch { failure = error.localizedDescription }
        }
    }
}
