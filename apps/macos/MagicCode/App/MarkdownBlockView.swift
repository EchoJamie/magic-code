import AppKit
import SwiftUI

enum MarkdownBlock: Equatable {
    case prose(String)
    case code(language: String, code: String)

    static func parse(_ source: String) -> [MarkdownBlock] {
        let normalized = source
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var blocks: [MarkdownBlock] = []
        var proseBuffer: [String] = []
        var codeBuffer: [String] = []
        var codeLanguage = ""
        var inCode = false

        func flushProse() {
            let text = proseBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { blocks.append(.prose(text)) }
            proseBuffer.removeAll(keepingCapacity: true)
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if inCode {
                    blocks.append(.code(language: codeLanguage, code: codeBuffer.joined(separator: "\n")))
                    codeBuffer.removeAll(keepingCapacity: true)
                    codeLanguage = ""
                    inCode = false
                } else {
                    flushProse()
                    codeLanguage = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    inCode = true
                }
            } else if inCode {
                codeBuffer.append(line)
            } else {
                proseBuffer.append(line)
            }
        }

        if inCode {
            blocks.append(.code(language: codeLanguage, code: codeBuffer.joined(separator: "\n")))
        } else {
            flushProse()
        }
        return blocks
    }
}

struct MarkdownBlockView: View {
    let text: String
    var copyAction: ((String) -> Void)?

    private var blocks: [MarkdownBlock] { MarkdownBlock.parse(text) }

    var body: some View {
        if blocks.isEmpty {
            Text(text).font(.callout).lineSpacing(4).textSelection(.enabled)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                    switch block {
                    case .prose(let content):
                        proseView(content)
                    case .code(let language, let code):
                        codeCard(language: language, code: code)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func proseView(_ content: String) -> some View {
        let lines = content.components(separatedBy: "\n")
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                proseLineView(line)
            }
        }
    }

    @ViewBuilder
    private func proseLineView(_ line: String) -> some View {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("### ") {
            inlineText(String(trimmed.dropFirst(4))).font(.subheadline.weight(.semibold)).padding(.top, 2)
        } else if trimmed.hasPrefix("## ") {
            inlineText(String(trimmed.dropFirst(3))).font(.headline).padding(.top, 4)
        } else if trimmed.hasPrefix("# ") {
            inlineText(String(trimmed.dropFirst(2))).font(.title3.weight(.semibold)).padding(.top, 6)
        } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
            HStack(alignment: .top, spacing: 6) {
                Text("•").foregroundStyle(.secondary)
                inlineText(String(trimmed.dropFirst(2))).font(.callout).lineSpacing(4)
            }
        } else if trimmed.isEmpty {
            Spacer(minLength: 4)
        } else {
            inlineText(line).font(.callout).lineSpacing(4)
        }
    }

    private func inlineText(_ raw: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: raw,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            return Text(attributed)
        }
        return Text(raw)
    }

    private func codeCard(language: String, code: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
                Spacer()
                Button("复制", systemImage: "doc.on.doc") {
                    if let copyAction {
                        copyAction(code)
                    } else {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(code, forType: .string)
                    }
                }
                .buttonStyle(.borderless)
                .font(.caption)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(MagicStyle.subtle)

            Divider()

            ScrollView(.horizontal, showsIndicators: true) {
                Text(code.isEmpty ? " " : code)
                    .font(.system(.callout, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(MagicStyle.surface, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(MagicStyle.border))
    }
}
