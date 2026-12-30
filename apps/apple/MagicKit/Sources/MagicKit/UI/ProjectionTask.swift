import Observation
import SwiftUI

private struct ProjectionTaskID<Query: Equatable>: Equatable {
    let query: Query
    let engine: String?
    let live: Bool
}

public extension View {
    // 投影可能比远端读取更快。让当前请求读完，再消费最新变化。
    @MainActor func projectionTask(_ store: CompanionStore, live: Bool = true, query: some Equatable = false,
                                   refresh: @escaping @MainActor () async -> Void) -> some View {
        task(id: ProjectionTaskID(query: query, engine: store.identity?.serviceInstance, live: live)) {
            let revisions = Observations { store.projection?.revision }
            for await _ in revisions {
                await refresh()
                if !live { break }
            }
        }
    }
}

/// 聚合读取部分失败只影响相应目录，不改变本机引擎的运行状态。
public struct PartialResultsButton: View {
    @Environment(\.magicLanguage) private var lang
    private let note: String
    private let retry: @MainActor () async -> Void

    public init(_ note: String, retry: @escaping @MainActor () async -> Void) {
        self.note = note
        self.retry = retry
    }

    public var body: some View {
        Button(lang("部分节点未能加载，重试", "Some nodes didn’t load. Retry"), systemImage: "arrow.clockwise") {
            Task { await retry() }
        }
        .font(.caption).help(note).accessibilityHint(note)
    }
}
