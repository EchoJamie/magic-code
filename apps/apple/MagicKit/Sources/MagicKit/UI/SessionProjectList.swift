import SwiftUI

public extension NativeSession {
    var projectKey: DesktopTarget { DesktopTarget(workspace?.first ?? "", nodeId: origin?.nodeId) }

    func displayTitle(_ lang: MagicLanguage, work: NativeWork? = nil) -> String {
        title ?? work?.title ?? recentInput ?? lang("未命名会话 · \(id.suffix(6))", "Untitled Session · \(id.suffix(6))")
    }

    var active: Bool { state == .running || state == .waiting || state == .stopping }

    fileprivate func precedes(_ other: NativeSession) -> Bool {
        if active != other.active { return active }
        if at != other.at { return at > other.at }
        return id < other.id
    }

    var branchLabel: String? {
        guard let git, let name = git.branch ?? git.shortSha else { return nil }
        return (git.isWorktree ? "⑂ " : "⎇ ") + name
    }
}

public struct SessionProject: Identifiable {
    public let id: DesktopTarget
    public let name: String
    public let node: String?
    public let branch: String?
    public let sessions: [NativeSession]

    public static func groups(_ rows: [NativeSession], lang: MagicLanguage) -> [Self] {
        func folder(_ key: DesktopTarget) -> DesktopTarget {
            let name = key.id.isEmpty ? lang("无工作区", "No Workspace") : URL(fileURLWithPath: key.id).lastPathComponent
            return DesktopTarget(name, nodeId: key.nodeId)
        }
        let byProject = Dictionary(grouping: rows, by: \.projectKey)
        let byFolder = Dictionary(grouping: byProject.keys, by: folder)
        return byProject.map { key, entries in
            let sessions = entries.sorted { $0.precedes($1) }
            let label = folder(key)
            let origin = sessions[0].origin
            let branch = sessions[0].branchLabel
            return Self(id: key, name: byFolder[label]?.count == 1 ? label.id : key.id,
                        node: origin?.isRemote == true ? origin?.nodeName : nil,
                        branch: sessions.allSatisfy { $0.branchLabel == branch } ? branch : nil,
                        sessions: sessions)
        }.sorted { $0.sessions[0].precedes($1.sessions[0]) }
    }
}

public struct SessionProjectList<Rows: View>: View {
    private let projects: [SessionProject]
    @Binding private var collapsed: Set<DesktopTarget>
    private let searching: Bool
    private let rows: (SessionProject) -> Rows
    @Environment(\.magicStyle) private var style
    @Environment(\.magicLanguage) private var lang
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(projects: [SessionProject], collapsed: Binding<Set<DesktopTarget>>, searching: Bool,
                @ViewBuilder rows: @escaping (SessionProject) -> Rows) {
        self.projects = projects
        _collapsed = collapsed
        self.searching = searching
        self.rows = rows
    }

    public var body: some View {
        LazyVStack(alignment: .leading, spacing: 0, pinnedViews: [.sectionHeaders]) {
            ForEach(projects) { project in
                let expanded = searching || !collapsed.contains(project.id)
                Section {
                    if expanded { rows(project) }
                } header: {
                    header(project, expanded: expanded)
                }
            }
        }
    }

    private func projectLabel(_ project: SessionProject) -> some View {
        HStack(spacing: 6) {
            Text(project.name).fontWeight(.semibold).truncationMode(.head).layoutPriority(1)
            if let node = project.node { Text("· \(node)").foregroundStyle(style.muted).layoutPriority(1) }
            if let branch = project.branch { Text(branch).foregroundStyle(style.purple).truncationMode(.middle) }
        }.font(.system(size: 12)).foregroundStyle(style.secondary).lineLimit(1)
    }

    @ViewBuilder private func header(_ project: SessionProject, expanded: Bool) -> some View {
        let label = HStack(spacing: 6) {
            if !searching {
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0)).frame(width: 10)
            }
            projectLabel(project)
            Spacer(minLength: 0)
            if !expanded && project.sessions[0].active {
                Circle().fill(project.sessions.contains { $0.state == .waiting } ? style.warn : style.brand)
                    .frame(width: 6, height: 6)
            }
            Text("\(project.sessions.count)").font(.system(size: 12)).foregroundStyle(style.muted).fixedSize()
        }.foregroundStyle(style.secondary)
            #if os(macOS)
            .padding(.horizontal, 12).frame(height: 30).background(style.bg)
            #else
            .padding(.horizontal, 8).frame(height: searching ? 32 : 44).background(style.sidebar)
            #endif
            .contentShape(Rectangle())
        if !searching {
            Button {
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                    collapsed.formSymmetricDifference([project.id])
                }
            } label: { label }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? lang("已展开", "Expanded") : lang("已折叠", "Collapsed"))
        } else {
            label
        }
    }
}
