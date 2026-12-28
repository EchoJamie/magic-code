import MagicKit
import SwiftUI

// 使用系统编辑器的同一组选区坐标，收起键盘后仍显示下一段听写的落点。
struct DraftEditor: UIViewRepresentable {
    let draft: MobileDraft
    @Binding var focused: Bool
    @Environment(\.magicStyle) private var style

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.font = .systemFont(ofSize: 15)
        view.textContainer.lineFragmentPadding = 0
        view.textContainerInset = UIEdgeInsets(top: 11, left: 0, bottom: 7, right: 0)
        let selection = UITextSelectionDisplayInteraction(textInput: view, delegate: context.coordinator)
        view.addInteraction(selection)
        context.coordinator.selection = selection
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        if !focused && view.isFirstResponder { view.resignFirstResponder() }
        view.textColor = UIColor(style.primary)
        view.tintColor = UIColor(style.brand)
        let coordinator = context.coordinator
        view.delegate = nil
        if view.text != draft.text { view.text = draft.text }
        if view.selectedRange != draft.selection {
            view.selectedRange = draft.selection
            view.scrollRangeToVisible(draft.selection)
        }
        view.delegate = coordinator
        coordinator.selection?.isActivated = !focused && !draft.text.isEmpty
        coordinator.selection?.setNeedsSelectionUpdate()
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, let font = uiView.font else { return nil }
        let insets = uiView.textContainerInset
        let height = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        return CGSize(width: width, height: min(height, ceil(5 * font.lineHeight) + insets.top + insets.bottom))
    }

    final class Coordinator: NSObject, UITextViewDelegate, UITextSelectionDisplayInteractionDelegate {
        let editor: DraftEditor
        weak var selection: UITextSelectionDisplayInteraction?

        init(_ editor: DraftEditor) { self.editor = editor }

        func textViewDidBeginEditing(_ textView: UITextView) { editor.focused = true }
        func textViewDidEndEditing(_ textView: UITextView) { editor.focused = false }

        func textViewDidChange(_ textView: UITextView) {
            editor.draft.edit(textView.text, selection: textView.selectedRange)
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            if textView.isFirstResponder && textView.text == editor.draft.text {
                editor.draft.selection = textView.selectedRange
            }
        }
    }
}
