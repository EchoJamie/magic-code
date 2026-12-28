import Foundation
import NIOSSL
@testable import MagicKit

/// 真实控制面读取笔记，来源分页游标取自 Swift 解码结果。
@main struct MemoryHarness {
    struct Input: Decodable {
        let record: HostDiscovery
        let session: String
        let path: String
    }
    struct Output: Encodable { let responses: [CompanionResponse] }

    @MainActor static func main() async {
        do {
            if CommandLine.arguments.last == "wss" { try await pairedNode() }
            else { try await run() }
        }
        catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            exit(1)
        }
    }

    @MainActor static func pairedNode() async throws {
        var invite = try JSONDecoder().decode(CompanionInvite.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let store = CompanionStore()
        defer { store.disconnect() }
        var saved: CompanionInvite?
        try await store.pair(invite) { saved = $0 }
        guard saved == invite, store.isRemote else { throw CompanionFailure("配对失败") }
        var rejected = invite
        rejected.token = "invalid-device"
        do {
            try await store.pair(rejected) { saved = $0 }
            throw CompanionFailure("未获授权的设备不应完成配对")
        } catch let error as URLError where error.code == .userAuthenticationRequired {}
        guard saved == invite, store.connected else { throw CompanionFailure("更换失败后原配对应保持在线") }
        guard !store.canAccessReport(nodeId: nil), store.canAccessReport(nodeId: invite.nodeId) else {
            throw CompanionFailure("直连远端时本机战报必须保持离线")
        }
        let localOnly: [CompanionRequest] = [
            .companionSchedule(.init(request: "archive", command: .scheduleInboxSetStatus(.init(runId: "local", status: .archived)))),
            .companionSessionSubmit(.init(request: "reply", session: "local", input: .init(text: "reply")))
        ]
        for request in localOnly {
            do {
                _ = try await store.call(request)
                throw CompanionFailure("本机操作误投远端")
            } catch let error as URLError where error.code == .notConnectedToInternet {}
        }
        let value = try await store.rpc(.companionSettingsRead(.init(request: "remote", nodeId: invite.nodeId)))
        guard value.snapshot != nil else { throw CompanionFailure(value.error ?? "节点设置缺失") }
        try await mobileConversation(store, nodeId: invite.nodeId)
        store.disconnect()

        // 在处理 welcome 之前拒绝不匹配的 TLS 公钥，确保不能仅靠消息中的 nodeId 冒充节点。
        invite.nodeId = String(repeating: "0", count: 64)
        let wrong = try CompanionTransport(invite: invite)
        defer { wrong.close() }
        do {
            _ = try await wrong.openInvite()
            throw CompanionFailure("错误指纹通过握手")
        } catch NIOSSLError.handshakeFailed {
            FileHandle.standardOutput.write(try JSONEncoder().encode(value))
        }
    }

    @MainActor static func mobileConversation(_ store: CompanionStore, nodeId: String) async throws {
        await store.refresh()
        guard let workspace = store.workspaces.first?.path, let report = store.reports.first(where: { $0.inboxStatus == .unread }) else {
            throw CompanionFailure("工作区或战报缺失")
        }
        guard store.schedules.first(where: { $0.id == "daily" })?.recent?.count == 1,
              store.nextReports[.archived] != nil else { throw CompanionFailure("计划近况或归档分页缺失") }
        await store.moreReports(.archived)
        guard store.reports.last(where: { $0.inboxStatus == .archived })?.id == "hour-0" else {
            throw CompanionFailure("未能续读最早的战报")
        }
        await store.refresh()
        guard store.reports.count == 202 else { throw CompanionFailure("刷新时丢失已载入的战报") }
        let files = try await store.rpc(.companionPathsList(.init(request: "paths", nodeId: nodeId, query: "guard", workspace: workspace)))
        let skills = try await store.rpc(.companionSkillsList(.init(request: "skills", nodeId: nodeId, workspace: workspace)))
        guard let file = files.paths?.rows.first, let skill = skills.skills?.skills.first else {
            throw CompanionFailure("远端文件或技能缺失")
        }
        let draft = MobileDraft()
        draft.attachments = [.file(file), .skill(skill), .capability(.goal)]
        draft.text = "检查变更"
        let created = try await store.rpc(draft.submission(session: nil, nodeId: nodeId, workspace: workspace, running: false, lang: .zhHans))
        guard let id = created.session else { throw CompanionFailure("未返回新会话") }
        draft.text = "补充校验"
        draft.attachments = []
        draft.insert = true
        _ = try await store.rpc(draft.submission(session: id, nodeId: nodeId, workspace: workspace, running: true, lang: .zhHans))
        draft.text = "展开细节"
        _ = try await store.rpc(draft.submission(session: report.sessionId, nodeId: nodeId, workspace: workspace, running: false, lang: .zhHans))
        await TranscriptHistory().read(store: store, session: report.sessionId, nodeId: nodeId, older: nil) {
            draft.selectedTier = $0
        }
        guard draft.modelChoice(session: report.sessionId, tier: .cantrip) == .arcane else {
            throw CompanionFailure("会话当前档位未覆盖旧目录值")
        }
    }

    @MainActor static func run() async throws {
        let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let store = CompanionStore()
        defer { store.disconnect() }
        let (events, state) = AsyncStream<Void>.makeStream()
        store.onDisconnect = { state.finish() }
        try await store.connectAndWait(record: input.record)
        var iterator = events.makeAsyncIterator()
        await store.refresh()
        guard store.sessions.contains(where: { $0.id == input.session }) else {
            throw CompanionFailure(store.error ?? "会话目录缺失")
        }

        var responses: [CompanionResponse] = []
        var request = CompanionRequest.nativeMemory(.init(request: "memory", session: input.session, path: input.path))
        while true {
            let response = try await store.call(request)
            guard case let .nativeMemoryResult(value) = response,
                  value.request == request.request, value.serviceInstance == input.record.serviceInstance,
                  value.session == input.session else { throw CompanionFailure("记忆响应关联不符") }
            if let error = value.error { throw CompanionFailure(error) }
            responses.append(response)
            let source: MemorySource
            if let notes = value.notes {
                guard let first = notes.page?.links.compactMap({ link -> MemorySource? in
                    if case .source(let item) = link { return item.source }
                    return nil
                }).first else { throw CompanionFailure("笔记缺少来源链接") }
                source = first
            } else if let material = value.material {
                guard let next = material.next else {
                    guard material.complete else { throw CompanionFailure("来源未完成且缺少下一页") }
                    break
                }
                guard next > (material.source.offset ?? 0), !material.complete else {
                    throw CompanionFailure("来源分页未前进")
                }
                var page = material.source
                page.offset = next
                source = page
            } else { throw CompanionFailure("缺少来源材料") }
            request = .nativeMemorySource(.init(request: UUID().uuidString, session: input.session, source: source, path: input.path))
        }

        var data = try JSONEncoder().encode(Output(responses: responses))
        data.append(10)
        FileHandle.standardOutput.write(data)
        // 测试方收到结果后关闭隔离 Engine，必须等到真实断连。
        while await iterator.next() != nil {}
        guard !store.connected else { throw CompanionFailure("Engine 关闭后原生 socket 未断开") }
    }
}
