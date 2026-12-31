import Foundation
import Observation

@MainActor @Observable
final class TranscriptHistory {
    var rows: [RichEntry] = []
    var before: Double?
    var failure: (message: String, before: Double?)?
    var note: String?
    var modelChoice: ModelChoice?
    var loaded = false
    var hydratedFromCache = false

    func hydrate(store: CompanionStore, session: String, nodeId: String?) async {
        guard !loaded, let gateway = store.activeGatewayId, let cache = store.offlineCache else { return }
        guard let cached = await cache.loadTranscript(gateway: gateway, session: session, nodeId: nodeId) else { return }
        guard !loaded, !Task.isCancelled else { return }
        rows = cached.rows
        before = cached.before
        note = cached.note
        modelChoice = cached.modelChoice
        loaded = true
        hydratedFromCache = true
    }

    func unreadNoticeID(_ notice: AttentionItem?) -> String? {
        guard loaded, let notice, notice.unread else { return nil }
        if let entry = notice.source?.entry, (rows.last?.id ?? 0) < entry { return nil }
        return notice.id
    }

    func read(store: CompanionStore, session: String, nodeId: String?, older: Double?,
              onModelChoice: ((ModelChoice) -> Void)? = nil) async {
        func page(before cursor: Double?) async throws -> CompanionResult {
            let result = try await store.rpc(.companionHistory(.init(
                request: UUID().uuidString, nodeId: nodeId, session: session, before: cursor)))
            try Task.checkCancellation()
            return result
        }
        do {
            let result = try await page(before: older)
            if let older {
                guard before == older else { return }
                rows.insert(contentsOf: result.rich ?? [], at: 0)
                before = result.before
            } else {
                note = result.note
                if let choice = result.modelChoice {
                    modelChoice = choice
                    onModelChoice?(choice)
                }
                try await mergeLatest(result, earlier: page)
            }
            loaded = true
            hydratedFromCache = false
            if let failure, failure.before == older || failure.before != before { self.failure = nil }
            if let gateway = store.activeGatewayId, let cache = store.offlineCache {
                let snapshot = CachedTranscript(rows: rows, before: before, note: note, modelChoice: modelChoice)
                await cache.saveTranscript(snapshot, gateway: gateway, session: session, nodeId: nodeId)
            }
        } catch {
            if !Task.isCancelled { failure = (error.localizedDescription, older) }
        }
    }

    func mergeLatest(_ latest: CompanionResult, earlier: (Double) async throws -> CompanionResult) async throws {
        var page = latest
        var pages = [page.rich ?? []]
        // 页首可能落在原来的工具组内，或切回前台时已新增多页。只补到与已读记录相接。
        while let cursor = page.before, let first = rows.first, cursor > first.id {
            if let index = rows.lastIndex(where: { $0.id == cursor }) {
                // 大块输出可能挤走同批已显示的调用，需一并更新它们的执行结果。
                let preceding = rows[..<index].reversed().prefix { $0.kind == .activity || $0.kind == .agentMessage }
                if !preceding.contains(where: { $0.activity?.steps.contains { $0.ok == nil } == true }) { break }
            }
            page = try await earlier(cursor)
            pages.append(page.rich ?? [])
        }
        mergeLatest(pages.count == 1 ? pages[0] : pages.reversed().flatMap { $0 }, before: page.before)
    }

    func mergeLatest(_ batch: [RichEntry], before cursor: Double?) {
        // 全局投影也会因别的会话而刷新。只比较当前页，避免重写整段已展开的历史。
        if let first = batch.first, let index = rows.lastIndex(where: { $0.id == first.id }) {
            if rows[index...].elementsEqual(batch) { return }
            rows.replaceSubrange(index..., with: batch)
        } else {
            rows = batch
            before = cursor
        }
    }
}
