import Foundation
import Observation

extension RichEntry {
    func includes(_ entry: Double) -> Bool {
        id == entry || activity?.steps.contains { $0.id == entry || $0.resultId == entry } == true
    }
}

@MainActor @Observable
final class TranscriptHistory {
    var rows: [RichEntry] = []
    var before: Double?
    var failure: String?
    var loaded = false
    var anchor: Double?

    // 一个工具组可能同时承载调用、结果和多条可跳转证据。只对指定证据向前追页。
    func read(store: CompanionStore, session: String, nodeId: String?, entry: Double?, older: Double?,
              language: MagicLanguage) async {
        do {
            var cursor = older
            var batch: [RichEntry] = []
            var match: Double?
            let target = older == nil ? entry : nil
            repeat {
                let result = try await store.rpc(.companionHistory(.init(
                    request: UUID().uuidString, nodeId: nodeId, session: session, before: cursor)))
                try Task.checkCancellation()
                let entries = result.rich ?? []
                batch.insert(contentsOf: entries, at: 0)
                cursor = result.before
                guard let target else { break }
                match = entries.first { $0.includes(target) }?.id
                if match == nil { match = rows.first { $0.includes(target) }?.id }
                guard match == nil, let cursor, cursor > target else { break }
            } while true
            if let older {
                guard before == older else { return }
                rows.insert(contentsOf: batch, at: 0)
                before = cursor
            } else {
                mergeLatest(batch, before: cursor)
                anchor = match
            }
            loaded = true
            failure = entry != nil && anchor == nil ? language("找不到引用的记录", "Referenced entry unavailable") : nil
        } catch {
            if !Task.isCancelled { failure = error.localizedDescription }
        }
    }

    func mergeLatest(_ batch: [RichEntry], before cursor: Double?) {
        if let first = batch.first, let index = rows.firstIndex(where: { $0.id == first.id }) {
            rows.replaceSubrange(index..., with: batch)
        } else {
            rows = batch
            before = cursor
        }
    }
}
