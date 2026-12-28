import SwiftUI
import MagicKit

struct ContextPickerHalfSheet: View {
    let store: CompanionStore
    let draft: MobileDraft
    let nodeId: String?
    let workspace: String?
    let session: String?

    @Environment(\.magicLanguage) private var lang
    @Environment(\.dismiss) private var dismiss
    @Environment(\.magicStyle) private var style
    @State private var query = ""
    @State private var files = [PathCatalogRow]()
    @State private var skills = [SkillCatalogRow]()
    @State private var loading = true
    @State private var note: String?
    @State private var capabilities = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Picker(lang("选择上下文", "Select context"), selection: $capabilities) {
                    Text(lang("工作区文件", "Workspace Files")).tag(false)
                    Text(lang("能力与技能", "Capabilities & Skills")).tag(true)
                }.pickerStyle(.segmented)
                Spacer(minLength: 0)
                Button { dismiss() } label: {
                    Text(lang("关闭", "Close")).padding(.horizontal, 10).frame(height: 28)
                        .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
            }.padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 2)
            style.hairline.frame(height: 0.5)
            if let note { Text(note).foregroundStyle(style.muted).padding(10) }
            if capabilities { skillGrid } else { fileList }
        }
        .font(.system(size: 12, weight: .medium)).buttonStyle(.plain)
        .foregroundStyle(style.primary).background(style.bg)
        .presentationBackground(style.bg)
        .task(id: capabilities ? nil : query) {
            files = []
            skills = []
            note = nil
            loading = true
            defer { if !Task.isCancelled { loading = false } }
            guard let workspace else { note = lang("请先选择工作区", "Select a workspace first"); return }
            let id = UUID().uuidString
            let request: CompanionRequest = capabilities
                ? .companionSkillsList(.init(request: id, nodeId: nodeId, workspace: workspace, session: session))
                : .companionPathsList(.init(request: id, nodeId: nodeId, query: query, workspace: workspace, session: session))
            do {
                let response = try await store.rpc(request)
                try Task.checkCancellation()
                files = response.paths?.rows ?? []
                skills = response.skills?.skills ?? []
                note = response.paths?.note ?? response.skills?.note
            } catch { if !Task.isCancelled { note = error.localizedDescription } }
        }
    }

    private var fileList: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").font(.system(size: 13)).foregroundStyle(style.muted)
                let placeholder = lang("搜索远端工作区文件…", "Search remote workspace files…")
                TextField(placeholder, text: $query, prompt: Text(placeholder).foregroundStyle(style.muted))
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
            }
            .padding(.horizontal, 10).frame(height: 32)
            .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(style.hairline, lineWidth: 0.5))
            .padding(.horizontal, 16).padding(.vertical, 10)
            style.hairline.frame(height: 0.5)
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(files, id: \.path) { row in
                        let item = MobileAttachment.file(row)
                        let checked = draft.attachments.contains(item)
                        Button { draft.toggle(item) } label: {
                            HStack(spacing: 10) {
                                Image(systemName: item.icon).font(.system(size: 15)).foregroundStyle(style.brand)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.label(lang)).fontDesign(.monospaced)
                                    Text((row.display as NSString).deletingLastPathComponent)
                                        .foregroundStyle(style.muted).truncationMode(.middle)
                                }.lineLimit(1)
                                Spacer(minLength: 2)
                                RoundedRectangle(cornerRadius: 6).fill(checked ? style.brand : style.elevated)
                                    .frame(width: 20, height: 20)
                                    .overlay {
                                        if checked { Image(systemName: "checkmark").foregroundStyle(style.onAccent) }
                                        else { RoundedRectangle(cornerRadius: 6).strokeBorder(style.hairline, lineWidth: 0.5) }
                                    }
                            }.padding(.horizontal, 16).frame(height: 54).contentShape(Rectangle())
                        }.accessibilityAddTraits(checked ? .isSelected : [])
                        style.hairline.frame(height: 0.5)
                    }
                }
            }.scrollDismissesKeyboard(.interactively)
                .overlay {
                    if loading { ProgressView() }
                    else if files.isEmpty && note == nil {
                        Text(query.isEmpty ? lang("暂无文件", "No files") : lang("没有匹配的文件", "No matching files"))
                            .foregroundStyle(style.muted)
                    }
                }
        }
    }

    private var skillGrid: some View {
        ScrollView {
            LazyVGrid(columns: [.init(.flexible()), .init(.flexible())], spacing: 10) {
                ForEach(MobileCapability.allCases, id: \.self) { mode in
                    if mode != .compact || session != nil {
                        card(.capability(mode), detail: mode.detail(lang))
                    }
                }
                ForEach(skills, id: \.path) { skill in card(.skill(skill), detail: skill.description) }
            }.padding(14)
        }
    }

    private func card(_ item: MobileAttachment, detail: String) -> some View {
        let active = draft.attachments.contains(item)
        return Button { draft.toggle(item) } label: {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Image(systemName: item.icon).font(.system(size: 15))
                    Spacer()
                    if active { Image(systemName: "checkmark") }
                }.foregroundStyle(style.brand)
                Text(item.label(lang)).fontWeight(.semibold).lineLimit(1)
                if case .skill(let skill) = item {
                    Text(skill.label).foregroundStyle(style.muted).lineLimit(1).truncationMode(.middle)
                }
                Text(detail).foregroundStyle(style.muted).lineLimit(2, reservesSpace: true)
            }.padding(12)
            .background(active ? style.selected : style.elevated, in: RoundedRectangle(cornerRadius: 12))
        }.accessibilityAddTraits(active ? .isSelected : [])
    }
}
