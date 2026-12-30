import Foundation
@testable import MagicKit
import Testing

/// 从线上 JSON 形状进出；Swift 自身往返不能发现多套一层关联值或丢失 null。
private func roundTrip<T: Codable>(_ type: T.Type, _ json: String) throws -> T {
    let input = Data(json.utf8)
    let value = try JSONDecoder().decode(type, from: input)
    let output = try JSONEncoder().encode(value)
    let expected = try JSONSerialization.jsonObject(with: input) as! NSDictionary
    let actual = try JSONSerialization.jsonObject(with: output) as! NSDictionary
    #expect(expected == actual)
    return value
}

@Test func submitWithRemoteFile() throws {
    let request = try roundTrip(CompanionRequest.self, """
    {"t":"companion.session.submit","request":"r1","nodeId":"mini","session":"s",
     "input":{"text":"@a.swift review","refs":[{"kind":"file","at":0,"marker":"@a.swift","source":"/src/a.swift"}]}}
    """)
    #expect(request == .companionSessionSubmit(.init(
        request: "r1", nodeId: "mini", session: "s",
        input: .init(text: "@a.swift review", refs: [.file(.init(at: 0, marker: "@a.swift", source: "/src/a.swift"))])
    )))
}

@Test func nestedApproval() throws {
    let request = try roundTrip(CompanionRequest.self, """
    {"t":"native.question.answer","request":"r2","serviceInstance":"engine",
     "answer":{"kind":"choice-input","requestId":"question","action":"feedback","text":"缩小范围"}}
    """)
    #expect(request == .nativeQuestionAnswer(.init(
        request: "r2", serviceInstance: "engine",
        answer: .choiceInput(.feedback(.init(requestId: "question", text: "缩小范围")))
    )))
}

@Test func settingsPatchPreservesMissingAndNull() throws {
    let request = try roundTrip(CompanionRequest.self, """
    {"t":"companion.settings.apply","request":"r3","stamp":null,
     "action":{"type":"prefs.set","voiceConfig":{"openai":{"apiKey":null,"language":"zh"}}}}
    """)
    #expect(request == .companionSettingsApply(.init(
        request: "r3",
        action: .prefsSet(.init(voiceConfig: .init(openai: .init(apiKey: .some(nil), language: "zh")))),
        stamp: nil
    )))
}

@Test func historyAndOpenSettingsFields() throws {
    let response = try roundTrip(CompanionResponse.self, """
    {"t":"companion.result","request":"r4","snapshot":{
      "configPath":"/sandbox/config.json","base":"/sandbox","stamp":null,
      "configuration":{"providers":{"demo":{"enabled":true}}},"catalog":[],"vendors":[],"sources":[]},
     "rich":[{"id":4,"kind":"assistant","blocks":[{"kind":"rule"},
       {"kind":"table","rows":[[[{"text":"OK","bold":true}]]]}]}]}
    """)
    #expect(response.request == "r4")
    guard case let .companionResult(result) = response else { Issue.record("缺少伴侣应答"); return }
    #expect(result.rich?.first?.blocks == [.rule, .table(.init(rows: [[[.init(text: "OK", bold: true)]]]))])
}

@Test func companionReportRoundTripWithFinalEntryIdAndReportBlocks() throws {
    let response = try roundTrip(CompanionResponse.self, """
    {"t":"companion.result","request":"r5","report":{
      "id":"run-1","scheduleId":"sched-1","sessionId":"sess-1","scheduledFor":100,"startedAt":101,"endedAt":120,
      "outcome":"succeeded","summary":"preview","error":null,"inboxStatus":"unread","promotedAt":null,
      "finalEntryId":42,"nodeName":"Mac","title":"Audit","workspace":"/src"},
     "reportBlocks":[{"kind":"heading","depth":2,"spans":[{"text":"Summary"}]},
       {"kind":"prose","spans":[{"text":"All passed"}]}]}
    """)
    guard case let .companionResult(result) = response else { Issue.record("缺少战报应答"); return }
    #expect(result.report?.finalEntryId == 42)
    #expect(result.reportBlocks == [
        .heading(.init(depth: 2, spans: [.init(text: "Summary")])),
        .prose(.init(spans: [.init(text: "All passed")])),
    ])

    let legacy = try JSONDecoder().decode(CompanionReport.self, from: Data("""
    {"id":"run-0","scheduleId":"sched-1","sessionId":"sess-0","scheduledFor":1,"startedAt":2,"endedAt":3,
     "outcome":"succeeded","summary":"legacy","error":null,"inboxStatus":"unread","promotedAt":null,
     "nodeName":"Mac","title":"Legacy","workspace":"/src"}
    """.utf8))
    #expect(legacy.finalEntryId == nil)
}

