import SwiftUI

extension CompanionStore {
    public func workspaceLabel(_ path: String?, nodeId: String?, name: String?) -> String {
        let folder = path.map { URL(fileURLWithPath: $0).lastPathComponent }
        let remote = isRemote || (nodeId != nil && nodeId != identity?.nodeId)
        return [folder, remote ? name : nil].compactMap { $0 }.joined(separator: " · ")
    }
}

#if os(macOS)
public struct DesktopTitleBar: NSViewRepresentable {
    public init() {}

    public func makeNSView(context: Context) -> NSView { DragArea() }
    public func updateNSView(_ nsView: NSView, context: Context) {}

    private final class DragArea: NSView {
        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 {
                window?.performZoom(nil)
            } else {
                window?.performDrag(with: event)
            }
        }
    }
}

public struct DesktopButtonStyle: ButtonStyle {
    @Environment(\.magicStyle) private var style
    @Environment(\.isEnabled) private var enabled
    private let height: CGFloat
    private let selected: Bool

    public init(height: CGFloat = 28, selected: Bool = false) {
        self.height = height
        self.selected = selected
    }

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 12, weight: .medium))
            .lineLimit(1)
            .padding(.horizontal, height < 28 ? 7 : 10)
            .frame(height: height)
            .foregroundStyle(selected ? style.brand : style.secondary)
            .background(selected || configuration.isPressed ? style.selected : style.elevated,
                        in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(style.hairline, lineWidth: 0.5))
            .opacity(enabled ? 1 : 0.5)
    }
}

public struct DesktopTabs<Value: Hashable>: View {
    @Environment(\.magicStyle) private var style
    private let items: [(Value, String)]
    @Binding private var selection: Value

    public init(_ items: [(Value, String)], selection: Binding<Value>) {
        self.items = items
        _selection = selection
    }

    public var body: some View {
        HStack(spacing: 0) {
            ForEach(items.indices, id: \.self) { index in
                let active = selection == items[index].0
                Button {
                    selection = items[index].0
                } label: {
                    Text(items[index].1).font(.system(size: 12, weight: .medium))
                        .lineLimit(1).padding(.horizontal, 8).frame(height: 20)
                        .foregroundStyle(active ? style.primary : style.muted)
                        .background(active ? style.selected : .clear, in: RoundedRectangle(cornerRadius: 4))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .fixedSize()
        .padding(2)
        .background(style.elevated, in: RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(style.hairline, lineWidth: 0.5))
    }
}

#endif

public struct WorkspacePicker: View {
    @Environment(\.magicLanguage) private var lang
    let store: CompanionStore
    @Binding var selection: DesktopTarget?
    let editing: CompanionSchedule?

    public init(store: CompanionStore, selection: Binding<DesktopTarget?>, editing: CompanionSchedule? = nil) {
        self.store = store
        _selection = selection
        self.editing = editing
    }

    public var body: some View {
        Picker(lang("工作区", "Workspace"), selection: $selection) {
            Text(lang("选择工作区…", "Choose workspace…")).tag(DesktopTarget?.none)
            if let editing, !store.workspaces.contains(where: { $0.path == editing.workspace && $0.nodeId == editing.nodeId }) {
                Text(editing.workspace).tag(DesktopTarget(editing.workspace, nodeId: editing.nodeId))
            }
            ForEach(store.workspaces, id: \.self) { row in
                if editing == nil || row.nodeId == editing?.nodeId {
                    let label = store.workspaceLabel(nil, nodeId: row.nodeId, name: row.nodeName)
                    Text(label.isEmpty ? row.path : "\(row.path) · \(label)")
                        .tag(DesktopTarget(row.path, nodeId: row.nodeId))
                }
            }
        }
        #if os(macOS)
        .onChange(of: store.cacheSource) {
            if editing == nil { selection = nil }
        }
        .task(id: store.projection?.directoryNodes) { await store.refreshWorkspaces() }
        #else
        .task { await store.refreshWorkspaces() }
        #endif
        if let note = store.workspaceNote {
            PartialResultsButton(note) { await store.refreshWorkspaces() }
        }
    }
}

#if os(macOS)
public extension View {
    func desktopRule(_ color: Color, edge: Edge = .bottom) -> some View {
        overlay(alignment: edge == .bottom ? .bottom : edge == .top ? .top : edge == .leading ? .leading : .trailing) {
            if edge == .bottom || edge == .top { color.frame(height: 0.5) }
            else { color.frame(width: 0.5) }
        }
    }

    func desktopSelection(_ selected: Bool, style: MagicStyle) -> some View {
        self.background(selected ? style.selected : style.bg)
            .overlay(alignment: .leading) { if selected { style.brand.frame(width: 2) } }
            .desktopRule(style.hairline)
            .contentShape(Rectangle())
            .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
#endif
