import Observation
import SwiftUI

private struct ProjectionTaskID<Query: Equatable>: Equatable {
    let query: Query
    let engine: String?
    let live: Bool
    let visible: Bool
}

private struct ProjectionTaskModifier<Query: Equatable, Signal: Equatable & Sendable>: ViewModifier {
    let store: CompanionStore
    let live: Bool
    let query: Query
    let signal: @MainActor () -> Signal
    let refresh: @MainActor () async -> Void
    @Environment(\.magicWindowVisible) private var windowVisible

    func body(content: Content) -> some View {
        content.task(id: ProjectionTaskID(query: query, engine: store.identity?.serviceInstance, live: live, visible: windowVisible)) {
            guard windowVisible else { return }
            let values = Observations { signal() }
            var last: Signal?
            for await value in values {
                if let last, last == value { continue }
                last = value
                await refresh()
                if !live { break }
            }
        }
    }
}

public extension View {
    // 投影可能比远端读取更快。让当前请求读完，再消费最新变化。
    @MainActor func projectionTask(_ store: CompanionStore, live: Bool = true, query: some Equatable = false,
                                   refresh: @escaping @MainActor () async -> Void) -> some View {
        modifier(ProjectionTaskModifier(store: store, live: live, query: query,
                                        signal: { store.projection?.revision }, refresh: refresh))
    }

    // 仅在关心的投影切片发生变化（或窗口重新可见）时触发读取。
    @MainActor func projectionTask<Signal: Equatable & Sendable>(_ store: CompanionStore, live: Bool = true, query: some Equatable = false,
                                                                 observing signal: @escaping @MainActor () -> Signal,
                                                                 refresh: @escaping @MainActor () async -> Void) -> some View {
        modifier(ProjectionTaskModifier(store: store, live: live, query: query,
                                        signal: signal, refresh: refresh))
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
