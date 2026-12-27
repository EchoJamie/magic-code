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
