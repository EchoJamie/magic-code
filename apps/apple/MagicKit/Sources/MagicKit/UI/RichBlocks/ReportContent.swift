import Foundation
import Observation

/// Loads and caches the final full assistant reply (`RichBlock[]`) for an Inbox report.
@MainActor @Observable
public final class ReportContent {
    public struct Query: Equatable {
        let id: String
        let nodeId: String?
        let outcome: ScheduleRunOutcome
        let endedAt: Double?
        let finalEntryId: Double?
        let accessible: Bool
        let serviceInstance: String?

        public init(report: CompanionReport, nodeId: String?, accessible: Bool, serviceInstance: String?) {
            id = report.id
            self.nodeId = nodeId
            outcome = report.outcome
            endedAt = report.endedAt
            finalEntryId = report.finalEntryId
            self.accessible = accessible
            self.serviceInstance = serviceInstance
        }
    }

    public var blocks: [RichBlock] = []
    public var failure: String?
    public var loaded = false
    public var hasCachedBody = false

    public init() {}

    public func read(store: CompanionStore, report: CompanionReport, nodeId: String?) async {
        let key = DesktopTarget(report.id, nodeId: nodeId)
        #if os(macOS)
        if !store.canAccessReport(nodeId: nodeId) {
            if let saved = store.viewedReports[key] {
                blocks = saved
                hasCachedBody = true
            } else {
                blocks = []
                hasCachedBody = false
            }
            failure = nil
            loaded = true
            return
        }
        if !loaded, let saved = store.viewedReports[key] {
            blocks = saved
            hasCachedBody = true
        }
        #else
        if !store.connected {
            if let gateway = store.activeGatewayId, let cache = store.offlineCache,
               let cached = await cache.loadReportBody(gateway: gateway, runId: report.id, nodeId: nodeId) {
                blocks = cached.blocks
                hasCachedBody = true
            } else {
                blocks = []
                hasCachedBody = false
            }
            failure = nil
            loaded = true
            return
        }
        if !loaded, let gateway = store.activeGatewayId, let cache = store.offlineCache,
           let cached = await cache.loadReportBody(gateway: gateway, runId: report.id, nodeId: nodeId) {
            blocks = cached.blocks
            hasCachedBody = true
        }
        #endif
        failure = nil
        do {
            let result = try await store.rpc(.companionReport(.init(
                request: UUID().uuidString, nodeId: nodeId, runId: report.id)))
            try Task.checkCancellation()
            let reply = result.reportBlocks ?? []
            blocks = reply
            loaded = true
            hasCachedBody = true
            #if os(macOS)
            store.viewedReports[key] = reply
            #else
            if let gateway = store.activeGatewayId, let cache = store.offlineCache {
                await cache.saveReportBody(CachedReportBody(blocks: reply), gateway: gateway,
                                           runId: report.id, nodeId: nodeId)
            }
            #endif
        } catch {
            if !Task.isCancelled { failure = error.localizedDescription }
        }
    }
}
