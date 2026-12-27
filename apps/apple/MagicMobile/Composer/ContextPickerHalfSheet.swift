import SwiftUI
import MagicKit

struct ContextPickerHalfSheet: View {
    let store: CompanionStore
    let draft: MobileDraft
    let nodeId: String?
    let workspace: String?
    @Environment(\.magicLanguage) private var lang
    let session: String?

    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var files = [PathCatalogRow]()
    @State private var skills = [SkillCatalogRow]()
    @State private var note: String?

    var body: some View {
        MobileContextPicker(draft: draft, files: files, skills: skills, query: $query,
                            note: note, compact: session.map { id in { compact(id) } })
            .task(id: query) {
                guard let workspace else { note = lang("请先选择工作区", "Select a workspace first"); return }
                do {
                    let response = try await store.rpc(.companionPathsList(.init(request: UUID().uuidString,
                        nodeId: nodeId, query: query, workspace: workspace, session: session)))
                    files = response.paths?.rows ?? []
                    note = response.paths?.note
                } catch { if !Task.isCancelled { note = error.localizedDescription } }
            }
            .task {
                guard let workspace else { return }
                do {
                    let response = try await store.rpc(.companionSkillsList(.init(request: UUID().uuidString,
                        nodeId: nodeId, workspace: workspace, session: session)))
                    skills = response.skills?.skills ?? []
                    if let message = response.skills?.note { note = message }
                } catch { if !Task.isCancelled { note = error.localizedDescription } }
            }
    }

    private func compact(_ id: String) {
        Task {
            do {
                _ = try await store.rpc(.companionCompact(.init(request: UUID().uuidString, nodeId: nodeId, session: id)))
                dismiss()
            } catch { note = error.localizedDescription }
        }
    }
}

struct MobileContextPicker: View {
    let draft: MobileDraft
    let files: [PathCatalogRow]
    let skills: [SkillCatalogRow]
    @Binding var query: String
    var note: String?
    var compact: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.magicLanguage) private var lang
    @Environment(\.magicStyle) private var style
    @State private var capabilities = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Picker(lang("选择上下文", "Select context"), selection: $capabilities) {
                    Text(lang("工作区文件", "Workspace Files")).tag(false)
                    Text(lang("能力与技能", "Capabilities & Skills")).tag(true)
                }.pickerStyle(.segmented)
                Spacer(minLength: 0)
                Button(lang("关闭", "Close")) { dismiss() }
                    .padding(.horizontal, 10).frame(height: 28)
                    .background(style.elevated, in: RoundedRectangle(cornerRadius: 8))
            }.padding(.horizontal, 16).padding(.top, 20).padding(.bottom, 10)
            style.hairline.frame(height: 0.5)
            if let note { Text(note).foregroundStyle(style.muted).padding(10) }
            if capabilities { skillGrid } else { fileList }
        }
        .font(.system(size: 12, weight: .medium)).buttonStyle(.plain)
        .foregroundStyle(style.primary).background(style.bg)
        .presentationBackground(style.bg)
    }

    private var fileList: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").font(.system(size: 13)).foregroundStyle(style.muted)
                TextField(lang("搜索远端工作区文件…", "Search remote workspace files…"), text: $query)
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
        }
    }

    private var skillGrid: some View {
        ScrollView {
            LazyVGrid(columns: [.init(.flexible()), .init(.flexible())], spacing: 10) {
                ForEach(MobileCapability.allCases, id: \.self) { mode in
                    if mode != .compact || compact != nil {
                        card(.capability(mode), detail: mode.detail(lang))
                    }
                }
                ForEach(skills, id: \.path) { skill in card(.skill(skill), detail: skill.description) }
            }.padding(14)
        }
    }

    private func card(_ item: MobileAttachment, detail: String) -> some View {
        let active = draft.attachments.contains(item)
        return Button {
            if item == .capability(.compact) { compact?() }
            else { draft.toggle(item) }
        } label: {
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
