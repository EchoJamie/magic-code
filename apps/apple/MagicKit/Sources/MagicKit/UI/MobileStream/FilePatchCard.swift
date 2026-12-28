#if os(iOS)
import SwiftUI

extension FilePatch {
    var previewLines: ArraySlice<RichDiffLine> {
        let start = lines.firstIndex { $0.kind == .add || $0.kind == .del } ?? 0
        return lines[start...].prefix { $0.kind != .meta && $0.kind != .hunk }.prefix(3)
    }
}

struct FilePatchCard: View {
    let patch: FilePatch
    let onPatch: (FilePatch) -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang

    var body: some View {
        Button { onPatch(patch) } label: {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "doc.text").foregroundStyle(style.brand)
                    VStack(alignment: .leading, spacing: 2) {
                        let path = (patch.path ?? "Diff") as NSString
                        Text(path.lastPathComponent).font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .truncationMode(.middle)
                        if !path.deletingLastPathComponent.isEmpty {
                            Text(path.deletingLastPathComponent).font(.system(size: 12.5)).foregroundStyle(style.muted)
                        }
                    }.lineLimit(1)
                    Spacer(minLength: 0)
                    HStack(spacing: 6) {
                        if let added = patch.added { Text("+\(Int(added))").foregroundStyle(style.ok) }
                        if let removed = patch.removed { Text("−\(Int(removed))").foregroundStyle(style.danger) }
                    }.font(.system(size: 12, design: .monospaced)).padding(.horizontal, 8).padding(.vertical, 3)
                        .background(style.bg, in: .rect(cornerRadius: 6))
                    HStack(spacing: 3) {
                        Text(patch.truncated == true ? lang("预览变更", "Preview Diff") : lang("查看变更", "View Diff"))
                        Image(systemName: "chevron.right")
                    }.font(.system(size: 12.5, weight: .medium)).foregroundStyle(style.brand).fixedSize()
                }.padding(.horizontal, 12).padding(.vertical, 10)
                style.hairline.frame(height: 0.5)
                ForEach(patch.previewLines.indices, id: \.self) { index in
                    let line = patch.lines[index]
                    let added = line.kind == .add
                    let removed = line.kind == .del
                    HStack(spacing: 10) {
                        (added ? style.ok : removed ? style.danger : .clear).frame(width: 3)
                        Text(style.code(line.tokens)).font(.system(size: 12, design: .monospaced))
                            .lineLimit(1).padding(.trailing, 10)
                    }.frame(maxWidth: .infinity, alignment: .leading).frame(height: 20)
                        .background(added ? style.diffAdd : removed ? style.diffDel : .clear)
                }
            }.agentCard(style).contentShape(Rectangle())
        }
    }
}

public struct MobileDiffInspector: View {
    let patch: FilePatch
    let onLine: ((RichDiffLine) -> Void)?
    let onClose: () -> Void
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @State private var wrap = false
    @State private var expanded = false
    @Environment(\.horizontalSizeClass) private var sizeClass

    public init(patch: FilePatch, onLine: ((RichDiffLine) -> Void)?, onClose: @escaping () -> Void) {
        self.patch = patch
        self.onLine = onLine
        self.onClose = onClose
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(((patch.path ?? "Diff") as NSString).lastPathComponent)
                        .font(.system(size: 13, weight: .semibold, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                    Text(onLine == nil ? lang("正在发送…", "Sending…") : lang("轻点代码行即可引用", "Tap a line to quote it"))
                        .font(.system(size: 12.5)).foregroundStyle(style.muted)
                }
                Spacer(minLength: 0)
                CopyCode { patch.copyText }.labelStyle(.iconOnly)
                if sizeClass == .regular {
                    Button { expanded = true } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right").inspectorControl()
                    }.accessibilityLabel(lang("展开对比", "Expand Diff"))
                }
                Button { wrap.toggle() } label: {
                    Text(lang("折行", "Wrap")).foregroundStyle(wrap ? style.brand : style.secondary)
                        .padding(.horizontal, 9).frame(height: 30)
                        .background(wrap ? style.selected : style.elevated, in: .rect(cornerRadius: 8))
                        .inspectorControl()
                }
                .accessibilityAddTraits(wrap ? .isSelected : [])
                Button(action: onClose) {
                    Text(lang("关闭", "Close")).padding(.horizontal, 10).frame(height: 30)
                        .background(style.elevated, in: .rect(cornerRadius: 8))
                        .inspectorControl()
                }
            }.font(.system(size: 13, weight: .medium)).buttonStyle(.plain)
                .padding(.horizontal, 16).padding(.vertical, 7)
            style.hairline.frame(height: 0.5)
            ScrollView {
                UnifiedAndSplitDiffView(patch: patch, wrap: wrap, showHeader: false, onLine: onLine)
            }
        }
        .foregroundStyle(style.primary).background(style.bg)
        .fullScreenCover(isPresented: $expanded) {
            VStack {
                Button { expanded = false } label: { Text(lang("关闭", "Close")).inspectorControl() }
                ScrollView {
                    UnifiedAndSplitDiffView(patch: patch, wrap: wrap, onLine: onLine.map { attach in
                        { line in expanded = false; attach(line) }
                    })
                }
            }.background(style.bg)
        }
    }
}
#endif