@Test func scheduledWorkProjection() throws {
    let response = try roundTrip(CompanionResponse.self, """
    {"t":"native.projection","projection":{"serviceInstance":"engine","revision":1,"accepting":true,
     "scheduleSummary":{"revision":1,"runningCount":1,"unreadCount":2,"faultedCount":1},
     "works":[{"session":"report","title":"检查","workspace":["/src"],
               "state":"running","since":1,"gen":null,"affected":true,
               "archived":false,"canArchive":false,"terminalOpen":false}]}}
    """)
    guard case let .nativeProjection(message) = response else { Issue.record("缺少运行投影"); return }
    #expect(message.projection.works.first?.affected == true)
    #expect(message.projection.scheduleSummary?.unreadCount == 2)
}

@Test func httpSettingsWithoutTransportTag() throws {
    let action = try roundTrip(SettingsAction.self, """
    {"type":"mcp.save","name":"demo","server":{"url":"https://example.test/mcp"},"secrets":{"Authorization":null}}
    """)
    #expect(action == .mcpSave(.init(
        name: "demo", server: .mcpHttpConfig(.init(url: "https://example.test/mcp")), secrets: ["Authorization": nil]
    )))
}

@Test func runtimeResultUsesEngineLevelMcpCatalog() throws {
    let response = try roundTrip(CompanionResponse.self, """
    {"t":"native.runtime.result","request":"r5","serviceInstance":"engine","canChangeData":true,
     "mcp":[
       {"server":"docs","transport":"http","state":{"status":"available"},"tools":["search"],"rejected":[]},
       {"server":"idle-srv","transport":"stdio","state":{"status":"idle"},"tools":[],"rejected":[]},
       {"server":"booting","transport":"http","state":{"status":"connecting"},"tools":[],"rejected":[]},
       {"server":"locked","transport":"stdio","state":{"status":"unavailable","reason":"找不到可执行文件"},
        "tools":[],"rejected":[{"tool":"bad tool","reason":"名称不合规"}]}
     ]}
    """)
    guard case let .nativeRuntimeResult(result) = response else { Issue.record("缺少运行态应答"); return }
    #expect(result.canChangeData == true)
    #expect(result.mcp?.count == 4)
    #expect(result.mcp?[0].state == .available)
    #expect(result.mcp?[1].state == .idle)
    #expect(result.mcp?[2].state == .connecting)
    #expect(result.mcp?[3].state == .unavailable(.init(reason: "找不到可执行文件")))
    #expect(result.mcp?[3].rejected == [.init(tool: "bad tool", reason: "名称不合规")])

    let projection = try roundTrip(CompanionResponse.self, """
    {"t":"native.projection","projection":{"serviceInstance":"engine","revision":2,"mcpRevision":7,"accepting":true,"works":[]}}
    """)
    guard case let .nativeProjection(projected) = projection else { Issue.record("缺少运行投影"); return }
    #expect(projected.projection.mcpRevision == 7)

    #expect(throws: (any Error).self) {
        _ = try JSONDecoder().decode(CompanionRequest.self, from: Data("""
        {"t":"native.runtime.reconnect","request":"r6","serviceInstance":"engine","session":"s1","gen":1,"name":"docs"}
        """.utf8))
    }
    #expect(throws: (any Error).self) {
        _ = try JSONDecoder().decode(CompanionResponse.self, from: Data("""
        {"t":"native.runtime.result","request":"r7","serviceInstance":"engine","mcp":[{"session":"s1","gen":1,"servers":[]}]}
        """.utf8))
    }
}

@Test func oversizedLineDoesNotDiscardFollowingFrames() {
    var lines = JSONLines()
    #expect(lines.append(Data(repeating: 65, count: WIRE_MESSAGE_BUDGET_BYTES)).isEmpty)
    #expect(lines.append(Data("overflow".utf8)).isEmpty)
    #expect(lines.append(Data("tail\nfirst\nsec".utf8)) == [Data("first".utf8)])
    #expect(lines.append(Data("ond\n".utf8)) == [Data("second".utf8)])
}
