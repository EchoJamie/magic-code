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
    private let onPatch: ((FilePatch) -> Void)?
    public init(blocks: [RichBlock], onPatch: ((FilePatch) -> Void)? = nil) {
        self.onPatch = onPatch
        self.blocks = blocks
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
    }
}

struct CopyCode: View {
    @Environment(\.magicLanguage) private var lang
    @State private var confirmation = TransientNotice()
    var text: () -> String

    var body: some View {
        Button {
            #if os(macOS)
            NSPasteboard.general.clearContents()
            guard NSPasteboard.general.setString(text(), forType: .string) else { return }
            #else
            UIPasteboard.general.string = text()
            #endif
            confirmation.show(lang("已复制", "Copied"))
        } label: {
            ZStack {
                Label(lang("已复制", "Copied"), systemImage: "checkmark").hidden()
                Label(confirmation.text ?? lang("复制", "Copy"), systemImage: confirmation.text == nil ? "doc.on.doc" : "checkmark")
            }.fixedSize().inspectorControl()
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
            }.font(.system(size: 12)).padding(.horizontal, 8).frame(minHeight: 32).background(style.elevated)
            ScrollView(.horizontal) {
                Text(code.lines.enumerated().reduce(into: AttributedString()) { result, item in
                    if item.offset > 0 { result += AttributedString("\n") }
                    result += style.code(item.element)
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

    // 横向滚动时 Grid 按理想尺寸排版，测量和放置文字必须使用相同的换行宽度。
    private struct Cell: Layout {
        let textProposal = ProposedViewSize(width: 210, height: nil)

        func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
            subviews[0].sizeThatFits(textProposal)
        }

        func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
            subviews[0].place(at: bounds.origin, proposal: textProposal)
        }
    }

    var grid: some View {
        Grid(alignment: .topLeading, horizontalSpacing: 16, verticalSpacing: 8) {
            ForEach(rows.indices, id: \.self) { i in
                GridRow {
                    ForEach(rows[i].indices, id: \.self) { j in
                        Cell { Text(style.inline(rows[i][j])) }
                    }
                }.foregroundStyle(i == 0 ? style.muted : style.secondary)
                style.hairline.frame(height: 0.5).gridCellUnsizedAxes(.horizontal)
            }
        }.font(.system(size: 12)).textSelection(.enabled)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            ScrollView(.horizontal) { grid }
            Button { inspecting = true } label: {
                Image(systemName: "arrow.up.left.and.arrow.down.right").padding(4).inspectorControl()
            }.buttonStyle(.plain).foregroundStyle(style.muted).accessibilityLabel(lang("展开表格", "Expand table"))
        }
            .richInspector(isPresented: $inspecting) {
                VStack {
                    Button { inspecting = false } label: { Text(lang("关闭", "Close")).inspectorControl() }
                        .frame(maxWidth: .infinity, alignment: .trailing)
                    ScrollView([.vertical, .horizontal]) { grid }
                }.padding().foregroundStyle(style.primary).background(style.bg)
                #if os(macOS)
                .frame(minWidth: 640, minHeight: 420)
                #endif
            }
    }
}

extension View {
    func inspectorControl() -> some View {
        #if os(iOS)
        frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        #else
        self
        #endif
    }

    func richInspector<Content: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
        #if os(iOS)
        fullScreenCover(isPresented: isPresented, content: content)
        #else
        sheet(isPresented: isPresented, content: content)
        #endif
    }
}
