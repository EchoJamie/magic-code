import SwiftUI

extension MagicStyle {
    func inline(_ spans: [RichSpan]) -> AttributedString {
        var result = AttributedString()
        for span in spans {
            var run = AttributedString(span.text)
            if span.bold == true { run.inlinePresentationIntent = .stronglyEmphasized }
            if span.italic == true { run.inlinePresentationIntent = (run.inlinePresentationIntent ?? []).union(.emphasized) }
            if span.strike == true { run.strikethroughStyle = .single }
            if span.code == true {
                run.font = .system(size: 13, design: .monospaced)
                run.backgroundColor = badge
            }
            if let href = span.href { run.link = URL(string: href) }
            if let evidence = span.evidenceRef {
                var link = URLComponents()
                link.scheme = "magic-evidence"
                link.host = "source"
                link.queryItems = [.init(name: "session", value: evidence.sessionId), .init(name: "entry", value: String(Int(evidence.entryId)))]
                run.link = link.url
                run.backgroundColor = badge
            }
            if span.code == true || run.link != nil { run.foregroundColor = ref }
            result += run
        }
        return result
    }

    func code(_ tokens: [RichToken], changed: Color? = nil) -> AttributedString {
        var result = AttributedString()
        for token in tokens {
            var part = AttributedString(token.text)
            part.foregroundColor = syntax(token.role)
            if token.changed == true { part.backgroundColor = changed }
            result += part
        }
        return result
    }
}

public struct RichBlockView: View {
    @Environment(\.magicStyle) private var style
    private let blocks: [RichBlock]
    private let onEvidence: ((EntryReference) -> Void)?
    private let onPatch: ((FilePatch) -> Void)?
    public init(blocks: [RichBlock], onEvidence: ((EntryReference) -> Void)? = nil, onPatch: ((FilePatch) -> Void)? = nil) {
        self.onPatch = onPatch
        self.blocks = blocks
        self.onEvidence = onEvidence
    }

    // 连续的正文共用一个 Text，保证跨段落选择与复制。
    private var sections: [Range<Int>] {
        var ranges: [Range<Int>] = []
        var start = 0
        for (index, block) in blocks.enumerated() {
            switch block {
            case .prose, .heading, .list, .callout: continue
            default:
                if start < index { ranges.append(start..<index) }
                ranges.append(index..<(index + 1))
                start = index + 1
            }
        }
        if start < blocks.count { ranges.append(start..<blocks.count) }
        return ranges
    }

    private func prose(_ range: Range<Int>) -> AttributedString {
        var text = AttributedString()
        for index in range {
            if index > range.lowerBound { text += AttributedString("\n\n") }
            switch blocks[index] {
            case .prose(let line): text += style.inline(line.spans)
            case .heading(let line):
                var value = style.inline(line.spans)
                value.font = .system(size: max(16, 22 - line.depth * 2), weight: .semibold)
                text += value
            case .list(let line):
                let mark = line.checked.map { $0 ? "☑" : "☐" } ?? line.ordinal.map { "\(Int($0))." } ?? "•"
                text += AttributedString(String(repeating: "    ", count: Int(line.depth)) + mark + " ") + style.inline(line.spans)
            case .callout(let line):
                var value = style.inline(line.spans)
                value.foregroundColor = style.secondary
                text += AttributedString("▏ ") + value
            default: break
            }
        }
        return text
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(sections, id: \.lowerBound) { range in
                switch blocks[range.lowerBound] {
                case .code(let code): CodeView(code: code)
                case .rule: style.hairline.frame(height: 0.5)
                case .diff(let diff):
                    #if os(iOS)
                    if let onPatch { FilePatchCard(patch: diff.patch, onPatch: onPatch) }
                    else { UnifiedAndSplitDiffView(patch: diff.patch) }
                    #else
                    UnifiedAndSplitDiffView(patch: diff.patch)
                    #endif
                case .table(let table): NativeTableGridView(rows: table.rows)
                case .diagram(let graph): DiagramCanvasView(diagram: graph.diagram)
                default:
                    Text(prose(range))
                        #if os(macOS)
                        .font(.system(size: 14))
                        #else
                        .font(.system(size: 15))
                        #endif
                        .lineSpacing(4).fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
        }
        .frame(maxWidth: 680, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            guard url.scheme == "magic-evidence" else { return .systemAction }
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
            if let session = items?.first(where: { $0.name == "session" })?.value,
               let entry = items?.first(where: { $0.name == "entry" })?.value.flatMap(Double.init) {
                onEvidence?(.init(sessionId: session, entryId: entry))
            }
            return .handled
        })
    }
}

struct CopyCode: View {
    @Environment(\.magicLanguage) private var lang
    var text: () -> String

    var body: some View {
        Button {
            #if os(macOS)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text(), forType: .string)
            #else
            UIPasteboard.general.string = text()
            #endif
        } label: {
            Label(lang("复制", "Copy"), systemImage: "doc.on.doc")
        }.buttonStyle(.plain)
    }
}

private struct CodeView: View {
    @Environment(\.magicStyle) private var style
    let code: RichBlockCode
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(code.language)
                Spacer()
                CopyCode { code.lines.map { $0.map(\.text).joined() }.joined(separator: "\n") }
            }.font(.system(size: 12)).padding(8).background(style.elevated)
            ScrollView(.horizontal) {
                Text(code.lines.map { style.code($0) }.reduce(into: AttributedString()) { result, line in
                    if !result.characters.isEmpty { result += AttributedString("\n") }
                    result += line
                }).font(.system(size: 12, design: .monospaced)).lineSpacing(3).textSelection(.enabled).padding(10)
            }
        }.background(style.bg).clipShape(.rect(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5))
    }
}

private struct NativeTableGridView: View {
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var inspecting = false
    let rows: [[[RichSpan]]]

    var grid: some View {
        Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
            ForEach(rows.indices, id: \.self) { i in
                GridRow {
                    ForEach(rows[i].indices, id: \.self) { j in
                        Text(style.inline(rows[i][j])).frame(maxWidth: 210, alignment: .leading)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }.foregroundStyle(i == 0 ? style.muted : style.secondary)
                style.hairline.frame(height: 0.5).gridCellUnsizedAxes(.horizontal)
            }
        }.font(.system(size: 12)).textSelection(.enabled)
    }

    var body: some View {
        ScrollView(.horizontal) { grid.padding(.trailing, 30) }
            .overlay(alignment: .topTrailing) {
                Button { inspecting = true } label: { Image(systemName: "arrow.up.left.and.arrow.down.right") }
                    .buttonStyle(.plain).foregroundStyle(style.muted).padding(4).background(style.bg)
                    .accessibilityLabel(lang("展开表格", "Expand table"))
            }
            .richInspector(isPresented: $inspecting) {
                VStack {
                    Button(lang("关闭", "Close")) { inspecting = false }.frame(maxWidth: .infinity, alignment: .trailing)
                    ScrollView([.vertical, .horizontal]) { grid }
                }.padding().foregroundStyle(style.primary).background(style.bg)
                #if os(macOS)
                .frame(minWidth: 640, minHeight: 420)
                #endif
            }
    }
}

extension View {
    func richInspector<Content: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        #if os(iOS)
        fullScreenCover(isPresented: isPresented, content: content)
        #else
        sheet(isPresented: isPresented, content: content)
        #endif
    }
}
