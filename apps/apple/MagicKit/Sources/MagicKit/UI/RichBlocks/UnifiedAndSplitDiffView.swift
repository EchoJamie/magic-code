import SwiftUI

extension FilePatch {
    var copyText: String {
        lines.map { line in
            let prefix = switch line.kind {
            case .add: "+"
            case .del: "-"
            // 整文件写入也使用 context 行，只有差异块需要还原行首标记。
            case .context where added != nil: " "
            default: ""
            }
            return prefix + line.tokens.map(\.text).joined()
        }.joined(separator: "\n")
    }
}

public struct UnifiedAndSplitDiffView: View {
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var width: CGFloat = 0
    @State private var split = false
    @State private var expanded = false
    private let patch: FilePatch
    private let wrap: Bool
    private let showHeader: Bool
    private let onLine: ((RichDiffLine) -> Void)?

    public init(patch: FilePatch, wrap: Bool = false, showHeader: Bool = true, onLine: ((RichDiffLine) -> Void)? = nil) {
        self.patch = patch
        self.wrap = wrap
        self.showHeader = showHeader
        self.onLine = onLine
    }

    var compact: Bool { width < 720 }
    var sideBySide: Bool { split && !compact }

    private var header: some View {
        HStack {
            Text(patch.path ?? "Diff").lineLimit(1).truncationMode(.middle)
            if let n = patch.added { Text("+\(Int(n))").foregroundStyle(style.ok) }
            if let n = patch.removed { Text("−\(Int(n))").foregroundStyle(style.danger) }
            Spacer()
            if !compact {
                Picker("Diff", selection: $split) {
                    Text(lang("统一", "Unified")).tag(false)
                    Text(lang("并排", "Split")).tag(true)
                }.pickerStyle(.segmented).labelsHidden().fixedSize()
            }
            #if os(macOS)
            if compact {
                Button { expanded = true } label: { Image(systemName: "arrow.up.left.and.arrow.down.right") }
                    .buttonStyle(.plain).help(lang("展开对比", "Expand Diff"))
                    .sheet(isPresented: $expanded) {
                        VStack {
                            ScrollView { UnifiedAndSplitDiffView(patch: patch, wrap: wrap, onLine: onLine) }
                            Button(lang("完成", "Done")) { expanded = false }.keyboardShortcut(.cancelAction)
                        }.padding().frame(minWidth: 800, minHeight: 520).background(style.bg)
                    }
            }
            #endif
            CopyCode { patch.copyText }.foregroundStyle(style.muted)
        }.padding(.horizontal, 10).frame(minHeight: 32).background(style.elevated)
    }

    @ViewBuilder private func cell(_ line: RichDiffLine, number: Double?) -> some View {
        let added = line.kind == .add
        let removed = line.kind == .del
        let paint = added ? style.ok : removed ? style.danger : Color.clear
        let fill = added ? style.diffAdd : removed ? style.diffDel : line.kind == .hunk ? style.elevated : style.bg
        if line.kind == .hunk || line.kind == .meta {
            Text(style.code(line.tokens)).padding(.vertical, 6).padding(.horizontal, 12)
                .frame(width: width > 0 ? width / (sideBySide ? 2 : 1) : nil, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading).background(fill)
        } else {
            HStack(alignment: .top, spacing: 0) {
                paint.frame(width: 3)
                if !compact && !sideBySide { gutter(line.oldLine) }
                #if os(iOS)
                gutter(number, prefix: added ? "+" : removed ? "−" : "")
                #else
                gutter(number)
                Text(added ? "+" : removed ? "−" : " ").foregroundStyle(paint).frame(width: 14)
                #endif
                Text(style.code(line.tokens, changed: added ? style.diffAddStrong : style.diffDelStrong))
                    .fixedSize(horizontal: !wrap && !sideBySide, vertical: true)
                    .padding(.horizontal, 4)
            }
            .frame(minHeight: onLine == nil ? 18 : 24, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill).contentShape(Rectangle()).onTapGesture { onLine?(line) }
        }
    }

    private func gutter(_ number: Double?, prefix: String = "") -> some View {
        Text(number.map { prefix + String(Int($0)) } ?? "").font(.system(size: 11, design: .monospaced))
            .foregroundStyle(style.subtle).frame(width: 34, alignment: .trailing)
    }

    @ViewBuilder private var rows: some View {
        if sideBySide {
            let groups = Dictionary(grouping: patch.lines, by: \.row)
            LazyVStack(spacing: 0) {
                ForEach(groups.keys.sorted(), id: \.self) { key in
                    let pair = groups[key]!
                    HStack(alignment: .top, spacing: 0) {
                        if let old = pair.first(where: { $0.kind != .add }) { cell(old, number: old.oldLine) }
                        else { style.bg.frame(maxWidth: .infinity) }
                        style.hairline.frame(width: 0.5)
                        if let new = pair.first(where: { $0.kind != .del }) { cell(new, number: new.newLine) }
                        else { style.bg.frame(maxWidth: .infinity) }
                    }.frame(minHeight: 18)
                }
            }
        } else if wrap {
            LazyVStack(alignment: .leading, spacing: 0) { unifiedLines }
        } else {
            // 横向滚动需要整段的实际宽度，首行可能很短。
            ScrollView(.horizontal) {
                VStack(alignment: .leading, spacing: 0) { unifiedLines }
                    .frame(minWidth: width, alignment: .leading)
            }
        }
    }

    private var unifiedLines: some View {
        ForEach(patch.lines.indices, id: \.self) { index in
            let line = patch.lines[index]
            cell(line, number: compact ? line.newLine ?? line.oldLine : line.newLine)
        }
    }

    public var body: some View {
        VStack(spacing: 0) {
            if showHeader { header }
            if patch.truncated == true {
                Text(lang("变更过大，仅显示部分内容", "Large diff · Showing a partial preview"))
                    .font(.caption).foregroundStyle(style.muted).padding(8)
            }
            #if os(iOS)
            if !showHeader && !compact {
                Picker("Diff", selection: $split) {
                    Text(lang("统一", "Unified")).tag(false)
                    Text(lang("并排", "Split")).tag(true)
                }.pickerStyle(.segmented).padding(8)
            }
            #endif
            rows
        }
        .font(.system(size: 12, design: .monospaced))
        .background(style.bg)
        .clipShape(.rect(cornerRadius: showHeader ? 8 : 0))
        .overlay {
            if showHeader { RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5) }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}
