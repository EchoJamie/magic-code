import Foundation
import Observation

@MainActor @Observable
final class TranscriptHistory {
    var rows: [RichEntry] = []
    var before: Double?
    var failure: String?
    var note: String?
    var loaded = false

    func unreadNoticeID(_ notice: AttentionItem?) -> String? {
        guard loaded, let notice, notice.unread else { return nil }
        if let entry = notice.source?.entry, (rows.last?.id ?? 0) < entry { return nil }
        return notice.id
    }

    func read(store: CompanionStore, session: String, nodeId: String?, older: Double?) async {
        do {
            let result = try await store.rpc(.companionHistory(.init(
                request: UUID().uuidString, nodeId: nodeId, session: session, before: older)))
            try Task.checkCancellation()
            let batch = result.rich ?? []
            if let older {
                guard before == older else { return }
                rows.insert(contentsOf: batch, at: 0)
                before = result.before
            } else {
                note = result.note
                mergeLatest(batch, before: result.before)
            }
            loaded = true
            failure = nil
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
