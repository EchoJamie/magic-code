import XCTest
import AppKit
import SwiftUI
import UserNotifications

final class NativeTests: XCTestCase {
    func testNativeSettingsReadFailureNeverReplaysSuccessfulWrite() async {
        for failures in [1, 2] {
            var reads = 0, writes = 0
            let request = SettingsValue.object(["request": .string("write"), "home": .string("/fixture"), "base": .string("/fixture"), "configPath": .string("/fixture/config.json"),
                "stamp": .null, "action": .object(["type": .string("prefs.set"), "motionStyle": .string("off")])])
            let result = await SettingsCall.perform(request: request, apply: { _, _ in writes += 1; return "已保存" }, read: {
                reads += 1
                if reads <= failures { throw WireError.invalid("本次快照不可读") }
                return self.u126Snapshot()
            })
            XCTAssertEqual(writes, 1); XCTAssertEqual(reads, 2); XCTAssertTrue(result.saved)
            XCTAssertEqual(result.note, "已保存"); XCTAssertEqual(result.error != nil, failures == 2)
            XCTAssertEqual(result.snapshot != nil, failures == 1)
        }
    }

    private func u126Snapshot() -> SettingsSnapshot {
        SettingsSnapshot(preview: .object([:]), configPath: "/fixture/config.json", base: "/fixture", stamp: "before",
            configuration: .object([
                "providers": .object([
                    "official": .object(["vendor": .string("fixture"), "name": .string("官方测试连接")]),
                    "locked": .object(["vendor": .string("fixture"), "protocol": .string("messages")]),
                    "local": .object(["baseURL": .string("http://localhost:8000/custom/v1"), "protocol": .string("responses"), "auth": .string("bearer")])
                ]),
                "models": .object(["cantrip": .object(["provider": .string("official"), "model": .string("exact-model")])])
            ]), catalog: [], vendors: [.object([
                "vendor": .string("fixture"), "label": .string("测试供应商"),
                "regions": .array([.object(["id": .string("test"), "label": .string("测试区域"), "baseURL": .string("https://official.invalid/private-path")])]),
                "protocols": .array([
                    .object(["id": .string("chat-completions"), "label": .string("Chat Completions"), "models": .strings(["exact-model"])]),
                    .object(["id": .string("responses"), "label": .string("Responses"), "models": .strings(["exact-model"])]),
                    .object(["id": .string("messages"), "label": .string("Anthropic Messages"), "models": .strings(["other-model"])])
                ])
            ])], sources: [])
    }

    @MainActor func testU126OfficialUsesConcreteProtocolAndRegionLabels() throws {
        let snapshot = u126Snapshot()
        let form = providerFormValue(id: "official", snapshot: snapshot)
        // 不再保留「自动」与「供应商默认区域」：直接落官方协议 / 区域。
        XCTAssertEqual(form["protocol"], .string("responses"))
        XCTAssertEqual(form["region"], .string("test"))
        let draft = SettingsDraft(form, stamp: snapshot.stamp)
        draft.put("name", .string("改名")); draft.put("apiKey", .string("fixture-secret"))
        let action = providerFormAction(draft.value)
        XCTAssertEqual(action.object["protocol"], .string("responses"))
        XCTAssertNil(action.object["baseURL"]); XCTAssertNil(action.object["auth"])
        XCTAssertTrue(action.validSettingsAction)
        draft.put("keyAction", .string("keep"))
        XCTAssertNil(providerFormAction(draft.value).object["keyAction"])
        // 旧配置没有协议时，展示仍按精确型号解析（不写回配置）。
        let unset = snapshot.configuration["providers"]["official"]
        XCTAssertEqual(modelProtocolName(provider: unset, model: "exact-model", vendors: snapshot.vendors), "Responses")
        XCTAssertEqual(modelProtocolName(provider: unset, model: "other-model", vendors: snapshot.vendors), "Anthropic Messages")
        // 官方提示里没有的型号不再显示「未知」：显示实际兜底协议并标明来源（D62）。
        XCTAssertEqual(modelProtocolName(provider: unset, model: "unknown-model", vendors: snapshot.vendors), "Responses（按优先级兜底）")
        // 自定义连接没写协议就是还没选，不伪造默认值。
        XCTAssertEqual(modelProtocolName(provider: .object(["baseURL": .string("http://local/v1")]), model: "whatever", vendors: snapshot.vendors), "请选择协议")
        XCTAssertEqual(providerProtocolOptions(snapshot.vendors[0]).map { $0["id"].text }, ["responses", "messages", "chat-completions"])
        draft.put("protocol", .string("messages"))
        // 协议兼容不再在保存前拦截：型号与协议是否匹配由服务端最终裁定。
        XCTAssertNil(providerFormProblem(draft.value, snapshot: snapshot))
        draft.put("protocol", .null, preserveNull: true)
        XCTAssertEqual(providerFormAction(draft.value).object["protocol"], .null)
        XCTAssertNil(providerFormProblem(draft.value, snapshot: snapshot))
        XCTAssertEqual(providerFormValue(id: "locked", snapshot: snapshot)["protocol"], .string("messages"))
    }

    /// 角色保存只记录模板（D65）：状态在界面上说明清楚，不藏成保存失败。
    func testRoleModelNotesShowStateWithoutBlockingSave() {
        let snapshot = SettingsSnapshot(preview: .object([:]), configPath: "/fixture/config.json", base: "/fixture", stamp: "stamp",
            configuration: .object([
                "providers": .object([
                    "local": .object(["baseURL": .string("https://local.invalid/v1"),
                        "modelOverrides": .object(["chatless": .object(["capabilities": .object(["chat": .bool(false)])])])]),
                    "bare": .object(["vendor": .string("no-such-vendor")]),
                    "official": .object(["vendor": .string("fixture"), "region": .string("mars")])
                ]),
                "models": .object([
                    "spell": .object(["provider": .string("local"), "model": .string("chatless")]),
                    "arcane": .object(["provider": .string("official"), "model": .string("exact")])
                ])
            ]),
            catalog: [.object(["provider": .string("local"), "modelInfo": .object(["chatless": .object(["capabilities": .object(["chat": .bool(false)])])])])],
            vendors: [.object(["vendor": .string("fixture"), "label": .string("测试供应商"),
                "regions": .array([.object(["id": .string("test"), "label": .string("测试区域")])]),
                "protocols": .array([])])],
            sources: [])
        // 未设置的档位如实标出，列表与编辑器看到同一件事。
        let unconfigured = roleModelNotes(.object(["choice": .string("cantrip")]), snapshot: snapshot)
        XCTAssertTrue(unconfigured.first?.contains("尚未配置") == true)
        XCTAssertEqual(roleChoiceLabel(.object(["choice": .string("cantrip")]), snapshot: snapshot), "Cantrip（尚未配置）")
        // chat=false 与思考能力未知各说各的下一步。
        let chatless = roleModelNotes(.object(["choice": .string("spell"), "reasoning": .object(["mode": .string("level"), "level": .string("xhigh")])]), snapshot: snapshot)
        XCTAssertTrue(chatless.contains { $0.contains("不支持对话") })
        XCTAssertTrue(chatless.contains { $0.contains("思考能力未知") })
        // 官方适配不可解析时给出可执行下一步。
        var bareConfig = snapshot.configuration
        var bareModels = bareConfig["models"].object
        bareModels["spell"] = .object(["provider": .string("bare"), "model": .string("mystery")])
        bareConfig.put("models", .object(bareModels))
        let bareSnapshot = SettingsSnapshot(preview: snapshot.preview, configPath: snapshot.configPath, base: snapshot.base, stamp: snapshot.stamp, configuration: bareConfig, catalog: snapshot.catalog, vendors: snapshot.vendors, sources: snapshot.sources)
        let unlisted = roleModelNotes(.object(["choice": .string("spell")]), snapshot: bareSnapshot)
        XCTAssertTrue(unlisted.contains { $0.contains("供应商适配") && $0.contains("无法识别") })
        // 官方区域认不出时同样指出改哪里。
        let region = roleModelNotes(.object(["choice": .string("arcane")]), snapshot: snapshot)
        XCTAssertTrue(region.contains { $0.contains("官方区域") && $0.contains("mars") })
        // 没有显式默认时说明继承关系。
        XCTAssertTrue(roleModelNotes(.null, snapshot: snapshot).first?.contains("创建入口") == true)
    }

    /// 协议支持提示只是提示：型号不在官方清单里照用；地址与区域仍照旧校验。
    func testProtocolHintIsNoLongerAHardGate() throws {
        let metadata = SettingsValue.object(["vendors": .array([
            .object([
                "vendor": .string("fixture"), "label": .string("测试供应商"),
                "regions": .array([.object(["id": .string("test"), "label": .string("测试区域"), "baseURL": .string("https://official.invalid")])]),
                "protocols": .array([
                    .object(["id": .string("responses"), "label": .string("Responses"), "models": .strings(["exact-model"])]),
                    .object(["id": .string("messages"), "label": .string("Anthropic Messages"), "models": .strings(["other-model"])]),
                    .object(["id": .string("chat-completions"), "label": .string("Chat Completions"), "models": .null]),
                ]),
                "endpoints": .object(["test": .object([
                    "responses": .string("https://official.invalid/responses"),
                    "messages": .string("https://official.invalid/messages"),
                    "chat-completions": .string("https://official.invalid/chat/completions"),
                ])]),
            ])
        ])])
        let models = SettingsModels(metadata: metadata, base: "/fixture", configPath: "/fixture/config.json", environment: [:])
        let official = SettingsValue.object(["vendor": .string("fixture"), "region": .string("test")])
        // 显式写了协议就用它——型号不在官方提示里也不再抛「模型不支持所选官方协议或区域」。
        XCTAssertEqual(try models.protocolID(SettingsValue.object(["vendor": .string("fixture"), "region": .string("test"), "protocol": .string("messages")]), model: "尚未公布的型号"), "messages")
        // 没写协议：官方提示里有该型号取提示里第一个；没有则按固定优先级（Responses）兜底。
        XCTAssertEqual(try models.protocolID(official, model: "exact-model"), "responses")
        XCTAssertEqual(try models.protocolID(official, model: "尚未公布的型号"), "responses")
        // 区域认不出 ⇒ 没有有效服务地址就报错（不猜、不回落）。
        XCTAssertThrowsError(try models.protocolID(SettingsValue.object(["vendor": .string("fixture"), "region": .string("mars"), "protocol": .string("responses")]), model: "exact-model"))
        // 界面显示与解析同源：兜底时标出来源。
        XCTAssertEqual(modelProtocolName(provider: official, model: "尚未公布的型号", vendors: metadata["vendors"].array), "Responses（按优先级兜底）")
    }

    @MainActor func testU126CustomAuthenticationAddressAndWireValidation() {
        let snapshot = u126Snapshot()
        let draft = SettingsDraft(providerFormValue(id: "local", snapshot: snapshot), stamp: snapshot.stamp)
        XCTAssertEqual(draft.value["protocol"], .string("responses"))
        XCTAssertNil(providerFormAction(draft.value).object["vendor"])
        XCTAssertNil(providerFormAction(draft.value).object["region"])
        XCTAssertNil(providerFormProblem(draft.value, snapshot: snapshot))
        draft.put("baseURL", .string("http://192.168.1.10:9000/deployment/v2"))
        XCTAssertNotNil(providerFormProblem(draft.value, snapshot: snapshot))
        draft.put("apiKey", .string("new-service-secret"))
        XCTAssertNil(providerFormProblem(draft.value, snapshot: snapshot))
        draft.put("auth", .string("none"))
        XCTAssertNil(providerFormAction(draft.value).object["apiKey"])
        XCTAssertNil(providerFormProblem(draft.value, snapshot: snapshot))
        XCTAssertEqual(providerFormAction(draft.value)["baseURL"], draft.value["baseURL"])
        for protocolID in ["responses", "messages", "chat-completions"] {
            for auth in ["none", "bearer", "api-key"] {
                draft.put("protocol", .string(protocolID)); draft.put("auth", .string(auth))
                XCTAssertTrue(providerFormAction(draft.value).validSettingsAction)
            }
        }
        XCTAssertEqual(providerDefaultAuth("responses"), "bearer")
        XCTAssertEqual(providerDefaultAuth("messages"), "api-key")
        XCTAssertEqual(providerDefaultAuth("chat-completions"), "bearer")
        draft.put("protocol", .string("completions")); XCTAssertFalse(draft.value.validSettingsAction)
        draft.put("protocol", .null, preserveNull: true); draft.put("auth", .string("unknown")); XCTAssertFalse(draft.value.validSettingsAction)
        draft.put("baseURL", .string("file:///tmp/model")); XCTAssertNotNil(providerFormProblem(draft.value, snapshot: snapshot))
    }

    @MainActor func testU126ModelInformationPreservesUnknownAndDraftAcrossConflicts() {
        let drafts = SettingsDrafts(), initial: SettingsValue = .object([:])
        let draft = drafts.draft("override-local-原始型号", initial, stamp: "before")
        XCTAssertNil(modelInformationProblem(draft.value))
        draft.put("capabilities", .object(["image": .bool(false), "tools": .bool(true)]))
        draft.put("limits", .object(["maxInputTokens": .number(12000), "maxOutputTokens": .number(8000), "maxContextTokens": .number(16000)]))
        draft.put("reasoningSupport", .object(["disable": .bool(true), "levels": .strings(["low", "high"]), "budget": .object([:])]))
        XCTAssertNil(modelInformationProblem(draft.value), "输入与输出上限不相加推断联合窗口")
        let reopened = drafts.draft("override-local-原始型号", .object(["limits": .object(["maxInputTokens": .number(999)])]), stamp: "other-write")
        XCTAssertTrue(reopened === draft); XCTAssertEqual(reopened.stamp, "before")
        XCTAssertEqual(reopened.value["capabilities"]["image"], .bool(false))
        XCTAssertEqual(reopened.value["capabilities"]["tools"], .bool(true))
        XCTAssertEqual(reopened.value["capabilities"]["chat"], .null)
        XCTAssertEqual(reopened.value["reasoningSupport"]["budget"], .object([:]))
        for invalid: SettingsValue in [.number(0), .number(-1), .number(1.5), .string("abc"), .number(.infinity)] {
            draft.put("limits", .object(["maxInputTokens": invalid])); XCTAssertNotNil(modelInformationProblem(draft.value))
        }
        draft.put("limits", .null)
        draft.put("reasoningSupport", .object(["budget": .object(["minTokens": .number(200), "maxTokens": .number(100)])]))
        XCTAssertNotNil(modelInformationProblem(draft.value))
        draft.put("reasoningSupport", .null); XCTAssertNil(modelInformationProblem(draft.value))
        XCTAssertEqual(draft.value["limits"], .null)
        let action = SettingsValue.object(["type": .string("model.override"), "provider": .string("local"), "model": .string("原始型号/Case-Sensitive"), "override": draft.value])
        XCTAssertTrue(action.validSettingsAction); XCTAssertEqual(action["model"].text, "原始型号/Case-Sensitive")
    }

    @MainActor func testU126NativeEditorsRenderWithoutModelCalls() async throws {
        _ = NSApplication.shared
        let room = try temp(), snapshot = u126Snapshot(), drafts = SettingsDrafts()
        let model = AppModel(appURL: room.appendingPathComponent("NoHelper.app"), validationRoot: room,
                             notificationPort: NotificationCoordinator(send: { _ in XCTFail("设置不发送通知") }))
        func allViews(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(allViews) }
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            for id in ["official", "local", ""] {
                let draft = SettingsDraft(providerFormValue(id: id, snapshot: snapshot), stamp: snapshot.stamp)
                if id == "local" { draft.put("auth", .string("none")) }
                let editor = ProviderEditor(model: model, snapshot: snapshot, drafts: drafts, draft: draft, id: id, close: {})
                let window = try await hostView(editor, size: NSSize(width: 580, height: 680), appearance: appearance)
                defer { window.close() }
                let view = try XCTUnwrap(window.contentView)
                view.layoutSubtreeIfNeeded()
                let fields = allViews(view).compactMap { $0 as? NSTextField }
                XCTAssertFalse(fields.contains { $0.stringValue.contains("official.invalid") })
                XCTAssertEqual(fields.contains { $0 is NSSecureTextField }, id.isEmpty, "新密钥使用隐藏输入，保留密钥及无需认证时不显示输入")
                if id == "local" { XCTAssertTrue(fields.contains { $0.stringValue == "http://localhost:8000/custom/v1" }) }
                let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: bitmap)
                XCTAssertGreaterThan(try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).count, 2000)
                XCTAssertFalse(model.settingsBusy); XCTAssertNil(model.settingsError)
                XCTAssertTrue(model.works.isEmpty)
            }
        }
        let draft = SettingsDraft(.object(["capabilities": .object(["tools": .bool(true)])]), stamp: snapshot.stamp)
        let window = try await hostView(OverrideForm(model: model, snapshot: snapshot, drafts: drafts, draft: draft, provider: "local", selected: String(repeating: "很长的精确中文型号/", count: 10), close: {}, reselect: {}), size: NSSize(width: 580, height: 680), appearance: .darkAqua)
        defer { window.close() }
        let content = try XCTUnwrap(window.contentView)
        XCTAssertEqual(content.bounds.width, 580)
        XCTAssertGreaterThanOrEqual(allViews(content).compactMap { $0 as? NSTextField }.count, 3, "展开后可编辑三个独立容量")
        let scroll = try XCTUnwrap(allViews(content).compactMap { $0 as? NSScrollView }.first { ($0.documentView?.bounds.height ?? 0) > $0.contentView.bounds.height })
        let bottom = try XCTUnwrap(scroll.documentView).bounds.height
        scroll.contentView.scroll(to: NSPoint(x: 0, y: bottom - scroll.contentView.bounds.height)); scroll.reflectScrolledClipView(scroll.contentView)
        XCTAssertEqual(scroll.contentView.bounds.maxY, bottom, accuracy: 1)
        let identifier = String(repeating: "原始中文型号/", count: 10) + "Case-Sensitive"
        let choice = SettingsDraft(.object(["type": .string("model.configure"), "choice": .string("cantrip"), "provider": .string("local"), "model": .string(identifier), "initialize": .bool(true)]), stamp: snapshot.stamp)
        let choiceWindow = try await hostView(ModelChoiceEditor(model: model, snapshot: snapshot, draft: choice, drafts: drafts, choice: "cantrip", close: {}), size: NSSize(width: 580, height: 680), appearance: .aqua)
        defer { choiceWindow.close() }
        XCTAssertTrue(allViews(choiceWindow.contentView!).compactMap { $0 as? NSTextField }.contains { $0.stringValue == identifier })
        XCTAssertEqual(choice.value["model"].text, identifier)
        XCTAssertTrue(choice.value["initialize"].flag)
        XCTAssertFalse(model.settingsBusy); XCTAssertNil(model.settingsError)
    }

    func testDiagnosticsArgumentsAndWireAreIndependentOfBuildMode() throws {
        XCTAssertEqual(try Diagnostics.arguments(["--debug", "--log-level", "trace"]), ["--debug", "--log-level", "trace"])
        XCTAssertThrowsError(try Diagnostics.arguments(["--debug", "--no-debug"]))
        XCTAssertThrowsError(try Diagnostics.arguments(["--log-level"]))
        XCTAssertThrowsError(try Diagnostics.arguments(["--log-level", "verbose"]))

    }
    @MainActor func testDebugSurfaceIgnoresLateMenuDisappearance() throws {
        let (model, _) = try controlledModel(options: [:])
        var openedWorkbench = 0
        model.showMainWindow = { openedWorkbench += 1 }
        model.panelVisibility(true)
        let sample = try work()
        model.openWorkInWorkbench(sample)
        XCTAssertEqual(openedWorkbench, 1)
        XCTAssertEqual(model.sessions.selection, [sample.routingKey])
        model.panelVisibility(false)
        XCTAssertEqual(model.sessions.selection, [sample.routingKey])
    }
    func testDiagnosticFileThresholdAndPrivatePermissions() throws {
        let room = try temp(), log = DiagnosticFileLog()
        let configured = expectation(description: "configure"), closed = expectation(description: "close")
        log.configure(dataDir: room.path, level: .error) { problem in XCTAssertNil(problem); configured.fulfill() }
        wait(for: [configured], timeout: 5)
        log.write(.debug, "hidden.event"); log.write(.error, "host.failed")
        log.close { closed.fulfill() }; wait(for: [closed], timeout: 5)
        let closedAgain = expectation(description: "close again")
        log.write(.error, "after.close")
        log.close { closedAgain.fulfill() }; wait(for: [closedAgain], timeout: 5)
        let directory = room.appendingPathComponent("logs")
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        XCTAssertEqual(files.count, 1)
        let text = try String(contentsOf: files[0], encoding: .utf8)
        XCTAssertTrue(text.contains("host.failed")); XCTAssertFalse(text.contains("hidden.event")); XCTAssertFalse(text.contains("after.close"))
        let attributes = try FileManager.default.attributesOfItem(atPath: files[0].path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
    }
    private var helperApp: URL { ProcessInfo.processInfo.environment["MAGIC_NATIVE_TEST_APP"].map { URL(fileURLWithPath: $0) } ?? root.appendingPathComponent(".artifacts/macos/Magic Code.app") }
    private var root: URL { URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() }
    private func temp() throws -> URL {
        let url = URL(fileURLWithPath: "/private/tmp").appendingPathComponent("native-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        return url
    }
    private func fixture(_ name: String) throws -> Data {
        let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("tests/fixtures/native-wire/\(name).json"))) as? [String: Any])
        return try JSONSerialization.data(withJSONObject: raw["message"]!)
    }
    private func work() throws -> NativeWork {
        if case .welcome(_, let projection) = try JSONDecoder().decode(NativeResponse.self, from: fixture("welcome")) { return try XCTUnwrap(projection.works.first) }
        throw WireError.invalid("fixture 没有工作")
    }
    private func changed(_ work: NativeWork, _ changes: [String: Any]) throws -> NativeWork {
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(work)) as? [String: Any])
        changes.forEach { if $0.key == "currentNotice", $0.value is NSNull { object.removeValue(forKey: $0.key) } else { object[$0.key] = $0.value } }
        return try JSONDecoder().decode(NativeWork.self, from: JSONSerialization.data(withJSONObject: object))
    }
    func testWorkPresentationKeepsIdleHistorySeparateAndDisambiguatesPaths() throws {
        let base = try work()
        let idle = try changed(base, ["state": "idle", "action": "", "reason": "", "affected": false, "currentNotice": NSNull()])
        XCTAssertEqual(idle.statusText, "当前空闲")
        XCTAssertNil(WorkGroup.of(try changed(idle, ["terminalOpen": false])))
        XCTAssertEqual(WorkGroup.of(try changed(idle, ["terminalOpen": true])), .opened)
        let unread = try reasonWork(reason())
        XCTAssertEqual(WorkGroup.of(unread), .results)
        let read = try changed(unread, ["currentNotice": ["id": "read", "session": unread.session, "kind": "done", "at": 1, "unread": false, "deliveredTo": ["local"], "fact": "read"]])
        XCTAssertNil(WorkGroup.of(read))
        XCTAssertEqual(WorkGroup.of(try changed(read, ["terminalOpen": true])), .opened)
        XCTAssertEqual(RunState.idle.symbol, "circle")
        let historic = try changed(base, ["state": "running", "currentNotice": ["id": "old", "session": base.session, "kind": "failed", "at": 1, "unread": true, "deliveredTo": [], "fact": "old"]])
        XCTAssertEqual(WorkGroup.of(historic), .running, "历史未读失败不能取代当前运行事实")
        let paths = ["/Users/甲/客户/project", "/Users/乙/客户/project"]
        XCTAssertEqual(WorkList.shortPath(paths[0], among: paths), "…/甲/客户/project")
        XCTAssertEqual(WorkList.shortPath(paths[1], among: paths), "…/乙/客户/project")
    }

    @MainActor func testRemovedTargetAndStaleStopDoNotChangeWorkIdentity() async throws {
        let base = try work()
        let (model, room) = try controlledModel(options: ["works": [JSONSerialization.jsonObject(with: JSONEncoder().encode(base))], "observerControl": true])
        defer { model.systemQuit {} }
        model.start(); try await eventually { model.isCurrent }
        model.panelVisibility(true)
        model.prepareStop(base)
        let newer = try changed(base, ["gen": (base.gen ?? 1) + 1])
        let service = try XCTUnwrap(model.identity).serviceInstance
        try observerCommand(room, ["message": ["t": "native.projection", "projection": ["serviceInstance": service, "revision": 10, "accepting": true, "works": [JSONSerialization.jsonObject(with: JSONEncoder().encode(newer))]]]])
        try await eventually { model.projection?.revision == 10 }
        model.confirmStop()
        XCTAssertNotNil(model.actionMessage)
        XCTAssertFalse(traces(room).contains { ($0["message"] as? [String: Any])?["t"] as? String == "native.stop" })
        try observerCommand(room, ["message": ["t": "native.projection", "projection": ["serviceInstance": service, "revision": 11, "accepting": true, "works": []]]])
        try await eventually { model.projection?.revision == 11 }
        XCTAssertTrue(model.works.isEmpty)
        XCTAssertNil(model.sessions.route)
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    func testBackgroundCountPresentation() throws {
        let base = try work()
        XCTAssertEqual(base.backgroundText, "后台命令数量待确认")
        XCTAssertNil(try changed(base, ["background": 0]).backgroundText)
        XCTAssertEqual(try changed(base, ["background": 3]).backgroundText, "3 个后台命令运行中")
        XCTAssertThrowsError(try changed(base, ["background": -1]))
    }

    func testSharedFixturesDecodeAndRoundTrip() throws {
        let files = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("tests/fixtures/native-wire"), includingPropertiesForKeys: nil).filter { $0.pathExtension == "json" }
        XCTAssertGreaterThanOrEqual(files.count, 37)
        for file in files {
            let row = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
            let data = try JSONSerialization.data(withJSONObject: row["message"]!)
            let roundTrip: () throws -> Data = {
                func recode<T: Codable>(_ type: T.Type) throws -> Data { try JSONEncoder().encode(JSONDecoder().decode(type, from: data)) }
                switch row["family"] as! String {
                case "NativeRequest": return try recode(NativeRequest.self)
                case "NativeResponse": return try recode(NativeResponse.self)
                case "SettingsRequest":
                    let value = try JSONDecoder().decode(SettingsValue.self, from: data)
                    guard value.validSettingsRequest else { throw WireError.invalid("设置请求无效") }
                    return try JSONEncoder().encode(value)
                case "SettingsResult":
                    let value = try JSONDecoder().decode(SettingsCallResult.self, from: data)
                    guard value.request != nil, value.base != nil, value.configPath != nil, value.snapshot != nil || value.error != nil else { throw WireError.invalid("设置结果无效") }
                    return data
                case "HostDiscovery": return try recode(HostDiscovery.self)
                default: throw WireError.invalid("未知 fixture family")
                }
            }
            if row["valid"] as! Bool {
                XCTAssertEqual(try JSONSerialization.jsonObject(with: roundTrip()) as? NSDictionary, row["message"] as? NSDictionary, file.lastPathComponent)
            } else { XCTAssertThrowsError(try roundTrip(), file.lastPathComponent) }
        }
    }
    func testJSONLinesPartialUTF8AndMultipleFrames() throws {
        let payload = Data("{\"t\":\"native.error\",\"reason\":\"中文\"}\n{\"t\":\"native.refresh\"}\n".utf8)
        var reader = JSONLines(); var lines: [Data] = []
        for byte in payload { lines += try reader.append(Data([byte])) }
        XCTAssertEqual(lines.count, 2)
        XCTAssertEqual(try JSONDecoder().decode(NativeResponse.self, from: lines[0]), .error(reason: "中文"))
    }
    func testPrivateAtomicFileWrite() throws {
        let file = try temp().appendingPathComponent("runtime/state.json")
        try PrivateFiles.write(Data("one".utf8), to: file)
        try PrivateFiles.write(Data("two".utf8), to: file)
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "two")
        XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber)?.intValue, 0o600)
    }
    func testLiveGroupsKeepOrderWithinCurrentState() throws {
        let initial = try work(); var list = WorkList()
        let recent = try (0..<14).map { try changed(initial, ["session": "r\($0)", "state": "idle", "affected": false, "currentNotice": NSNull(), "terminalOpen": true, "since": $0]) }
        list.update([initial] + recent, interacting: false)
        XCTAssertEqual(list.rows(.opened, works: [initial] + recent).count, 14)
        let updated = try changed(initial, ["state": "running", "since": 999, "currentNotice": NSNull()])
        list.update([updated] + recent, interacting: true)
        XCTAssertTrue(list.rows(.needsYou, works: [updated] + recent).isEmpty)
        XCTAssertEqual(list.rows(.running, works: [updated] + recent).first?.id, initial.id)
        list.update([updated] + recent, interacting: false)
        XCTAssertTrue(list.rows(.needsYou, works: [updated] + recent).isEmpty)
        XCTAssertEqual(list.rows(.running, works: [updated] + recent).first?.id, initial.id)
    }

    func testCommandPreservesArgumentsAndWorkspace() throws {
        let room = try temp(); let workspace = room.appendingPathComponent("项目 ' \" $() 空格")
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
        let helper = room.appendingPathComponent("magic ' 中文")
        try PrivateFiles.write(Data("#!/bin/sh\nprintf '%s\\n' \"$PWD\" \"${MAGIC_HOME-unset}\" \"$@\"\n".utf8), to: helper, mode: 0o700)
        let session = "session '; echo injected; #"
        let pureCopy = TerminalCommand.copyCommand(session: session)
        XCTAssertEqual(pureCopy, "magic resume 'session '\\''; echo injected; #'")
        XCTAssertFalse(pureCopy.contains("MAGIC_HOME="))
        XCTAssertFalse(pureCopy.contains("cd --"))
        for base in [room.appendingPathComponent("实例 ' \" $(echo injected) 空格"), room] {
            let command = TerminalCommand.shellExecutionCommand(workspace: workspace, customMagicHome: base, executable: helper, session: session)
            let process = Process(); let output = Pipe()
            process.executableURL = URL(fileURLWithPath: "/bin/zsh"); process.arguments = ["-f", "-c", command]; process.standardOutput = output
            process.environment = ["MAGIC_HOME": "/wrong-instance", "PATH": "/usr/bin:/bin"]
            process.currentDirectoryURL = URL(fileURLWithPath: "/")
            try process.run(); process.waitUntilExit()
            let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            XCTAssertEqual(process.terminationStatus, 0)
            XCTAssertEqual(text.split(separator: "\n").map(String.init), [workspace.path, base.path, "resume", session])
        }
    }
    func testDefaultInstalledResumeCommandKeepsOnlyRequiredLocation() {
        XCTAssertEqual(TerminalCommand.copyCommand(session: "session-one"), "magic resume session-one")
        XCTAssertEqual(TerminalCommand.copyCommand(session: "44c5e3f4-1111-2222-3333-444455556666"),
                       "magic resume 44c5e3f4-1111-2222-3333-444455556666")
        let shellCmd = TerminalCommand.shellExecutionCommand(
            workspace: URL(fileURLWithPath: "/Users/example/project"),
            customMagicHome: nil,
            session: "session-one"
        )
        XCTAssertEqual(shellCmd, "cd -- '/Users/example/project' && magic resume session-one")
    }
    @MainActor func testSignedHelperNativeHandshakeInspectAndShutdown() async throws { try await hostRoundTrip() }
    @MainActor private func controlledModel(options: [String: Any], notifications: NotificationCoordinator? = nil) throws -> (AppModel, URL) {
        let room = try temp(); let app = room.appendingPathComponent("Controlled.app")
        let helper = room.appendingPathComponent("components/magic-engine")
        try PrivateFiles.write(Data(contentsOf: root.appendingPathComponent("apps/macos/MagicCodeTests/Fixtures/controlled-helper.py")), to: helper, mode: 0o700)
        try registerFixtureComponents(helper, home: room)
        try FileManager.default.createDirectory(at: app.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        addTeardownBlock {
            _ = try? EngineControl.execute(helper, ["service", "stop", "--home", room.path, "--request", UUID().uuidString])
        }
        let plist: [String: Any] = ["CFBundleIdentifier": "com.magiccode.controlled.dev", "CFBundleShortVersionString": "0.0.0", "CFBundleExecutable": "control", "CFBundlePackageType": "APPL", "MagicProtocolVersion": 1]
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
        try JSONSerialization.data(withJSONObject: options).write(to: room.appendingPathComponent("control.json"))
        let model = AppModel(appURL: app, validationRoot: room, notificationPort: notifications ?? NotificationCoordinator(send: { _ in XCTFail("不得发系统通知") }))
        model.copyText = { _ in }
        return (model, room)
    }
    private func registerFixtureComponents(_ engine: URL, home: URL) throws {
        let cli = home.appendingPathComponent("components/magic-cli")
        try PrivateFiles.write(Data("#!/bin/sh\nexit 0\n".utf8), to: cli, mode: 0o700)
        let components = InstalledComponents(engine: engine.path, cli: cli.path, command: nil)
        try PrivateFiles.write(JSONEncoder().encode(components), to: ComponentInstallation.directory(home).appendingPathComponent("components.json"))
    }
    @MainActor private func eventually(_ condition: () -> Bool, seconds: Double = 5, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition() && Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), "没有观察到所需事实", file: file, line: line)
    }
    @MainActor private func awaitTask(_ task: Task<Void, Never>, seconds: Double = 30, description: @autoclosure () -> String,
                                      file: StaticString = #filePath, line: UInt = #line) async throws {
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask { await task.value }
            group.addTask {
                try await Task.sleep(for: .seconds(seconds))
                throw WireError.invalid("等待异步任务超时")
            }
            do {
                _ = try await group.next()
                group.cancelAll()
            } catch {
                group.cancelAll()
                task.cancel()
                await task.value
                XCTFail(description(), file: file, line: line)
                throw error
            }
        }
    }
    private func traces(_ room: URL) -> [[String: Any]] {
        guard let text = try? String(contentsOf: room.appendingPathComponent("trace.jsonl"), encoding: .utf8) else { return [] }
        return text.split(separator: "\n").compactMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
    }
    private func observerCommand(_ room: URL, _ command: [String: Any]) throws {
        try JSONSerialization.data(withJSONObject: command).write(to: room.appendingPathComponent("observer-command.json"), options: .atomic)
    }
    @MainActor func testAppModelSameRevisionWelcomeRecoversWithoutNewHost() async throws {
        let (model, room) = try controlledModel(options: ["revision": 7, "notice": true, "observerControl": true])
        model.start(); try await eventually { model.isCurrent }
        let identity = try XCTUnwrap(model.identity); let original = model.projection
        var welcomed = 0
        let observation = model.$phase.dropFirst().sink { if $0 == .ready { welcomed += 1 } }
        defer { observation.cancel() }
        model.refreshAfterWake()
        try await eventually { welcomed >= 1 }
        XCTAssertEqual(model.phase, .ready, "同连接的新 welcome 已被 AppModel 处理，应恢复 ready")
        XCTAssertEqual(model.projection, original)
        try observerCommand(room, ["disconnect": true])
        try await eventually { model.phase == .unreachable }
        try await eventually { welcomed >= 2 }
        XCTAssertEqual(model.phase, .ready, "故障自动重连的新 welcome 已处理，应恢复 ready")
        try observerCommand(room, ["disconnect": true])
        try await eventually { model.phase == .unreachable }
        model.retry()
        try await eventually { welcomed >= 3 }
        XCTAssertEqual(model.phase, .ready)
        XCTAssertEqual(model.identity, identity); XCTAssertEqual(model.projection, original)
        XCTAssertEqual(traces(room).filter { $0["event"] as? String == "started" }.count, 1)
        XCTAssertFalse(traces(room).contains { ($0["message"] as? [String: Any])?["t"] as? String == "cmd" })
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }
    @MainActor func testAppModelWelcomeKeepsNewerProjectionAndRejectsWrongService() async throws {
        let (model, room) = try controlledModel(options: ["revision": 7, "observerControl": true])
        model.start(); try await eventually { model.isCurrent }
        let identity = try XCTUnwrap(model.identity)
        try observerCommand(room, ["message": ["t": "native.projection", "projection": ["serviceInstance": identity.serviceInstance, "revision": 9, "accepting": false, "works": []]]])
        try await eventually { model.phase == .stopping }
        var welcomed = false
        let observation = model.$phase.dropFirst().sink { if $0 == .stopping { welcomed = true } }
        defer { observation.cancel() }
        model.refreshAfterWake()
        try await eventually { welcomed }
        XCTAssertEqual(model.phase, .stopping)
        XCTAssertEqual(model.projection?.revision, 9); XCTAssertEqual(model.projection?.accepting, false)
        let encodedIdentity = try JSONSerialization.jsonObject(with: JSONEncoder().encode(identity))
        try observerCommand(room, ["message": ["t": "native.welcome", "identity": encodedIdentity, "projection": ["serviceInstance": "another-service", "revision": 10, "accepting": true, "works": []]]])
        try await eventually { model.phase == .fault("连接的核心身份已改变") }
        XCTAssertFalse(model.isCurrent); XCTAssertEqual(model.projection?.revision, 9)
        XCTAssertEqual(traces(room).filter { $0["event"] as? String == "started" }.count, 1)
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    @MainActor func testRemovingAppIntegrationPreservesIndependentComponentsAndEngine() async throws {
        let (model, room) = try controlledModel(options: [:])
        model.start(); try await eventually { model.isCurrent }
        let identity = model.identity, cli = try model.cliURL, engine = try model.engineURL
        var finished = false
        model.uninstallIntegration(onQuitRequest: { model.requestQuit { finished = true } })
        try await eventually { finished }
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: cli.path))
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: engine.path))
        let status = try await EngineControl.run(engine: engine, action: "status", home: room)
        XCTAssertEqual(status.record?.identity, identity); XCTAssertEqual(status.state, "ready")
        XCTAssertFalse(traces(room).contains { $0["event"] as? String == "shutdown" })
    }
    @MainActor func testAppExitLeavesEngineAndNewAppReusesIt() async throws {
        let (model, room) = try controlledModel(options: [:])
        model.start(); try await eventually { model.isCurrent }
        let identity = model.identity
        var finished = false
        model.requestQuit { finished = true }; try await eventually { finished }
        let result = try await EngineControl.run(engine: try model.engineURL, action: "status", home: room)
        XCTAssertEqual(result.state, "ready"); XCTAssertEqual(result.record?.identity, identity)
        XCTAssertFalse(traces(room).contains { $0["event"] as? String == "shutdown" })
        let second = AppModel(appURL: model.appURL, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in }))
        second.start(); try await eventually { second.isCurrent }
        XCTAssertEqual(second.identity, identity)
        second.confirmEngineStop(); try await eventually { second.phase == .stopped }
        XCTAssertEqual(traces(room).filter { $0["event"] as? String == "started" }.count, 1)
        second.requestQuit {}
    }
    @MainActor func testExplicitStopCanRetryAfterFailure() async throws {
        let (model, room) = try controlledModel(options: ["stop": "error"])
        model.start(); try await eventually { model.isCurrent }
        model.confirmEngineStop()
        try await eventually { if case .fault = model.phase { return true }; return false }
        XCTAssertFalse(model.engineBusy)
        model.confirmEngineStop(); try await eventually { model.phase == .stopped }
        XCTAssertEqual(traces(room).filter { $0["event"] as? String == "shutdown" }.count, 1)
        model.requestQuit {}
    }

    @MainActor func testD55ResponsibilityRefusesBaseChange() async throws {
        let busy = try changed(work(), ["state": "running", "affected": true])
        let (model, room) = try controlledModel(options: ["works": [JSONSerialization.jsonObject(with: JSONEncoder().encode(busy))]])
        defer { model.systemQuit {} }
        model.start(); try await eventually { model.isCurrent }
        let identity = model.identity
        model.changeBase(room.appendingPathComponent("another"))
        try await eventually { !model.engineBusy }
        XCTAssertEqual(model.identity, identity); XCTAssertEqual(model.selectedBase, room)
        XCTAssertTrue(model.actionMessage?.contains("无法切换基础路径") == true)
        XCTAssertFalse(traces(room).contains { $0["event"] as? String == "shutdown" })
        var finished = false; model.systemQuit { finished = true }; try await eventually { finished }
    }
    @MainActor func testPassiveRefreshDoesNotRestartStoppedEngine() async throws {
        let (model, room) = try controlledModel(options: [:])
        model.start(); try await eventually { model.isCurrent }
        _ = try await EngineControl.run(engine: try model.engineURL, action: "stop", home: room)
        model.refreshAfterWake(); try await eventually { model.phase == .stopped }
        XCTAssertEqual(traces(room).filter { $0["event"] as? String == "started" }.count, 1)
        model.requestQuit {}
    }
    @MainActor func testWorkResumeOnlyCopiesAndKeepsInstanceAndWorkspace() async throws {
        let (model, room) = try controlledModel(options: ["notice": true])
        defer { model.systemQuit {} }
        var copies: [String] = []
        model.copyText = { copies.append($0) }
        model.start(); try await eventually { model.isCurrent }
        let item = try changed(XCTUnwrap(model.works.first), ["workspace": [room.appendingPathComponent("中文 空格 ' \" $()").path]])
        for _ in 0..<2 { model.copyCommand(item) }
        let command = model.resumeCommand(item)
        XCTAssertEqual(command, "magic resume session-completed")
        XCTAssertEqual(copies, [command, command]); XCTAssertEqual(model.actionMessage, "已复制")
        XCTAssertFalse(command.contains("MAGIC_HOME="))
        XCTAssertFalse(command.contains("cd --"))
        XCTAssertFalse(command.contains("--open-request"))
        XCTAssertFalse(command.contains(".app/"))
        XCTAssertFalse(traces(room).contains { ($0["message"] as? [String: Any])?["t"] as? String == "native.inspect" })
        try FileManager.default.removeItem(at: model.cliURL)
        model.copyCommand(item)
        XCTAssertEqual(copies.count, 3)
        XCTAssertEqual(model.actionMessage, "已复制")
        XCTAssertTrue(model.isCurrent)
    }

    @MainActor func testTerminalLauncherScriptsEscapingAndPreferences() async throws {
        XCTAssertEqual(
            try TerminalLauncher.appleScriptString("/tmp/中文 \"引号\" \\ 反斜杠"),
            "\"/tmp/中文 \\\"引号\\\" \\\\ 反斜杠\""
        )
        for bad in ["/tmp/line\nbreak", "/tmp/tab\there", "/tmp/cr\rhere", "/tmp/nul\0here"] {
            XCTAssertThrowsError(try TerminalLauncher.appleScriptString(bad)) { error in
                XCTAssertEqual(error as? TerminalLauncherError, .invalidAppleScriptCharacter)
            }
        }

        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .copyOnly, isInstalled: { _ in true }), .copyOnly)
        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .auto, isInstalled: { $0 == .ghostty || $0 == .terminal }), .ghostty)
        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .auto, isInstalled: { $0 == .iterm2 || $0 == .terminal }), .iterm2)
        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .auto, isInstalled: { $0 == .terminal }), .terminal)
        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .auto, isInstalled: { _ in false }), .copyOnly)
        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .warp, isInstalled: { $0 == .terminal }), .copyOnly)
        XCTAssertEqual(TerminalLauncher.resolveTerminal(preferred: .warp, isInstalled: { $0 == .warp }), .warp)

        let workspace = URL(fileURLWithPath: "/Users/example/工作区 \"main\"")
        let customBase = URL(fileURLWithPath: "/Users/example/custom base")
        let ghosttyTab = try TerminalLauncher.ghosttyScript(
            workspace: workspace, customMagicHome: nil, session: "44c5e3f4-1111-2222-3333-444455556666", openMode: .newTab
        )
        XCTAssertTrue(ghosttyTab.contains("new tab in front window with configuration cfg"))
        XCTAssertTrue(ghosttyTab.contains("set initial working directory of cfg to \"/Users/example/工作区 \\\"main\\\"\""))
        XCTAssertTrue(ghosttyTab.contains("set initial input of cfg to \"magic resume 44c5e3f4-1111-2222-3333-444455556666\" & linefeed"))
        XCTAssertFalse(ghosttyTab.contains("environment variables"))

        let ghosttyWindow = try TerminalLauncher.ghosttyScript(
            workspace: workspace, customMagicHome: customBase, session: "s-1", openMode: .newWindow
        )
        XCTAssertTrue(ghosttyWindow.contains("new window with configuration cfg"))
        XCTAssertFalse(ghosttyWindow.contains("new tab in front window"))
        XCTAssertTrue(ghosttyWindow.contains("set environment variables of cfg to {\"MAGIC_HOME=/Users/example/custom base\"}"))

        let terminalScript = try TerminalLauncher.terminalAppScript(
            workspace: workspace, customMagicHome: customBase, session: "s-1"
        )
        XCTAssertTrue(terminalScript.contains("tell application id \"com.apple.Terminal\""))
        XCTAssertTrue(terminalScript.contains("do script "))
        XCTAssertFalse(terminalScript.contains("System Events"))
        XCTAssertFalse(terminalScript.contains("keystroke"))

        let itermScript = try TerminalLauncher.iterm2Script(
            workspace: workspace, customMagicHome: nil, session: "s-1", openMode: .newTab
        )
        XCTAssertTrue(itermScript.contains("tell application id \"com.googlecode.iterm2\""))
        XCTAssertTrue(itermScript.contains("create tab with default profile"))
        XCTAssertTrue(itermScript.contains("write text "))

        let warpTab = TerminalLauncher.warpURL(workspace: workspace, openMode: .newTab)
        let warpWindow = TerminalLauncher.warpURL(workspace: workspace, openMode: .newWindow)
        XCTAssertEqual(warpTab?.scheme, "warp")
        XCTAssertEqual(warpTab?.host, "action")
        XCTAssertEqual(warpTab?.path, "/new_tab")
        XCTAssertEqual(URLComponents(url: try XCTUnwrap(warpTab), resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "path" })?.value, workspace.path)
        XCTAssertEqual(warpWindow?.path, "/new_window")

        let (model, room) = try controlledModel(options: ["notice": true])
        defer { model.systemQuit {} }
        XCTAssertEqual(model.preferredTerminal, .auto)
        XCTAssertEqual(model.terminalOpenMode, .newTab)
        XCTAssertNil(model.customMagicHome)

        model.setPreferredTerminal(.ghostty)
        model.setTerminalOpenMode(.newWindow)
        let reloaded = AppModel(appURL: room.appendingPathComponent("Magic Code.app"), validationRoot: room,
                                notificationPort: NotificationCoordinator(send: { _ in }))
        XCTAssertEqual(reloaded.preferredTerminal, .ghostty)
        XCTAssertEqual(reloaded.terminalOpenMode, .newWindow)

        var launchedArgs: (PreferredTerminal, TerminalOpenMode, String, String)?
        model.terminalLaunchHandler = { preferred, openMode, ws, _, _, session, _ in
            launchedArgs = (preferred, openMode, ws.path, session)
            return TerminalLaunchOutcome(
                terminal: .ghostty,
                status: .fallbackCopied(reason: "not authorized", needsAutomationPermission: true),
                copiedCommand: TerminalCommand.copyCommand(session: session),
                message: "请在「系统设置 › 隐私与安全性 › 自动化」允许控制 Ghostty；已复制接回命令"
            )
        }
        model.start(); try await eventually { model.isCurrent }
        let primaryDir = room.appendingPathComponent("primary-ws").path
        let item = try changed(XCTUnwrap(model.works.first), ["workspace": [primaryDir]])
        model.openInTerminal(item)
        try await eventually { model.terminalLaunchNotice != nil }
        XCTAssertEqual(launchedArgs?.0, .ghostty)
        XCTAssertEqual(launchedArgs?.1, .newWindow)
        XCTAssertEqual(launchedArgs?.2, primaryDir)
        XCTAssertEqual(launchedArgs?.3, "session-completed")
        XCTAssertTrue(model.terminalNeedsAutomationPermission)
        XCTAssertEqual(model.actionMessage, model.terminalLaunchNotice)
    }

    @MainActor func testStatusPanelNaturalWindowKeepsUnreadResultVisible() async throws {
        _ = NSApplication.shared
        let item = try reasonWork(reason())
        let (model, _) = try controlledModel(options: ["works": [JSONSerialization.jsonObject(with: JSONEncoder().encode(item))]])
        defer { model.systemQuit {} }
        model.start(); try await eventually { model.isCurrent }
        XCTAssertEqual(model.works.count, 1)
        XCTAssertEqual(model.list.rows(.results, works: model.works).count, 1)
        let controller = NSHostingController(rootView: StatusPanel(model: model))
        // 菜单栏按内容的自然尺寸开窗；固定 650 高的截图会掩盖滚动区塌陷。
        let size = controller.view.fittingSize
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentViewController = controller
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(250))
        controller.view.layoutSubtreeIfNeeded()
        func scrollViews(_ view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap(scrollViews)
        }
        let scroll = try XCTUnwrap(scrollViews(controller.view).first)
        let bitmap = try XCTUnwrap(controller.view.bitmapImageRepForCachingDisplay(in: controller.view.bounds))
        controller.view.cacheDisplay(in: controller.view.bounds, to: bitmap)
        XCTAssertNotNil(bitmap.representation(using: .png, properties: [:]))
        XCTAssertGreaterThanOrEqual(scroll.contentView.bounds.height, 44, "自然尺寸必须保留可操作的完整工作行")
        XCTAssertEqual(scroll.contentView.bounds.height, try XCTUnwrap(scroll.documentView).bounds.height, accuracy: 1,
                       "单行列表按内容自然取高，不留旧的固定最小高度，也不截断行内容")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    @MainActor func testNativeFramesLightDarkBusyIdleAndFailure() async throws {
        _ = NSApplication.shared
        let base = try work()
        let first = try changed(base, ["currentNotice": ["id": "notice-one", "session": base.session, "kind": "needs-you", "at": 1, "unread": true, "deliveredTo": [], "fact": "event:42",
            "detail": String(repeating: "需要确认写入工作区外的完整路径，以及此次操作的影响范围。长说明必须能完整查看，不能把主要接回动作挤出面板。\n\n", count: 12)]])
        let busy = try [first,
            changed(first, ["session": "running", "state": "running", "action": "正在运行测试", "workspace": ["/tmp/另一个同名项目/项目"], "currentNotice": NSNull()]),
            changed(first, ["session": "unknown", "state": "unknown", "action": "等待核对实际状态", "gen": NSNull(), "currentNotice": NSNull()]),
            changed(first, ["session": "result", "state": "idle", "action": "结果可查看", "gen": NSNull(), "affected": false, "currentNotice": NSNull()])]
        let raw = try busy.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }
        let (model, _) = try controlledModel(options: ["works": raw])
        model.start(); try await eventually { model.isCurrent }
        func assertRender(_ window: NSWindow, name: String) async throws {
            XCTAssertFalse(window.isVisible, "原生帧必须离屏，不弹出真实窗口")
            let view = try XCTUnwrap(window.contentView)
            try await Task.sleep(for: .milliseconds(250))
            view.layoutSubtreeIfNeeded(); view.displayIfNeeded()
            let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            XCTAssertGreaterThan(png.count, 2000, name)
            window.close()
            // Let the old panel unmount before the next explicit navigation intent.
            try await Task.sleep(for: .milliseconds(100))
        }
        func capture<V: View>(_ content: V, name: String, size: NSSize? = nil, appearance: NSAppearance.Name, exercise: ((NSWindow) async throws -> Void)? = nil) async throws {
            let controller = NSHostingController(rootView: content)
            let frame = size ?? controller.view.fittingSize
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: frame), styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: appearance); window.isReleasedWhenClosed = false
            controller.view.frame = NSRect(origin: .zero, size: frame); window.contentViewController = controller
            try await Task.sleep(for: .milliseconds(250))
            if let exercise {
                window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
                window.orderBack(nil)
                defer { window.orderOut(nil) }
                XCTAssertLessThan(window.frame.maxX, 0, "访问测试窗口不得移到用户桌面")
                try await Task.sleep(for: .milliseconds(250))
                try await exercise(window)
            }
            try await assertRender(window, name: name)
        }
        func scrollViews(_ view: NSView) -> [NSScrollView] {
            (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap(scrollViews)
        }
        func scrollBottom(_ window: NSWindow) throws -> NSScrollView {
            let scroll = try XCTUnwrap(scrollViews(try XCTUnwrap(window.contentView)).last { $0.documentView != nil })
            let height = try XCTUnwrap(scroll.documentView).bounds.height
            scroll.contentView.scroll(to: NSPoint(x: 0, y: max(0, height - scroll.contentView.bounds.height)))
            scroll.reflectScrolledClipView(scroll.contentView)
            return scroll
        }
        try await capture(StatusPanel(model: model).environment(\.colorScheme, .light), name: "busy-light", appearance: .aqua)
        try await capture(StatusPanel(model: model).environment(\.colorScheme, .dark), name: "busy-dark", appearance: .darkAqua)
        let quitAlert = model.makeEngineStopAlert()
        XCTAssertEqual(quitAlert.buttons.map(\.title), ["取消", "停止 Engine"])
        XCTAssertEqual(quitAlert.buttons.first?.keyEquivalent, "\r")
        XCTAssertEqual(quitAlert.buttons.last?.keyEquivalent, "")
        try await capture(QuitImpactList(affected: model.affected)
            .background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .light),
            name: "quit-impact-list", size: NSSize(width: 360, height: 300), appearance: .aqua)
        model.phase = .fault("连接已断开，重试后核对当前状态。")
        try await capture(StatusPanel(model: model).environment(\.colorScheme, .light), name: "failure", appearance: .aqua)
        model.phase = .ready
        // The controlled helper owns no real work; use the normal stop responsibility.
        var finished = false; model.requestQuit { finished = true }; model.confirmQuit(); try await eventually { finished }
        let (idle, _) = try controlledModel(options: [:]); idle.start(); try await eventually { idle.isCurrent }
        try await capture(StatusPanel(model: idle).environment(\.colorScheme, .light), name: "idle", appearance: .aqua)
        idle.rememberSettingsCategory("app")
        idle.cliDirectory = idle.userHome.appendingPathComponent("这是一个用于验证完整显示与复制的很长命令安装目录/还有一层中文目录/bin").path
        try await capture(SettingsView(model: idle).environment(\.colorScheme, .dark), name: "settings-dark", size: NSSize(width: 800, height: 680), appearance: .darkAqua)
        try await capture(SettingsView(model: idle).environment(\.colorScheme, .dark), name: "settings-bottom-dark", size: NSSize(width: 800, height: 680), appearance: .darkAqua) { window in
            let scroll = try scrollBottom(window)
            try await Task.sleep(for: .milliseconds(100))
            let document = try XCTUnwrap(scroll.documentView)
            XCTAssertGreaterThanOrEqual(scroll.contentView.bounds.maxY + 1, document.bounds.maxY)
            var copied: String?; idle.copyText = { copied = $0 }
            idle.copyText(idle.cliDirectory); XCTAssertEqual(copied, idle.cliDirectory)
        }
        var idleFinished = false; idle.requestQuit { idleFinished = true }; try await eventually { idleFinished }
    }
    /// 状态栏那一枚：三态判据只取投影事实与相位；深浅两张帧验品牌符号的 template 反色。
    @MainActor func testMenuBarMarkThreeStatesAndBothAppearances() async throws {
        _ = NSApplication.shared
        let first = try work()
        let (idle, _) = try controlledModel(options: [:])
        idle.start(); try await eventually { idle.isCurrent }
        XCTAssertEqual(idle.menuBarState, .idle, "没有工作就是空闲静态")

        let running = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            try changed(first, ["session": "running", "state": "running", "action": "正在运行测试", "currentNotice": NSNull()])))
        let (active, _) = try controlledModel(options: ["works": [running]])
        active.start(); try await eventually { active.isCurrent }
        XCTAssertEqual(active.menuBarState, .active, "有受影响的工作就是执行中")

        let waiting = try JSONSerialization.jsonObject(with: JSONEncoder().encode(try changed(first, ["currentNotice": NSNull()])))
        let (attention, _) = try controlledModel(options: ["works": [waiting]])
        attention.start(); try await eventually { attention.isCurrent }
        XCTAssertEqual(attention.menuBarState, .attention, "等答复就是需要你")
        attention.phase = .fault("连接已断开，重试后核对当前状态。")
        XCTAssertEqual(attention.menuBarState, .attention, "异常也是注意标记，不新增第四态")

        // 硬要求：三态同画布宽。菜单栏项宽跟着图宽走，三态不同宽就会把相邻图标推来推去。
        let widths = Set([MenuBarState.idle, .active, .attention].map { MenuBarMark.image(for: $0).size.width })
        XCTAssertEqual(widths.count, 1, "三态必须同宽，实际 \(widths.sorted())")
        XCTAssertEqual(MenuBarMark.image(for: .idle).size.width, MenuBarMark.width)

        // 下面这套帧走的是跟产品同一条取图路径（`Bundle(for:)` 取的同一支 Assets.xcassets，
        // 测试 target 也挂着它）。别改回「测试自己从仓库注入一支文件」——那跟产品不是同一条路，
        // U103 那版「真机什么都不画」的缺陷就是这么被离屏帧放过去的。
        let states: [(MenuBarState, String)] = [(.idle, "空闲静态"), (.active, "有执行"), (.attention, "需要你或异常")]
        func row(_ appearance: NSAppearance.Name, name: String) async throws {
            let dark = appearance == .darkAqua
            let content = HStack(spacing: 30) {
                ForEach(Array(states.enumerated()), id: \.offset) { _, entry in
                    HStack(spacing: 6) {
                        MenuBarMark(state: entry.0)
                        Text(entry.1).font(.system(size: 12)).foregroundStyle(.primary)
                    }
                }
            }
            .padding(.horizontal, 16).frame(height: 24)
            .background(Color(white: dark ? 0.13 : 0.91))
            .environment(\.colorScheme, dark ? .dark : .light)
            let size = NSSize(width: 380, height: 24)
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: appearance); window.isReleasedWhenClosed = false
            let controller = NSHostingController(rootView: content)
            controller.view.frame = NSRect(origin: .zero, size: size); window.contentViewController = controller
            try await Task.sleep(for: .milliseconds(250))
            XCTAssertFalse(window.isVisible, "原生帧必须离屏，不弹出真实窗口")
            let view = try XCTUnwrap(window.contentView)
            view.layoutSubtreeIfNeeded(); view.displayIfNeeded()
            let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
            view.cacheDisplay(in: view.bounds, to: bitmap)
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            XCTAssertGreaterThan(png.count, 2000, name)
            window.close()
        }
        try await row(.aqua, name: "u103-menu-bar-light")
        try await row(.darkAqua, name: "u103-menu-bar-dark")
    }
    @MainActor func testReconnectSeedsUnreadFactsAndCancelsOfflineBatch() async throws {
        final class CoalescingGate: @unchecked Sendable {
            private let lock = NSLock()
            private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, any Error>)] = []
            private(set) var durations: [Duration] = []
            private(set) var cancelledCount = 0

            var startedCount: Int {
                lock.withLock { durations.count }
            }

            func wait(_ duration: Duration) async throws {
                let id = UUID()
                try Task.checkCancellation()
                try await withTaskCancellationHandler {
                    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                        enum Outcome { case wait, cancelled }
                        let outcome: Outcome = lock.withLock {
                            durations.append(duration)
                            if Task.isCancelled {
                                cancelledCount += 1
                                return .cancelled
                            }
                            waiters.append((id, continuation))
                            return .wait
                        }
                        if outcome == .cancelled {
                            continuation.resume(throwing: CancellationError())
                        }
                    }
                } onCancel: {
                    let continuation: CheckedContinuation<Void, any Error>? = lock.withLock {
                        if let index = waiters.firstIndex(where: { $0.id == id }) {
                            cancelledCount += 1
                            return waiters.remove(at: index).continuation
                        }
                        return nil
                    }
                    continuation?.resume(throwing: CancellationError())
                }
            }

            func releaseNext() -> Bool {
                let continuation: CheckedContinuation<Void, any Error>? = lock.withLock {
                    waiters.isEmpty ? nil : waiters.removeFirst().continuation
                }
                continuation?.resume(returning: ())
                return continuation != nil
            }
        }

        let first = try work()
        let identity = ServiceIdentity(protocol: 1, version: "0.0.0", source: "/tmp/helper", serviceInstance: "s", base: "/tmp/data")
        func projection(_ ids: [String], revision: Int) throws -> NativeProjection {
            let notice = AttentionItem(id: ids.last!, session: first.session, kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: nil, unread: true, deliveredTo: [], fact: ids.last!)
            return NativeProjection(serviceInstance: "s", revision: revision, accepting: true, works: [try changed(first, ["currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))])])
        }
        var sent: [NoticeDelivery] = []
        let gate = CoalescingGate()
        let notifications = NotificationCoordinator(send: { sent.append($0) }, sleep: { try await gate.wait($0) })
        notifications.enabled = true
        notifications.beginConnection(try projection(["old"], revision: 1), identity: identity)
        notifications.observe(try projection(["old", "queued"], revision: 2), identity: identity)
        try await eventually { gate.startedCount == 1 }
        notifications.disconnect()
        try await eventually { gate.cancelledCount == 1 }
        notifications.beginConnection(try projection(["old", "queued", "offline"], revision: 3), identity: identity)
        notifications.observe(try projection(["old", "queued", "offline"], revision: 4), identity: identity)
        await Task.yield()
        XCTAssertEqual(gate.startedCount, 1, "重连水位已吸收 offline，不应重新启动合并计时器")
        XCTAssertTrue(sent.isEmpty)
        notifications.observe(try projection(["old", "queued", "offline", "live"], revision: 5), identity: identity)
        try await eventually { gate.startedCount == 2 }
        XCTAssertTrue(gate.releaseNext())
        try await eventually { sent.count == 1 }
        XCTAssertEqual(sent.map(\.route.notice.id), ["live"])
        XCTAssertEqual(gate.durations, [.seconds(2), .seconds(2)])
        notifications.disconnect()
    }
    @MainActor func testNotificationCollectorTwoSecondsAndReadCancellation() async throws {
        let first = try work()
        let identity = ServiceIdentity(protocol: 1, version: "0.0.0", source: "/tmp/helper", serviceInstance: "s", base: "/tmp/data")
        let now = Date().timeIntervalSince1970 * 1000
        func row(id: String, unread: Bool = true) throws -> NativeWork {
            let notice = AttentionItem(id: id, session: first.session, kind: .needsYou, at: now, detail: nil, unread: unread, deliveredTo: [], fact: "event:\(id)")
            return try changed(first, ["currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))])
        }
        var sent: [NoticeDelivery] = []; var acknowledged: [String] = []
        let notifications = NotificationCoordinator(send: { sent.append($0) })
        notifications.delivered = { _, ids in acknowledged += ids }
        notifications.observe(NativeProjection(serviceInstance: "s", revision: 1, accepting: true, works: [try row(id: "disabled")]), identity: identity)
        XCTAssertTrue(sent.isEmpty); XCTAssertTrue(acknowledged.isEmpty)
        notifications.enabled = true
        notifications.observe(NativeProjection(serviceInstance: "s", revision: 2, accepting: true, works: [try row(id: "first")]), identity: identity)
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(sent.isEmpty, "两秒合并窗内不得提前投递")
        notifications.observe(NativeProjection(serviceInstance: "s", revision: 3, accepting: true, works: [try row(id: "first", unread: false)]), identity: identity)
        try await Task.sleep(for: .milliseconds(1100))
        XCTAssertTrue(sent.isEmpty, "明确已读应撤销尚未发出的提醒")
        notifications.observe(NativeProjection(serviceInstance: "s", revision: 4, accepting: true, works: [try row(id: "second")]), identity: identity)
        try await eventually { sent.count == 1 && acknowledged == ["second"] }
        XCTAssertEqual(sent.count, 1); XCTAssertEqual(acknowledged, ["second"])
        notifications.observe(NativeProjection(serviceInstance: "s", revision: 5, accepting: true, works: [try row(id: "second")]), identity: identity)
        XCTAssertEqual(sent.count, 1, "投递事实去重，不调用业务已读")
    }

    // MARK: U102 · 三条发现的判据（只调用修前已存在的 API，红必须是行为红）

    /// 系统验收身份下的模型：bundle 前缀/固定根/capability 都齐，两个开关才是可用的。
    @MainActor private func systemTestModel(allow: [String] = ["notifications", "login"],
                                            status: @escaping () async -> UNAuthorizationStatus,
                                            request: @escaping () async throws -> Bool = { true },
                                            options: [String: Any] = [:], legacyPreference: Bool? = nil,
                                            send: @escaping (NoticeDelivery) -> Void = { _ in }) throws -> (AppModel, URL) {
        let room = URL(fileURLWithPath: "/private/tmp/magic-system-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: room, withIntermediateDirectories: true)
        addTeardownBlock {
            // 偏好现在落在 room 里（见 `AppModel` 里 `defaults` 的构造），随房间一起删。
            // **这里不再去动真实 `~/Library/Preferences`**：U106 之前那两行是在跟 cfprefsd 的
            // **异步刷盘**赛跑——`removePersistentDomain` 加删文件都做了，守护进程照样在进程退出后
            // 把域名刷回来（实测跑一次 `check.sh` 仍漏 3 条）。改到根上：压根不在那儿建域。
            try? FileManager.default.removeItem(at: room)
        }
        let bundle = "com.magiccode.validation." + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() + ".dev"
        let app = room.appendingPathComponent("Magic Code 系统验收.app")
        let helper = room.appendingPathComponent("components/magic-engine")
        try PrivateFiles.write(Data(contentsOf: root.appendingPathComponent("apps/macos/MagicCodeTests/Fixtures/controlled-helper.py")), to: helper, mode: 0o700)
        try registerFixtureComponents(helper, home: room)
        try FileManager.default.createDirectory(at: app.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        addTeardownBlock {
            _ = try? EngineControl.execute(helper, ["service", "stop", "--home", room.path, "--request", UUID().uuidString])
        }
        let plist: [String: Any] = ["CFBundleIdentifier": bundle, "CFBundleShortVersionString": "0.0.0", "CFBundleExecutable": "control",
                                    "CFBundlePackageType": "APPL", "MagicProtocolVersion": 1, "MagicSystemTestRoot": room.path]
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
        var control: [String: Any] = ["systemTest": true, "source": helper.path, "works": []]
        options.forEach { control[$0.key] = $0.value }
        try JSONSerialization.data(withJSONObject: control).write(to: room.appendingPathComponent("control.json"))
        try JSONSerialization.data(withJSONObject: ["bundle": bundle, "allow": allow]).write(to: room.appendingPathComponent("system-authorization.json"))
        // 旧版本才会存这份「App 自己的开没开」；本轮起 App 不许再读它。
        if let legacyPreference { UserDefaults(suiteName: "MagicCode.Validation.\(room.lastPathComponent)")?.set(legacyPreference, forKey: "notificationsEnabled") }
        let port = NotificationCoordinator(send: { delivery in send(delivery) }, status: status, request: request)
        return (AppModel(appURL: app, validationRoot: room, notificationPort: port), room)
    }

    /// 一条「刚发生」的未读事实（`at` 取当前时刻，才过得了启用时刻那道门）。
    @MainActor private func freshNoticeRow(_ id: String) throws -> [String: Any] {
        let notice = AttentionItem(id: id, session: "s-\(id)", kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: nil,
                                   unread: true, deliveredTo: [], fact: "event:\(id)")
        let work = try changed(try work(), ["session": "s-\(id)", "state": "idle", "affected": false,
                                             "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))])
        return try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(work)) as? [String: Any])
    }

    @MainActor private func pushWorks(_ works: [NativeWork], to room: URL) throws {
        let helper = room.appendingPathComponent("components/magic-engine")
        let raw = try works.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }
        try JSONSerialization.data(withJSONObject: ["systemTest": true, "source": helper.path, "works": raw]).write(to: room.appendingPathComponent("control.json"))
    }

    @MainActor private func hostView<V: View>(_ content: V, size: NSSize, appearance: NSAppearance.Name) async throws -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance); window.isReleasedWhenClosed = false
        let controller = NSHostingController(rootView: content)
        controller.view.frame = NSRect(origin: .zero, size: size); window.contentViewController = controller
        try await Task.sleep(for: .milliseconds(400))
        return window
    }

    private func switches(in window: NSWindow) -> [NSControl] {
        var found: [NSControl] = []
        func walk(_ view: NSView) {
            if let control = view as? NSControl, String(describing: type(of: control)).contains("Switch") { found.append(control) }
            view.subviews.forEach(walk)
        }
        if let content = window.contentView { walk(content) }
        return found
    }

    @MainActor private func assertFrameRender(_ window: NSWindow, name: String, offscreen: Bool = true) async throws {
        let view = try XCTUnwrap(window.contentView)
        // 离屏托管视图先同步平台控件；真实有标题窗口保留位置与可见生命周期。
        if offscreen {
            window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
            window.orderBack(nil)
            XCTAssertLessThan(window.frame.maxX, 0, "验收窗口不得移到用户桌面")
        } else { XCTAssertTrue(window.isVisible) }
        defer { if offscreen { window.orderOut(nil) } }
        try await Task.sleep(for: .milliseconds(350))
        view.layoutSubtreeIfNeeded(); view.displayIfNeeded()
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        XCTAssertGreaterThan(png.count, 2000, name)
    }

    /// 五态表（设计正文·通知节）：偏好默认开；系统那一格**只在受阻时出现**，各带一条路。
    /// 验证默认开关和五态渲染；具体文案与可见布局仍需产品验收。
    @MainActor func testPreferenceDefaultsOnAndSystemRowOnlyWhenBlocked() async throws {
        _ = NSApplication.shared
        var status: UNAuthorizationStatus = .notDetermined
        let (model, _) = try systemTestModel(status: { status })
        model.start(); try await eventually { model.isCurrent }
        XCTAssertTrue(model.notificationsEnabled, "「提醒我」默认开：没说不要就是要")
        model.rememberSettingsCategory("app")
        let window = try await hostView(SettingsView(model: model), size: NSSize(width: 800, height: 680), appearance: .aqua)
        defer { window.close() }
        XCTAssertEqual(switches(in: window).count, 2, "两个开关：登录项与「提醒我」")
        // 五态均验证实际原生渲染。
        try await assertFrameRender(window, name: "u102-五态-开-未问过")
        status = .authorized; await model.notifications.refreshAuthorization(); try await Task.sleep(for: .milliseconds(250))
        try await assertFrameRender(window, name: "u102-五态-开-已允许")
        status = .denied; await model.notifications.refreshAuthorization(); try await Task.sleep(for: .milliseconds(250))
        try await assertFrameRender(window, name: "u102-五态-开-已拒绝")
        status = .provisional; await model.notifications.refreshAuthorization(); try await Task.sleep(for: .milliseconds(250))
        try await assertFrameRender(window, name: "u102-五态-开-静默送达")
        await model.setNotifications(false); try await Task.sleep(for: .milliseconds(250))
        try await assertFrameRender(window, name: "u102-五态-关-任意")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// 请求时机：偏好开、系统未问过 ⇒ **第一次真要提醒时**才请求（不是首次启动、也不是拨开关时必弹）。
    @MainActor func testFirstRealReminderAsksOnTheSpot() async throws {
        _ = NSApplication.shared
        var status: UNAuthorizationStatus = .notDetermined
        var requested = 0
        var sent: [NoticeDelivery] = []
        let (model, room) = try systemTestModel(status: { status }, request: { requested += 1; status = .authorized; return true },
                                             options: ["works": []], send: { sent.append($0) })
        model.start(); try await eventually { model.isCurrent }
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(requested, 0, "首次打开不弹权限框")
        try JSONSerialization.data(withJSONObject: ["works": [try freshNoticeRow("first")]])
            .write(to: room.appendingPathComponent("control.json"), options: .atomic)
        try await Task.sleep(for: .seconds(2.4))
        XCTAssertEqual(requested, 1, "第一次真要提醒时就地请求一次（系统框只在第一次调用时出现）")
        XCTAssertEqual(sent.count, 1, "允许了就投出去")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// U105：**拨开「提醒我」而系统还没问过 ⇒ 就地请求**（设计正文·通知节总纲那一句）。
    /// 修前 `setNotifications` 只 `refreshAuthorization()`（读状态），从没调 `requester()`——
    /// 于是拨开关根本不请求。这条用例钉的就是这一下。
    @MainActor func testTurningTheReminderOnAsksTheSystemWhenItHasNotAsked() async throws {
        _ = NSApplication.shared
        var status: UNAuthorizationStatus = .notDetermined
        var requested = 0
        let (model, _) = try systemTestModel(status: { status }, request: { requested += 1; status = .authorized; return true })
        model.start(); try await eventually { model.isCurrent }
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(requested, 0, "启动本身不许弹框（不是首次启动）")
        await model.setNotifications(true)
        XCTAssertEqual(requested, 1, "拨开而系统没问过 ⇒ 就地请求一次")
        await model.setNotifications(true)
        XCTAssertEqual(requested, 1, "系统已经问过 ⇒ 不重复弹框")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// U106 守门：**验证身份的偏好不许落到真实 `~/Library/Preferences`。**
    ///
    /// 修前（suite 名只用房间名）这条会红：pref 写到真实偏好目录里的
    /// `MagicCode.Validation.<房间名>.plist`，而读回用的新 suite 一个字也读不到。
    /// 修后（suite 名是「房间路径/MagicCode.Validation」）两边都对上。
    /// **两条断言要成对看**：只断言「真实偏好里没有文件」是**空过**（没写也会通过），
    /// 所以必须同时断言「值确实写在房间里那个 suite 上」。
    @MainActor func testValidationPreferencesStayInsideTheirRoom() async throws {
        _ = NSApplication.shared
        let (model, room) = try systemTestModel(status: { .authorized })
        model.start(); try await eventually { model.isCurrent }
        await model.setNotifications(false)          // 真写一次，别让这条断言空过
        let inRoom = UserDefaults(suiteName: "\(room.path)/MagicCode.Validation")!
        XCTAssertEqual(inRoom.object(forKey: "notificationsEnabled") as? Bool, false,
                       "偏好必须写在「房间路径/MagicCode.Validation」这个 suite 上")
        let leaked = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Preferences/MagicCode.Validation.\(room.lastPathComponent).plist")
        XCTAssertFalse(FileManager.default.fileExists(atPath: leaked.path),
                       "验证身份不许往真实偏好目录落文件：\(leaked.lastPathComponent)")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// 现场那一层：你正在看 ⇒ 不打断，且**不记 seen**（等你不看了它还在候选里）。
    @MainActor func testLookingAtTheAppSuppressesThenReleasesTheReminder() async throws {
        _ = NSApplication.shared
        var sent: [NoticeDelivery] = []
        let (model, room) = try systemTestModel(status: { .authorized }, send: { sent.append($0) })
        model.start(); try await eventually { model.isCurrent }
        model.notifications.userLooking = { _, _ in true }
        try JSONSerialization.data(withJSONObject: ["systemTest": true, "works": [try freshNoticeRow("watched")]])
            .write(to: room.appendingPathComponent("control.json"))
        try await Task.sleep(for: .seconds(2.6))
        XCTAssertTrue(sent.isEmpty, "你在看这一屏时不打断")
        model.notifications.userLooking = { _, _ in false }
        try JSONSerialization.data(withJSONObject: ["systemTest": true, "works": [try freshNoticeRow("watched")]])
            .write(to: room.appendingPathComponent("control.json"))
        try await Task.sleep(for: .seconds(2.6))
        XCTAssertEqual(sent.count, 1, "你不看了，它还在候选里")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// 偏好关 ⇒ 系统允许也不投（两个条件各归各的主）；拨开才开始投。
    @MainActor func testOurPreferenceOffMeansNoDeliveryEvenWhenSystemAllows() async throws {
        _ = NSApplication.shared
        var sent: [NoticeDelivery] = []
        let (model, room) = try systemTestModel(status: { .authorized }, send: { sent.append($0) })
        model.start(); try await eventually { model.isCurrent }
        await model.setNotifications(false)
        try JSONSerialization.data(withJSONObject: ["systemTest": true, "works": [try freshNoticeRow("off")]])
            .write(to: room.appendingPathComponent("control.json"))
        try await Task.sleep(for: .seconds(2.6))
        XCTAssertTrue(sent.isEmpty, "我们没打算提醒：系统允许也不投")
        await model.setNotifications(true)
        try JSONSerialization.data(withJSONObject: ["systemTest": true, "works": [try freshNoticeRow("on")]])
            .write(to: room.appendingPathComponent("control.json"))
        try await Task.sleep(for: .seconds(2.6))
        XCTAssertEqual(sent.count, 1, "拨开才投")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// 用户在系统设置里改了：投递门与界面都该自己跟上，不需要他回来再点一次。
    @MainActor func testForegroundRefreshFollowsSystemStatusWithoutAClick() async throws {
        _ = NSApplication.shared
        var status: UNAuthorizationStatus = .denied
        var sent: [NoticeDelivery] = []
        let (model, room) = try systemTestModel(status: { status }, send: { sent.append($0) })
        model.start(); try await eventually { model.isCurrent }
        await model.setNotifications(true)   // 我们这边是要提醒的（偏好开），只等系统放行
        status = .authorized
        NotificationCenter.default.post(name: NSApplication.didBecomeActiveNotification, object: nil)
        try await eventually { model.notifications.enabled }
        let notice = AttentionItem(id: "after-allow", session: "s-after", kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: nil, unread: true, deliveredTo: [], fact: "event:after-allow")
        let row = try changed(try work(), ["session": "s-after", "state": "idle", "affected": false,
                                           "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))])
        try pushWorks([row], to: room)
        try await Task.sleep(for: .seconds(2.6))
        XCTAssertEqual(sent.count, 1, "系统一允许，新事实就该能送达，不需要用户再点")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// 守门：系统权限变化不得把此前积压的旧未读补发一遍（不是「一变就自动跟」）。
    @MainActor func testAllowingNotificationsNeverReplaysOlderUnreadNotices() async throws {
        _ = NSApplication.shared
        var status: UNAuthorizationStatus = .denied
        var sent: [NoticeDelivery] = []
        let old = AttentionItem(id: "before-allow", session: "s-old", kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: nil, unread: true, deliveredTo: [], fact: "event:before-allow")
        let row = try changed(try work(), ["session": "s-old", "state": "idle", "affected": false,
                                           "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(old))])
        let raw = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row)) as? [String: Any] ?? [:]
        let (model, _) = try systemTestModel(status: { status }, options: ["works": [raw]], send: { sent.append($0) })
        model.start(); try await eventually { model.isCurrent }
        try await Task.sleep(for: .milliseconds(700))
        status = .authorized
        NotificationCenter.default.post(name: NSApplication.didBecomeActiveNotification, object: nil)
        try await Task.sleep(for: .seconds(2.6))
        XCTAssertTrue(sent.isEmpty, "系统允许那一刻之前的旧未读，不得被补发")
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    /// 发现三：静默送达（provisional）与正常允许必须是两句不同的话——修前两者都是「系统已允许」。
    @MainActor func testAuthorizationTextDistinguishesQuietDelivery() async throws {
        _ = NSApplication.shared
        var status: UNAuthorizationStatus = .authorized
        let (model, _) = try systemTestModel(status: { status })
        model.start(); try await eventually { model.isCurrent }
        await model.notifications.refreshAuthorization()
        XCTAssertEqual(model.notifications.authorizationStatus, .authorized)
        let allowed = model.notifications.authorization
        model.rememberSettingsCategory("app")
        let window = try await hostView(SettingsView(model: model), size: NSSize(width: 800, height: 680), appearance: .aqua)
        try await assertFrameRender(window, name: "u102-authorization-authorized")
        status = .provisional
        await model.notifications.refreshAuthorization()
        XCTAssertEqual(model.notifications.authorizationStatus, .provisional)
        let quiet = model.notifications.authorization
        XCTAssertNotEqual(quiet, allowed, "静默送达与正常允许不得显示成同一句")
        XCTAssertTrue(quiet.contains("静默"), "静默送达要说明只进通知中心、不弹横幅")
        try await assertFrameRender(window, name: "u102-authorization-provisional")
        window.close()
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    @MainActor func testCLIInstallationCommitsCandidateOnlyAfterSuccess() async throws {
        let room = try temp()
        let model = AppModel(appURL: helperApp, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in XCTFail("安装命令不得发送通知") }))
        addTeardownBlock {
            await model.teardownForTesting(cancelInstall: true)
        }
        let preferences = try XCTUnwrap(UserDefaults(suiteName: "\(room.path)/MagicCode.Validation"))
        let original = model.cliDirectory
        let initialInstall = try XCTUnwrap(model.installCLI())
        XCTAssertTrue(model.engineBusy)
        try await awaitTask(initialInstall, description: "初始 CLI 安装超时（actionMessage=\(model.actionMessage ?? "nil")）")
        XCTAssertFalse(model.engineBusy)
        XCTAssertTrue(model.actionMessage?.contains("组件安装已完成") == true, model.actionMessage ?? "nil")
        XCTAssertEqual(preferences.string(forKey: "cliDirectory"), original)
        XCTAssertEqual(URL(fileURLWithPath: original).appendingPathComponent("magic").resolvingSymlinksInPath(), try model.cliURL)

        let blocked = room.appendingPathComponent("occupied-bin")
        let sentinel = Data("user-owned command".utf8)
        try PrivateFiles.write(sentinel, to: blocked.appendingPathComponent("magic"), mode: 0o600)
        let blockedInstall = try XCTUnwrap(model.installCLI(at: blocked.path))
        XCTAssertTrue(model.engineBusy)
        try await awaitTask(blockedInstall, description: "被占用目录 CLI 安装超时（actionMessage=\(model.actionMessage ?? "nil")）")
        XCTAssertFalse(model.engineBusy)
        XCTAssertEqual(model.cliDirectory, original, "安装失败不能替换当前目录")
        XCTAssertEqual(preferences.string(forKey: "cliDirectory"), original, "安装失败不能持久化候选目录")
        XCTAssertTrue(model.actionMessage?.contains("已被其他文件占用") == true, model.actionMessage ?? "nil")
        XCTAssertEqual(try Data(contentsOf: blocked.appendingPathComponent("magic")), sentinel)
        XCTAssertEqual(URL(fileURLWithPath: model.cliDirectory).appendingPathComponent("magic").resolvingSymlinksInPath(), try model.cliURL)

        let candidate = room.appendingPathComponent("new-bin")
        let candidateInstall = try XCTUnwrap(model.installCLI(at: candidate.path))
        XCTAssertTrue(model.engineBusy)
        try await awaitTask(candidateInstall, description: "候选目录 CLI 安装超时（actionMessage=\(model.actionMessage ?? "nil")）")
        XCTAssertFalse(model.engineBusy)
        XCTAssertTrue(model.actionMessage?.contains("组件安装已完成") == true, model.actionMessage ?? "nil")
        XCTAssertEqual(model.cliDirectory, candidate.path)
        XCTAssertEqual(preferences.string(forKey: "cliDirectory"), candidate.path)
        XCTAssertEqual(candidate.appendingPathComponent("magic").resolvingSymlinksInPath(), try model.cliURL)

        try await eventually { !model.settingsBusy }
        var finished = false
        model.requestQuit { finished = true }
        try await eventually { finished }
    }

    @MainActor func testSettingsWriteReceiptsSurviveQueuedReadsAndConflictRecovery() async throws {
        let room = try temp()
        let model = AppModel(appURL: helperApp, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in XCTFail("设置不得发送通知") }))
        defer { model.requestQuit {} }
        model.readSettings(); try await eventually { !model.settingsBusy }
        let initial = try XCTUnwrap(model.settingsSnapshot)
        let action: SettingsValue = .object(["type": .string("prefs.set"), "motionStyle": .string("off")])
        model.applySettings(action, stamp: initial.preferencesStamp, key: "receipt-success")
        XCTAssertTrue(model.settingsBusy)
        // 同一 MainActor 回合内排队，确定刷新发生在写调用完成之后。
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.settingsSavedKey, "receipt-success", "排队读取不能吞掉弹窗用于关闭的保存标记")
        XCTAssertNotNil(model.settingsNote)
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.settingsSnapshot?.configuration["motion"]["style"], .string("off"))

        let saved = try XCTUnwrap(model.settingsSnapshot)
        let prefsPath = URL(fileURLWithPath: try XCTUnwrap(saved.preferencesPath))
        try Data("{\"motion\":{\"style\":\"dots\"}}".utf8).write(to: prefsPath)
        model.applySettings(action, stamp: saved.preferencesStamp, key: "receipt-conflict")
        model.readSettings()
        try await eventually { !model.settingsBusy }
        let conflict = try XCTUnwrap(model.settingsError)
        XCTAssertTrue(conflict.contains("配置已被修改"), conflict)
        XCTAssertNil(model.settingsSavedKey)
        XCTAssertNil(model.settingsNote)
        let refreshed = try XCTUnwrap(model.settingsSnapshot)
        XCTAssertNotEqual(refreshed.preferencesStamp, saved.preferencesStamp, "保留写失败时仍须刷新偏好基线")
        XCTAssertEqual(refreshed.configuration["motion"]["style"], .string("dots"))
        model.readSettings(); try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.settingsError, conflict, "后续读取不能冒充写失败已经解决")

        model.applySettings(action, stamp: refreshed.preferencesStamp, key: "receipt-recovered")
        XCTAssertNil(model.settingsSavedKey, "新操作须先清除旧成功标记")
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.settingsSavedKey, "receipt-recovered")
        XCTAssertEqual(model.settingsSnapshot?.configuration["motion"]["style"], .string("off"))
    }

    @MainActor func testSettingsReadFailureClearsAfterConfigurationRepair() async throws {
        let room = try temp()
        let model = AppModel(appURL: helperApp, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in XCTFail("设置不得发送通知") }))
        defer { model.requestQuit {} }
        let path = room.appendingPathComponent(".magic/config.json")
        try PrivateFiles.write(Data("{".utf8), to: path, mode: 0o600)
        model.readSettings(); try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertNil(model.settingsSnapshot)
        try Data("{}".utf8).write(to: path)
        model.readSettings(); try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError, "修复配置后成功重读应清除原读失败")
        let snapshot = try XCTUnwrap(model.settingsSnapshot)

        model.applySettings(.object(["type": .string("prefs.set"), "motionStyle": .string("off")]), stamp: snapshot.preferencesStamp, key: "before-read-failure")
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.settingsSavedKey, "before-read-failure")
        let valid = try Data(contentsOf: path)
        let note = try XCTUnwrap(model.settingsNote)
        try Data("{".utf8).write(to: path)
        model.readSettings(); try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError, "已有保存回执不能隐藏后续读取失败")
        XCTAssertEqual(model.settingsSavedKey, "before-read-failure")
        try valid.write(to: path)
        model.readSettings(); try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError, "读错误不能无限保留")
        XCTAssertEqual(model.settingsSavedKey, "before-read-failure")
        XCTAssertEqual(model.settingsNote, note)
    }

    @MainActor func testU116RealHelperSettingsAndSevenNativePages() async throws {
        _ = NSApplication.shared
        let app = helperApp
        let room = try temp()
        let model = AppModel(appURL: app, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in XCTFail("设置不得发送通知") }))
        defer { model.requestQuit {} }
        model.readSettings(); try await eventually { model.settingsSnapshot != nil && !model.settingsBusy }
        let first = try XCTUnwrap(model.settingsSnapshot)
        XCTAssertNil(first.stamp); XCTAssertTrue(model.works.isEmpty)
        XCTAssertTrue(first.configuration["providers"].object.isEmpty)
        let empty = try await hostView(SettingsView(model: model), size: NSSize(width: 1000, height: 860), appearance: .aqua)
        try await assertFrameRender(empty, name: "u116-models-empty-light"); empty.close()
        for category in SettingsCategory.all where category.id != "models" {
            model.rememberSettingsCategory(category.id)
            let window = try await hostView(SettingsView(model: model), size: NSSize(width: 1000, height: 860), appearance: .aqua)
            try await assertFrameRender(window, name: "u116-\(category.id)-empty-light"); window.close()
        }
        func save(_ action: SettingsValue, key: String) async throws {
            let targetStamp = action["type"].text == "prefs.set" ? model.settingsSnapshot?.preferencesStamp : model.settingsSnapshot?.stamp
            model.applySettings(action, stamp: targetStamp, key: key)
            try await eventually { !model.settingsBusy }
            XCTAssertNil(model.settingsError, model.settingsError ?? "")
            XCTAssertEqual(model.settingsSavedKey, key)
        }
        try await save(.object(["type": .string("provider.save"), "provider": .string("local"), "vendor": .string("deepseek"), "name": .string("本地受控连接 · 很长的中文名称用于核对设置布局"), "baseURL": .string("http://127.0.0.1:1/v1"), "apiKey": .string("SENTINEL_U116_SWIFT")]), key: "provider-local")
        try await save(.object(["type": .string("model.configure"), "choice": .string("cantrip"), "provider": .string("local"), "model": .string("deepseek-flash"), "initialize": .bool(true)]), key: "choice-cantrip")
        try await save(.object(["type": .string("mcp.save"), "name": .string("local-tools"), "server": .object(["command": .string("/SENTINEL_NEVER_RUN"), "args": .strings(["很长的独立参数，用于核对原生列表保留完整内容", "--next"])]), "secrets": .object(["API_TOKEN": .string("SENTINEL_U116_MCP")])]), key: "mcp-local")
        try await save(.object(["type": .string("role.save"), "id": .string("review"), "role": .object(["name": .string("独立审查成员"), "instructions": .string("只根据可核对的依据给出结果。很长的中文职责用于核对换行和层级。"), "tools": .array([]), "model": .object(["choice": .string("cantrip"), "reasoning": .object(["mode": .string("off")])])])]), key: "role-review")
        for source in ["rules.sources", "rules.linkSources", "skills.sources"] {
            try await save(.object(["type": .string("sources.set"), "source": .string(source), "paths": .strings([room.appendingPathComponent("中文材料目录/用于核对完整路径/不存在的原始材料").path])]), key: source)
        }
        try await save(.object(["type": .string("prefs.set"), "statusLine": .object(["cells": .strings(["workspace", "model", "reasoning", "context", "session"]), "color": .bool(true)])]), key: "terminal")
        let snapshot = try XCTUnwrap(model.settingsSnapshot)
        let encoded = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)
        XCTAssertFalse(encoded.contains("SENTINEL_U116_SWIFT")); XCTAssertFalse(encoded.contains("SENTINEL_U116_MCP"))
        XCTAssertTrue(model.works.isEmpty)
        XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: snapshot.configPath)[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            for category in SettingsCategory.all {
                model.rememberSettingsCategory(category.id)
                let window = try await hostView(SettingsView(model: model), size: NSSize(width: 1000, height: 860), appearance: appearance)
                try await assertFrameRender(window, name: "u116-\(category.id)-\(appearance == .aqua ? "light" : "dark")")
                window.close()
            }
        }
        model.rememberSettingsCategory("advanced")
        let small = try await hostView(SettingsView(model: model), size: NSSize(width: 650, height: 600), appearance: .darkAqua)
        try await assertFrameRender(small, name: "u116-advanced-small-dark")
        func scrolls(_ view: NSView) -> [NSScrollView] { (view as? NSScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls) }
        let scroll = try XCTUnwrap(scrolls(small.contentView!).filter { $0.bounds.width > 300 && ($0.documentView?.bounds.height ?? 0) > $0.contentView.bounds.height }.first)
        let bottom = try XCTUnwrap(scroll.documentView).bounds.height
        scroll.contentView.scroll(to: NSPoint(x: 0, y: bottom - scroll.contentView.bounds.height)); scroll.reflectScrolledClipView(scroll.contentView)
        try await assertFrameRender(small, name: "u116-advanced-small-bottom-dark")
        XCTAssertEqual(scroll.contentView.bounds.maxY, bottom, accuracy: 1); small.close()
        try await eventually { !model.settingsBusy }
        let before = snapshot.preferencesStamp
        let prefsURL = URL(fileURLWithPath: try XCTUnwrap(snapshot.preferencesPath))
        var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: prefsURL)) as? [String: Any])
        raw["motion"] = ["style": "dots"]
        try JSONSerialization.data(withJSONObject: raw).write(to: prefsURL)
        model.applySettings(.object(["type": .string("prefs.set"), "motionStyle": .string("off")]), stamp: before, key: "stale")
        try await eventually { !model.settingsBusy }; XCTAssertNotNil(model.settingsError); XCTAssertNil(model.settingsSavedKey)
        let error = try await hostView(SettingsView(model: model), size: NSSize(width: 1000, height: 860), appearance: .aqua)
        // onAppear重新读取，错误另由同一原生动作生成。
        try await eventually { !model.settingsBusy }
        model.applySettings(.object(["type": .string("workspace.set"), "roots": .strings(["/SENTINEL_MISSING_ROOT"])]), stamp: model.settingsSnapshot?.stamp, key: "invalid")
        try await eventually { !model.settingsBusy }; XCTAssertNotNil(model.settingsError)
        try await assertFrameRender(error, name: "u116-advanced-field-error-light"); error.close()
        let drafts = SettingsDrafts()
        let long = "很长的中文职责与完整路径用于核对原生编辑器换行。" + String(repeating: "实际编辑输入仍应可见可取消。", count: 10)
        let mcpDraft = SettingsDraft(.object(["name": .string("local-tools"), "transport": .string("stdio"), "command": .string(room.appendingPathComponent(long).path), "args": .strings(Array(repeating: long, count: 4)), "secretRows": .array([.object(["name": .string("API_TOKEN"), "mode": .string("keep"), "value": .string("")])])]), stamp: snapshot.stamp)
        let roleDraft = SettingsDraft(.object(["id": .string("review"), "name": .string(long), "instructions": .string(long), "guidanceFiles": .strings([room.appendingPathComponent(long).path]), "skills": .strings(["review"]), "tools": .array([])]), stamp: snapshot.stamp)
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            let editors = [AnyView(McpEditor(model: model, snapshot: snapshot, drafts: drafts, draft: mcpDraft, name: "local-tools", close: {})), AnyView(RoleEditor(model: model, snapshot: snapshot, drafts: drafts, draft: roleDraft, id: "review", close: {}))]
            for (index, editor) in editors.enumerated() {
                let window = try await hostView(ScrollView { editor.padding(24) }.frame(width: 650, height: 400).background(Color(nsColor: .controlBackgroundColor)).tint(.blue), size: NSSize(width: 650, height: 400), appearance: appearance)
                let name = "u116-\(index == 0 ? "tools" : "roles")-long-editor-\(appearance == .aqua ? "light" : "dark")"
                try await assertFrameRender(window, name: name)
                let scroll = try XCTUnwrap(scrolls(window.contentView!).first { ($0.documentView?.bounds.height ?? 0) > $0.contentView.bounds.height })
                let bottom = try XCTUnwrap(scroll.documentView).bounds.height
                scroll.contentView.scroll(to: NSPoint(x: 0, y: bottom - scroll.contentView.bounds.height)); scroll.reflectScrolledClipView(scroll.contentView)
                try await assertFrameRender(window, name: name + "-bottom"); XCTAssertEqual(scroll.contentView.bounds.maxY, bottom, accuracy: 1); window.close()
            }
        }
        let saved = try Data(contentsOf: URL(fileURLWithPath: snapshot.configPath))
        let broken = Data("{\"apiKey\":\"SENTINEL_U116_BROKEN\",".utf8)
        try broken.write(to: URL(fileURLWithPath: snapshot.configPath))
        for category in SettingsCategory.all {
            model.rememberSettingsCategory(category.id)
            let window = try await hostView(SettingsView(model: model), size: NSSize(width: 1000, height: 860), appearance: .aqua)
            try await eventually { !model.settingsBusy && model.settingsError != nil }
            XCTAssertFalse(model.settingsError!.contains("SENTINEL_U116_BROKEN"))
            try await assertFrameRender(window, name: "u116-\(category.id)-read-error-light"); window.close()
            XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: snapshot.configPath)), broken)
        }
        try saved.write(to: URL(fileURLWithPath: snapshot.configPath))
        let natural = NSHostingController(rootView: SettingsView(model: model))
        // 设置是可嵌入页面；零尺寸提案检查页面下限，默认窗口大小由 MainWindowController 负责。
        let fitting = natural.sizeThatFits(in: .zero)
        XCTAssertEqual(fitting.width, 460, accuracy: 1); XCTAssertEqual(fitting.height, 420, accuracy: 1)
        var finished = false; model.requestQuit { finished = true }; try await eventually { finished }
    }

    @MainActor private func hostRoundTrip() async throws {
        let app = helperApp
        let helper = app.appendingPathComponent("Contents/Helpers/magic-engine")
        // 与 Engine 的 realpath 身份一致；Foundation 会把 /private/var 缩回 /var。
        let sourcePath = try XCTUnwrap(realpath(helper.path, nil)); defer { free(sourcePath) }
        let source = String(cString: sourcePath)
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: helper.path))
        let room = try temp(), discovery = room.appendingPathComponent("engine.json")
        let errors = room.appendingPathComponent("helper.stderr")
        try PrivateFiles.write(Data(), to: errors)
        let errorLog = try FileHandle(forWritingTo: errors); defer { try? errorLog.close() }
        let process = Process(); process.executableURL = helper
        process.arguments = ["serve", "--home", room.path, "--parent", room.path, "--source", source, "--discovery", discovery.path, "--lifecycle", UUID().uuidString, "--parent-pid", String(ProcessInfo.processInfo.processIdentifier)]
        process.environment = ["HOME": room.path, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"]
        process.standardInput = FileHandle.nullDevice; process.standardOutput = FileHandle.nullDevice; process.standardError = errorLog
        try process.run()
        defer {
            if process.isRunning {
                process.terminate()
                let deadline = Date().addingTimeInterval(5)
                while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
                if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                process.waitUntilExit()
            }
        }
        var record: HostDiscovery?
        try await eventually { record = (try? Data(contentsOf: discovery)).flatMap { try? JSONDecoder().decode(HostDiscovery.self, from: $0) }; return record?.state == "ready" }
        let current = try XCTUnwrap(record, "Engine 未发布发现记录：pid=\(process.processIdentifier)，exit=\(process.isRunning ? "running" : String(process.terminationStatus))，stderr=\((try? String(contentsOf: errors, encoding: .utf8)) ?? "")")
        let observer = ObserverConnection(); defer { observer.close() }
        let welcome = expectation(description: "native.welcome"), inspected = expectation(description: "inspection")
        observer.receive = { response in
            switch response {
            case .welcome(_, let projection):
                XCTAssertTrue(projection.works.isEmpty); welcome.fulfill()
                observer.send(.inspect(request: "i", session: "absent", notice: nil))
            case .inspected(_, let work, let error): XCTAssertNil(work); XCTAssertNotNil(error); inspected.fulfill()
            default: break
            }
        }
        observer.connect(path: current.socket, identity: current.identity)
        await fulfillment(of: [welcome, inspected], timeout: 5)
        XCTAssertTrue(process.isRunning, "stdin 关闭不结束 Engine")
        observer.send(.engineStop(request: "stop-test", identity: current.identity, idleOnly: nil))
        try await eventually { !process.isRunning }
        let stopped = try JSONDecoder().decode(HostDiscovery.self, from: Data(contentsOf: discovery))
        XCTAssertEqual(stopped.state, "stopped"); XCTAssertEqual(process.terminationStatus, 0)
    }

    /// 记录真实策略调用序列的替身：`current` 回放最后一次，`apply` 追加一次。
    @MainActor private final class PolicySpy {
        private(set) var log: [NSApplication.ActivationPolicy] = []
        func install(_ policy: LongLivedWindows) {
            policy.current = { [weak self] in self?.log.last ?? .accessory }
            policy.apply = { [weak self] in self?.log.append($0) }
        }
    }
    @MainActor private func offscreenWindow(titled: String) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 220, height: 120),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = titled; window.isReleasedWhenClosed = false
        return window
    }

    // XCTest 不运行 NSApplication.run；等待真实焦点/关闭事件时需要分发 AppKit 事件并完成一轮布局。
    @MainActor private func appKitEventually(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(5)
        repeat {
            while let event = NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true) {
                NSApp.sendEvent(event)
            }
            NSApp.updateWindows()
            try await Task.sleep(for: .milliseconds(10))
        } while !condition() && Date() < deadline
        XCTAssertTrue(condition(), "没有观察到所需 AppKit 状态", file: file, line: line)
    }

    /// 长期窗口在前台存在 ⇒ `.regular`（Dock 有图标、Cmd+Tab 切得到）；全部关掉 ⇒ 回 `.accessory`。
    /// 策略没变就不该再调一次——重复结算不是一次切换。
    @MainActor func testLongLivedWindowDrivesActivationPolicyBothWays() async throws {
        _ = NSApplication.shared
        let policy = LongLivedWindows(observing: false), spy = PolicySpy(); spy.install(policy)
        let window = offscreenWindow(titled: "设置")
        defer { window.orderOut(nil) }
        policy.register(window)
        XCTAssertTrue(spy.log.isEmpty, "只登记还不算「在前台存在」")
        window.orderBack(nil)
        policy.settle(reason: "appear")
        XCTAssertEqual(spy.log, [.regular], "长期窗口出现 ⇒ Dock 图标与 Cmd+Tab")
        policy.settle(reason: "again"); policy.settle(reason: "and-again")
        XCTAssertEqual(spy.log.count, 1, "策略已经对了就不再切（幂等）")
        window.close()
        policy.settle(reason: "close")
        XCTAssertEqual(spy.log, [.regular, .accessory], "长期窗口全部关掉 ⇒ 回菜单栏形态")
        XCTAssertEqual(policy.presentCount, 0)
    }

    @MainActor func testMainWindowReusesSessionSettingsAndNotificationEntrancesWithoutStoppingEngine() async throws {
        _ = NSApplication.shared
        // PolicySpy 只记录产品策略；允许测试进程自身激活，结束后恢复其原始策略。
        let activationPolicy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.accessory)
        XCTAssertEqual(NSApp.activationPolicy(), .accessory)
        defer { NSApp.setActivationPolicy(activationPolicy) }
        if !NSRunningApplication.current.isFinishedLaunching { NSApp.finishLaunching() }
        try await appKitEventually { NSRunningApplication.current.activationPolicy == .accessory }
        let (model, room) = try controlledModel(options: [:])
        let mainController = MainWindowController(model: model)
        let settingsController = SettingsWindowController(model: model)
        model.showMainWindow = { [weak mainController] in mainController?.show() }
        model.showSettingsWindow = { [weak settingsController] in settingsController?.show() }
        let policy = LongLivedWindows.shared, spy = PolicySpy()
        let real = (policy.current, policy.apply); spy.install(policy)
        defer {
            mainController.window?.close(); mainController.window?.contentViewController = nil; mainController.window?.delegate = nil
            settingsController.window?.close(); settingsController.window?.contentViewController = nil; settingsController.window?.delegate = nil
            model.showMainWindow = nil; model.showSettingsWindow = nil
            model.requestQuit {}
            policy.current = real.0; policy.apply = real.1
        }
        model.start(); try await eventually { model.isCurrent }
        let identity = try XCTUnwrap(model.identity)
        XCTAssertNil(mainController.window)
        XCTAssertNil(settingsController.window)

        model.manageSessions()
        let window = try XCTUnwrap(mainController.window)
        window.animationBehavior = .none
        try await appKitEventually {
            window.isVisible && window.isKeyWindow && NSApp.isActive && policy.presentCount == 1
                && window.contentMinSize.width >= 460 && window.contentMinSize.height >= 480
        }
        XCTAssertTrue(window.contentViewController is NSHostingController<MainWindowView>)
        let content = try XCTUnwrap(window.contentView)
        content.layoutSubtreeIfNeeded()
        XCTAssertEqual(content.bounds.width, 1120, accuracy: 1)
        XCTAssertEqual(content.bounds.height, 740, accuracy: 1)
        XCTAssertEqual(spy.log.last, .regular)

        model.manageSettings()
        let settingsWin = try XCTUnwrap(settingsController.window)
        settingsWin.animationBehavior = .none
        try await appKitEventually {
            settingsWin.isVisible && settingsWin.isKeyWindow && NSApp.isActive && policy.presentCount == 2
        }
        XCTAssertTrue(settingsWin.contentViewController is NSHostingController<SettingsWindowView>)
        let settingsContent = try XCTUnwrap(settingsWin.contentView)
        settingsContent.layoutSubtreeIfNeeded()
        XCTAssertEqual(settingsContent.bounds.width, 840, accuracy: 1)
        XCTAssertEqual(settingsContent.bounds.height, 580, accuracy: 1)
        XCTAssertTrue(mainController.window === window)
        XCTAssertEqual(spy.log.last, .regular)
        let twoWindowPolicyLog = spy.log

        let route = NoticeRoute(base: identity.base, serviceInstance: identity.serviceInstance, session: "one", notice: reason())
        model.notifications.openRoute?(route)
        try await appKitEventually { window.isKeyWindow && NSApp.isActive }
        XCTAssertTrue(mainController.window === window)
        XCTAssertEqual(model.sessions.route, route, "通知入口必须将来源交给工作台窗口")
        XCTAssertEqual(policy.presentCount, 2)
        XCTAssertEqual(spy.log, twoWindowPolicyLog, "双长期窗口之间切焦不反复切换 Dock 策略")

        window.close()
        try await appKitEventually { !window.isVisible && policy.presentCount == 1 }
        XCTAssertEqual(spy.log.last, .regular, "独立设置窗口仍开启，Dock 保持 regular")

        settingsWin.close()
        try await appKitEventually { !settingsWin.isVisible && policy.presentCount == 0 && spy.log.last == .accessory }
        let status = try await EngineControl.run(engine: try model.engineURL, action: "status", home: room)
        XCTAssertEqual(status.state, "ready")
        XCTAssertEqual(status.record?.identity, identity, "关闭全部长期窗口保留同一 Engine 实例")
        XCTAssertFalse(traces(room).contains { $0["event"] as? String == "shutdown" })

        model.manageSettings()
        try await appKitEventually { settingsWin.isVisible && settingsWin.isKeyWindow && NSApp.isActive && spy.log.last == .regular }
        XCTAssertTrue(settingsController.window === settingsWin, "关闭后从设置入口重开仍复用原独立设置窗口")
        XCTAssertEqual(traces(room).filter { $0["event"] as? String == "started" }.count, 1)
        try await eventually { !model.settingsBusy }

        // 验证双独立窗口缩小至最小尺寸后视口不越界。
        func checkViewport(_ container: NSView) {
            func walk(_ view: NSView) {
                guard !view.isHiddenOrHasHiddenAncestor else { return }
                if let scroll = view as? NSScrollView {
                    let viewport = scroll.contentView.convert(scroll.contentView.bounds, to: container)
                    XCTAssertTrue(container.bounds.insetBy(dx: -1, dy: -1).contains(viewport), "可见滚动视口不得超出内容区：\(viewport)")
                    return
                }
                view.subviews.forEach(walk)
            }
            walk(container)
        }
        model.manageSessions()
        try await appKitEventually { window.isVisible && window.isKeyWindow }
        window.setContentSize(NSSize(width: 460, height: 480))
        try await assertFrameRender(window, name: "u123-main-compact-sessions", offscreen: false)
        content.layoutSubtreeIfNeeded()
        XCTAssertEqual(content.bounds.width, 460, accuracy: 1); XCTAssertEqual(content.bounds.height, 480, accuracy: 1)
        checkViewport(content)

        model.rememberSettingsCategory("general")
        settingsWin.setContentSize(NSSize(width: 460, height: 480))
        try await assertFrameRender(settingsWin, name: "u123-main-compact-settings", offscreen: false)
        settingsContent.layoutSubtreeIfNeeded()
        XCTAssertEqual(settingsContent.bounds.width, 460, accuracy: 1); XCTAssertEqual(settingsContent.bounds.height, 480, accuracy: 1)
        checkViewport(settingsContent)
    }

    /// 反向判据：没有长期窗口时，一扇**没登记**的窗口出现（菜单栏那块瞬时面板就是这种口径）不该改策略。
    /// 面板每点一次就切一次，正是「Dock 图标闪一下」的来源。
    @MainActor func testUnregisteredTransientWindowLeavesPolicyAlone() async throws {
        _ = NSApplication.shared
        let policy = LongLivedWindows(observing: false), spy = PolicySpy(); spy.install(policy)
        let panel = offscreenWindow(titled: "菜单栏面板")
        defer { panel.orderOut(nil) }
        panel.orderBack(nil)
        for reason in ["didBecomeKeyNotification", "didBecomeMainNotification", "didChangeOcclusionStateNotification"] { policy.settle(reason: reason) }
        XCTAssertTrue(spy.log.isEmpty, "瞬时面板不是长期窗口：不为它切策略")
        XCTAssertEqual(policy.presentCount, 0)
    }

    @MainActor func testMainWindowReadsViewedSessionButNotHiddenOrBackgroundDetails() async throws {
        _ = NSApplication.shared
        let activationPolicy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.accessory)
        defer { NSApp.setActivationPolicy(activationPolicy) }
        if !NSRunningApplication.current.isFinishedLaunching { NSApp.finishLaunching() }
        let (model, _) = try controlledModel(options: [:])
        let notice = reason(), work = try reasonWork(notice), messages = NativeMessages()
        let sessions = model.sessions
        sessions.send = { messages.requests.append($0) }
        sessions.connect(identity: testIdentity, current: true, works: [work])
        sessions.open(); try catalog(sessions, messages, [sessionRow()])
        let mainController = MainWindowController(model: model)
        let settingsController = SettingsWindowController(model: model)
        model.showMainWindow = { [weak mainController] in mainController?.show() }
        model.showSettingsWindow = { [weak settingsController] in settingsController?.show() }
        let other = offscreenWindow(titled: "Magic Code")
        defer {
            other.close()
            mainController.window?.close(); mainController.window?.contentViewController = nil; mainController.window?.delegate = nil
            settingsController.window?.close(); settingsController.window?.contentViewController = nil; settingsController.window?.delegate = nil
            model.showMainWindow = nil; model.showSettingsWindow = nil; model.requestQuit {}
        }
        model.manageSessions()
        let window = try XCTUnwrap(mainController.window)
        try await appKitEventually { window.isVisible && window.isKeyWindow && NSApp.isActive }
        other.makeKeyAndOrderFront(nil)
        try await appKitEventually { other.isKeyWindow && !window.isKeyWindow }
        sessions.selection = [WorkKey(session: "one")]
        try await appKitEventually { sessions.detailWork?.session == "one" }
        sessions.detailVisible(session: "one", visible: true)
        XCTAssertTrue(messages.reads.isEmpty, "后台窗口显示详情不标读")
        model.manageSessions()
        try await appKitEventually { window.isKeyWindow && NSApp.isActive && messages.reads == [[notice.id]] }
        XCTAssertFalse(sessions.historyExpanded, "普通会话查看无需展开历史")
        sessions.search = "会话"; sessions.workspace = ["/tmp/项目"]
        model.manageSettings()
        let settingsWin = try XCTUnwrap(settingsController.window)
        try await appKitEventually { settingsWin.isKeyWindow && !window.isKeyWindow }
        let next = reason("next"), nextWork = try reasonWork(next)
        sessions.connect(identity: testIdentity, current: true, works: [nextWork])
        sessions.detailVisible(session: "one", visible: true)
        XCTAssertEqual(messages.reads, [[notice.id]], "焦点在独立设置窗口时，后台工作台不得标读新提醒")
        XCTAssertFalse(sessions.isPresenting(session: "one", notice: next.id))
        model.manageSessions()
        try await appKitEventually { window.isKeyWindow && messages.reads == [[notice.id], [next.id]] }
        XCTAssertTrue(mainController.window === window)
        XCTAssertEqual(sessions.search, "会话"); XCTAssertEqual(sessions.workspace, ["/tmp/项目"])
        XCTAssertEqual(sessions.selection, [WorkKey(session: "one")])
        window.close()
        try await appKitEventually { !window.isVisible && !window.isKeyWindow }
        XCTAssertFalse(sessions.isPresenting(session: "one", notice: next.id))
        try await eventually { !model.settingsBusy }
    }
}

/// 只替换短进程边界；平台锁、plist、实例选择与失败提交走正式实现。
private final class NativeMessages {
    var requests: [NativeRequest] = []
    var catalog: String? { requests.reversed().compactMap { if case .sessions(let request, _, _, _, _) = $0 { return request }; return nil }.first }
    var history: String? { requests.reversed().compactMap { if case .history(let request, _, _, _, _) = $0 { return request }; return nil }.first }
    var inspect: String? { requests.reversed().compactMap { if case .inspect(let request, _, _, _) = $0 { return request }; return nil }.first }
    var reads: [[String]] { requests.compactMap { if case .read(_, let ids, _) = $0 { return ids }; return nil } }
}

extension NativeTests {
    private var testIdentity: ServiceIdentity { ServiceIdentity(protocol: 1, version: "0.1.0", source: "/tmp/helper", serviceInstance: "generation", base: "/tmp/native-data") }
    private func sessionRow(_ id: String = "one", archived: Bool = false, canArchive: Bool = true) -> NativeSession {
        NativeSession(id: id, title: "会话 \(id)", at: 1, workspace: ["/tmp/项目"], archived: archived, canArchive: canArchive,
                      terminalOpen: false, state: canArchive ? .idle : .running, reason: nil, recentInput: "最近交代", recentProgress: "保存的进展")
    }
    private func reason(_ id: String = "source-one", session: String = "one", entry: Int? = 1, event: Int? = nil) -> AttentionItem {
        AttentionItem(id: id, session: session, kind: .done, at: Date().timeIntervalSince1970 * 1000,
                      detail: "这是实际回复，保留中文组合字符 👩🏽‍💻", unread: true, deliveredTo: [], fact: "event:\(id)",
                      source: AttentionSource(session: session, event: event, entry: entry))
    }
    private func reasonWork(_ notice: AttentionItem, archived: Bool = false, terminalOpen: Bool = false) throws -> NativeWork {
        try changed(work(), ["session": notice.session, "state": "idle", "affected": false, "gen": NSNull(),
                            "archived": archived, "canArchive": !archived, "terminalOpen": terminalOpen,
                            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))])
    }
    @MainActor private func browser(works: [NativeWork] = []) -> (SessionBrowserModel, NativeMessages) {
        let model = SessionBrowserModel(), messages = NativeMessages()
        model.send = { messages.requests.append($0) }
        model.connect(identity: testIdentity, current: true, works: works)
        model.open()
        return (model, messages)
    }
    @MainActor private func catalog(_ model: SessionBrowserModel, _ messages: NativeMessages, _ rows: [NativeSession]) throws {
        model.receive(.sessionsResult(request: try XCTUnwrap(messages.catalog), serviceInstance: testIdentity.serviceInstance, sessions: rows, total: nil, truncated: nil, error: nil))
    }
    @MainActor private func history(_ model: SessionBrowserModel, _ messages: NativeMessages, entries: [HistoryEntry], events: [HistoryEvent] = [], next: Int? = nil, done: Bool = true) throws {
        model.receive(.historyResult(request: try XCTUnwrap(messages.history), serviceInstance: testIdentity.serviceInstance,
            session: model.selected?.id ?? model.route!.session, entries: entries, events: events, next: next, done: done, truncated: nil, error: nil))
    }
    private func entry(_ id: Int = 1, text: String = "保存的完整回复") -> HistoryEntry {
        HistoryEntry(id: id, kind: "assistant", content: .object(["text": .string(text)]), payload: nil, at: 1, source: nil)
    }
    @MainActor func testCompactSessionNavigationRequiresExplicitOpenAndReopensNotice() throws {
        let notice = reason(), work = try reasonWork(notice)
        let (model, messages) = browser(works: [work])
        try catalog(model, messages, [sessionRow(), sessionRow("two")])
        model.selection = [WorkKey(session: "one")]; model.choose()
        XCTAssertFalse(model.compactDetail, "选中行与刷新选择不得自动离开窄窗列表")
        model.selection = [WorkKey(session: "one"), WorkKey(session: "two")]; model.choose()
        XCTAssertFalse(model.compactDetail, "多选仍留在列表")
        model.showDetail(WorkKey(session: "one"))
        XCTAssertTrue(model.compactDetail)
        XCTAssertEqual(model.selection, [WorkKey(session: "one")])
        model.showCatalog()
        XCTAssertFalse(model.compactDetail)
        XCTAssertEqual(model.selection, [WorkKey(session: "one")], "返回列表保留当前选中项")
        model.choose()
        XCTAssertFalse(model.compactDetail)
        model.showDetail()
        XCTAssertTrue(model.compactDetail, "显式打开可继续使用保留的选择")

        let route = NoticeRoute(base: testIdentity.base, serviceInstance: testIdentity.serviceInstance, session: "one", notice: notice)
        model.open(route: route)
        XCTAssertTrue(model.compactDetail)
        model.showCatalog(); model.choose()
        XCTAssertFalse(model.compactDetail)
        XCTAssertEqual(model.selection, [WorkKey(session: "one")])
        model.open(route: route)
        XCTAssertTrue(model.compactDetail, "再次打开同一提醒也应恢复详情，不依赖 notice ID 变化")
        XCTAssertEqual(model.route, route)
        XCTAssertTrue(messages.reads.isEmpty, "仅导航状态变化不等于详情已显示")
    }
    @MainActor func testOpeningSessionDetailReadsNoticeWithoutExpandingHistory() async throws {
        for width in [1000.0, 460.0] {
            let notice = reason(), work = try reasonWork(notice)
            let (model, messages) = browser(works: [work])
            try catalog(model, messages, [sessionRow()])
            model.selection = [WorkKey(session: "one")]; model.choose()
            let window = try await hostView(SessionWindow(model: model), size: NSSize(width: width, height: 620), appearance: .darkAqua)
            defer { window.close() }
            model.windowActive(true)
            if width < 700 {
                XCTAssertTrue(messages.reads.isEmpty, "窄窗仅选中列表行不算打开详情")
                model.showDetail()
            }
            try await eventually { messages.reads == [[notice.id]] }
            XCTAssertFalse(model.historyExpanded, "查看会话不依赖展开历史或滚动到某条来源")
        }
    }
    @MainActor func testViewedSessionReadsOnlyItsNoticeWithoutSourceAnchorOrApproval() throws {
        let notice = reason(entry: nil, event: nil), work = try reasonWork(notice)
        let (model, messages) = browser(works: [work])
        try catalog(model, messages, [sessionRow()])
        model.selection = [WorkKey(session: "one")]; model.choose()
        model.windowActive(true)
        XCTAssertTrue(messages.reads.isEmpty, "仅目录选择不标读")
        model.detailVisible(session: "another", visible: true)
        XCTAssertTrue(messages.reads.isEmpty, "其他会话的迟到显示回调不能标读当前会话")
        model.windowActive(false); model.detailVisible(session: "one", visible: true)
        XCTAssertTrue(messages.reads.isEmpty, "后台详情不标读")
        model.windowActive(true)
        XCTAssertEqual(messages.reads, [[notice.id]])
        model.detailVisible(session: "one", visible: true)
        XCTAssertEqual(messages.reads.count, 1)
        model.close(); model.detailVisible(session: "one", visible: true)
        XCTAssertFalse(model.isPresenting(session: "one", notice: notice.id))
        XCTAssertFalse(messages.requests.contains { if case .manage = $0 { return true }; if case .stop = $0 { return true }; return false })
    }
    @MainActor func testSessionViewsKeepFiltersSelectionAndResumeReading() throws {
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow()])
        model.selection = [WorkKey(session: "one")]; model.choose(); model.historyExpanded = true; model.history()
        try history(model, messages, entries: [entry()])
        model.search = "会话"; model.workspace = ["/tmp/项目"]
        model.switchView(true)
        try catalog(model, messages, [sessionRow("archived", archived: true)])
        model.selection = [WorkKey(session: "archived")]; model.choose()
        model.switchView(false)
        XCTAssertEqual(model.selection, [WorkKey(session: "one")])
        let previousRequests = messages.requests.count
        try catalog(model, messages, [sessionRow()])
        XCTAssertGreaterThan(messages.requests.count, previousRequests, "同身份重返普通视图仍应读取所选历史")
        XCTAssertEqual(model.search, "会话"); XCTAssertEqual(model.workspace, ["/tmp/项目"])
        XCTAssertEqual(model.selected?.id, "one")
        XCTAssertTrue(messages.reads.isEmpty)
    }
    @MainActor func testSessionLateQueriesAndOfflineWritesDoNotChangeAuthority() throws {
        let (model, messages) = browser()
        let old = try XCTUnwrap(messages.catalog)
        model.search = "新搜索"; model.refresh()
        model.receive(.sessionsResult(request: old, serviceInstance: testIdentity.serviceInstance, sessions: [sessionRow("old")], total: nil, truncated: nil, error: nil))
        XCTAssertTrue(model.rows.isEmpty)
        try catalog(model, messages, [sessionRow()])
        model.disconnect()
        let before = messages.requests.count
        model.refresh(); model.manage([SessionManagement(session: "one", action: "archive")]); model.history()
        XCTAssertEqual(messages.requests.count, before)
        XCTAssertEqual(model.rows.first?.id, "one", "断线保留旧快照")
    }
    @MainActor func testSessionBatchKeepsPartialFailuresAndRestoresSeparately() throws {
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow(), sessionRow("two"), sessionRow("running", canArchive: false)])
        model.selection = [WorkKey(session: "one"), WorkKey(session: "two"), WorkKey(session: "running")]
        XCTAssertEqual(Set(model.eligible.map(\.id)), ["one", "two"])
        let items = model.eligible.map { SessionManagement(session: $0.id, action: "archive") }
        model.manage(items, request: "batch"); let before = messages.requests.count
        model.manage(items, request: "duplicate"); XCTAssertEqual(messages.requests.count, before)
        model.receive(.managed(request: "batch", serviceInstance: testIdentity.serviceInstance, results: [
            SessionManagementResult(session: "one", action: "archive", title: nil, ok: true, archived: true, error: nil),
            SessionManagementResult(session: "two", action: "archive", title: nil, ok: false, archived: nil, error: "另一入口刚开始执行")]))
        try catalog(model, messages, [sessionRow("two", canArchive: false), sessionRow("running", canArchive: false)])
        XCTAssertEqual(model.selection, [WorkKey(session: "two")]); XCTAssertTrue(model.operationMessage?.contains("刚开始执行") == true)
        model.refresh(); try catalog(model, messages, [sessionRow("two", canArchive: false)])
        XCTAssertTrue(model.operationMessage?.contains("刚开始执行") == true, "刷新不能抹掉操作错误")
        model.switchView(true); try catalog(model, messages, [sessionRow("one", archived: true)])
        model.selection = [WorkKey(session: "one")]; model.search = "会话"; model.workspace = ["/tmp/项目"]
        var copied = 0; model.copy = { _ in copied += 1 }
        model.copySelected(); XCTAssertEqual(copied, 0)
        model.manage([SessionManagement(session: "one", action: "restore")], request: "restore")
        model.receive(.managed(request: "restore", serviceInstance: testIdentity.serviceInstance, results: [SessionManagementResult(session: "one", action: "restore", title: nil, ok: true, archived: false, error: nil)]))
        try catalog(model, messages, [sessionRow()])
        XCTAssertFalse(model.archived); XCTAssertEqual(model.selection, [WorkKey(session: "one")]); XCTAssertEqual(copied, 0)
        XCTAssertEqual(model.search, "会话"); XCTAssertEqual(model.workspace, ["/tmp/项目"])
        model.copySelected(); XCTAssertEqual(copied, 1); XCTAssertTrue(messages.reads.isEmpty)
    }
    @MainActor func testRenameFailurePreservesInputAndArchivedHasNoRename() throws {
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow()]); model.selection = [WorkKey(session: "one")]; model.rename = "保留输入 👩🏽‍💻"
        model.manage([SessionManagement(session: "one", action: "rename", title: model.rename)], request: "rename")
        model.receive(.managed(request: "rename", serviceInstance: testIdentity.serviceInstance, results: [SessionManagementResult(session: "one", action: "rename", title: model.rename, ok: false, archived: nil, error: "已归档，请先恢复")]))
        XCTAssertEqual(model.rename, "保留输入 👩🏽‍💻"); XCTAssertTrue(model.operationMessage?.contains("先恢复") == true)
    }
    @MainActor func testOldNotificationReadsOriginalSourceAndKeepsNewestState() throws {
        let old = reason("old", entry: 1, event: 2), new = reason("new", entry: 3)
        let current = try reasonWork(new)
        let (model, messages) = browser(works: [current])
        let route = NoticeRoute(base: testIdentity.base, serviceInstance: testIdentity.serviceInstance, session: "one", notice: old)
        model.search = "挡住目标"; model.workspace = ["/elsewhere"]
        model.open(route: route)
        XCTAssertEqual(model.search, ""); XCTAssertTrue(model.workspace.isEmpty)
        if case .inspect(_, let session, let notice, _) = messages.requests.last { XCTAssertEqual(session, "one"); XCTAssertNil(notice) }
        else { XCTFail("来源状态必须按会话独立读取") }
        model.receive(.inspected(request: try XCTUnwrap(messages.inspect), work: current, error: nil))
        try catalog(model, messages, [sessionRow()])
        let event = HistoryEvent(turn: nil, id: 2, session: "one", at: 1, kind: "turn.end", data: .object([:]))
        try history(model, messages, entries: [entry()], events: [event])
        model.windowActive(true)
        model.detailVisible(session: "one", visible: true)
        XCTAssertEqual(messages.reads, [["old"]]); XCTAssertFalse(model.routeIsCurrent)
        XCTAssertEqual(model.detailWork?.currentNotice?.id, "new")
        let archived = try reasonWork(new, archived: true)
        model.connect(identity: testIdentity, current: true, works: [])
        model.receive(.inspected(request: try XCTUnwrap(messages.inspect), work: archived, error: nil))
        try catalog(model, messages, [])
        XCTAssertEqual(model.selected?.id, "one"); XCTAssertTrue(model.selected?.archived == true)
        XCTAssertEqual(model.entries.first?.text, "保存的完整回复", "通知退出和归档不移走已阅读正文")
        XCTAssertEqual(model.route, route)
    }
    @MainActor func testNoticeDetailNeedsForegroundAndMatchingGeneration() throws {
        let notice = reason(entry: nil, event: 8), work = try reasonWork(notice)
        let (model, messages) = browser(works: [work])
        model.open(route: NoticeRoute(base: testIdentity.base, serviceInstance: "older-generation", session: "one", notice: notice))
        model.receive(.inspected(request: try XCTUnwrap(messages.inspect), work: work, error: nil))
        try catalog(model, messages, [sessionRow()])
        let event = HistoryEvent(turn: nil, id: 8, session: "one", at: 1, kind: "error", data: .object(["message": .string("需要确认的操作")]))
        try history(model, messages, entries: [], events: [event])
        model.windowActive(true); model.detailVisible(session: "one", visible: true)
        XCTAssertTrue(messages.reads.isEmpty, "旧实例来源可读，但不能回执到新实例")
        model.open(route: NoticeRoute(base: testIdentity.base, serviceInstance: testIdentity.serviceInstance, session: "one", notice: notice))
        model.receive(.inspected(request: try XCTUnwrap(messages.inspect), work: work, error: nil))
        try history(model, messages, entries: [], events: [event])
        model.windowActive(false); model.detailVisible(session: "one", visible: true)
        XCTAssertTrue(messages.reads.isEmpty)
        model.windowActive(true); XCTAssertEqual(messages.reads, [[notice.id]])
        model.detailVisible(session: "one", visible: true); XCTAssertEqual(messages.reads.count, 1)
    }
    @MainActor func testNotificationCrossBaseKeepsTargetWithoutQueryOrSwitch() throws {
        let (model, messages) = browser(); let before = messages.requests.count
        let route = NoticeRoute(base: "/another-instance", serviceInstance: "other", session: "one", notice: reason())
        model.open(route: route)
        XCTAssertEqual(model.route, route); XCTAssertEqual(messages.requests.count, before)
        XCTAssertTrue(model.historyError?.contains("另一数据位置") == true)
    }
    @MainActor func testNativeHistoryPagesKeepContentAndRejectLateSelectionReplies() throws {
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow(), sessionRow("two")])
        model.selection = [WorkKey(session: "one")]; model.choose(); model.history()
        try history(model, messages, entries: [entry()], next: 1, done: false)
        model.history()
        if case .history(_, let session, let after, _, _) = messages.requests.last { XCTAssertEqual(session, "one"); XCTAssertEqual(after, 1) }
        else { XCTFail("没有分页请求") }
        let late = try XCTUnwrap(messages.history)
        model.selection = [WorkKey(session: "two")]; model.choose()
        model.receive(.historyResult(request: late, serviceInstance: testIdentity.serviceInstance, session: "one", entries: [entry(2)], events: [], next: nil, done: true, truncated: nil, error: nil))
        XCTAssertTrue(model.entries.isEmpty)
        XCTAssertTrue(messages.reads.isEmpty)
    }
    func testNotificationPayloadKeepsSourceAndStableSessionDeliveryIdentity() throws {
        let first = reason("old"), second = reason("new")
        let a = NoticeDelivery(work: try reasonWork(first), notice: first, identity: testIdentity)
        let b = NoticeDelivery(work: try reasonWork(second), notice: second, identity: testIdentity)
        XCTAssertEqual(a.identifier, b.identifier); XCTAssertNotEqual(a.route.notice.id, b.route.notice.id)
        XCTAssertEqual(a.body, first.detail); XCTAssertEqual(a.route.notice.source, first.source)
        let info: [AnyHashable: Any] = ["route": String(decoding: try JSONEncoder().encode(a.route), as: UTF8.self)]
        XCTAssertEqual(NotificationCoordinator.decodeRoute(info), a.route)
        let content = "第一行\n  " + String(repeating: "中文 👩🏽‍💻 e\u{301} ", count: 100) + "\n末尾关键说明"
        for kind in [NoticeKind.done, .needsYou, .failed] {
            let notice = AttentionItem(id: "long", session: "one", kind: kind, at: 1, detail: content,
                unread: true, deliveredTo: [], fact: "long", source: first.source)
            let delivery = NoticeDelivery(work: try reasonWork(notice), notice: notice, identity: testIdentity)
            XCTAssertEqual(delivery.body, content, "系统负责布局，通知载荷不提前固定截断或压平文本")
        }
    }
    func testNotificationIdentifierDistinguishesNodesWithIdenticalBaseAndSession() throws {
        let notice = reason("same-notice", session: "same-session")
        let work = try reasonWork(notice)
        let nodeA = ServiceIdentity(protocol: 1, version: "0.1.0", source: "/tmp/helper", serviceInstance: "gen-a", base: "/tmp/shared-base", nodeId: "node-alpha")
        let nodeB = ServiceIdentity(protocol: 1, version: "0.1.0", source: "/tmp/helper", serviceInstance: "gen-b", base: "/tmp/shared-base", nodeId: "node-beta")
        let localNode = ServiceIdentity(protocol: 1, version: "0.1.0", source: "/tmp/helper", serviceInstance: "gen-l", base: "/tmp/shared-base")
        let deliveryA = NoticeDelivery(work: work, notice: notice, identity: nodeA)
        let deliveryB = NoticeDelivery(work: work, notice: notice, identity: nodeB)
        let deliveryLocal = NoticeDelivery(work: work, notice: notice, identity: localNode)
        XCTAssertNotEqual(deliveryA.identifier, deliveryB.identifier)
        XCTAssertNotEqual(deliveryA.identifier, deliveryLocal.identifier)
        XCTAssertEqual(deliveryA.route.nodeId, "node-alpha")
        XCTAssertEqual(deliveryB.route.nodeId, "node-beta")
        XCTAssertNil(deliveryLocal.route.nodeId)
    }
    @MainActor func testPerReceiverDeliveryAndClockSkewWatermark() async throws {
        let first = try work()
        let identity = ServiceIdentity(protocol: 3, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc", base: "/tmp/data", nodeId: "node-1")
        func projection(revision: Int, notices: [AttentionItem]) throws -> NativeProjection {
            let works = try notices.map { n in
                try changed(first, ["session": n.session, "state": "idle", "affected": false, "archived": false, "terminalOpen": false,
                                    "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(n))])
            }
            return NativeProjection(serviceInstance: identity.serviceInstance, revision: revision, accepting: true, works: works)
        }
        // 1. 两个接收端互不阻塞：receiver-b 对已有 ["receiver-a"] 投递记录仍正常送达，unread=false 统一撤回
        var sentB: [NoticeDelivery] = [], removedB: [String] = [], ackedB: [(String, [String])] = []
        let coordB = NotificationCoordinator(send: { sentB.append($0) }, remove: { removedB += $0 })
        coordB.receiverId = "receiver-b"
        coordB.delivered = { receiver, ids in ackedB.append((receiver, ids)) }
        coordB.enabled = true
        coordB.beginConnection(try projection(revision: 1, notices: []), identity: identity)
        let deliveredToA = AttentionItem(id: "n-shared", session: first.session, kind: .done, at: 100, detail: "跨端未读",
                                         unread: true, deliveredTo: ["receiver-a"], fact: "event:1")
        coordB.observe(try projection(revision: 2, notices: [deliveredToA]), identity: identity)
        try await eventually({ sentB.count == 1 })
        XCTAssertEqual(ackedB.first?.0, "receiver-b")
        XCTAssertEqual(ackedB.first?.1, ["n-shared"])
        let readEverywhere = AttentionItem(id: "n-shared", session: first.session, kind: .done, at: 100, detail: "跨端已读",
                                           unread: false, deliveredTo: ["receiver-a", "receiver-b"], fact: "event:1")
        coordB.observe(try projection(revision: 3, notices: [readEverywhere]), identity: identity)
        XCTAssertEqual(removedB, [sentB[0].identifier], "任一端标读后必须立即撤回本地横幅")
        coordB.disconnect()

        // 2. 时钟偏移免疫：极早（at=1）或极晚（+24h）时间戳均由快照水位裁定，不依赖墙钟对比
        var sentSkew: [NoticeDelivery] = []
        var authStatus: UNAuthorizationStatus = .denied
        let coordSkew = NotificationCoordinator(send: { sentSkew.append($0) }, status: { authStatus })
        await coordSkew.refreshAuthorization()
        let farFuture = Date().timeIntervalSince1970 * 1000 + 86_400_000
        let preConnFuture = AttentionItem(id: "pre-conn-future", session: "s1", kind: .done, at: farFuture, detail: nil,
                                          unread: true, deliveredTo: [], fact: "f1")
        let preAuthFuture = AttentionItem(id: "pre-auth-future", session: "s2", kind: .done, at: farFuture + 1000, detail: nil,
                                          unread: true, deliveredTo: [], fact: "f2")
        coordSkew.beginConnection(try projection(revision: 1, notices: [preConnFuture]), identity: identity)
        coordSkew.observe(try projection(revision: 2, notices: [preConnFuture, preAuthFuture]), identity: identity)
        authStatus = .authorized
        await coordSkew.refreshAuthorization()
        try await Task.sleep(for: .milliseconds(2100))
        XCTAssertTrue(sentSkew.isEmpty, "建连前与授权前的高时间戳旧消息不得补发")
        let postWatermarkPast = AttentionItem(id: "post-watermark-past", session: "s3", kind: .done, at: 1, detail: "远古时间戳新消息",
                                              unread: true, deliveredTo: [], fact: "f3")
        coordSkew.observe(try projection(revision: 3, notices: [preConnFuture, preAuthFuture, postWatermarkPast]), identity: identity)
        try await eventually({ sentSkew.count == 1 })
        XCTAssertEqual(sentSkew.first?.route.notice.id, "post-watermark-past", "水位之后到来的低时间戳新消息必须正常投递")
        coordSkew.disconnect()
    }
    @MainActor func testNotificationSourceReplacementWithdrawsOldEvenWhenUpdateFails() async throws {
        var deliveries: [NoticeDelivery] = [], removed: [String] = [], acknowledged: [String] = []
        var fail = false
        let port = NotificationCoordinator(send: { delivery in if fail { throw WireError.invalid("拒绝投递") }; deliveries.append(delivery) }, remove: { removed += $0 })
        var failures: [String] = []; port.failure = { failures.append($0) }; port.delivered = { _, ids in acknowledged += ids }
        port.enabled = true
        port.beginConnection(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: testIdentity)
        let first = try reasonWork(reason("old"))
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 2, accepting: true, works: [first]), identity: testIdentity)
        try await eventually({ deliveries.count == 1 })
        fail = true
        let replacement = try reasonWork(reason("new"))
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 3, accepting: true, works: [replacement]), identity: testIdentity)
        XCTAssertEqual(removed, [deliveries[0].identifier], "更新投递前先撤下过期来源")
        try await eventually({ !failures.isEmpty })
        XCTAssertEqual(acknowledged, ["old"]); XCTAssertEqual(deliveries.count, 1)
        port.disconnect()
    }
    @MainActor func testTerminalFirstDepartureCanNotifyButReturnWithdrawsWithoutRedelivery() async throws {
        var deliveries: [NoticeDelivery] = [], removed: [String] = []
        let port = NotificationCoordinator(send: { deliveries.append($0) }, remove: { removed += $0 })
        port.enabled = true
        port.beginConnection(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: testIdentity)
        let notice = reason(), bound = try reasonWork(notice, terminalOpen: true), detached = try reasonWork(notice)
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 2, accepting: true, works: [bound]), identity: testIdentity)
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 3, accepting: true, works: [detached]), identity: testIdentity)
        try await eventually({ deliveries.count == 1 })
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 4, accepting: true, works: [bound]), identity: testIdentity)
        XCTAssertEqual(removed, [deliveries[0].identifier])
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 5, accepting: true, works: [detached]), identity: testIdentity)
        try await Task.sleep(for: .milliseconds(2100)); XCTAssertEqual(deliveries.count, 1)
        port.disconnect()
    }
    @MainActor func testDeliveryAcceptedAfterTerminalReturnIsWithdrawnWithoutReceipt() async throws {
        var pending: CheckedContinuation<Void, Never>?, removed: [String] = [], receipts: [String] = []
        let port = NotificationCoordinator(send: { _ in await withCheckedContinuation { pending = $0 } }, remove: { removed += $0 })
        port.enabled = true; port.delivered = { _, ids in receipts += ids }
        port.beginConnection(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: testIdentity)
        let notice = reason(), first = try reasonWork(notice)
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 2, accepting: true, works: [first]), identity: testIdentity)
        try await eventually({ pending != nil })
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 3, accepting: true, works: [try reasonWork(notice, terminalOpen: true)]), identity: testIdentity)
        pending?.resume(); pending = nil
        try await eventually({ !removed.isEmpty }); XCTAssertTrue(receipts.isEmpty)
        port.disconnect()
    }
    @MainActor func testPreDeliveryInspectRejectsChangedReasonArchiveAndBinding() async throws {
        for target in ["changed", "archived", "bound"] {
            var deliveries = 0, inspected = 0
            let port = NotificationCoordinator(send: { _ in deliveries += 1 })
            port.enabled = true
            let notice = reason(), candidate = try reasonWork(notice)
            let refreshed = try reasonWork(target == "changed" ? reason("new") : notice, archived: target == "archived", terminalOpen: target == "bound")
            port.currentWorks = { sessions in inspected += 1; XCTAssertEqual(sessions, ["one"]); return [refreshed] }
            port.beginConnection(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: testIdentity)
            port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 2, accepting: true, works: [candidate]), identity: testIdentity)
            try await eventually({ inspected == 1 }); XCTAssertEqual(deliveries, 0, target)
            port.disconnect()
        }
    }
    @MainActor func testMemoryReadPreservesContentAfterFailureAndRejectsLateMemberReply() throws {
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow()])
        model.selection = [WorkKey(session: "one")]; model.choose(); model.memoryExpanded = true; model.readMemory()
        guard case .memory(let request, let session, _, _) = messages.requests.last else { return XCTFail("缺少真实读取命令") }
        let source = MemorySource(session: "one", entry: 1)
        let path = "主题/中文笔记.md"
        let snapshot = NoteState(directory: "/isolated/notes", path: path, status: "ready", files: [path], page: NotePage(session: session, path: path, absolute: "/isolated/notes/" + path, text: "完整正文 👩🏽‍💻 é", from: 1, through: 3, totalLines: 3, complete: true, next: nil, cursor: "opaque", links: []))
        model.receive(.memoryResult(request: request, serviceInstance: testIdentity.serviceInstance, session: session, notes: snapshot, material: nil, error: nil))
        XCTAssertEqual(model.memory, snapshot)
        model.readSource(source, path: path)
        guard case .memorySource(let sourceRequest, _, _, let id, _, _) = messages.requests.last else { return XCTFail("缺少来源命令") }
        XCTAssertEqual(id, path)
        model.receive(.memoryResult(request: sourceRequest, serviceInstance: testIdentity.serviceInstance, session: session, notes: nil, material: MaterialPage(source: source, speaker: "用户", kind: "user", text: "前段", total: 4, complete: false, next: 2), error: nil))
        model.nextSource()
        guard case .memorySource(let nextRequest, _, let nextSource, _, _, _) = messages.requests.last else { return XCTFail("缺少分页命令") }
        XCTAssertEqual(nextSource.offset, 2)
        model.receive(.memoryResult(request: nextRequest, serviceInstance: testIdentity.serviceInstance, session: session, notes: nil, material: nil, error: "暂不可读"))
        XCTAssertEqual(model.materialPages.last?.text, "前段")
        XCTAssertEqual(model.memory, snapshot)
        model.disconnect()
        XCTAssertEqual(model.materialPages.last?.text, "前段")
        model.chooseMember("member")
        model.receive(.memoryResult(request: sourceRequest, serviceInstance: testIdentity.serviceInstance, session: session, notes: snapshot, material: nil, error: nil))
        XCTAssertNil(model.memory)
        XCTAssertTrue(messages.reads.isEmpty)
    }
    @MainActor func testNoteContinuationChangeKeepsContentAndNoteNavigationPreservesFocus() throws {
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow()])
        model.selection = [WorkKey(session: "one")]; model.choose(); model.memoryExpanded = true; model.readMemory()
        guard case .memory(let request, let session, _, _) = messages.requests.last else { return XCTFail("缺少笔记读取命令") }
        let page = NotePage(session: session, path: "MEMORY.md", absolute: "/isolated/notes/MEMORY.md", text: "旧片段 👩🏽‍💻 é", from: 1, through: 4, totalLines: 30, complete: false, next: 5, cursor: "host-cursor", links: [])
        let notes = NoteState(directory: "/isolated/notes", path: page.path, status: "ready", files: [page.path], page: page)
        model.receive(.memoryResult(request: request, serviceInstance: testIdentity.serviceInstance, session: session, notes: notes, material: nil, error: nil))
        model.nextNote()
        guard case .memory(let continuation, _, let query, _) = messages.requests.last else { return XCTFail("缺少笔记续读命令") }
        XCTAssertEqual(query, NoteReadQuery(path: "MEMORY.md", from: 5, cursor: "host-cursor"))
        model.receive(.memoryResult(request: continuation, serviceInstance: testIdentity.serviceInstance, session: session,
            notes: NoteState(directory: notes.directory, path: page.path, status: "changed", files: notes.files, page: nil), material: nil, error: nil))
        XCTAssertEqual(model.memory?.page?.text, page.text)
        XCTAssertTrue(model.memoryError?.contains("内容已变化") == true)
        model.readMemory()
        guard case .memory(let reread, _, let rereadQuery, _) = messages.requests.last else { return XCTFail("缺少重读命令") }
        XCTAssertNil(rereadQuery.cursor); XCTAssertNil(rereadQuery.from)
        model.receive(.memoryResult(request: reread, serviceInstance: testIdentity.serviceInstance, session: session, notes: notes, material: nil, error: nil))
        model.readMemory()
        guard case .memory(let missingRequest, _, _, _) = messages.requests.last else { return XCTFail("缺少入口重读命令") }
        model.receive(.memoryResult(request: missingRequest, serviceInstance: testIdentity.serviceInstance, session: session,
            notes: NoteState(directory: notes.directory, path: page.path, status: "empty", files: [], page: nil), material: nil, error: nil))
        XCTAssertEqual(model.memory?.page?.text, page.text)
        XCTAssertTrue(model.memoryError?.contains("入口笔记已不存在") == true)
        model.readMemory()
        guard case .memory(let restoredRequest, _, _, _) = messages.requests.last else { return XCTFail("缺少恢复重读命令") }
        model.receive(.memoryResult(request: restoredRequest, serviceInstance: testIdentity.serviceInstance, session: session, notes: notes, material: nil, error: nil))
        XCTAssertEqual(model.memory?.page?.text, page.text); XCTAssertNil(model.memoryError)
        model.memoryFocus = "theme"
        model.openNote("主题.md")
        guard case .memory(let late, _, _, _) = messages.requests.last else { return XCTFail("缺少主题读取") }
        model.backNote()
        model.receive(.memoryResult(request: late, serviceInstance: testIdentity.serviceInstance, session: session, notes: NoteState(directory: notes.directory, path: "主题.md", status: "empty", files: [], page: nil), material: nil, error: nil))
        XCTAssertEqual(model.memory, notes); XCTAssertEqual(model.memoryFocus, "theme")
    }
    @MainActor func testNoteCopyPreservesExactTextAndDoesNotSendWork() {
        let pasteboard = NSPasteboard.general
        let previous = (pasteboard.pasteboardItems ?? []).map { item in
            item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
        }
        defer {
            pasteboard.clearContents()
            let restored = previous.map { values in
                let item = NSPasteboardItem()
                for (type, data) in values { item.setData(data, forType: type) }
                return item
            }
            if !restored.isEmpty { pasteboard.writeObjects(restored) }
        }
        let (model, messages) = browser()
        let before = messages.requests.count
        for (text, label) in [("原始正文\n中文 👩🏽‍💻 é", "笔记正文"), ("/isolated/notes/主题/中文 é.md", "文件位置")] {
            model.copyNote(text, label: label)
            XCTAssertEqual(pasteboard.string(forType: .string), text)
            XCTAssertEqual(model.operationMessage, "已复制" + label)
        }
        XCTAssertEqual(messages.requests.count, before)
    }
    @MainActor func testMemoryNativeReadingLightDarkAndNarrowLayout() async throws {
        _ = NSApplication.shared
        let (model, messages) = browser()
        try catalog(model, messages, [sessionRow()])
        model.selection = [WorkKey(session: "one")]; model.choose(); model.showDetail(); model.selectedTab = .memory; model.memoryExpanded = true; model.readMemory()
        guard case .memory(let request, let session, _, _) = messages.requests.last else { return XCTFail("缺少读取命令") }
        let path = "主题/长中文工作笔记 👩🏽‍💻 é.md"
        let page = NotePage(session: session, path: path, absolute: "/isolated/notes/" + path, text: String(repeating: "已验证的结果与尚未确认的边界。", count: 20), from: 1, through: 6, totalLines: 6, complete: true, next: nil, cursor: "opaque", links: [NoteLink(kind: "source", label: "原始交代", source: MemorySource(session: "one", entry: 1))])
        model.receive(.memoryResult(request: request, serviceInstance: testIdentity.serviceInstance, session: session, notes: NoteState(directory: "/isolated/notes", path: path, status: "ready", files: [path], page: page), material: nil, error: nil))
        model.memoryFocus = "link:0"
        for (width, appearance) in [(980.0, NSAppearance.Name.aqua), (460.0, .darkAqua)] {
            let window = try await hostView(SessionWindow(model: model), size: NSSize(width: width, height: 620), appearance: appearance)
            defer { window.close() }
            try await assertFrameRender(window, name: "u131-memory-\(Int(width))")
            model.followNoteLink(page.links[0], index: 0)
            XCTAssertTrue(model.inspectorVisible, "查看来源在右侧检查器打开，不顶替笔记正文")
            XCTAssertEqual(model.memory?.page?.path, path)
            guard case .memorySource(let sourceRequest, _, let source, _, _, _) = messages.requests.last else { return XCTFail("缺少来源读取请求") }
            let excerpt = "来源原话：先核对条件，再判断是否适用于当前任务。\n这是原用户交代，不替代当前工作的授权。\n" + String(repeating: "保留已验证结果与未决问题的区别。", count: 8)
            model.receive(.memoryResult(request: sourceRequest, serviceInstance: testIdentity.serviceInstance, session: session, notes: nil, material: MaterialPage(source: source, speaker: "用户", kind: "user", text: excerpt, total: 5000, complete: false, next: excerpt.count), error: nil))
            try await assertFrameRender(window, name: "u131-memory-source-\(Int(width))")
            XCTAssertEqual(model.materialPages.last?.text, excerpt)
            model.backSource()
            XCTAssertEqual(model.memoryFocus, "link:0")
        }
    }
    @MainActor func testSessionWindowNativeLightDarkAndNarrowLayout() async throws {
        _ = NSApplication.shared
        let (model, messages) = browser()
        model.open(); try catalog(model, messages, [sessionRow(), sessionRow("中文很长的名称 👩🏽‍💻 é 不拆分组合字符")])
        for (width, appearance) in [(980.0, NSAppearance.Name.aqua), (460.0, .darkAqua)] {
            let window = try await hostView(SessionWindow(model: model), size: NSSize(width: width, height: 620), appearance: appearance)
            defer { window.close() }
            let view = try XCTUnwrap(window.contentView)
            view.layoutSubtreeIfNeeded()
            XCTAssertEqual(view.bounds.width, width, accuracy: 1)
            try await assertFrameRender(window, name: "u123-session-\(Int(width))")
        }
    }

    func testV020SettingsContractAlignmentAndLegacyMigration() async throws {
        let room = try temp()
        let base = room.appendingPathComponent(".magic")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        let configPath = base.appendingPathComponent("config.json").path
        let legacy: [String: Any] = [
            "providers": ["ds": ["vendor": "deepseek"]],
            "models": ["default": ["provider": "ds", "model": "deepseek-chat"]],
            "ackTimeoutMs": 3600000,
        ]
        try PrivateFiles.write(JSONSerialization.data(withJSONObject: legacy), to: URL(fileURLWithPath: configPath), mode: 0o600)

        let metadata = try SettingsFile.read(helperApp.appendingPathComponent("Contents/Resources/settings-data.json").path)
        XCTAssertTrue(metadata["vendors"].array.contains { $0["vendor"].text == "glm" })
        XCTAssertEqual(metadata["preview"]["cells"].array.map(\.text), ["session", "branch", "model", "reasoning", "context", "workspace"])

        // 禁止 default 作为模型档位或角色模型选项，且已退役 coordination.set 不再被动作校验接受
        XCTAssertFalse(SettingsValue.object(["type": .string("model.configure"), "choice": .string("default"), "provider": .string("ds"), "model": .string("deepseek-chat")]).validSettingsAction)
        XCTAssertFalse(SettingsValue.object(["type": .string("model.clear"), "choice": .string("default")]).validSettingsAction)
        XCTAssertFalse(SettingsValue.object(["type": .string("coordination.set"), "ackTimeoutMs": .number(3600000)]).validSettingsAction)
        XCTAssertThrowsError(try SettingsValidation.config(.object(["providers": .object(["ds": .object(["vendor": .string("deepseek")])]), "agentRoles": .object(["r": .object(["name": .string("R"), "instructions": .string("I"), "model": .object(["choice": .string("default")])])])])))

        let baseReq = SettingsValue.object(["request": .string("r1"), "home": .string(room.path), "base": .string(base.path), "configPath": .string(configPath)])
        let readResult = try await SettingsCall.run(metadataURL: helperApp.appendingPathComponent("Contents/Resources/settings-data.json"), request: baseReq, environment: [:])
        let snap = try XCTUnwrap(readResult.snapshot)
        XCTAssertEqual(snap.configuration["models"]["default"], .null)
        XCTAssertEqual(snap.configuration["ackTimeoutMs"], .null)
        XCTAssertEqual(snap.configuration["models"]["cantrip"]["model"], .string("deepseek-chat"))
        XCTAssertEqual(snap.configuration["models"]["spell"]["model"], .string("deepseek-chat"))
        XCTAssertEqual(snap.configuration["models"]["arcane"]["model"], .string("deepseek-chat"))
        XCTAssertEqual(snap.configuration["defaultTier"], .string("cantrip"))
        XCTAssertEqual(snap.configuration["inputMode"], .string("queue"))
        XCTAssertEqual(snap.configuration["turnDuration"], .string("elapsed"))

        // 写入 defaultTier、inputMode、turnDuration、voice 与 branch 状态行格
        let prefsReq = SettingsValue.object([
            "request": .string("r2"), "home": .string(room.path), "base": .string(base.path), "configPath": .string(configPath),
            "stamp": snap.preferencesStamp.map(SettingsValue.string) ?? .null,
            "action": .object([
                "type": .string("prefs.set"),
                "turnDuration": .string("active"),
                "inputMode": .string("insert"),
                "voice": .bool(true),
                "statusLine": .object(["cells": .strings(["session", "branch", "model"]), "color": .bool(true)]),
            ]),
        ])
        let prefsResult = try await SettingsCall.run(metadataURL: helperApp.appendingPathComponent("Contents/Resources/settings-data.json"), request: prefsReq, environment: [:])
        XCTAssertTrue(prefsResult.saved)
        let prefsSnap = try XCTUnwrap(prefsResult.snapshot)
        XCTAssertEqual(prefsSnap.configuration["turnDuration"], .string("active"))
        XCTAssertEqual(prefsSnap.configuration["inputMode"], .string("insert"))
        XCTAssertEqual(prefsSnap.configuration["experimental"]["voice"], .bool(true))
        XCTAssertEqual(prefsSnap.configuration["statusLine"]["cells"], .strings(["session", "branch", "model"]))

        let tierReq = SettingsValue.object([
            "request": .string("r3"), "home": .string(room.path), "base": .string(base.path), "configPath": .string(configPath),
            "stamp": prefsSnap.stamp.map(SettingsValue.string) ?? .null,
            "action": .object(["type": .string("model.defaultTier"), "tier": .string("arcane")]),
        ])
        let tierResult = try await SettingsCall.run(metadataURL: helperApp.appendingPathComponent("Contents/Resources/settings-data.json"), request: tierReq, environment: [:])
        XCTAssertTrue(tierResult.saved)
        XCTAssertEqual(tierResult.snapshot?.configuration["defaultTier"], .string("arcane"))
        let savedConfig = try SettingsFile.read(configPath)
        XCTAssertEqual(savedConfig.object["ackTimeoutMs"], .number(3600000))
        XCTAssertNil(savedConfig.object["statusLine"])
        XCTAssertNil(savedConfig.object["turnDuration"])
        XCTAssertNil(savedConfig.object["inputMode"])
        XCTAssertNil(savedConfig.object["experimental"])
        let savedPrefs = try SettingsFile.read(try XCTUnwrap(prefsSnap.preferencesPath))
        XCTAssertNil(savedPrefs.object["providers"])
    }

    @MainActor func testNativeEvidencePathsGitContextAndAppPreferences() throws {
        let data = try fixture("projection-evidence")
        let response = try JSONDecoder().decode(NativeResponse.self, from: data)
        guard case .projection(let projection) = response else { return XCTFail("应解码为 projection") }
        XCTAssertEqual(projection.evidencePaths, ["/tmp/native-fixture/.magic/logs"])
        XCTAssertEqual(projection.works.first?.git?.displayLabel, "⎇ feat/macos-app-redesign")

        let room = try temp()
        let first = AppModel(appURL: room.appendingPathComponent("NoHelper.app"), validationRoot: room,
                             notificationPort: NotificationCoordinator(send: { _ in }))
        XCTAssertEqual(first.appearance, .system)
        XCTAssertEqual(first.language, .system)
        first.setAppearance(.dark)
        first.setLanguage(.zhHans)

        let second = AppModel(appURL: room.appendingPathComponent("NoHelper.app"), validationRoot: room,
                              notificationPort: NotificationCoordinator(send: { _ in }))
        XCTAssertEqual(second.appearance, .dark)
        XCTAssertEqual(second.language, .zhHans)
    }

    @MainActor func testSlice1DMarkdownLocalizationThemeAndWorkbenchComponents() throws {
        let blocks = MarkdownBlock.parse("""
        # 标题
        说明段落

        ```swift
        let answer = 42
        print(answer)
        ```
        后续补充
        """)
        XCTAssertEqual(blocks, [
            .prose("# 标题\n说明段落"),
            .code(language: "swift", code: "let answer = 42\nprint(answer)"),
            .prose("后续补充"),
        ])

        XCTAssertEqual(L10n.t("中文", "English", language: .zhHans), "中文")
        XCTAssertEqual(L10n.t("中文", "English", language: .en), "English")
        XCTAssertNil(AppAppearance.system.colorScheme)
        XCTAssertEqual(AppAppearance.light.colorScheme, .light)
        XCTAssertEqual(AppAppearance.dark.colorScheme, .dark)

        XCTAssertEqual(SettingsCategory.all.map(\.id), ["general", "models", "tools", "materials", "terminal", "cluster", "advanced"])
        XCTAssertEqual(AppModel.normalizedSettingsCategory("app"), "general")
        XCTAssertEqual(AppModel.normalizedSettingsCategory("roles"), "materials")

        let room = try temp()
        let model = AppModel(appURL: helperApp, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in }))
        XCTAssertEqual(model.appVersion, "0.3.0")
        XCTAssertFalse(model.appVersion.contains("+"))
        XCTAssertEqual(model.appVersionDisplay, "Magic Code 0.3.0 (\(model.appBuild))")
        XCTAssertEqual(SoftwareVersionFormat.short("0.3.0+202612210623"), "0.3.0")
        XCTAssertEqual(SoftwareVersionFormat.standard("0.3.0+202612210623"), "0.3.0 (202612210623)")
        XCTAssertEqual(SoftwareVersionFormat.standard(version: "0.3.0", build: "202612210623"), "0.3.0 (202612210623)")
        XCTAssertEqual(SoftwareVersionFormat.standard(version: "0.3.0", build: ""), "0.3.0")
    }

    @MainActor func testPhase2WireDecodingAndGovernanceRequests() throws {
        let projData = try fixture("work-phase2-projection")
        let projResp = try JSONDecoder().decode(NativeResponse.self, from: projData)
        guard case .projection(let proj) = projResp else { return XCTFail("应解码为 phase2 projection") }
        let work = try XCTUnwrap(proj.works.first)
        XCTAssertEqual(work.queuedInputs, 2)
        XCTAssertEqual(work.goal?.text, "完成阶段 2 协议扩展并通过全部测试")
        XCTAssertEqual(work.goal?.verdicts.first?.verdict, "continue")
        XCTAssertEqual(work.plan?.goal, "推进 Board 任务执行与核验")
        XCTAssertEqual(work.plan?.steps.count, 2)
        XCTAssertEqual(work.board?.collabId, "session-dag")
        XCTAssertEqual(work.board?.tasks.count, 3)
        XCTAssertEqual(work.board?.tasks[0].status, .done)
        XCTAssertEqual(work.board?.tasks[1].status, .inProgress)
        XCTAssertEqual(work.board?.tasks[2].blocked, true)
        XCTAssertEqual(work.board?.messages.count, 2)
        XCTAssertEqual(work.board?.messages[1].mentions, ["coordinator"])
        XCTAssertEqual(work.members?.count, 2)
        XCTAssertEqual(work.members?[1].role, "verifier")
        XCTAssertEqual(work.members?[1].collabState, .working)
        XCTAssertEqual(work.members?[1].workspaceMode, .worktree)
        XCTAssertEqual(work.members?[1].worktreePath, "/tmp/magic-code-wt-a")
        XCTAssertEqual(work.members?[1].model, "spell")
        XCTAssertEqual(work.members?[1].taskId, "n2")
        if case .choiceInput(let qId, _, let title, _, _, _, _, _)? = work.pendingQuestion {
            XCTAssertEqual(qId, "q-confirm-1")
            XCTAssertEqual(title, "方案选择确认")
        } else {
            XCTFail("应解码出 choice-input")
        }

        let actionResData = try fixture("action-result")
        let actionRes = try JSONDecoder().decode(NativeResponse.self, from: actionResData)
        guard case .actionResult(let reqId, _, let ok, let note, _) = actionRes else { return XCTFail("应解码为 actionResult") }
        XCTAssertEqual(reqId, "req-goal-1")
        XCTAssertTrue(ok)
        XCTAssertEqual(note, "已设定 /goal")

        let requests: [NativeRequest] = [
            .answerQuestion(request: "r1", serviceInstance: "s1", answer: .secretAuth(requestId: "q1", secret: "pw", cancelled: nil)),
            .answerQuestion(request: "r2", serviceInstance: "s1", answer: .choiceApprove(requestId: "q2")),
            .answerQuestion(request: "r3", serviceInstance: "s1", answer: .choiceFeedback(requestId: "q2", text: "补充单测")),
            .toggleGoal(request: "r4", serviceInstance: "s1", session: "sess-1", action: "set", text: "完成提交"),
        ]
        for req in requests {
            let encoded = try JSONEncoder().encode(req)
            let decoded = try JSONDecoder().decode(NativeRequest.self, from: encoded)
            XCTAssertEqual(decoded, req)
        }
    }

    @MainActor func testPhase2WorkbenchLayoutFormattingAndSelection() throws {
        let projData = try fixture("work-phase2-projection")
        let projResp = try JSONDecoder().decode(NativeResponse.self, from: projData)
        guard case .projection(let proj) = projResp else { return XCTFail("应解码为 phase2 projection") }
        let work = try XCTUnwrap(proj.works.first)
        let board = try XCTUnwrap(work.board)

        // 1. 拓扑分层与循环防御
        let layers = WorkGraphLayout.topologicalLayers(tasks: board.tasks)
        XCTAssertEqual(layers.map { $0.map(\.id) }, [["n1"], ["n2"], ["n3"]])

        let cyclicA = NativeBoardTask(id: "a", title: "A", status: .pending, dependsOn: ["b"], owner: nil, note: nil, blocked: true)
        let cyclicB = NativeBoardTask(id: "b", title: "B", status: .inProgress, dependsOn: ["a"], owner: "worker-b", note: nil, blocked: false)
        let cyclicLayers = WorkGraphLayout.topologicalLayers(tasks: [cyclicA, cyclicB])
        XCTAssertEqual(Set(cyclicLayers.flatMap { $0.map(\.id) }), Set(["a", "b"]))

        // 2. 进度汇总与空看板防御
        let summary = WorkGraphLayout.progressSummary(board)
        XCTAssertEqual(summary.done, 1)
        XCTAssertEqual(summary.total, 3)
        XCTAssertEqual(WorkGraphLayout.progressBadgeText(board), "任务 1/3")
        let emptyBoard = NativeBoard(collabId: "empty", tasks: [], messages: [])
        XCTAssertNil(WorkGraphLayout.progressBadgeText(emptyBoard))

        // 3. /goal 时长格式化
        let baseMs: Double = 1_790_400_000_000
        XCTAssertEqual(WorkGraphLayout.formatDuration(fromMs: baseMs, nowMs: baseMs + 30_000), "<1m")
        XCTAssertEqual(WorkGraphLayout.formatDuration(fromMs: baseMs, nowMs: baseMs + 14 * 60_000), "14m")
        XCTAssertEqual(WorkGraphLayout.formatDuration(fromMs: baseMs, nowMs: baseMs + 120 * 60_000), "2h")
        XCTAssertEqual(WorkGraphLayout.formatDuration(fromMs: baseMs, nowMs: baseMs + 125 * 60_000), "2h 5m")
        let goal = try XCTUnwrap(work.goal)
        XCTAssertEqual(WorkGraphLayout.goalBadgeText(goal, nowMs: (goal.activeSince ?? goal.setAt) + 14 * 60_000), "🎯 14m")
        let pausedGoal = NativeGoalSummary(text: "目标", setAt: 1000, status: "paused", elapsedMs: 120_000, activeSince: nil, verdicts: [])
        XCTAssertEqual(WorkGraphLayout.goalBadgeText(pausedGoal, nowMs: 999_999_000), "🎯 ⏸ 2m")
        let doneGoal = NativeGoalSummary(text: "目标", setAt: 1000, status: "done", elapsedMs: 180_000, activeSince: nil, verdicts: [])
        XCTAssertEqual(WorkGraphLayout.goalBadgeText(doneGoal, nowMs: 999_999_000), "🎯 ✓ 3m")

        // 4. 成员角标、question 摘要与 Git 上下文共生（I2）
        let workerMember = try XCTUnwrap(work.members?[1])
        XCTAssertEqual(WorkGraphLayout.memberBadges(workerMember), ["verifier", "worktree", "spell", "#n2"])
        let readonlyMember = NativeMember(session: "s-ro", name: "scout", state: .idle, role: "research", collabState: .waiting, workspaceMode: .inherit, readonly: true, lastError: "quota exceeded")
        XCTAssertEqual(WorkGraphLayout.memberBadges(readonlyMember), ["research", "只读"])
        XCTAssertEqual(readonlyMember.lastError, "quota exceeded")
        XCTAssertEqual(work.pendingQuestion?.shortSummary, "方案选择确认 · n1 · 拆分接口与单测")
        XCTAssertEqual(NativePendingQuestion.secretAuth(requestId: "sq-1", command: "sudo launchctl").shortSummary, "等待 sudo 认证 · sudo launchctl")

        let workWithGit = try changed(work, ["git": ["branch": "feat/dag", "shortSha": "abc1234", "repoName": "magic-code", "isWorktree": true, "path": "/tmp/wt"]])
        XCTAssertEqual(workWithGit.git?.displayLabel, "⑂ magic-code · feat/dag")
        XCTAssertEqual(workWithGit.goal?.text, work.goal?.text)
        XCTAssertEqual(workWithGit.board?.tasks.count, 3)

        // 5. SessionBrowserModel 任务选中与清理周期
        let (model, messages) = browser(works: [workWithGit])
        let row = NativeSession(background: workWithGit.background, id: workWithGit.session, title: workWithGit.title, at: workWithGit.since,
                                workspace: workWithGit.workspace, archived: false, canArchive: false, terminalOpen: false,
                                state: workWithGit.state, reason: workWithGit.reason, recentInput: nil, recentProgress: nil)
        try catalog(model, messages, [row])
        model.selection = [row.routingKey]
        model.choose()
        XCTAssertNil(model.selectedBoardTaskId)
        model.selectBoardTask("n1")
        XCTAssertTrue(model.inspectorVisible)
        XCTAssertEqual(model.selectedBoardTask?.id, "n1")
        XCTAssertEqual(model.selectedBoardTask?.note, "已完成并验证")
        model.choose()
        XCTAssertNil(model.selectedBoardTaskId)
    }

    @MainActor func testPhase2GovernanceInteractiveActionsAndSecretClearing() throws {
        // 1. SecretAuthDraft 取值后必须立即清空内存，取消同理
        var draft = SecretAuthDraft(text: "sudo-pw-123")
        XCTAssertEqual(draft.takeSecretAndClear(), "sudo-pw-123")
        XCTAssertEqual(draft.text, "")
        XCTAssertEqual(draft.takeSecretAndClear(), "")
        draft.text = "to-be-cancelled"
        draft.clear()
        XCTAssertEqual(draft.text, "")

        // 2. SessionBrowserModel 轻量治理动作与 actionResult 状态回收
        let (model, messages) = browser()
        XCTAssertFalse(model.governanceBusy)

        // choice-input approve
        model.answerQuestion(.choiceApprove(requestId: "q-approve-1"), request: "req-q1")
        XCTAssertTrue(model.governanceBusy)
        if case let .answerQuestion(req, service, answer, _)? = messages.requests.last {
            XCTAssertEqual(req, "req-q1")
            XCTAssertEqual(service, testIdentity.serviceInstance)
            XCTAssertEqual(answer, .choiceApprove(requestId: "q-approve-1"))
        } else {
            return XCTFail("应发送 choiceApprove 请求")
        }
        model.receive(.actionResult(request: "req-q1", serviceInstance: testIdentity.serviceInstance, ok: true, note: "已确认开工", error: nil))
        XCTAssertFalse(model.governanceBusy)
        XCTAssertEqual(model.operationMessage, "已确认开工")

        // secret-auth: 操作提示绝不回显秘文
        model.answerQuestion(.secretAuth(requestId: "q-sec-1", secret: "top-secret-pw", cancelled: nil), request: "req-sec")
        XCTAssertTrue(model.governanceBusy)
        model.receive(.actionResult(request: "req-sec", serviceInstance: testIdentity.serviceInstance, ok: true, note: "已提交认证", error: nil))
        XCTAssertFalse(model.governanceBusy)
        XCTAssertEqual(model.operationMessage, "已提交认证")
        XCTAssertFalse((model.operationMessage ?? "").contains("top-secret-pw"))

        // /goal set, pause, resume & stop
        model.toggleGoal(session: "s1", action: "set", text: "完成全量回归", request: "req-goal-set")
        if case let .toggleGoal(req, _, session, action, text, _)? = messages.requests.last {
            XCTAssertEqual(req, "req-goal-set")
            XCTAssertEqual(session, "s1")
            XCTAssertEqual(action, "set")
            XCTAssertEqual(text, "完成全量回归")
        } else {
            return XCTFail("应发送 toggleGoal set 请求")
        }
        model.receive(.actionResult(request: "req-goal-set", serviceInstance: testIdentity.serviceInstance, ok: true, note: "已设定 /goal", error: nil))
        XCTAssertFalse(model.governanceBusy)

        model.toggleGoal(session: "s1", action: "pause", request: "req-goal-pause")
        if case let .toggleGoal(req, _, session, action, text, _)? = messages.requests.last {
            XCTAssertEqual(req, "req-goal-pause")
            XCTAssertEqual(session, "s1")
            XCTAssertEqual(action, "pause")
            XCTAssertNil(text)
        } else {
            return XCTFail("应发送 toggleGoal pause 请求")
        }
        model.receive(.actionResult(request: "req-goal-pause", serviceInstance: testIdentity.serviceInstance, ok: true, note: "已暂停 /goal", error: nil))

        model.toggleGoal(session: "s1", action: "resume", request: "req-goal-resume")
        if case let .toggleGoal(req, _, session, action, text, _)? = messages.requests.last {
            XCTAssertEqual(req, "req-goal-resume")
            XCTAssertEqual(session, "s1")
            XCTAssertEqual(action, "resume")
            XCTAssertNil(text)
        } else {
            return XCTFail("应发送 toggleGoal resume 请求")
        }
        model.receive(.actionResult(request: "req-goal-resume", serviceInstance: testIdentity.serviceInstance, ok: true, note: "已恢复 /goal", error: nil))

        model.toggleGoal(session: "s1", action: "stop", request: "req-goal-stop")
        if case let .toggleGoal(req, _, session, action, text, _)? = messages.requests.last {
            XCTAssertEqual(req, "req-goal-stop")
            XCTAssertEqual(session, "s1")
            XCTAssertEqual(action, "stop")
            XCTAssertNil(text)
        } else {
            return XCTFail("应发送 toggleGoal stop 请求")
        }
        model.receive(.actionResult(request: "req-goal-stop", serviceInstance: testIdentity.serviceInstance, ok: true, note: "已停止 /goal", error: nil))
        XCTAssertFalse(model.governanceBusy)
        XCTAssertEqual(model.operationMessage, "已停止 /goal")
    }

    func testClusterWireRoundTripAndValidation() throws {
        let localId = String(repeating: "a", count: 64)
        let peerId = String(repeating: "b", count: 64)
        let summary = ClusterNodeSummary(
            nodeId: peerId,
            name: "gpu-box",
            dataLocation: "/tmp/gpu/.magic",
            softwareVersion: "0.2.0",
            clusterProtocol: "magic-cluster.v1"
        )
        let peer = ClusterPeerStatus(
            nodeId: peerId,
            name: "gpu-box",
            paired: true,
            state: .online,
            endpoint: "127.0.0.1:47472",
            enabled: true,
            label: "主力机",
            direction: .outbound,
            summary: summary,
            lastError: nil
        )
        let cluster = ClusterProjection(
            nodeId: localId,
            listen: ClusterListenConfig(enabled: true, host: "0.0.0.0", port: 47471),
            listening: true,
            listenError: nil,
            peers: [peer]
        )

        let projection = NativeProjection(
            serviceInstance: "svc-cluster",
            revision: 7,
            accepting: true,
            works: [],
            cluster: cluster
        )
        let projectionData = try JSONEncoder().encode(NativeResponse.projection(projection: projection))
        let decodedProjection = try JSONDecoder().decode(NativeResponse.self, from: projectionData)
        XCTAssertEqual(decodedProjection, .projection(projection: projection))

        let actionReq = NativeRequest.clusterAction(
            request: "req-1",
            serviceInstance: "svc-cluster",
            action: .inviteImport(invite: "eyJ2ZXJzaW9uIjoxfQ", endpoint: "127.0.0.1:47472", label: "主力机")
        )
        let reqData = try JSONEncoder().encode(actionReq)
        let decodedReq = try JSONDecoder().decode(NativeRequest.self, from: reqData)
        XCTAssertEqual(decodedReq, actionReq)

        let resultResp = NativeResponse.clusterResult(
            request: "req-1",
            serviceInstance: "svc-cluster",
            ok: true,
            projection: cluster,
            encodedInvite: "eyJ2ZXJzaW9uIjoxfQ",
            nodeId: peerId,
            error: nil
        )
        let respData = try JSONEncoder().encode(resultResp)
        let decodedResp = try JSONDecoder().decode(NativeResponse.self, from: respData)
        XCTAssertEqual(decodedResp, resultResp)

        // 非法节点 ID 与非法端口必须拒绝解码
        let badNodeIdJSON = Data("""
        {"t":"native.cluster.result","request":"r1","serviceInstance":"svc-1","ok":true,"projection":{"nodeId":"bad","listen":{"enabled":false,"host":"0.0.0.0","port":47471},"listening":false,"peers":[]}}
        """.utf8)
        XCTAssertThrowsError(try JSONDecoder().decode(NativeResponse.self, from: badNodeIdJSON))

        let badPortJSON = Data("""
        {"t":"native.cluster.action","request":"r2","serviceInstance":"s1","action":{"type":"listen.set","enabled":true,"port":70000}}
        """.utf8)
        XCTAssertThrowsError(try JSONDecoder().decode(NativeRequest.self, from: badPortJSON))
    }

    @MainActor func testAppModelClusterCategoryAndProjectionSync() async throws {
        XCTAssertEqual(AppModel.normalizedSettingsCategory("cluster"), "cluster")

        let localId = String(repeating: "c", count: 64)
        let peerId = String(repeating: "d", count: 64)
        let clusterObj: [String: Any] = [
            "nodeId": localId,
            "listen": ["enabled": true, "host": "127.0.0.1", "port": 47471],
            "listening": true,
            "peers": [[
                "nodeId": peerId,
                "name": "peer-d",
                "paired": true,
                "state": "attention",
                "endpoint": "127.0.0.1:47472",
                "enabled": true,
                "lastError": "AUTH_FAILED",
            ]],
        ]
        let (model, room) = try controlledModel(options: ["observerControl": true])
        defer { model.systemQuit {} }
        model.start()
        try await eventually { model.isCurrent }
        let service = try XCTUnwrap(model.identity).serviceInstance
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": [
                    "serviceInstance": service,
                    "revision": 2,
                    "accepting": true,
                    "works": [],
                    "cluster": clusterObj,
                ],
            ],
        ])
        try await eventually { model.cluster?.nodeId == localId }
        XCTAssertEqual(model.cluster?.listening, true)
        XCTAssertEqual(model.cluster?.peers.first?.state, .attention)
        XCTAssertEqual(model.cluster?.peers.first?.lastError, "AUTH_FAILED")

        model.performClusterAction(.reconnect(nodeId: peerId))
        try await eventually {
            traces(room).contains { ($0["message"] as? [String: Any])?["t"] as? String == "native.cluster.action" }
        }
        var finished = false
        model.requestQuit { finished = true }
        try await eventually { finished }
    }

    @MainActor func testClusterCLIResultDecodingAndOfflineReconnectError() throws {
        let peerId = String(repeating: "e", count: 64)
        let okJSON = Data("""
        {"ok":true,"running":false,"base":"/tmp/m/.magic","cluster":{"nodeId":"\(String(repeating: "f", count: 64))","listen":{"enabled":false,"host":"0.0.0.0","port":47471},"listening":false,"peers":[]},"nodeId":"\(peerId)","invite":"eyJ2ZXJzaW9uIjoxfQ"}
        """.utf8)
        let okResult = try JSONDecoder().decode(EngineClusterCLIResult.self, from: okJSON)
        XCTAssertTrue(okResult.ok)
        XCTAssertEqual(okResult.running, false)
        XCTAssertEqual(okResult.nodeId, peerId)
        XCTAssertEqual(okResult.invite, "eyJ2ZXJzaW9uIjoxfQ")
        XCTAssertEqual(okResult.cluster?.listen.port, 47471)

        let errJSON = Data("""
        {"ok":false,"running":false,"error":"监听端口 127.0.0.1:47471 已被占用"}
        """.utf8)
        let errResult = try JSONDecoder().decode(EngineClusterCLIResult.self, from: errJSON)
        XCTAssertFalse(errResult.ok)
        XCTAssertEqual(errResult.error, "监听端口 127.0.0.1:47471 已被占用")
        XCTAssertNil(errResult.cluster)

        let tempHome = FileManager.default.temporaryDirectory.appendingPathComponent("magic-u142-offline-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tempHome, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempHome) }
        let offlineModel = AppModel(validationRoot: tempHome, notificationPort: NotificationCoordinator(send: { _ in }))
        offlineModel.performClusterAction(.reconnect(nodeId: nil))
        XCTAssertEqual(offlineModel.clusterError, "本机 Engine 未运行，无法立即重连；启动后将自动连接已启用节点")
    }

    @MainActor func testPairingResetClearsExportedInviteAndDisconnectClearsClusterState() async throws {
        let localId = String(repeating: "a", count: 64)
        let clusterObj: [String: Any] = [
            "nodeId": localId,
            "listen": ["enabled": true, "host": "0.0.0.0", "port": 47471],
            "listening": true,
            "peers": [],
        ]
        let (model, room) = try controlledModel(options: ["observerControl": true])
        defer { model.systemQuit {} }
        model.start()
        try await eventually { model.isCurrent }
        let service = try XCTUnwrap(model.identity).serviceInstance
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": [
                    "serviceInstance": service,
                    "revision": 2,
                    "accepting": true,
                    "works": [],
                    "cluster": clusterObj,
                ],
            ],
        ])
        try await eventually { model.cluster?.nodeId == localId }

        model.performClusterAction(.inviteExport(suggestedEndpoint: nil))
        try await eventually {
            traces(room).contains {
                let msg = $0["message"] as? [String: Any]
                let action = msg?["action"] as? [String: Any]
                return msg?["t"] as? String == "native.cluster.action" && action?["type"] as? String == "invite.export"
            }
        }
        let exportReq = try XCTUnwrap(traces(room).compactMap { ($0["message"] as? [String: Any]) }.last(where: { ($0["action"] as? [String: Any])?["type"] as? String == "invite.export" })?["request"] as? String)
        try observerCommand(room, [
            "message": [
                "t": "native.cluster.result",
                "request": exportReq,
                "serviceInstance": service,
                "ok": true,
                "projection": clusterObj,
                "encodedInvite": "stale-invite-secret",
            ],
        ])
        try await eventually { model.clusterExportedInvite == "stale-invite-secret" }

        model.performClusterAction(.pairingReset)
        try await eventually {
            traces(room).contains {
                let msg = $0["message"] as? [String: Any]
                let action = msg?["action"] as? [String: Any]
                return msg?["t"] as? String == "native.cluster.action" && action?["type"] as? String == "pairing.reset"
            }
        }
        let resetReq = try XCTUnwrap(traces(room).compactMap { ($0["message"] as? [String: Any]) }.last(where: { ($0["action"] as? [String: Any])?["type"] as? String == "pairing.reset" })?["request"] as? String)
        try observerCommand(room, [
            "message": [
                "t": "native.cluster.result",
                "request": resetReq,
                "serviceInstance": service,
                "ok": true,
                "projection": clusterObj,
            ],
        ])
        try await eventually { model.clusterExportedInvite == nil && model.clusterNote == "集群操作已完成" }

        var finished = false
        model.requestQuit { finished = true }
        try await eventually { finished }
    }

    @MainActor func testSlice0ConfigurationAdoptionAndValidationAlignments() throws {
        let adoption = ConfigurationAdoption(stamp: nil, error: nil)
        let encoded = try JSONEncoder().encode(adoption)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        XCTAssertTrue(json.keys.contains("stamp"), "stamp 为 nil 时必须显式编码为 JSON null")
        XCTAssertTrue(json["stamp"] is NSNull)
        XCTAssertFalse(json.keys.contains("preferencesStamp"), "preferencesStamp 已从 NativeProjection 移除")
        XCTAssertEqual(try JSONDecoder().decode(ConfigurationAdoption.self, from: encoded), adoption)

        let badWorkJSON = Data("""
        {"session":"s1","title":"t","workspace":[],"state":"idle","since":1,"gen":null,"affected":false,"archived":false,"canArchive":true,"terminalOpen":false,"queuedInputs":-1}
        """.utf8)
        XCTAssertThrowsError(try JSONDecoder().decode(NativeWork.self, from: badWorkJSON))

        let ghostty = try TerminalLauncher.ghosttyScript(
            workspace: URL(fileURLWithPath: "/tmp/ws"),
            customMagicHome: nil,
            executable: URL(fileURLWithPath: "/opt/magic/bin/magic"),
            session: "sess-1",
            openMode: .newTab
        )
        XCTAssertTrue(ghostty.contains("/opt/magic/bin/magic"))
    }

    @MainActor func testConfigurationStatusChecksOnlyConfigStamp() async throws {
        let (model, room) = try controlledModel(options: ["observerControl": true])
        defer { model.systemQuit {} }
        model.start()
        try await eventually { model.isCurrent }
        model.readSettings()
        try await eventually { !model.settingsBusy }
        let initial = try XCTUnwrap(model.settingsSnapshot)
        let service = try XCTUnwrap(model.identity).serviceInstance
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": [
                    "serviceInstance": service,
                    "revision": 2,
                    "accepting": true,
                    "works": [],
                    "configuration": ["stamp": initial.stamp.map { $0 as Any } ?? NSNull()],
                ],
            ],
        ])
        try await eventually { model.projection?.revision == 2 }
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        let prefsPath = URL(fileURLWithPath: try XCTUnwrap(initial.preferencesPath))
        try Data("{\"motion\":{\"style\":\"dots\"}}".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.settingsSnapshot?.configuration["motion"]["style"], .string("dots"))
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置", "偏好文件归端侧自治，本地修改不应再让状态条卡在等待 Engine 采用")

        // 已有缓存快照后再次读取失败（settingsErrorFromWrite == false）时，不得沿用旧快照误报为已采用
        try Data("{bad".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsSnapshot)
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        try Data("{\"motion\":{\"style\":\"dots\"}}".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        // 先产生写失败（settingsErrorFromWrite == true），再让 refreshSelection() 抛错时必须清除写错误标记并如实报读取失败
        let engineDir = ComponentInstallation.directory(room)
        let engineFile = engineDir.appendingPathComponent("engine.json")
        let priorEngineData = try? Data(contentsOf: engineFile)
        defer {
            if let priorEngineData {
                try? FileManager.default.createDirectory(at: engineDir, withIntermediateDirectories: true)
                try? priorEngineData.write(to: engineFile)
            } else {
                try? FileManager.default.removeItem(at: engineFile)
            }
        }
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("bogus")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "prefs")
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        try FileManager.default.createDirectory(at: engineDir, withIntermediateDirectories: true)
        try Data("{bad".utf8).write(to: engineFile)
        model.readSettings()
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")

        if let priorEngineData {
            try priorEngineData.write(to: engineFile)
        } else {
            try? FileManager.default.removeItem(at: engineFile)
        }
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("bogus")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "prefs")
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        try FileManager.default.createDirectory(at: engineDir, withIntermediateDirectories: true)
        try Data("{bad".utf8).write(to: engineFile)
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("queue")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "prefs")
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")

        // 先产生写失败（settingsErrorFromWrite == true），再经 SettingsCall 读失败（偏好损坏）时不得吞掉读错误并沿用旧快照误报已采用
        if let priorEngineData {
            try priorEngineData.write(to: engineFile)
        } else {
            try? FileManager.default.removeItem(at: engineFile)
        }
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("bogus")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "prefs")
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        try Data("{bad".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        try Data("{\"motion\":{\"style\":\"dots\"}}".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        // 已处于读取失败态时，在损坏文件上触发保存不得在途中或失败后退回「Engine 已采用当前配置」
        try Data("{bad".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("insert")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "save-on-corrupt")
        XCTAssertEqual(model.configurationStatus, "正在读取本机配置状态")
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        try Data("{\"motion\":{\"style\":\"dots\"}}".utf8).write(to: prefsPath)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        // 外部切换实例目录时 refreshSelection() 必须清除旧实例的写错误标记，避免吞掉新实例读失败
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("bogus")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "prefs")
        try await eventually { !model.settingsBusy }
        let altRoot = try temp()
        let altMagic = altRoot.appendingPathComponent(".magic")
        try FileManager.default.createDirectory(at: altMagic, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: altMagic.appendingPathComponent("config.json"))
        try Data("{bad".utf8).write(to: altMagic.appendingPathComponent("preferences.json"))
        try FileManager.default.createDirectory(at: engineDir, withIntermediateDirectories: true)
        let altSelection = try JSONSerialization.data(withJSONObject: ["parent": altRoot.path])
        try altSelection.write(to: engineFile)
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsSnapshot)
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")

        // 在途写失败与并发刷新选择失败不得串扰新实例或被旧读覆盖
        if let priorEngineData {
            try priorEngineData.write(to: engineFile)
        } else {
            try? FileManager.default.removeItem(at: engineFile)
        }
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        XCTAssertNotNil(model.settingsSnapshot)

        let altValidRoot = try temp()
        let altValidMagic = altValidRoot.appendingPathComponent(".magic")
        try FileManager.default.createDirectory(at: altValidMagic, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: altValidMagic.appendingPathComponent("config.json"))
        try Data("{}".utf8).write(to: altValidMagic.appendingPathComponent("preferences.json"))
        model.applySettings(.object(["type": .string("prefs.set"), "inputMode": .string("bogus")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "stale-base-write")
        XCTAssertTrue(model.settingsBusy)
        let altValidSelection = try JSONSerialization.data(withJSONObject: ["parent": altValidRoot.path])
        try altValidSelection.write(to: engineFile)
        model.readSettings()
        try await eventually { !model.settingsBusy && model.settingsSnapshot != nil }
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(
            URL(fileURLWithPath: try XCTUnwrap(model.settingsSnapshot).base).resolvingSymlinksInPath().path,
            altValidMagic.resolvingSymlinksInPath().path
        )

        model.readSettings()
        XCTAssertTrue(model.settingsBusy)
        try Data("{bad".utf8).write(to: engineFile)
        model.readSettings()
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        try await eventually { !model.settingsBusy }
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")

        // model.refresh 动作本身成功（note != nil, saved == false）但随后的重读失败时，不得伪报已采用或锁死写错误
        if let priorEngineData {
            try priorEngineData.write(to: engineFile)
        } else {
            try? FileManager.default.removeItem(at: engineFile)
        }
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")
        model.settingsRunnerForTesting = { _, req, _ in
            SettingsCallResult(
                request: req["request"].text,
                base: req["base"].text,
                configPath: req["configPath"].text,
                saved: false,
                note: "模型列表与 Models.dev 资料已刷新；未发起模型调用",
                snapshot: nil,
                error: "文件须是合法 JSON 对象，请先修复再修改"
            )
        }
        defer { model.settingsRunnerForTesting = nil }
        model.applySettings(.object(["type": .string("model.refresh"), "provider": .string("p1")]), stamp: model.settingsSnapshot?.stamp, key: "refresh-p1")
        try await eventually { !model.settingsBusy }
        XCTAssertTrue(model.settingsReadFailed)
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        model.settingsRunnerForTesting = nil
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertFalse(model.settingsReadFailed)
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        // 尚未重读就直接在损坏的 config.json 上触发保存时，必须置位 settingsReadFailed 而不得误报已采用
        let configURL = URL(fileURLWithPath: try XCTUnwrap(model.settingsSnapshot).configPath)
        let priorConfigData = try? Data(contentsOf: configURL)
        try FileManager.default.createDirectory(at: configURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{bad".utf8).write(to: configURL)
        model.applySettings(.object(["type": .string("diagnostics.set"), "debugMode": .bool(true)]), stamp: model.settingsSnapshot?.stamp, key: "save-on-unseen-corrupt")
        try await eventually { !model.settingsBusy }
        XCTAssertTrue(model.settingsReadFailed)
        XCTAssertNotNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        if let priorConfigData {
            try priorConfigData.write(to: configURL)
        } else {
            try? FileManager.default.removeItem(at: configURL)
        }
        model.readSettings()
        try await eventually { !model.settingsBusy }
        XCTAssertFalse(model.settingsReadFailed)
        XCTAssertNil(model.settingsError)
        XCTAssertEqual(model.configurationStatus, "Engine 已采用当前配置")

        // 外部切换数据实例时必须清除旧实例残留的 settingsNote 与 settingsSavedKey
        model.applySettings(.object(["type": .string("prefs.set"), "motionStyle": .string("dots")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "before-base-switch")
        try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.settingsSavedKey, "before-base-switch")
        XCTAssertNotNil(model.settingsNote)
        try altValidSelection.write(to: engineFile)
        model.readSettings()
        try await eventually { !model.settingsBusy && model.settingsSnapshot != nil }
        XCTAssertNil(model.settingsNote)
        XCTAssertNil(model.settingsSavedKey)

        // refreshSelection() 抛错时必须清除旧实例残留的 settingsNote 与 settingsSavedKey
        model.applySettings(.object(["type": .string("prefs.set"), "motionStyle": .string("breathe")]), stamp: model.settingsSnapshot?.preferencesStamp, key: "before-selection-error")
        try await eventually { !model.settingsBusy }
        XCTAssertEqual(model.settingsSavedKey, "before-selection-error")
        XCTAssertNotNil(model.settingsNote)
        try Data("{bad".utf8).write(to: engineFile)
        model.readSettings()
        XCTAssertNil(model.settingsNote)
        XCTAssertNil(model.settingsSavedKey)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")

        // 排队读取遇到 refreshSelection() 失败时必须清空 queuedSettingsRead 与 queuedSettingsPreview
        try altValidSelection.write(to: engineFile)
        model.readSettings()
        XCTAssertTrue(model.settingsBusy)
        model.readSettings(preview: .object([
            "columns": .number(80),
            "reducedMotion": .bool(false),
            "statusLine": .object(["cells": .strings(["session"])]),
        ]))
        try Data("{bad".utf8).write(to: engineFile)
        model.readSettings()
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        try await eventually { !model.settingsBusy }
        XCTAssertTrue(model.settingsReadFailed)
        XCTAssertNil(model.settingsNote)
        XCTAssertNil(model.settingsSavedKey)
        XCTAssertEqual(model.configurationStatus, "本机配置读取失败，无法确认采用状态")
        try altValidSelection.write(to: engineFile)
        model.readSettings()
        try await eventually { !model.settingsBusy && model.settingsSnapshot != nil }
        XCTAssertFalse(model.settingsReadFailed)
        XCTAssertEqual(
            URL(fileURLWithPath: try XCTUnwrap(model.settingsSnapshot).base).resolvingSymlinksInPath().path,
            altValidMagic.resolvingSymlinksInPath().path
        )

        // 本地快照尚未读出（读失败 leaving settingsSnapshot == nil）时，stamp 均为 nil 不得误报为已采用
        let (unreadModel, unreadRoom) = try controlledModel(options: ["observerControl": true])
        defer { unreadModel.systemQuit {} }
        let unreadMagic = unreadRoom.appendingPathComponent(".magic")
        try FileManager.default.createDirectory(at: unreadMagic, withIntermediateDirectories: true)
        try Data("{bad".utf8).write(to: unreadMagic.appendingPathComponent("preferences.json"))
        unreadModel.start()
        try await eventually { unreadModel.isCurrent && !unreadModel.settingsBusy }
        let unreadService = try XCTUnwrap(unreadModel.identity).serviceInstance
        try observerCommand(unreadRoom, [
            "message": [
                "t": "native.projection",
                "projection": [
                    "serviceInstance": unreadService,
                    "revision": 99,
                    "accepting": true,
                    "works": [],
                    "configuration": ["stamp": NSNull()],
                ],
            ],
        ])
        try await eventually { unreadModel.projection?.revision == 99 && !unreadModel.settingsBusy }
        XCTAssertNil(unreadModel.settingsSnapshot)
        XCTAssertNotNil(unreadModel.settingsError)
        XCTAssertEqual(unreadModel.configurationStatus, "本机配置读取失败，无法确认采用状态", "本地快照读取失败时不得误报为正在读取或已采用")
    }

    func testVoicePreferencesKeepSecretsOutOfDraftsAndSnapshots() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("magic-asr-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let settings = try NativeSettings(request: .object([
            "request": .string("voice"), "home": .string(base.path), "base": .string(base.path),
            "configPath": .string(base.appendingPathComponent("config.json").path)
        ]), metadata: .object([:]), environment: ["MAGIC_VOICE_API_KEY": "env-sentinel"])
        func save(_ form: SettingsValue) async throws -> String {
            try await settings.apply(voiceFormAction(form), stamp: settings.read().preferencesStamp)
        }
        var form = voiceFormValue(.null)
        form.put("backend", .string("openai"))
        form.put("baseURL", .string(" HTTPS://ASR.EXAMPLE:443/api/ "))
        form.put("model", .string(" multilingual "))
        form.put("timeoutMs", .string("1000"))
        form.put("apiKey", .string("file-sentinel"))
        _ = try await save(form)
        form.put("model", .string(" "))
        do {
            _ = try await save(form)
            XCTFail("无效模型不应覆盖已保存的配置")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("voice.openai.model"))
        }
        let snapshot = try settings.read()
        let json = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)
        XCTAssertFalse(json.contains("sentinel"))
        form = voiceFormValue(snapshot.configuration["voice"])
        XCTAssertEqual(form["keySource"].text, "config")
        XCTAssertEqual(form["baseURL"].text, "https://asr.example/api")
        XCTAssertEqual(form["model"].text, "multilingual")
        XCTAssertEqual(form["timeoutMs"].text, "1000")
        XCTAssertNil(voiceFormAction(form)["voiceConfig"]["openai"].object["apiKey"])
        form.put("backend", .string("system"))
        _ = try await save(form)
        XCTAssertEqual(try settings.read().configuration["voice"]["openai"]["keySource"].text, "config")
        form.put("backend", .string("openai"))
        form.put("timeoutMs", .string(""))
        form.put("baseURL", .string("http://localhost:5000/v1"))
        let note = try await save(form)
        XCTAssertTrue(note.contains("已清除旧 API Key"))
        let updated = try settings.read().configuration["voice"]["openai"]
        XCTAssertEqual(updated["keySource"].text, "env")
        XCTAssertNil(updated.object["timeoutMs"])
        XCTAssertNil(try SettingsFile.read(settings.preferencesPath)["voice"]["openai"].object["apiKey"])
        form.put("apiKey", .string("replacement"))
        _ = try await save(form)
        form.put("clearKey", .bool(true))
        XCTAssertEqual(voiceFormAction(form)["voiceConfig"]["openai"].object["apiKey"], .null)
        _ = try await save(form)
        XCTAssertNil(try SettingsFile.read(settings.preferencesPath)["voice"]["openai"].object["apiKey"])
    }

    func testVoiceValidationRejectsDamagedInactiveServiceWithoutDisclosingCredentials() throws {
        for (key, value) in [
            ("baseURL", SettingsValue.string("https://sentinel@asr.invalid")),
            ("baseURL", .string("https://asr.invalid?sentinel")), ("model", .string(" ")),
            ("apiKey", .string("sentinel\n")), ("apiKey", .string("密钥")), ("language", .bool(true)),
            ("timeoutMs", .number(999)), ("timeoutMs", .number(1000.1)), ("timeoutMs", .number(300001))
        ] {
            let config = SettingsValue.object(["backend": .string("system"), "openai": .object([key: value])])
            XCTAssertThrowsError(try SettingsValidation.preferences(.object(["voice": config]))) {
                XCTAssertFalse($0.localizedDescription.contains("sentinel"))
            }
        }
        XCTAssertThrowsError(try SettingsValidation.preferences(.object(["voice": .object(["backend": .string("openai")])])))
    }

    func testPreferencesValidationProjectionAndSymlinkPreservation() async throws {
        // 1) statusLine.cells 去重校验
        XCTAssertThrowsError(try SettingsValidation.preferences(.object([
            "statusLine": .object(["cells": .strings(["session", "session"])]),
        ])))

        let root = FileManager.default.temporaryDirectory.appendingPathComponent("magic-prefs-swift-\(UUID().uuidString)")
        let base = root.appendingPathComponent(".magic")
        let external = root.appendingPathComponent("dotfiles")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: external, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let configPath = base.appendingPathComponent("config.json")
        try Data("{}".utf8).write(to: configPath)
        let realPrefs = external.appendingPathComponent("preferences.json")
        let linkPrefs = base.appendingPathComponent("preferences.json")
        try Data("""
        {"statusLine":{"cells":["session"],"extraSL":1},"motion":{"style":"dots","extraMotion":true},"theme":{"preset":"warm-carbon","extraTheme":"x"},"experimental":{"voice":true,"extraExp":2},"futureTopLevel":true}
        """.utf8).write(to: realPrefs)
        try FileManager.default.createSymbolicLink(atPath: linkPrefs.path, withDestinationPath: realPrefs.path)

        let req: SettingsValue = .object([
            "request": .string("r1"),
            "home": .string(root.path),
            "base": .string(base.path),
            "configPath": .string(configPath.path),
        ])
        let meta: SettingsValue = .object([
            "vendors": .array([]),
            "preview": .object(["separator": .string(" · "), "cells": .array([]), "segments": .array([]), "colors": .array([]), "reducedColors": .array([])]),
        ])
        let settings = try NativeSettings(request: req, metadata: meta, environment: [:])

        // 2) read() 仅投影已知子字段，不泄露未知同级键
        let snap1 = try settings.read()
        XCTAssertNil(snap1.configuration["statusLine"].object["extraSL"])
        XCTAssertNil(snap1.configuration["motion"].object["extraMotion"])
        XCTAssertNil(snap1.configuration["theme"].object["extraTheme"])
        XCTAssertNil(snap1.configuration["experimental"].object["extraExp"])

        // 3) 设置与重置 motionStyle 均保留 motion 下未知同级键，且保留符号链接
        _ = try await settings.apply(.object(["type": .string("prefs.set"), "motionStyle": .string("off")]), stamp: snap1.preferencesStamp)
        let attrs1 = try FileManager.default.attributesOfItem(atPath: linkPrefs.path)
        XCTAssertEqual(attrs1[.type] as? FileAttributeType, .typeSymbolicLink)
        let rawAfterOff = try SettingsFile.read(realPrefs.path)
        XCTAssertEqual(rawAfterOff["motion"]["style"], .string("off"))
        XCTAssertEqual(rawAfterOff["motion"]["extraMotion"], .bool(true))

        let snap2 = try settings.read()
        _ = try await settings.apply(.object(["type": .string("prefs.set"), "motionStyle": .string("starburst")]), stamp: snap2.preferencesStamp)
        let rawAfterReset = try SettingsFile.read(realPrefs.path)
        XCTAssertNil(rawAfterReset["motion"].object["style"])
        XCTAssertEqual(rawAfterReset["motion"]["extraMotion"], .bool(true))
        XCTAssertEqual(rawAfterReset["futureTopLevel"], .bool(true))

        // 4) 经符号链接父目录的悬空相对符号链接按 POSIX 逐段解析，且根目录不产生双斜杠
        let realParent = root.appendingPathComponent("real/a/b")
        let linkBase = root.appendingPathComponent("link-base")
        try FileManager.default.createDirectory(at: realParent, withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(atPath: linkBase.path, withDestinationPath: realParent.path)
        try FileManager.default.createSymbolicLink(atPath: linkBase.appendingPathComponent("preferences.json").path, withDestinationPath: "../other/missing.json")
        let canonicalRoot = SettingsFile.canonical(root.path)
        XCTAssertEqual(
            SettingsFile.canonical(linkBase.appendingPathComponent("preferences.json").path),
            canonicalRoot + "/real/a/other/missing.json"
        )
        XCTAssertEqual(SettingsFile.canonical("/preferences.json"), "/preferences.json")

        // 5) NativeSettings.apply 直接调用拒绝非法 turnDuration/inputMode/voice，并剥离 statusLine 补丁中的未知键
        let snap3 = try settings.read()
        for invalid in [
            SettingsValue.object(["type": .string("prefs.set"), "turnDuration": .string("bogus")]),
            SettingsValue.object(["type": .string("prefs.set"), "inputMode": .string("bogus")]),
            SettingsValue.object(["type": .string("prefs.set"), "voice": .string("true")]),
        ] {
            do {
                _ = try await settings.apply(invalid, stamp: snap3.preferencesStamp)
                XCTFail("expected invalid prefs.set to throw")
            } catch {
                // expected
            }
        }
        _ = try await settings.apply(.object([
            "type": .string("prefs.set"),
            "statusLine": .object(["cells": .strings(["session"]), "extraPatchKey": .bool(true)]),
        ]), stamp: snap3.preferencesStamp)
        let rawAfterPatch = try SettingsFile.read(realPrefs.path)
        XCTAssertNil(rawAfterPatch["statusLine"].object["extraPatchKey"])

        // 6) SettingsSnapshot 解码拒绝 preferencesPath: null 以及空/空白 stamp、preferencesStamp
        let nullPrefsPathJSON = Data("""
        {"preview":{},"configPath":"/tmp/config.json","preferencesPath":null,"base":"/tmp","stamp":null,"configuration":{},"catalog":[],"vendors":[],"sources":[]}
        """.utf8)
        XCTAssertThrowsError(try JSONDecoder().decode(SettingsSnapshot.self, from: nullPrefsPathJSON))
        for bad in [
            """
            {"preview":{},"configPath":"/tmp/config.json","base":"/tmp","stamp":"","configuration":{},"catalog":[],"vendors":[],"sources":[]}
            """,
            """
            {"preview":{},"configPath":"/tmp/config.json","base":"/tmp","stamp":"   ","configuration":{},"catalog":[],"vendors":[],"sources":[]}
            """,
            """
            {"preview":{},"configPath":"/tmp/config.json","base":"/tmp","stamp":null,"preferencesStamp":"","configuration":{},"catalog":[],"vendors":[],"sources":[]}
            """,
        ] {
            XCTAssertThrowsError(try JSONDecoder().decode(SettingsSnapshot.self, from: Data(bad.utf8)))
        }

        // 7) ConfigurationAdoption 要求 stamp 键存在且拒绝意外的 preferencesStamp 字段
        XCTAssertThrowsError(try JSONDecoder().decode(ConfigurationAdoption.self, from: Data("{}".utf8)))
        XCTAssertThrowsError(try JSONDecoder().decode(ConfigurationAdoption.self, from: Data("{\"stamp\":null,\"preferencesStamp\":null}".utf8)))

        // 8) 大小写不敏感文件系统上缺失文件经不同大小写父目录仍归一化为真实大小写；符号链接环在 canonicalStrict / edit 中显式拒绝
        let mixedDir = root.appendingPathComponent("MixedCaseDir")
        try FileManager.default.createDirectory(at: mixedDir, withIntermediateDirectories: true)
        let lowerDir = root.appendingPathComponent("mixedcasedir")
        if FileManager.default.fileExists(atPath: lowerDir.path) {
            let realMixed = SettingsFile.canonical(mixedDir.path)
            XCTAssertEqual(
                SettingsFile.canonical(lowerDir.appendingPathComponent("missing.json").path),
                realMixed + "/missing.json"
            )
        }
        let loopA = root.appendingPathComponent("loop-a.json")
        let loopB = root.appendingPathComponent("loop-b.json")
        try FileManager.default.createSymbolicLink(atPath: loopA.path, withDestinationPath: loopB.path)
        try FileManager.default.createSymbolicLink(atPath: loopB.path, withDestinationPath: loopA.path)
        XCTAssertThrowsError(try SettingsFile.canonicalStrict(loopA.path))
        XCTAssertThrowsError(try SettingsFile.edit(loopA.path, expected: nil) { $0 })

        // 9) SettingsFile.edit 在持锁期间符号链接被重定向时拒绝写入新目标
        let targetA = root.appendingPathComponent("retarget-a.json")
        let targetB = root.appendingPathComponent("retarget-b.json")
        try Data("{\"inputMode\":\"queue\"}\n".utf8).write(to: targetA)
        try Data("{\"inputMode\":\"queue\"}\n".utf8).write(to: targetB)
        let retargetLink = root.appendingPathComponent("retarget-link.json")
        try FileManager.default.createSymbolicLink(atPath: retargetLink.path, withDestinationPath: targetA.path)
        let stampA = SettingsFile.stamp(retargetLink.path)
        XCTAssertThrowsError(try SettingsFile.edit(retargetLink.path, expected: stampA) { current in
            let swapped = root.appendingPathComponent("retarget-link-next.json")
            try FileManager.default.createSymbolicLink(atPath: swapped.path, withDestinationPath: targetB.path)
            XCTAssertEqual(rename(swapped.path, retargetLink.path), 0)
            var next = current
            next.put("inputMode", .string("insert"))
            return next
        })
        XCTAssertEqual(try SettingsFile.read(targetB.path)["inputMode"].text, "queue")

        // 10) 缺失目录后接 `..` 的路径：SettingsFile.stamp 返回 nil 且 SettingsFile.edit 拒绝写入目标文件
        let targetC = root.appendingPathComponent("parent-target.json")
        try Data("{\"inputMode\":\"queue\"}\n".utf8).write(to: targetC)
        let missingDotDot = root.path + "/missing-dir/../parent-target.json"
        XCTAssertNil(SettingsFile.stamp(missingDotDot))
        XCTAssertThrowsError(try SettingsFile.edit(missingDotDot, expected: nil) { current in
            var next = current
            next.put("inputMode", .string("insert"))
            return next
        })
        XCTAssertEqual(try SettingsFile.read(targetC.path)["inputMode"].text, "queue")

        // 11) 普通文件带尾斜杠与不可遍历目录下的路径在 canonicalStrict 中显式拒绝
        let plainFile = root.appendingPathComponent("plain-not-dir")
        try Data("plain".utf8).write(to: plainFile)
        XCTAssertThrowsError(try SettingsFile.canonicalStrict(plainFile.path + "/"))
        if getuid() != 0 {
            let noExec = root.appendingPathComponent("no-exec-dir")
            try FileManager.default.createDirectory(at: noExec, withIntermediateDirectories: true)
            try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: noExec.path)
            defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: noExec.path) }
            XCTAssertThrowsError(try SettingsFile.canonicalStrict(noExec.path + "/link"))
            XCTAssertThrowsError(try SettingsFile.canonicalStrict(noExec.path + "/link/../parent-target.json"))
        }
    }

    func testSlice1ProtocolV4WorkOriginWorkKeyAndNodeIdRequests() throws {
        let peerA = String(repeating: "a", count: 64)
        let peerB = String(repeating: "b", count: 64)

        let localKey = WorkKey(nodeId: nil, session: "same-session")
        let keyA = WorkKey(nodeId: peerA, session: "same-session")
        let keyB = WorkKey(nodeId: peerB, session: "same-session")
        let byKey: [WorkKey: String] = [localKey: "local", keyA: "node-a", keyB: "node-b"]
        XCTAssertEqual(byKey[localKey], "local")
        XCTAssertEqual(byKey[keyA], "node-a")
        XCTAssertEqual(byKey[keyB], "node-b")
        XCTAssertEqual(byKey.count, 3)

        let origin = WorkOrigin(nodeId: peerA, nodeName: "Mac mini", dataLocation: "/Users/mini/.magic", serviceInstance: "svc-mini", isRemote: true)
        let originData = try JSONEncoder().encode(origin)
        XCTAssertEqual(try JSONDecoder().decode(WorkOrigin.self, from: originData), origin)
        XCTAssertThrowsError(try JSONDecoder().decode(WorkOrigin.self, from: Data("""
        {"nodeId":"invalid-id","nodeName":"Mac mini","dataLocation":"/Users/mini/.magic","serviceInstance":"svc-mini","isRemote":true}
        """.utf8)))
        XCTAssertThrowsError(try JSONDecoder().decode(WorkOrigin.self, from: Data("""
        {"nodeId":"\(peerA)","nodeName":"   ","dataLocation":"/Users/mini/.magic","serviceInstance":"svc-mini","isRemote":true}
        """.utf8)))

        let remoteStop = NativeRequest.stop(request: "r-stop", serviceInstance: "svc-local", session: "s1", gen: 2, nodeId: peerA)
        let encodedStop = try JSONEncoder().encode(remoteStop)
        XCTAssertEqual(try JSONDecoder().decode(NativeRequest.self, from: encodedStop), remoteStop)

        let remoteDelivered = NativeRequest.delivered(serviceInstance: "svc-local", receiver: "macos:win1", ids: ["n1"], nodeId: peerB)
        let encodedDelivered = try JSONEncoder().encode(remoteDelivered)
        XCTAssertEqual(try JSONDecoder().decode(NativeRequest.self, from: encodedDelivered), remoteDelivered)

        XCTAssertThrowsError(try JSONDecoder().decode(NativeRequest.self, from: Data("""
        {"t":"native.stop","request":"r","serviceInstance":"s","session":"s1","gen":1,"nodeId":"not-hex"}
        """.utf8)))
    }

    func testSlice5RemoteTerminalCommandsAndGhosttyScriptOmitLocalCd() throws {
        let peerA = String(repeating: "a", count: 64)
        let remoteWorkspace = URL(fileURLWithPath: "/Users/mini/remote-only-proj")
        let localCmd = TerminalCommand.shellExecutionCommand(workspace: remoteWorkspace, session: "s-1")
        XCTAssertTrue(localCmd.contains("cd -- "))

        let copyRemote = TerminalCommand.copyCommand(session: "s-1", nodeId: peerA)
        XCTAssertEqual(copyRemote, "magic --node \(peerA) resume s-1")

        let shellRemote = TerminalCommand.shellExecutionCommand(
            workspace: remoteWorkspace,
            customMagicHome: URL(fileURLWithPath: "/Users/mbp/sandbox"),
            executable: URL(fileURLWithPath: "/opt/magic/bin/magic"),
            session: "s-1",
            nodeId: peerA
        )
        XCTAssertFalse(shellRemote.contains("cd -- "))
        XCTAssertTrue(shellRemote.contains("MAGIC_HOME='/Users/mbp/sandbox'"))
        XCTAssertTrue(shellRemote.contains("'/opt/magic/bin/magic' --node \(peerA) resume s-1"))

        let ghosttyRemote = try TerminalLauncher.ghosttyScript(
            workspace: remoteWorkspace,
            customMagicHome: nil,
            executable: URL(fileURLWithPath: "/opt/magic/bin/magic"),
            session: "s-1",
            openMode: .newTab,
            nodeId: peerA
        )
        XCTAssertFalse(ghosttyRemote.contains("initial working directory"))
        XCTAssertTrue(ghosttyRemote.contains("--node \(peerA) resume s-1"))
    }

    @MainActor func testSlice5NotificationWorkKeyIsolationAndDeliveredForKey() async throws {
        let peerA = String(repeating: "a", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let entryIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        let baseWork = try work()
        let sharedNotice = AttentionItem(id: "n-same", session: "shared-s", kind: .done, at: 500, detail: "完成详情", unread: true, deliveredTo: [], fact: "f1")
        let remoteOrigin: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini",
            "isRemote": true,
        ]
        let encodedNotice = try JSONSerialization.jsonObject(with: JSONEncoder().encode(sharedNotice))
        let localWork = try changed(baseWork, [
            "session": "shared-s", "title": "本地任务", "state": "idle", "affected": false, "archived": false, "terminalOpen": false,
            "currentNotice": encodedNotice,
        ])
        let remoteWork = try changed(baseWork, [
            "session": "shared-s", "title": "远端任务", "state": "idle", "affected": false, "archived": false, "terminalOpen": false,
            "origin": remoteOrigin,
            "currentNotice": encodedNotice,
        ])

        var workList = WorkList()
        workList.update([localWork, remoteWork], interacting: true)
        XCTAssertEqual(workList.rows(.results, works: [localWork, remoteWork]).count, 2)

        var sent: [NoticeDelivery] = []
        var inspectedKeys: [WorkKey] = []
        var acked: [(receiver: String, nodeId: String?, ids: [String])] = []
        let coord = NotificationCoordinator(send: { sent.append($0) }, remove: { _ in })
        coord.receiverId = "macos:entry"
        coord.enabled = true
        coord.currentWorksByKey = { keys in
            inspectedKeys.append(contentsOf: keys)
            return [localWork, remoteWork]
        }
        coord.deliveredForKey = { receiver, nodeId, ids in
            acked.append((receiver, nodeId, ids))
        }

        coord.beginConnection(NativeProjection(serviceInstance: entryIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: entryIdentity)
        coord.observe(NativeProjection(serviceInstance: entryIdentity.serviceInstance, revision: 2, accepting: true, works: [localWork, remoteWork]), identity: entryIdentity)
        try await eventually({ sent.count == 2 })

        XCTAssertEqual(Set(inspectedKeys), Set([WorkKey(nodeId: nil, session: "shared-s"), WorkKey(nodeId: peerA, session: "shared-s")]))
        XCTAssertTrue(sent.contains(where: { $0.route.nodeId == peerA && $0.subtitle.hasPrefix("[Mac mini]") }))
        XCTAssertTrue(sent.contains(where: { $0.route.nodeId == entryNodeId && !$0.subtitle.hasPrefix("[Mac mini]") }))
        XCTAssertTrue(acked.contains(where: { $0.nodeId == peerA && $0.ids == ["n-same"] }))
        XCTAssertTrue(acked.contains(where: { $0.nodeId == nil && $0.ids == ["n-same"] }))
    }

    @MainActor func testSlice5SessionBrowserRemoteRoutingAndNodeFilter() throws {
        let peerA = String(repeating: "a", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let identity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        var sentRequests: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sentRequests.append($0) }
        browser.connect(identity: identity, current: true, works: [])

        let remoteOrigin = WorkOrigin(nodeId: peerA, nodeName: "Mac mini", dataLocation: "/Users/mini/.magic", serviceInstance: "svc-mini", isRemote: true)
        let notice = AttentionItem(id: "n-r", session: "s-remote", kind: .needsYou, at: 100, detail: "需要确认", unread: true, deliveredTo: [], fact: "f")
        let route = NoticeRoute(nodeId: peerA, base: identity.base, serviceInstance: identity.serviceInstance, session: "s-remote", notice: notice)
        browser.open(route: route)

        XCTAssertNil(browser.historyError)
        XCTAssertTrue(sentRequests.contains {
            if case let .inspect(_, session, _, nodeId) = $0 { return session == "s-remote" && nodeId == peerA }
            return false
        })

        let localRow = NativeSession(id: "s-local", title: "本地会话", at: 100, workspace: ["/Users/mbp/p"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let remoteRow = NativeSession(id: "s-remote", title: "远端会话", at: 200, workspace: ["/Users/mini/p"], archived: false, canArchive: true, terminalOpen: false, state: .running, reason: nil, recentInput: nil, recentProgress: nil, origin: remoteOrigin)

        browser.open(route: nil)
        guard case let .sessions(catReq, _, _, _, _) = sentRequests.last else {
            return XCTFail("expected .sessions request")
        }
        browser.receive(.sessionsResult(request: catReq, serviceInstance: identity.serviceInstance, sessions: [localRow, remoteRow], total: 2, truncated: nil, error: nil))

        XCTAssertTrue(browser.hasRemoteSessions)
        XCTAssertEqual(browser.availableRemoteNodes.map(\.id), [peerA])
        XCTAssertEqual(browser.displayedRows.count, 2)
        browser.nodeFilter = "local"
        XCTAssertEqual(browser.displayedRows.map(\.id), ["s-local"])
        browser.nodeFilter = peerA
        XCTAssertEqual(browser.displayedRows.map(\.id), ["s-remote"])

        browser.manage([SessionManagement(session: remoteRow.id, action: "archive", nodeId: remoteRow.remoteNodeId)])
        XCTAssertTrue(sentRequests.contains {
            if case let .manage(_, _, items) = $0 {
                return items.first?.session == "s-remote" && items.first?.nodeId == peerA && items.first?.action == "archive"
            }
            return false
        })
    }

    // MARK: - U143 Audit Fixes (P0-M1..M5 & P1)

    @MainActor func testP0M1DuplicateSessionIdAcrossNodesWorkKeySelectionAndNoLocalToRemoteSteal() throws {
        let peerA = String(repeating: "a", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let identity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        let remoteOrigin = WorkOrigin(nodeId: peerA, nodeName: "Mac mini", dataLocation: "/Users/mini/.magic", serviceInstance: "svc-mini", isRemote: true)
        let remoteOriginDict: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini",
            "isRemote": true,
        ]
        let baseWork = try work()
        let remoteWork = try changed(baseWork, [
            "session": "dup-s",
            "title": "远端同名任务",
            "state": "running",
            "affected": true,
            "origin": remoteOriginDict,
            "git": ["branch": "remote-feat", "shortSha": "111aaaa", "repoName": "proj", "isWorktree": false, "path": "/Users/mini/proj"],
        ])
        let localWork = try changed(baseWork, [
            "session": "dup-s",
            "title": "本机同名任务",
            "state": "idle",
            "affected": false,
            "git": ["branch": "main", "shortSha": "222bbbb", "repoName": "proj", "isWorktree": false, "path": "/Users/mbp/proj"],
        ])

        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }

        // 1. Only remote work exists: local lookup MUST NOT steal remote work.
        browser.connect(identity: identity, current: true, works: [remoteWork])
        XCTAssertNil(browser.work(for: "dup-s", nodeId: nil), "nodeId == nil 不得误偷远端 work")
        XCTAssertNil(browser.work(for: "dup-s", nodeId: entryNodeId), "本机 nodeId 也不得误偷远端 work")
        XCTAssertEqual(browser.work(for: "dup-s", nodeId: peerA)?.title, "远端同名任务")

        // 2. Same session ID on local & remote in sessionsResult MUST NOT crash (no uniqueKeysWithValues trap) and keeps both rows.
        let localRow = NativeSession(id: "dup-s", title: "本机同名会话", at: 100, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let remoteRow = NativeSession(id: "dup-s", title: "远端同名会话", at: 200, workspace: ["/Users/mini/proj"], archived: false, canArchive: true, terminalOpen: false, state: .running, reason: nil, recentInput: nil, recentProgress: nil, origin: remoteOrigin)
        browser.open(route: nil)
        guard case let .sessions(catReq, _, _, _, _) = sent.last else { return XCTFail("expected .sessions") }
        browser.receive(.sessionsResult(request: catReq, serviceInstance: identity.serviceInstance, sessions: [localRow, remoteRow], total: 2, truncated: nil, error: nil))
        XCTAssertEqual(browser.rows.count, 2)

        // 3. Composite WorkKey selection isolates local vs remote row and detailWork.
        browser.connect(identity: identity, current: true, works: [localWork, remoteWork])
        XCTAssertEqual(browser.work(for: "dup-s", nodeId: nil)?.git?.branch, "main")
        XCTAssertEqual(browser.work(for: "dup-s", nodeId: peerA)?.git?.branch, "remote-feat")

        browser.selection = [remoteRow.routingKey]
        browser.choose()
        XCTAssertEqual(browser.selected?.remoteNodeId, peerA)
        XCTAssertEqual(browser.detailWork?.remoteNodeId, peerA)
        XCTAssertEqual(browser.activeNodeId, peerA)
        XCTAssertNil(browser.work(for: "dup-s", nodeId: nil).flatMap { $0.isRemote ? $0 : nil })

        // Even if worksByKey drops local work while detailWork holds remote work, work(for: "dup-s", nodeId: nil) MUST still return nil.
        browser.connect(identity: identity, current: true, works: [remoteWork])
        XCTAssertEqual(browser.detailWork?.remoteNodeId, peerA)
        XCTAssertNil(browser.work(for: "dup-s", nodeId: nil), "detailWork 也不得把远端 work 错配给本地查询")

        // 4. Switching selection to local row updates selection, selected, activeNodeId cleanly.
        browser.selection = [localRow.routingKey]
        browser.choose()
        XCTAssertNil(browser.selected?.remoteNodeId)
        XCTAssertNil(browser.activeNodeId)
        XCTAssertNil(browser.detailWork)
    }

    @MainActor func testP0M2RemoteNotificationExemptFromTerminalOpenAndUserLookingByKeyAndDuplicateWorks() async throws {
        let peerA = String(repeating: "a", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let entryIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        let baseWork = try work()
        let notice = AttentionItem(id: "n-term", session: "same-s", kind: .done, at: 500, detail: "任务完成", unread: true, deliveredTo: [], fact: "f-term")
        let encodedNotice = try JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))
        let remoteOrigin: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini",
            "isRemote": true,
        ]

        // Local work has terminalOpen=true (MUST be suppressed); remote work also has terminalOpen=true (MUST NOT be suppressed).
        let localBound = try changed(baseWork, [
            "session": "same-s", "title": "本地终端开着", "state": "idle", "affected": false, "archived": false, "terminalOpen": true,
            "currentNotice": encodedNotice,
        ])
        let remoteBound = try changed(baseWork, [
            "session": "same-s", "title": "远端终端开着", "state": "idle", "affected": false, "archived": false, "terminalOpen": true,
            "origin": remoteOrigin,
            "currentNotice": encodedNotice,
        ])

        var sent: [NoticeDelivery] = []
        let coord = NotificationCoordinator(send: { sent.append($0) }, remove: { _ in })
        coord.receiverId = "macos:entry"
        coord.enabled = true
        // User is looking at local "same-s", NOT remote (peerA, "same-s").
        coord.userLookingByKey = { key, _ in key == WorkKey(nodeId: nil, session: "same-s") }
        coord.currentWorksByKey = { _ in [localBound, remoteBound] }

        // Duplicate entries in projection.works must not crash (uniquingKeysWith).
        coord.beginConnection(NativeProjection(serviceInstance: entryIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: entryIdentity)
        coord.observe(NativeProjection(serviceInstance: entryIdentity.serviceInstance, revision: 2, accepting: true, works: [localBound, remoteBound, remoteBound]), identity: entryIdentity)
        try await eventually({ sent.count == 1 })
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent[0].route.nodeId, peerA, "远端工作即便 terminalOpen=true 且本地同名会话正在查看，仍须在 Entry 弹出通知")
        XCTAssertTrue(sent[0].subtitle.hasPrefix("[Mac mini]"))
        coord.disconnect()

        // Verify userLookingByKey suppresses remote ONLY when looking at remote key, not local key.
        var sent2: [NoticeDelivery] = []
        let localFree = try changed(localBound, ["terminalOpen": false])
        let coord2 = NotificationCoordinator(send: { sent2.append($0) }, remove: { _ in })
        coord2.receiverId = "macos:entry"
        coord2.enabled = true
        coord2.userLookingByKey = { key, _ in key == WorkKey(nodeId: nil, session: "same-s") }
        coord2.currentWorksByKey = { _ in [localFree, remoteBound] }
        coord2.beginConnection(NativeProjection(serviceInstance: entryIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: entryIdentity)
        coord2.observe(NativeProjection(serviceInstance: entryIdentity.serviceInstance, revision: 2, accepting: true, works: [localFree, remoteBound]), identity: entryIdentity)
        try await eventually({ sent2.count == 1 })
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(sent2.count, 1)
        XCTAssertEqual(sent2[0].route.nodeId, peerA, "查看本地同名会话只抑制本地，不误伤远端同名会话")
        coord2.disconnect()
    }

    @MainActor func testP0M3FirstTimePairingUpdatesNodeIdInPlaceAndPreservesDeliveredAckAndBrowserConnection() async throws {
        let localNodeId = String(repeating: "c", count: 64)
        var sentDeliveries: [NoticeDelivery] = []
        let coord = NotificationCoordinator(send: { sentDeliveries.append($0) }, remove: { _ in })
        coord.enabled = true
        let (model, room) = try controlledModel(options: ["observerControl": true], notifications: coord)
        defer { model.systemQuit {} }

        model.start()
        try await eventually { model.isCurrent }
        let service = try XCTUnwrap(model.identity).serviceInstance
        XCTAssertNil(model.identity?.nodeId)
        XCTAssertNil(coord.nodeId)

        // Ensure SessionBrowserModel is online before pairing.
        model.sessions.open()
        XCTAssertTrue(model.sessions.online)

        // First-time cluster pairing upgrades identity.nodeId from nil -> localNodeId on the SAME serviceInstance.
        let clusterObj: [String: Any] = [
            "nodeId": localNodeId,
            "listen": ["enabled": true, "host": "0.0.0.0", "port": 47471],
            "listening": true,
            "peers": [],
        ]
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": [
                    "serviceInstance": service,
                    "revision": 2,
                    "accepting": true,
                    "works": [],
                    "cluster": clusterObj,
                ],
            ],
        ])
        try await eventually { model.identity?.nodeId == localNodeId }
        XCTAssertEqual(coord.nodeId, localNodeId, "NotificationCoordinator.nodeId 必须随首次配对原地更新")
        XCTAssertTrue(model.sessions.online, "同 serviceInstance 补齐 nodeId 不得触发 SessionBrowserModel.disconnect()")

        // Now deliver a new notice after pairing: native.delivered ACK MUST still be sent over the observer connection!
        let notice = AttentionItem(id: "n-after-pair", session: "s-pair", kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: "配对后通知", unread: true, deliveredTo: [], fact: "f-pair")
        let workAfterPair = try changed(try work(), [
            "session": "s-pair", "title": "配对后任务", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice)),
        ])
        let workDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(workAfterPair)) as? [String: Any])
        coord.currentWorksByKey = { _ in [workAfterPair] }

        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": [
                    "serviceInstance": service,
                    "revision": 3,
                    "accepting": true,
                    "works": [workDict],
                    "cluster": clusterObj,
                ],
            ],
        ])
        try await eventually { sentDeliveries.count == 1 }
        XCTAssertEqual(sentDeliveries[0].route.nodeId, localNodeId)
        try await eventually {
            traces(room).contains { trace in
                guard let msg = trace["message"] as? [String: Any],
                      msg["t"] as? String == "native.delivered",
                      let ids = msg["ids"] as? [String] else { return false }
                return ids.contains("n-after-pair")
            }
        }

        // Verify genuinely different serviceInstance DOES trigger SessionBrowserModel.disconnect().
        let otherIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-other", base: "/tmp/base", nodeId: localNodeId)
        model.sessions.connect(identity: otherIdentity, current: false, works: [])
        XCTAssertFalse(model.sessions.online)

        var finished = false
        model.requestQuit { finished = true }
        try await eventually { finished }
    }

    @MainActor func testP0M4StatusPanelUnifiedStorageKeyKeyboardNavigation() throws {
        let peerA = String(repeating: "a", count: 64)
        let baseWork = try work()
        let remoteOrigin: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini",
            "isRemote": true,
        ]
        let localOne = try changed(baseWork, ["session": "s1", "title": "本地一", "state": "waiting", "since": 300])
        let localTwo = try changed(baseWork, ["session": "s2", "title": "本地二", "state": "running", "since": 200])
        let remoteDup = try changed(baseWork, ["session": "s1", "title": "远端同名", "state": "running", "since": 100, "origin": remoteOrigin])

        let keys = [localOne, localTwo, remoteDup].map(StatusPanel.focusKey(for:))
        XCTAssertEqual(keys, ["local::s1", "local::s2", "\(peerA)::s1"])
        XCTAssertEqual(Set(keys).count, 3)

        // Down navigation from nil -> first -> second -> third -> clamps at third
        let step1 = StatusPanel.nextFocus(current: nil, direction: .down, keys: keys)
        XCTAssertEqual(step1, "local::s1")
        let step2 = StatusPanel.nextFocus(current: step1, direction: .down, keys: keys)
        XCTAssertEqual(step2, "local::s2")
        let step3 = StatusPanel.nextFocus(current: step2, direction: .down, keys: keys)
        XCTAssertEqual(step3, "\(peerA)::s1")
        let step4 = StatusPanel.nextFocus(current: step3, direction: .down, keys: keys)
        XCTAssertEqual(step4, "\(peerA)::s1")

        // Up navigation steps back cleanly
        let up1 = StatusPanel.nextFocus(current: step3, direction: .up, keys: keys)
        XCTAssertEqual(up1, "local::s2")
        let up2 = StatusPanel.nextFocus(current: up1, direction: .up, keys: keys)
        XCTAssertEqual(up2, "local::s1")

        // Focus reconciliation when focused item disappears
        let remaining = ["local::s1", "\(peerA)::s1"]
        XCTAssertEqual(StatusPanel.reconciledFocus(current: "local::s2", previousKeys: keys, currentKeys: remaining), "\(peerA)::s1")
        XCTAssertNil(StatusPanel.reconciledFocus(current: "local::s1", previousKeys: keys, currentKeys: []))
    }

    @MainActor func testP0M5AndP1NodeFilterAutoResetColdLoadChooseMemberWorkspacesAndEmptyCopy() throws {
        let peerA = String(repeating: "a", count: 64)
        let peerB = String(repeating: "b", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let identity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        let originA = WorkOrigin(nodeId: peerA, nodeName: "Mac mini", dataLocation: "/Users/mini/.magic", serviceInstance: "svc-mini", isRemote: true)
        let originB = WorkOrigin(nodeId: peerB, nodeName: "Studio", dataLocation: "/Users/studio/.magic", serviceInstance: "svc-studio", isRemote: true)
        let originADict: [String: Any] = ["nodeId": peerA, "nodeName": "Mac mini", "dataLocation": "/Users/mini/.magic", "serviceInstance": "svc-mini", "isRemote": true]

        let baseWork = try work()
        let remoteWorkA = try changed(baseWork, [
            "session": "s-remote", "title": "远端工作", "state": "running", "affected": true, "origin": originADict,
        ])

        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.connect(identity: identity, current: true, works: [remoteWorkA], onlinePeerIds: [peerA, peerB])

        // 1. Cold load open(session:nodeId:) resets search/workspace/nodeFilter AND immediately seeds detailWork from worksByKey.
        browser.search = "旧搜索"
        browser.workspace = ["/Users/mbp/other"]
        browser.nodeFilter = "local"
        browser.open(session: "s-remote", nodeId: peerA)
        XCTAssertEqual(browser.search, "")
        XCTAssertTrue(browser.workspace.isEmpty)
        XCTAssertEqual(browser.nodeFilter, "")
        XCTAssertEqual(browser.detailWork?.routingKey, WorkKey(nodeId: peerA, session: "s-remote"), "冷启动必须立即从 worksByKey 回填 detailWork")
        XCTAssertEqual(browser.selected?.remoteNodeId, peerA)

        // 2. open(route:) also resets nodeFilter + seeds detailWork; chooseMember preserves remote nodeId after clearing route.
        let notice = AttentionItem(id: "n-r", session: "s-remote", kind: .needsYou, at: 100, detail: "需要答复", unread: true, deliveredTo: [], fact: "f")
        let route = NoticeRoute(nodeId: peerA, base: identity.base, serviceInstance: identity.serviceInstance, session: "s-remote", notice: notice)
        browser.nodeFilter = "local"
        browser.open(route: route)
        XCTAssertEqual(browser.nodeFilter, "")
        XCTAssertEqual(browser.detailWork?.remoteNodeId, peerA)
        browser.chooseMember("member-1")
        XCTAssertNil(browser.route)
        XCTAssertEqual(browser.activeNodeId, peerA, "chooseMember 清空 route 后必须保留远端 nodeId")
        XCTAssertTrue(sent.contains {
            if case let .history(_, session, _, source, nodeId) = $0 {
                return session == "s-remote" && source?.session == "member-1" && nodeId == peerA
            }
            return false
        })

        // 3. Same-basename workspace disambiguation across nodes + empty-state copy.
        let localRow = NativeSession(id: "s-local", title: "本机会话", at: 100, workspace: ["/Users/mbp/magic-code"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let remoteRowA = NativeSession(id: "s-remote", title: "远端会话 A", at: 200, workspace: ["/Users/mini/magic-code"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: originA)
        let remoteRowB = NativeSession(id: "s-studio", title: "远端会话 B", at: 300, workspace: ["/Users/studio/other-repo"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: originB)
        browser.open(route: nil)
        guard case let .sessions(catReq, _, _, _, _) = sent.last else { return XCTFail("expected .sessions") }
        browser.receive(.sessionsResult(request: catReq, serviceInstance: identity.serviceInstance, sessions: [localRow, remoteRowA, remoteRowB], total: 3, truncated: nil, error: nil))
        XCTAssertEqual(browser.workspaceLabel(for: ["/Users/mbp/magic-code"]), "magic-code [本机]")
        XCTAssertEqual(browser.workspaceLabel(for: ["/Users/mini/magic-code"]), "magic-code [Mac mini]")
        XCTAssertEqual(browser.workspaceLabel(for: ["/Users/studio/other-repo"]), "other-repo")

        // With remoteWorkA still in worksByKey (affected == true), catalogFilter == .active shows only remoteRowA.
        browser.catalogFilter = .active
        XCTAssertEqual(browser.displayedRows.map(\.id), ["s-remote"])
        // Filter to peerB (whose row is idle) -> displayedRows becomes empty, emptyStateText reflects nodeFilter.
        browser.nodeFilter = peerB
        XCTAssertTrue(browser.displayedRows.isEmpty)
        XCTAssertEqual(browser.emptyStateText, "没有匹配的会话")
        // Clear worksByKey (no active works) and nodeFilter -> emptyStateText reflects catalogFilter == .active.
        browser.nodeFilter = ""
        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [peerA, peerB])
        XCTAssertTrue(browser.displayedRows.isEmpty)
        XCTAssertEqual(browser.emptyStateText, "当前没有进行中的会话")
        // Restore remoteWorkA for the stale detailWork + offline nodeFilter test below.
        browser.connect(identity: identity, current: true, works: [remoteWorkA], onlinePeerIds: [peerA, peerB])
        browser.catalogFilter = .all
        browser.nodeFilter = peerA
        XCTAssertEqual(browser.displayedRows.map(\.id), ["s-remote"])

        // 4. P0-M5 & stale detailWork cleanup: when peerA disconnects, nodeFilter auto-resets to "" AND stale remote detailWork clears!
        browser.selection = [remoteRowA.routingKey]
        browser.choose()
        XCTAssertEqual(browser.detailWork?.remoteNodeId, peerA)

        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [peerB])
        XCTAssertEqual(browser.nodeFilter, "", "筛选的远端节点离线后 nodeFilter 必须自动复位")
        XCTAssertNil(browser.detailWork, "远端节点离线后必须清理过期的 detailWork")

        // When all remote nodes disappear, nodeFilter = "local" also auto-resets.
        browser.nodeFilter = "local"
        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [])
        XCTAssertFalse(browser.hasRemoteSessions)
        XCTAssertEqual(browser.nodeFilter, "")
    }

    @MainActor func testP1WorkOriginValidationLocalAffectedStopDialogAndPartialNoticeBatchResilience() async throws {
        let peerA = String(repeating: "a", count: 64)

        // 1. WorkOrigin decoder rejects isRemote == true && nodeId == nil, accepts local without nodeId.
        XCTAssertThrowsError(try JSONDecoder().decode(WorkOrigin.self, from: Data("""
        {"nodeName":"Mac mini","dataLocation":"/Users/mini/.magic","serviceInstance":"svc-mini","isRemote":true}
        """.utf8)), "isRemote == true 但缺少 nodeId 必须拒绝解码")
        let localOrigin = try JSONDecoder().decode(WorkOrigin.self, from: Data("""
        {"nodeName":"MBP","dataLocation":"/Users/mbp/.magic","serviceInstance":"svc-mbp","isRemote":false}
        """.utf8))
        XCTAssertFalse(localOrigin.isRemote)
        XCTAssertNil(localOrigin.nodeId)

        // 2. AppModel.localAffected, makeEngineStopAlert, remote stop dialog, immediate stop feedback, disconnect clearing stoppingRequests, and currentNoticeWorks partial resilience.
        let baseWork = try work()
        let remoteOriginDict: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini",
            "isRemote": true,
        ]
        let remoteRunning = try changed(baseWork, [
            "session": "r-run", "title": "远端运行中", "state": "running", "affected": true, "gen": 2, "origin": remoteOriginDict,
        ])
        let localRunning = try changed(baseWork, [
            "session": "l-run", "title": "本机运行中", "state": "running", "affected": true, "gen": 1,
        ])

        var sentNotices: [NoticeDelivery] = []
        let coord = NotificationCoordinator(send: { sentNotices.append($0) }, remove: { _ in })
        coord.enabled = true
        let (model, room) = try controlledModel(options: ["observerControl": true], notifications: coord)
        defer { model.systemQuit {} }

        model.start()
        try await eventually { model.isCurrent }
        let service = try XCTUnwrap(model.identity).serviceInstance

        // Push projection with ONLY remote affected work -> localAffected is empty, makeEngineStopAlert has no accessoryView and notes remote keeps running.
        let remoteDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(remoteRunning)) as? [String: Any])
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": ["serviceInstance": service, "revision": 2, "accepting": true, "works": [remoteDict]],
            ],
        ])
        try await eventually { model.works.count == 1 }
        XCTAssertEqual(model.affected.count, 1)
        XCTAssertTrue(model.localAffected.isEmpty)
        let remoteOnlyAlert = model.makeEngineStopAlert()
        XCTAssertNil(remoteOnlyAlert.accessoryView, "仅有远端工作时停止本机 Engine 对话框不列出待停工作")
        XCTAssertTrue(remoteOnlyAlert.informativeText.contains("远端节点工作将继续在各自节点上运行"))

        // Single-work stop confirmation includes [nodeName] for remote work and omits it for local work.
        XCTAssertTrue(model.stopConfirmationTitle(for: remoteRunning).contains("[Mac mini]"))
        XCTAssertTrue(model.stopConfirmationMessage(for: remoteRunning).contains("[Mac mini]"))
        XCTAssertFalse(model.stopConfirmationTitle(for: localRunning).contains("["))

        // Immediate stop feedback + stoppingRequests cleared on disconnect.
        model.stop(remoteRunning)
        XCTAssertEqual(model.actionMessage, "正在停止任务…")
        XCTAssertTrue(model.hasPendingStopRequests)

        // Push both local + remote running works -> localAffected only includes localRunning.
        let localDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(localRunning)) as? [String: Any])
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": ["serviceInstance": service, "revision": 3, "accepting": true, "works": [localDict, remoteDict]],
            ],
        ])
        try await eventually { model.works.count == 2 }
        XCTAssertEqual(model.localAffected.map(\.session), ["l-run"])
        XCTAssertNotNil(model.makeEngineStopAlert().accessoryView)

        // 3. currentNoticeWorks partial failure resilience: one unreachable remote peer fails inspect, healthy local work still delivers!
        let nLocal = AttentionItem(id: "n-batch-local", session: "b-local", kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: "本地完成", unread: true, deliveredTo: [], fact: "fl")
        let nRemote = AttentionItem(id: "n-batch-remote", session: "b-remote", kind: .done, at: Date().timeIntervalSince1970 * 1000, detail: "远端完成", unread: true, deliveredTo: [], fact: "fr")
        let batchLocal = try changed(baseWork, [
            "session": "b-local", "title": "批量本地", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(nLocal)),
        ])
        let batchRemote = try changed(baseWork, [
            "session": "b-remote", "title": "批量远端", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
            "origin": remoteOriginDict,
            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(nRemote)),
        ])
        let batchLocalDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(batchLocal)) as? [String: Any])
        let batchRemoteDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(batchRemote)) as? [String: Any])

        // Register ONLY batchLocal in controlled-helper's inspect table (revision: 1 is ignored by AppModel since current revision is 3),
        // so inspecting b-remote fails with "事项已不可达" while inspecting b-local succeeds.
        try JSONSerialization.data(withJSONObject: [
            "observerControl": true,
            "revision": 1,
            "works": [batchLocalDict],
        ]).write(to: room.appendingPathComponent("control.json"))
        try await Task.sleep(for: .milliseconds(350))

        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": ["serviceInstance": service, "revision": 4, "accepting": true, "works": [batchRemoteDict, batchLocalDict]],
            ],
        ])

        try await eventually({ sentNotices.contains(where: { $0.route.notice.id == "n-batch-local" }) }, seconds: 8)
        XCTAssertTrue(traces(room).contains { ($0["message"] as? [String: Any])?["t"] as? String == "native.inspect" && ($0["message"] as? [String: Any])?["session"] as? String == "b-remote" })
        XCTAssertTrue(traces(room).contains { ($0["message"] as? [String: Any])?["t"] as? String == "native.inspect" && ($0["message"] as? [String: Any])?["session"] as? String == "b-local" })
        XCTAssertEqual(sentNotices.map(\.route.notice.id), ["n-batch-local"], "单个远端对端查询失败不得拖垮整批本地通知")

        var finished = false
        model.requestQuit { finished = true }
        try await eventually { finished }
        XCTAssertFalse(model.hasPendingStopRequests, "disconnectEngine 必须清空 stoppingRequests")
    }

    // MARK: - U143 Round 2 Audit Fixes (M-P1-1..3 & E-P1-8)

    @MainActor func testMP1_1InspectSelectionAndSessionsResultSyncOpenedNodeIdForLocalSession() throws {
        let peerA = String(repeating: "a", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let identity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        let originA = WorkOrigin(nodeId: peerA, nodeName: "Mac mini", dataLocation: "/Users/mini/.magic", serviceInstance: "svc-mini", isRemote: true)
        let localRow = NativeSession(id: "s-local", title: "本机会话", at: 100, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let remoteRow = NativeSession(id: "s-remote", title: "远端会话", at: 200, workspace: ["/Users/mini/proj"], archived: false, canArchive: true, terminalOpen: false, state: .running, reason: nil, recentInput: nil, recentProgress: nil, origin: originA)

        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [peerA], onlinePeerNames: [peerA: "Mac mini"])

        // 1. Seed openedNodeId = peerA via opening a remote session.
        browser.open(session: "s-remote", nodeId: peerA)
        XCTAssertEqual(browser.openedNodeId, peerA)

        // 2. Restore a local session via .managed -> sets selectionAfterRefresh = [local], refreshes catalog while openedNodeId is still peerA.
        browser.manage([SessionManagement(session: "s-local", action: "restore", nodeId: nil)], request: "req-restore")
        sent.removeAll()
        browser.receive(.managed(
            request: "req-restore",
            serviceInstance: identity.serviceInstance,
            results: [SessionManagementResult(session: "s-local", action: "restore", title: nil, ok: true, archived: false, error: nil, nodeId: nil)]
        ))
        XCTAssertEqual(browser.openedNodeId, peerA, "在 .sessionsResult 回来前 openedNodeId 仍持旧远端节点")

        guard case let .sessions(catReq, _, _, _, _) = sent.last else { return XCTFail("expected .sessions request after restore") }
        sent.removeAll()
        browser.receive(.sessionsResult(request: catReq, serviceInstance: identity.serviceInstance, sessions: [localRow, remoteRow], total: 2, truncated: nil, error: nil))

        XCTAssertEqual(browser.selected?.id, "s-local")
        XCTAssertNil(browser.selected?.remoteNodeId)
        XCTAssertNil(browser.openedNodeId, ".sessionsResult 变更 selection 后必须同步清理过期的 openedNodeId")
        XCTAssertNil(browser.activeNodeId)
        let inspectReq = sent.compactMap { req -> (session: String, nodeId: String?)? in
            if case let .inspect(_, session, _, nodeId) = req { return (session, nodeId) }
            return nil
        }.last
        XCTAssertEqual(inspectReq?.session, "s-local")
        XCTAssertNil(inspectReq?.nodeId, "本地会话的 inspectSelection 不得误用过期 openedNodeId 路由到远端节点")

        // 3. When a previously selected remote row disappears from .sessionsResult, openedNodeId also clears cleanly.
        browser.selection = [remoteRow.routingKey]
        browser.choose()
        XCTAssertEqual(browser.openedNodeId, peerA)
        sent.removeAll()
        browser.refresh()
        guard case let .sessions(catReq2, _, _, _, _) = sent.last else { return XCTFail("expected .sessions") }
        browser.receive(.sessionsResult(request: catReq2, serviceInstance: identity.serviceInstance, sessions: [localRow], total: 1, truncated: nil, error: nil))
        XCTAssertTrue(browser.selection.isEmpty)
        XCTAssertNil(browser.openedNodeId)
        XCTAssertNil(browser.activeNodeId)
    }

    @MainActor func testMP1_2ReconcileNodeFilterPreservesOnlinePeerAcrossTabSwitchesAndEmptyArchivedView() throws {
        let peerA = String(repeating: "a", count: 64)
        let peerB = String(repeating: "b", count: 64)
        let entryNodeId = String(repeating: "e", count: 64)
        let identity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: entryNodeId)
        let originA = WorkOrigin(nodeId: peerA, nodeName: "Mac mini", dataLocation: "/Users/mini/.magic", serviceInstance: "svc-mini", isRemote: true)
        let localRow = NativeSession(id: "s-local", title: "本机会话", at: 100, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let localArchived = NativeSession(id: "s-local-arch", title: "本机已归档", at: 150, workspace: ["/Users/mbp/proj"], archived: true, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let remoteRowA = NativeSession(id: "s-remote", title: "远端会话 A", at: 200, workspace: ["/Users/mini/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: originA)

        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [peerA, peerB], onlinePeerNames: [peerA: "Mac mini", peerB: "Studio"])
        browser.open(route: nil)
        guard case let .sessions(initialReq, _, _, _, _) = sent.last else { return XCTFail("expected initial .sessions") }
        browser.receive(.sessionsResult(request: initialReq, serviceInstance: identity.serviceInstance, sessions: [localRow, remoteRowA], total: 2, truncated: nil, error: nil))

        // Select online peerA and switch to "已归档" (which clears rows = [] and sets loading = true).
        browser.nodeFilter = peerA
        browser.setCatalogFilter(.archived)
        XCTAssertTrue(browser.archived)
        XCTAssertTrue(browser.loading)
        XCTAssertTrue(browser.rows.isEmpty)

        // Projection update arriving mid-switch (loading && rows.isEmpty) MUST keep nodeFilter for online peerA.
        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [peerA, peerB], onlinePeerNames: [peerA: "Mac mini", peerB: "Studio"])
        XCTAssertEqual(browser.nodeFilter, peerA, "切标签加载中在线对端的 nodeFilter 不得被清空")
        XCTAssertTrue(browser.showsNodePicker)
        XCTAssertEqual(browser.nodeFilterLabel(for: peerA), "Mac mini")

        // Archived catalog returns 0 archived sessions for peerA (only local archived row).
        guard case let .sessions(archReq, archivedFlag, _, _, _) = sent.last else { return XCTFail("expected archived .sessions") }
        XCTAssertEqual(archivedFlag, true)
        browser.receive(.sessionsResult(request: archReq, serviceInstance: identity.serviceInstance, sessions: [localArchived], total: 1, truncated: nil, error: nil))
        XCTAssertFalse(browser.loading)
        XCTAssertEqual(browser.nodeFilter, peerA, "在线对端在已归档标签下有 0 条记录时不得清空 nodeFilter")
        XCTAssertTrue(browser.availableRemoteNodes.isEmpty)
        XCTAssertTrue(browser.showsNodePicker, "nodeFilter 非空时节点选择器必须保持渲染")
        XCTAssertEqual(browser.nodeFilterLabel(for: peerA), "Mac mini", "rows 为空时节点选择器仍须显示在线对端名称")
        XCTAssertTrue(browser.displayedRows.isEmpty)
        XCTAssertEqual(browser.emptyStateText, "没有匹配的会话")

        // When onlinePeerIds is present and non-empty, "local" filter also survives empty archived view.
        browser.nodeFilter = "local"
        browser.refresh()
        guard case let .sessions(archReq2, _, _, _, _) = sent.last else { return XCTFail("expected refreshed archived .sessions") }
        browser.receive(.sessionsResult(request: archReq2, serviceInstance: identity.serviceInstance, sessions: [], total: 0, truncated: nil, error: nil))
        XCTAssertEqual(browser.nodeFilter, "local")
        browser.connect(identity: identity, current: true, works: [], onlinePeerIds: [peerA, peerB], onlinePeerNames: [peerA: "Mac mini", peerB: "Studio"])
        XCTAssertEqual(browser.nodeFilter, "local")

        // Peer going offline MUST still reset nodeFilter via authoritative onlinePeerIds.
        browser.nodeFilter = peerA
        browser.updateCluster(identity: identity, onlinePeerIds: [peerB], onlinePeerNames: [peerB: "Studio"])
        XCTAssertEqual(browser.nodeFilter, "", "对端离线后 nodeFilter 必须立即复位")

        // Fallback when onlinePeerIds == nil: skip resetting while loading && rows.isEmpty, reset once loaded without peer.
        let noClusterBrowser = SessionBrowserModel()
        var noClusterSent: [NativeRequest] = []
        noClusterBrowser.send = { noClusterSent.append($0) }
        noClusterBrowser.connect(identity: identity, current: true, works: [], onlinePeerIds: nil)
        noClusterBrowser.open(route: nil)
        guard case let .sessions(req1, _, _, _, _) = noClusterSent.last else { return XCTFail("expected .sessions") }
        noClusterBrowser.receive(.sessionsResult(request: req1, serviceInstance: identity.serviceInstance, sessions: [localRow, remoteRowA], total: 2, truncated: nil, error: nil))
        noClusterBrowser.nodeFilter = peerA
        noClusterBrowser.switchView(true)
        XCTAssertTrue(noClusterBrowser.loading && noClusterBrowser.rows.isEmpty)
        noClusterBrowser.connect(identity: identity, current: true, works: [], onlinePeerIds: nil)
        XCTAssertEqual(noClusterBrowser.nodeFilter, peerA, "onlinePeerIds 为 nil 且 loading && rows.isEmpty 时不得提前清空")
        guard case let .sessions(req2, _, _, _, _) = noClusterSent.last else { return XCTFail("expected archived .sessions") }
        noClusterBrowser.receive(.sessionsResult(request: req2, serviceInstance: identity.serviceInstance, sessions: [localArchived], total: 1, truncated: nil, error: nil))
        XCTAssertEqual(noClusterBrowser.nodeFilter, "", "onlinePeerIds 为 nil 且加载完成后无该远端节点时走兜底复位")
    }

    @MainActor func testMP1_3ColdLaunchLocalNotificationReNormalizesSelectionAndOpenedNodeIdOnConnectAndClusterAdopt() throws {
        let localNodeId = String(repeating: "c", count: 64)
        let identity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: localNodeId)
        let baseWork = try work()
        let notice = AttentionItem(id: "n-cold", session: "s-cold", kind: .done, at: 500, detail: "本地完成", unread: true, deliveredTo: [], fact: "f-cold")
        let localWork = try changed(baseWork, [
            "session": "s-cold", "title": "本机冷启任务", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice)),
        ])
        let localRow = NativeSession(id: "s-cold", title: "本机冷启任务", at: 500, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let route = NoticeRoute(nodeId: localNodeId, base: identity.base, serviceInstance: identity.serviceInstance, session: "s-cold", notice: notice)

        // 1. Cold-launch click on local notification BEFORE connect(): identity is nil, so base is unverified (selection stays empty) while openedNodeId holds localNodeId.
        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.open(route: route)
        XCTAssertTrue(browser.selection.isEmpty, "未连接确认数据位置前不得把未校验的 route key 塞入 selection")
        XCTAssertEqual(browser.openedNodeId, localNodeId)
        XCTAssertNotNil(browser.historyError)
        // SwiftUI onChange(of: selection) calling choose() while selection is empty MUST preserve pending cold-launch route.
        browser.choose()
        XCTAssertEqual(browser.route, route)

        // 2. connect(identity:) arrives with identity.nodeId == localNodeId -> MUST re-normalize selection & openedNodeId to nil and resolve detailWork/selected immediately!
        sent.removeAll()
        browser.connect(identity: identity, current: true, works: [localWork], onlinePeerIds: [])
        XCTAssertEqual(browser.selection, [WorkKey(nodeId: nil, session: "s-cold")], "connect 采纳本机 nodeId 后 selection 必须归一化为 local")
        XCTAssertNil(browser.openedNodeId, "connect 采纳本机 nodeId 后 openedNodeId 必须归一化为 nil")
        XCTAssertNil(browser.activeNodeId)
        XCTAssertNil(browser.historyError, "connect 后重新 locate 必须清除离线阶段残留的 historyError")
        XCTAssertEqual(browser.detailWork?.routingKey, WorkKey(nodeId: nil, session: "s-cold"))
        XCTAssertEqual(browser.selected?.id, "s-cold", "冷启本地通知必须立即解析到 selected，不能卡在「正在定位通知来源」")

        // SwiftUI onChange(of: selection) calling choose() MUST recognize routeKey match and preserve route & detailWork.
        browser.choose()
        XCTAssertEqual(browser.route, route)
        XCTAssertEqual(browser.detailWork?.session, "s-cold")

        let locateInspect = sent.compactMap { req -> (request: String, session: String, nodeId: String?)? in
            if case let .inspect(request, session, _, nodeId) = req { return (request, session, nodeId) }
            return nil
        }.last
        XCTAssertEqual(locateInspect?.session, "s-cold")
        XCTAssertNil(locateInspect?.nodeId, "本机冷启通知 locate 必须以 nodeId == nil 发送 native.inspect")

        // .inspected normalizes openedNodeId and triggers local history load; .sessionsResult resolves to localRow.
        sent.removeAll()
        browser.receive(.inspected(request: try XCTUnwrap(locateInspect?.request), work: localWork, error: nil))
        XCTAssertNil(browser.openedNodeId)
        XCTAssertEqual(browser.selection, [WorkKey(nodeId: nil, session: "s-cold")])
        XCTAssertTrue(sent.contains {
            if case let .history(_, session, _, _, nodeId) = $0 { return session == "s-cold" && nodeId == nil }
            return false
        }, ".inspected 后必须以 nodeId == nil 拉取本机历史")

        if case let .sessions(catReq, _, _, _, _) = sent.first(where: { if case .sessions = $0 { return true }; return false }) {
            browser.receive(.sessionsResult(request: catReq, serviceInstance: identity.serviceInstance, sessions: [localRow], total: 1, truncated: nil, error: nil))
            XCTAssertEqual(browser.selected?.id, "s-cold")
            XCTAssertNil(browser.openedNodeId)
        } else {
            XCTFail("expected .sessions request after .inspected")
        }

        // 3. updateCluster adopting identity.nodeId also re-normalizes selectedByView & selectionAfterRefresh.
        let prePairIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: "/Users/mbp/.magic", nodeId: nil)
        let browser2 = SessionBrowserModel()
        browser2.connect(identity: prePairIdentity, current: true, works: [localWork])
        browser2.open(route: route)
        XCTAssertEqual(browser2.selection, [WorkKey(nodeId: localNodeId, session: "s-cold")])
        browser2.switchView(true) // stashes unnormalized selection into selectedByView[false]
        browser2.updateCluster(identity: identity, onlinePeerIds: [])
        browser2.switchView(false) // restores from selectedByView[false]
        XCTAssertEqual(browser2.selection, [WorkKey(nodeId: nil, session: "s-cold")], "updateCluster 采纳本机 nodeId 后 selectedByView 也必须完成归一化")
        XCTAssertNil(browser2.openedNodeId)
    }

    @MainActor func testEP1_8StopWireAndAppModelTargetServiceInstanceForRemoteAndLocalWork() async throws {
        let peerA = String(repeating: "a", count: 64)

        // 1. Wire JSON encoding/decoding: remote .stop includes targetServiceInstance; local .stop omits it.
        let remoteStop = NativeRequest.stop(
            request: "r-remote",
            serviceInstance: "svc-entry",
            session: "s-remote",
            gen: 3,
            nodeId: peerA,
            targetServiceInstance: "svc-mini"
        )
        let remoteData = try JSONEncoder().encode(remoteStop)
        let remoteJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: remoteData) as? [String: Any])
        XCTAssertEqual(remoteJSON["t"] as? String, "native.stop")
        XCTAssertEqual(remoteJSON["serviceInstance"] as? String, "svc-entry")
        XCTAssertEqual(remoteJSON["nodeId"] as? String, peerA)
        XCTAssertEqual(remoteJSON["targetServiceInstance"] as? String, "svc-mini")
        XCTAssertEqual(try JSONDecoder().decode(NativeRequest.self, from: remoteData), remoteStop)

        let localStop = NativeRequest.stop(
            request: "r-local",
            serviceInstance: "svc-entry",
            session: "s-local",
            gen: 1,
            nodeId: nil,
            targetServiceInstance: nil
        )
        let localData = try JSONEncoder().encode(localStop)
        let localJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: localData) as? [String: Any])
        XCTAssertEqual(localJSON["t"] as? String, "native.stop")
        XCTAssertEqual(localJSON["serviceInstance"] as? String, "svc-entry")
        XCTAssertNil(localJSON["nodeId"])
        XCTAssertFalse(localJSON.keys.contains("targetServiceInstance"), "本地 native.stop 不得携带 targetServiceInstance")
        XCTAssertEqual(try JSONDecoder().decode(NativeRequest.self, from: localData), localStop)

        XCTAssertThrowsError(try JSONDecoder().decode(NativeRequest.self, from: Data("""
        {"t":"native.stop","request":"r","serviceInstance":"svc-entry","session":"s1","gen":1,"nodeId":"\(peerA)","targetServiceInstance":"   "}
        """.utf8)))

        // 2. End-to-end AppModel.stop(_:): remote stop sends Entry serviceInstance + Worker targetServiceInstance; local stop omits targetServiceInstance.
        let baseWork = try work()
        let remoteOriginDict: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini",
            "isRemote": true,
        ]
        let remoteRunning = try changed(baseWork, [
            "session": "r-stop-target", "title": "远端运行", "state": "running", "affected": true, "gen": 4, "origin": remoteOriginDict,
        ])
        let localRunning = try changed(baseWork, [
            "session": "l-stop-target", "title": "本机运行", "state": "running", "affected": true, "gen": 2,
        ])
        let staleRemoteOriginDict: [String: Any] = [
            "nodeId": peerA,
            "nodeName": "Mac mini",
            "dataLocation": "/Users/mini/.magic",
            "serviceInstance": "svc-mini-stale",
            "isRemote": true,
        ]
        let staleRemoteRunning = try changed(baseWork, [
            "session": "r-stop-target", "title": "远端旧实例", "state": "running", "affected": true, "gen": 4, "origin": staleRemoteOriginDict,
        ])

        let (model, room) = try controlledModel(options: ["observerControl": true])
        defer { model.systemQuit {} }

        model.start()
        try await eventually { model.isCurrent }
        let entryService = try XCTUnwrap(model.identity).serviceInstance
        let remoteDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(remoteRunning)) as? [String: Any])
        let localDict = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(localRunning)) as? [String: Any])
        try observerCommand(room, [
            "message": [
                "t": "native.projection",
                "projection": ["serviceInstance": entryService, "revision": 2, "accepting": true, "works": [localDict, remoteDict]],
            ],
        ])
        try await eventually { model.works.count == 2 }

        // Stale remote instance must be refused locally before sending.
        model.stop(staleRemoteRunning)
        XCTAssertEqual(model.actionMessage, "工作已结束或状态已改变，请重新核对。")

        model.stop(remoteRunning)
        model.stop(localRunning)
        try await eventually {
            let stopMessages = traces(room).compactMap { $0["message"] as? [String: Any] }.filter { $0["t"] as? String == "native.stop" }
            return stopMessages.count == 2
        }

        let stopMessages = traces(room).compactMap { $0["message"] as? [String: Any] }.filter { $0["t"] as? String == "native.stop" }
        let remoteMsg = try XCTUnwrap(stopMessages.first(where: { $0["session"] as? String == "r-stop-target" }))
        XCTAssertEqual(remoteMsg["serviceInstance"] as? String, entryService)
        XCTAssertEqual(remoteMsg["nodeId"] as? String, peerA)
        XCTAssertEqual(remoteMsg["targetServiceInstance"] as? String, "svc-mini")

        let localMsg = try XCTUnwrap(stopMessages.first(where: { $0["session"] as? String == "l-stop-target" }))
        XCTAssertEqual(localMsg["serviceInstance"] as? String, entryService)
        XCTAssertNil(localMsg["nodeId"])
        XCTAssertFalse(localMsg.keys.contains("targetServiceInstance"))

        var finished = false
        model.requestQuit { finished = true }
        try await eventually { finished }
    }

    // MARK: - U143 Round 3 Audit Fix (R3-M-P1-1)

    @MainActor func testR3MP1_1CrossBaseNotificationIsolationAcrossOpenConnectSessionsAndUpdateCluster() throws {
        let localNodeId = String(repeating: "c", count: 64)
        let currentBase = "/Users/mbp/.magic"
        let otherBase = "/Users/mbp/other-home/.magic"
        let prePairIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: currentBase, nodeId: nil)
        let pairedIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-entry", base: currentBase, nodeId: localNodeId)

        let notice = AttentionItem(id: "n-cross-base", session: "s-shared", kind: .done, at: 500, detail: "另一数据位置的完成通知", unread: true, deliveredTo: [], fact: "f-cross")
        let currentBaseWork = try changed(try work(), [
            "session": "s-shared", "title": "当前数据位置的同名任务", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice)),
        ])
        let currentBaseRow = NativeSession(id: "s-shared", title: "当前数据位置的同名会话", at: 500, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)

        // 1. Cold-launch cross-base notification: open(route:) -> connect() -> .sessionsResult -> updateCluster()
        //    MUST NEVER hydrate detailWork or resolve selected from another base's matching session ID!
        let crossBaseRoute = NoticeRoute(nodeId: localNodeId, base: otherBase, serviceInstance: "svc-other", session: "s-shared", notice: notice)
        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.open(route: crossBaseRoute)
        XCTAssertNil(browser.detailWork)
        XCTAssertNil(browser.selected)

        // Connect with currentBase (different from otherBase) carrying a same-session work.
        sent.removeAll()
        browser.connect(identity: prePairIdentity, current: true, works: [currentBaseWork], onlinePeerIds: [])
        XCTAssertNil(browser.detailWork, "跨数据位置通知在 connect() 后不得水合当前数据位置的同名 work")
        XCTAssertNil(browser.selected, "跨数据位置通知在 connect() 后不得解析到当前数据位置的同名 selected")
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)
        XCTAssertFalse(sent.contains { if case .inspect = $0 { return true }; return false }, "跨数据位置通知不得发送 native.inspect")

        // Even after .sessionsResult populates rows with a same-session row from currentBase, selected MUST remain nil.
        guard case let .sessions(catReq, _, _, _, _) = sent.last else { return XCTFail("expected .sessions request") }
        browser.receive(.sessionsResult(request: catReq, serviceInstance: prePairIdentity.serviceInstance, sessions: [currentBaseRow], total: 1, truncated: nil, error: nil))
        XCTAssertEqual(browser.rows.count, 1)
        XCTAssertNil(browser.detailWork)
        XCTAssertNil(browser.selected, "即使当前数据位置 rows 含同名会话，跨数据位置通知的 selected 也必须保持 nil")
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)

        // updateCluster adopting localNodeId normalizes routing keys, yet MUST still keep selection empty, detailWork == nil, selected == nil, and mismatch historyError intact.
        browser.updateCluster(identity: pairedIdentity, onlinePeerIds: [])
        XCTAssertTrue(browser.selection.isEmpty, "跨数据位置通知不得向侧栏 selection 注入外部 key")
        XCTAssertNil(browser.detailWork, "跨数据位置通知在 updateCluster() 后也不得水合当前数据位置的同名 work")
        XCTAssertNil(browser.selected, "跨数据位置通知在 updateCluster() 后也不得解析到当前数据位置的同名 selected")
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)

        // Re-entering connect() with pairedIdentity also preserves cross-base isolation.
        sent.removeAll()
        browser.connect(identity: pairedIdentity, current: true, works: [currentBaseWork], onlinePeerIds: [])
        XCTAssertNil(browser.detailWork)
        XCTAssertNil(browser.selected)
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)
        XCTAssertFalse(sent.contains { if case .inspect = $0 { return true }; return false })

        // 2. Matching base route STILL hydrates normally through open(route:) -> connect() -> updateCluster().
        let matchingRoute = NoticeRoute(nodeId: localNodeId, base: currentBase, serviceInstance: pairedIdentity.serviceInstance, session: "s-shared", notice: notice)
        var matchingSent: [NativeRequest] = []
        let matchingBrowser = SessionBrowserModel()
        matchingBrowser.send = { matchingSent.append($0) }
        matchingBrowser.open(route: matchingRoute)
        matchingBrowser.connect(identity: prePairIdentity, current: true, works: [currentBaseWork], onlinePeerIds: [])
        // Before localNodeId is adopted, selection still has unnormalized localNodeId -> updateCluster adopts localNodeId and hydrates detailWork immediately!
        matchingBrowser.updateCluster(identity: pairedIdentity, onlinePeerIds: [])
        XCTAssertEqual(matchingBrowser.detailWork?.routingKey, WorkKey(nodeId: nil, session: "s-shared"))
        XCTAssertEqual(matchingBrowser.selected?.id, "s-shared")
        XCTAssertNil(matchingBrowser.historyError)

        // Switching to a different base identity clears stale detailWork and keeps selected == nil.
        let switchedIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-switched", base: otherBase, nodeId: localNodeId)
        matchingBrowser.connect(identity: switchedIdentity, current: true, works: [currentBaseWork], onlinePeerIds: [])
        XCTAssertNil(matchingBrowser.detailWork, "切换到另一数据位置后必须清理旧 detailWork")
        XCTAssertTrue(matchingBrowser.selection.isEmpty, "切换到另一数据位置后必须清理旧 selection")
        XCTAssertNil(matchingBrowser.selected)
        XCTAssertTrue(matchingBrowser.historyError?.contains("另一数据位置") == true)
    }

    // MARK: - U143 Round 4 Audit Fix (R4-M-P1-1)

    @MainActor func testR4MP1_1CrossBaseRouteDoesNotPolluteSelectionBulkArchiveOrSwitchView() throws {
        let localNodeId = String(repeating: "c", count: 64)
        let baseA = "/Users/mbp/.magic"
        let baseB = "/Users/mbp/other-home/.magic"
        let identityA = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-a", base: baseA, nodeId: localNodeId)

        let notice = AttentionItem(id: "n-r4", session: "k-collide", kind: .done, at: 500, detail: "来自 baseB 的通知", unread: true, deliveredTo: [], fact: "f-r4")
        let workK = try changed(try work(), [
            "session": "k-collide", "title": "baseA 同名任务 K", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
        ])
        let rowK = NativeSession(id: "k-collide", title: "baseA 同名会话 K", at: 500, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let rowK2 = NativeSession(id: "k-other", title: "baseA 另一会话 K2", at: 600, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)
        let keyK = rowK.routingKey
        let keyK2 = rowK2.routingKey

        let crossBaseRoute = NoticeRoute(nodeId: localNodeId, base: baseB, serviceInstance: "svc-b", session: "k-collide", notice: notice)

        // 1. Connected to baseA with colliding row K and row K2 in sidebar.
        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.connect(identity: identityA, current: true, works: [workK], onlinePeerIds: [])
        browser.open(route: nil)
        guard case let .sessions(catReq, _, _, _, _) = sent.last else { return XCTFail("expected .sessions") }
        browser.receive(.sessionsResult(request: catReq, serviceInstance: identityA.serviceInstance, sessions: [rowK, rowK2], total: 2, truncated: nil, error: nil))

        // Select rowK2 first, then open cross-base route for colliding key K.
        browser.selection = [keyK2]
        browser.choose()
        sent.removeAll()
        browser.open(route: crossBaseRoute)
        XCTAssertTrue(browser.selection.isEmpty, "跨数据目录通知不得把碰撞的 keyK 写入 selection")
        XCTAssertNil(browser.detailWork)
        XCTAssertNil(browser.selected)
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)
        XCTAssertTrue(browser.eligible.isEmpty)

        // SwiftUI .onChange(of: selection) firing choose() on [keyK2] -> [] transition MUST keep cross-base route & error visible.
        browser.choose()
        XCTAssertEqual(browser.route, crossBaseRoute)
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)

        // 2. Clicking colliding row K on baseA cleanly dismisses cross-base route and selects/inspects baseA's K.
        sent.removeAll()
        browser.selection = [keyK]
        browser.choose()
        XCTAssertNil(browser.route, "点击 baseA 碰撞行 K 后必须退出跨数据目录通知态")
        XCTAssertNil(browser.historyError)
        XCTAssertEqual(browser.selected?.id, "k-collide")
        XCTAssertEqual(browser.detailWork?.session, "k-collide")
        XCTAssertTrue(sent.contains {
            if case let .inspect(_, session, _, nodeId) = $0 { return session == "k-collide" && nodeId == nil }
            return false
        }, "点击 baseA 碰撞行 K 后必须向 baseA 发起 native.inspect")

        // 3. Re-open cross-base route: Cmd-selecting K2 from empty selection MUST NOT include colliding K in selection or eligible!
        browser.open(route: crossBaseRoute)
        XCTAssertTrue(browser.selection.isEmpty)
        var cmdSelection = browser.selection
        cmdSelection.insert(keyK2)
        browser.selection = cmdSelection
        browser.choose()
        XCTAssertNil(browser.route)
        XCTAssertEqual(browser.selection, [keyK2])
        XCTAssertEqual(browser.eligible.map(\.routingKey), [keyK2], "批量归档候选不得混入未选中的碰撞行 K")

        // 4. Re-open cross-base route: switchView round-trip MUST NOT leak colliding K into selection!
        browser.open(route: crossBaseRoute)
        XCTAssertTrue(browser.selection.isEmpty)
        browser.switchView(true)
        XCTAssertTrue(browser.selection.isEmpty)
        browser.switchView(false)
        XCTAssertTrue(browser.selection.isEmpty, "switchView 往返不得把跨数据目录碰撞行 K 泄漏进 selection")
        XCTAssertNil(browser.route)

        // 5. Cold-launch matching-base notification still hydrates selection = [K] and detailWork upon connect().
        let matchingRoute = NoticeRoute(nodeId: localNodeId, base: baseA, serviceInstance: identityA.serviceInstance, session: "k-collide", notice: notice)
        let coldBrowser = SessionBrowserModel()
        coldBrowser.open(route: matchingRoute)
        XCTAssertTrue(coldBrowser.selection.isEmpty)
        coldBrowser.connect(identity: identityA, current: true, works: [workK], onlinePeerIds: [])
        XCTAssertEqual(coldBrowser.selection, [keyK], "匹配数据位置的冷启通知在 connect() 后必须自动恢复 selection = [K]")
        XCTAssertEqual(coldBrowser.detailWork?.routingKey, keyK)
        XCTAssertEqual(coldBrowser.selected?.id, "k-collide")
        XCTAssertNil(coldBrowser.historyError)
    }

    // MARK: - U143 Final Convergence Fixes (P1-1 & P1-2)

    @MainActor func testFinalP1_1PendingSelectionAfterRefreshClearedAcrossBaseSwitchAndMismatchedSessionsResult() throws {
        let localNodeId = String(repeating: "c", count: 64)
        let baseA = "/Users/mbp/.magic"
        let baseB = "/Users/mbp/other-home/.magic"
        let identityA = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-a", base: baseA, nodeId: localNodeId)
        let identityB = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-b", base: baseB, nodeId: localNodeId)

        let notice = AttentionItem(id: "n-sar", session: "s-1", kind: .done, at: 500, detail: "通知", unread: true, deliveredTo: [], fact: "f-sar")
        let workA = try changed(try work(), [
            "session": "s-1", "title": "baseA 任务", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
        ])
        let rowB = NativeSession(id: "s-1", title: "baseB 同名会话", at: 500, workspace: ["/Users/mbp/proj"], archived: false, canArchive: true, terminalOpen: false, state: .idle, reason: nil, recentInput: nil, recentProgress: nil, origin: nil)

        // 1. Pending selectionAfterRefresh from baseA (.inspected) MUST be cleared on base switch (connect(identityB)) so baseB's .sessionsResult never injects selection or wipes cross-base route.
        let routeA = NoticeRoute(nodeId: localNodeId, base: baseA, serviceInstance: identityA.serviceInstance, session: "s-1", notice: notice)
        var sent: [NativeRequest] = []
        let browser = SessionBrowserModel()
        browser.send = { sent.append($0) }
        browser.connect(identity: identityA, current: true, works: [workA], onlinePeerIds: [])
        browser.open(route: routeA)
        let inspectReq = try XCTUnwrap(sent.compactMap { req -> String? in
            if case let .inspect(request, _, _, _) = req { return request }
            return nil
        }.last)
        // .inspected sets selectionAfterRefresh = [workA.routingKey] and triggers refresh() on baseA.
        browser.receive(.inspected(request: inspectReq, work: workA, error: nil))

        // Before baseA's .sessionsResult returns, Engine switches to baseB -> disconnect() + !routeMatchesBase MUST clear selectionAfterRefresh & selection.
        sent.removeAll()
        browser.connect(identity: identityB, current: true, works: [], onlinePeerIds: [])
        XCTAssertTrue(browser.selection.isEmpty)
        XCTAssertNil(browser.detailWork)
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)

        guard case let .sessions(catReqB, _, _, _, _) = sent.last else { return XCTFail("expected .sessions on baseB") }
        browser.receive(.sessionsResult(request: catReqB, serviceInstance: identityB.serviceInstance, sessions: [rowB], total: 1, truncated: nil, error: nil))
        XCTAssertTrue(browser.selection.isEmpty, "切基路径后旧 selectionAfterRefresh 不得在 baseB 的 .sessionsResult 恢复 selection")
        XCTAssertEqual(browser.route, routeA)
        XCTAssertTrue(browser.historyError?.contains("另一数据位置") == true)

        // 2. Even if .managed sets selectionAfterRefresh while route != nil && !routeMatchesBase, .sessionsResult MUST discard it without writing selection or openedNodeId.
        browser.manage([SessionManagement(session: "s-1", action: "restore", nodeId: nil)], request: "req-m")
        sent.removeAll()
        browser.receive(.managed(
            request: "req-m",
            serviceInstance: identityB.serviceInstance,
            results: [SessionManagementResult(session: "s-1", action: "restore", title: nil, ok: true, archived: false, error: nil, nodeId: nil)]
        ))
        guard case let .sessions(catReqB2, _, _, _, _) = sent.last else { return XCTFail("expected .sessions after .managed") }
        browser.receive(.sessionsResult(request: catReqB2, serviceInstance: identityB.serviceInstance, sessions: [rowB], total: 1, truncated: nil, error: nil))
        XCTAssertTrue(browser.selection.isEmpty, "!routeMatchesBase 状态下 .sessionsResult 必须丢弃 selectionAfterRefresh，不得写入 selection")
        XCTAssertEqual(browser.route, routeA)
        browser.choose()
        XCTAssertEqual(browser.route, routeA, "SwiftUI onChange(of: selection) 也不得因 selectionAfterRefresh 擦除跨基路径 route")
    }

    @MainActor func testFinalP1_2LiveProjectionConnectAndUpdateClusterDoNotSwallowUserDeselection() throws {
        let localNodeId = String(repeating: "c", count: 64)
        let baseA = "/Users/mbp/.magic"
        let identityA = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-a", base: baseA, nodeId: localNodeId)
        let notice = AttentionItem(id: "n-desel", session: "s-desel", kind: .done, at: 500, detail: "完成", unread: true, deliveredTo: [], fact: "f-desel")
        let workA = try changed(try work(), [
            "session": "s-desel", "title": "匹配任务", "state": "idle", "affected": false, "gen": NSNull(), "archived": false, "terminalOpen": false,
        ])
        let routeA = NoticeRoute(nodeId: localNodeId, base: baseA, serviceInstance: identityA.serviceInstance, session: "s-desel", notice: notice)

        let browser = SessionBrowserModel()
        browser.connect(identity: identityA, current: true, works: [workA], onlinePeerIds: [])
        browser.open(route: routeA)
        XCTAssertEqual(browser.selection, [workA.routingKey])

        // User deselects (selection = []) while routeMatchesBase was already true -> live native.projection connect() & updateCluster() MUST NOT re-inject selection!
        browser.selection = []
        browser.connect(identity: identityA, current: true, works: [workA], onlinePeerIds: [])
        XCTAssertTrue(browser.selection.isEmpty, "routeMatchesBase 原本即为 true 时，实时 projection 推送不得吞掉用户的取消选择")
        browser.updateCluster(identity: identityA, onlinePeerIds: [])
        XCTAssertTrue(browser.selection.isEmpty, "routeMatchesBase 原本即为 true 时，updateCluster 也不得吞掉用户的取消选择")

        // Contrast: switching away to another base (!routeMatchesBase) and then back to baseA (transition !wasRouteMatchingBase -> routeMatchesBase) DOES hydrate selection.
        let otherIdentity = ServiceIdentity(protocol: 5, version: "0.2.0", source: "/tmp/helper", serviceInstance: "svc-other", base: "/Users/mbp/other/.magic", nodeId: localNodeId)
        browser.connect(identity: otherIdentity, current: true, works: [], onlinePeerIds: [])
        XCTAssertTrue(browser.selection.isEmpty)
        browser.connect(identity: identityA, current: true, works: [workA], onlinePeerIds: [])
        XCTAssertEqual(browser.selection, [workA.routingKey], "从 !routeMatchesBase 切回匹配基路径时应恢复 route 选中态")
    }

    @MainActor func testUpgradeCLIStopsObserverWithoutUnreachableAndRefreshesStatus() async throws {
        let (model, room) = try controlledModel(options: ["observerControl": true])
        addTeardownBlock { await model.teardownForTesting(cancelInstall: true) }
        let payloadDir = model.appURL.appendingPathComponent("Contents/Helpers")
        let payload = payloadDir.appendingPathComponent("magic-engine")
        let installedEngine = try model.engineURL
        let installedCLI = try model.cliURL
        let marker = room.appendingPathComponent("upgrade-args.json")
        let stopFlag = room.appendingPathComponent("stop-request")
        let failFlag = room.appendingPathComponent("fail-upgrade")
        let script = """
        #!/usr/bin/python3
        import json, sys, time
        from pathlib import Path
        args = sys.argv[1:]
        Path(\(String(reflecting: marker.path))).write_text(json.dumps(args))
        if Path(\(String(reflecting: failFlag.path))).exists():
            print(json.dumps({"error": "模拟升级失败"}))
            sys.exit(1)
        time.sleep(0.15)
        Path(\(String(reflecting: stopFlag.path))).write_text("upgrade-stop")
        state_file = Path(\(String(reflecting: room.appendingPathComponent("engine.json").path)))
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if state_file.exists() and json.loads(state_file.read_text()).get("state") == "stopped":
                break
            time.sleep(0.01)
        print(json.dumps({"components": {"engine": \(String(reflecting: installedEngine.path)), "cli": \(String(reflecting: installedCLI.path)), "command": \(String(reflecting: installedCLI.path))}}))
        """
        model.start()
        try await eventually { model.isCurrent }
        try PrivateFiles.write(Data(script.utf8), to: payload, mode: 0o700)
        var phases: [AppModel.Phase] = []
        let cancellable = model.$phase.sink { phases.append($0) }
        defer { cancellable.cancel() }

        let upgradeTask = try XCTUnwrap(model.installCLI(at: room.appendingPathComponent("bin").path, upgrade: true))
        XCTAssertEqual(model.phase, .stopping)
        XCTAssertTrue(model.engineBusy)
        try await awaitTask(upgradeTask, description: "upgrade CLI timeout")
        try await eventually { !model.engineBusy && model.phase == .stopped }
        XCTAssertFalse(phases.contains(.unreachable), "升级过程断开观察连接不得落入 unreachable: \(phases)")
        XCTAssertTrue(model.canChangeData, "升级停止 Engine 后应可切换数据位置并显示启动按钮")
        let passedArgs = try JSONDecoder().decode([String].self, from: Data(contentsOf: marker))
        XCTAssertTrue(passedArgs.contains("--upgrade-engine"))
        XCTAssertTrue(passedArgs.contains("--upgrade-cli"))

        // Failed upgrade while Engine is running must still refresh status cleanly instead of trapping in unreachable.
        try Data().write(to: failFlag)
        model.startEngine()
        try await eventually { model.isCurrent }
        phases.removeAll()
        let failedTask = try XCTUnwrap(model.installCLI(at: room.appendingPathComponent("bin").path, upgrade: true))
        try await awaitTask(failedTask, description: "failed upgrade CLI timeout")
        try await eventually { !model.engineBusy && model.isCurrent }
        XCTAssertFalse(phases.contains(.unreachable), "升级失败刷新状态不得停在 unreachable: \(phases)")
        XCTAssertTrue(model.actionMessage?.contains("模拟升级失败") == true)
    }

    @MainActor private func scriptedEngineModel(script: String) throws -> (AppModel, URL) {
        let room = try temp()
        let app = room.appendingPathComponent("Controlled.app")
        let helper = room.appendingPathComponent("components/magic-engine")
        try PrivateFiles.write(Data(script.utf8), to: helper, mode: 0o700)
        try registerFixtureComponents(helper, home: room)
        try FileManager.default.createDirectory(at: app.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        let plist: [String: Any] = ["CFBundleIdentifier": "com.magiccode.controlled.dev", "CFBundleShortVersionString": "0.0.0", "CFBundleExecutable": "control", "CFBundlePackageType": "APPL", "MagicProtocolVersion": 1]
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
        let model = AppModel(appURL: app, validationRoot: room, notificationPort: NotificationCoordinator(send: { _ in XCTFail("不得发系统通知") }))
        model.copyText = { _ in }
        return (model, room)
    }

    @MainActor func testEngineStatusPollConvergesAndStopsAtLimit() async throws {
        let script = """
        #!/usr/bin/python3
        import json, sys
        from pathlib import Path
        home = Path(sys.argv[sys.argv.index('--home') + 1])
        action = sys.argv[2]
        with (home / 'actions.jsonl').open('a') as log:
            log.write(json.dumps({"action": action}) + '\\n')
        qfile = home / 'responses.json'
        items = json.loads(qfile.read_text()) if qfile.exists() else []
        if items:
            reply = items.pop(0)
            qfile.write_text(json.dumps(items))
        else:
            reply = {"state": "stopped", "base": str(home / '.magic'), "alive": False}
        if reply.get("throw"):
            sys.exit(1)
        print(json.dumps(reply))
        """
        let (model, room) = try scriptedEngineModel(script: script)
        addTeardownBlock { await model.teardownForTesting() }
        model.engineStatusPollInterval = .milliseconds(20)
        model.engineStatusPollLimit = 3
        let base = room.appendingPathComponent(".magic").path
        let queueFile = room.appendingPathComponent("responses.json")
        let actionsFile = room.appendingPathComponent("actions.jsonl")
        func actions() -> [String] {
            guard let text = try? String(contentsOf: actionsFile, encoding: .utf8) else { return [] }
            return text.split(separator: "\n").compactMap {
                (try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])?["action"] as? String
            }
        }

        let startReplies: [[String: Any]] = [
            ["state": "starting", "base": base, "alive": true],
            ["state": "starting", "base": base, "alive": true],
            ["state": "stopped", "base": base, "alive": false],
        ]
        try JSONSerialization.data(withJSONObject: startReplies).write(to: queueFile)
        model.startEngine()
        try await eventually { model.phase == .stopped && !model.engineBusy }
        XCTAssertTrue(model.canChangeData)
        XCTAssertEqual(actions(), ["start", "status", "status"])

        // Bounded poll cap: after initial "stopping" + 3 polls still "stopping", converge to .unreachable and stop polling.
        try? FileManager.default.removeItem(at: actionsFile)
        let stopReplies: [[String: Any]] = Array(repeating: ["state": "stopping", "base": base, "alive": true], count: 6)
        try JSONSerialization.data(withJSONObject: stopReplies).write(to: queueFile)
        model.confirmEngineStop()
        try await eventually { model.phase == .unreachable && !model.engineBusy }
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertEqual(actions(), ["stop", "status", "status", "status"])
    }

    @MainActor func testEngineAutoReconnectRetriesThreeTimesAcrossUnreachableAndErrors() async throws {
        let sockPath = "/tmp/magic-reconn-\(UUID().uuidString.prefix(10)).sock"
        defer { unlink(sockPath) }
        let script = """
        #!/usr/bin/python3
        import json, sys
        from pathlib import Path
        home = Path(sys.argv[sys.argv.index('--home') + 1])
        action = sys.argv[2]
        with (home / 'actions.jsonl').open('a') as log:
            log.write(json.dumps({"action": action}) + '\\n')
        qfile = home / 'responses.json'
        items = json.loads(qfile.read_text()) if qfile.exists() else []
        if items:
            reply = items.pop(0)
            qfile.write_text(json.dumps(items))
        else:
            reply = {"state": "unreachable", "base": str(home / '.magic'), "alive": False}
        if reply.get("throw"):
            sys.stdout.write("not-json")
            sys.exit(1)
        if reply.get("record"):
            reply["record"]["source"] = str(Path(sys.argv[0]).resolve())
        print(json.dumps(reply))
        """
        let (model, room) = try scriptedEngineModel(script: script)
        addTeardownBlock { await model.teardownForTesting() }
        model.engineReconnectDelay = .milliseconds(30)
        let base = room.appendingPathComponent(".magic").path
        let realEnginePath = try XCTUnwrap(realpath(try model.engineURL.path, nil))
        defer { free(realEnginePath) }
        let identity = ServiceIdentity(protocol: 1, version: "0.0.0", source: String(cString: realEnginePath), serviceInstance: "reconn-svc", base: base, nodeId: nil)
        let serverFD = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(serverFD, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let pathBytes = sockPath.utf8CString
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: pathBytes.map { UInt8(bitPattern: $0) }) }
        let bindResult = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(serverFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        XCTAssertEqual(bindResult, 0)
        XCTAssertEqual(listen(serverFD, 4), 0)
        defer { Darwin.close(serverFD) }

        let welcomePayload = try JSONEncoder().encode([
            "t": SettingsValue.string("native.welcome"),
            "identity": try JSONDecoder().decode(SettingsValue.self, from: JSONEncoder().encode(identity)),
            "projection": .object(["serviceInstance": .string(identity.serviceInstance), "revision": .number(1), "accepting": .bool(true), "works": .array([])]),
        ]) + Data([10])
        let drop1 = room.appendingPathComponent("drop-1")
        let drop2 = room.appendingPathComponent("drop-2")
        defer {
            try? Data().write(to: drop1)
            try? Data().write(to: drop2)
        }
        let acceptQueue = DispatchQueue(label: "MagicCode.test.reconnect-server")
        acceptQueue.async {
            for dropURL in [drop1, drop2] {
                let clientFD = accept(serverFD, nil, nil)
                if clientFD < 0 { break }
                var buf = [UInt8](repeating: 0, count: 4096)
                _ = Darwin.read(clientFD, &buf, buf.count)
                _ = welcomePayload.withUnsafeBytes { Darwin.write(clientFD, $0.baseAddress!, $0.count) }
                let deadline = Date().addingTimeInterval(5)
                while !FileManager.default.fileExists(atPath: dropURL.path) && Date() < deadline {
                    usleep(10_000)
                }
                Darwin.close(clientFD)
            }
        }

        let readyReply: [String: Any] = [
            "state": "ready", "base": base, "alive": true,
            "record": [
                "protocol": 1, "version": "0.0.0", "source": "", "serviceInstance": identity.serviceInstance,
                "base": base, "socket": sockPath, "lifecycle": "lc-1", "state": "ready", "pid": ProcessInfo.processInfo.processIdentifier,
            ],
        ]
        let queueFile = room.appendingPathComponent("responses.json")
        let actionsFile = room.appendingPathComponent("actions.jsonl")
        func actions() -> [String] {
            guard let text = try? String(contentsOf: actionsFile, encoding: .utf8) else { return [] }
            return text.split(separator: "\n").compactMap {
                (try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any])?["action"] as? String
            }
        }

        // First disconnect triggers 3 reconnect status attempts: unreachable -> throw -> unreachable (stops at 3).
        try JSONSerialization.data(withJSONObject: [
            readyReply,
            ["state": "unreachable", "base": base, "alive": false],
            ["throw": true],
            ["state": "unreachable", "base": base, "alive": false],
            ["state": "unreachable", "base": base, "alive": false],
        ]).write(to: queueFile)
        model.startEngine()
        try await eventually { model.isCurrent }
        try Data().write(to: drop1)
        try await eventually { actions() == ["start", "status", "status", "status"] && !model.engineBusy }
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(actions(), ["start", "status", "status", "status"], "重连必须重试满 3 次并在第 3 次失败后停止")
        XCTAssertEqual(model.phase, .unreachable)

        // Manual refresh succeeds with welcome -> resets reconnectAttempts so a subsequent drop gets 3 fresh retries.
        try? FileManager.default.removeItem(at: actionsFile)
        try JSONSerialization.data(withJSONObject: [
            readyReply,
            ["state": "unreachable", "base": base, "alive": false],
            ["state": "unreachable", "base": base, "alive": false],
            ["state": "unreachable", "base": base, "alive": false],
            ["state": "unreachable", "base": base, "alive": false],
        ]).write(to: queueFile)
        model.refreshAfterWake()
        try await eventually { model.isCurrent }
        try Data().write(to: drop2)
        try await eventually { actions() == ["status", "status", "status", "status"] && !model.engineBusy }
        try await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(actions(), ["status", "status", "status", "status"], "welcome 成功后应重置 reconnectAttempts")
    }

    @MainActor func testFailedUninstallIntegrationResetsQuittingAndRemovingFlags() async throws {
        let (model, room) = try controlledModel(options: [:])
        let payload = model.appURL.appendingPathComponent("Contents/Helpers/magic-engine")
        let cliPath = try model.cliURL.path
        let enginePath = try model.engineURL.path
        let installerScript = """
        #!/usr/bin/python3
        import json
        print(json.dumps({"components": {"engine": \(String(reflecting: enginePath)), "cli": \(String(reflecting: cliPath)), "command": \(String(reflecting: cliPath))}}))
        """
        try PrivateFiles.write(Data(installerScript.utf8), to: payload, mode: 0o700)

        var unconfirmed = 0
        var cleanFinished = false
        model.onUnconfirmedShutdown = { unconfirmed += 1 }
        model.unregisterLoginItemForTesting = { throw WireError.invalid("模拟注销失败") }

        model.uninstallIntegration(onQuitRequest: { model.requestQuit { cleanFinished = true } })
        XCTAssertEqual(unconfirmed, 1)
        XCTAssertFalse(cleanFinished)
        XCTAssertEqual(model.phase, .fault("App 系统集成移除失败：模拟注销失败"))

        // removingIntegration must be cleared so retry() does not re-run unregister.
        var unregisterCalledAgain = false
        model.unregisterLoginItemForTesting = { unregisterCalledAgain = true }
        model.retry()
        XCTAssertFalse(unregisterCalledAgain)
        try await eventually { !model.engineBusy }

        // isQuitting must be cleared so installCLI (which guards !isQuitting) runs again.
        let installTask = try XCTUnwrap(model.installCLI(at: room.appendingPathComponent("bin").path))
        try await awaitTask(installTask, description: "失败注销后 installCLI 应恢复可用")

        // Subsequent normal quit must succeed cleanly without invoking unregister again.
        model.requestQuit { cleanFinished = true }
        try await eventually { cleanFinished }
        XCTAssertFalse(unregisterCalledAgain)
    }

    func testObserverConnectionHandshakeTimeoutAndRapidCloseCycles() async throws {
        let sockPath = "/tmp/magic-obs-\(UUID().uuidString.prefix(12)).sock"
        defer { unlink(sockPath) }
        let serverFD = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(serverFD, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let pathBytes = sockPath.utf8CString
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: pathBytes.map { UInt8(bitPattern: $0) }) }
        let bindResult = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(serverFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        XCTAssertEqual(bindResult, 0)
        XCTAssertEqual(listen(serverFD, 32), 0)

        let identity = ServiceIdentity(protocol: 1, version: "0.0.0", source: "/tmp/helper", serviceInstance: "obs-svc", base: "/tmp/base", nodeId: nil)
        let welcomeData = try JSONEncoder().encode([
            "t": SettingsValue.string("native.welcome"),
            "identity": try JSONDecoder().decode(SettingsValue.self, from: JSONEncoder().encode(identity)),
            "projection": .object(["serviceInstance": .string(identity.serviceInstance), "revision": .number(1), "accepting": .bool(true), "works": .array([])]),
        ]) + Data([10])

        let lock = NSLock()
        var stopServer = false
        var sendWelcomeNext = false
        var acceptedClients: [Int32] = []
        let serverDone = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            defer { serverDone.signal() }
            while true {
                lock.lock()
                let done = stopServer
                lock.unlock()
                if done { break }
                var pfd = pollfd(fd: serverFD, events: Int16(POLLIN), revents: 0)
                let ready = poll(&pfd, 1, 50)
                if ready <= 0 { continue }
                let clientFD = accept(serverFD, nil, nil)
                if clientFD < 0 { break }
                lock.lock()
                acceptedClients.append(clientFD)
                let shouldWelcome = sendWelcomeNext
                sendWelcomeNext = false
                lock.unlock()
                if shouldWelcome {
                    var buf = [UInt8](repeating: 0, count: 4096)
                    _ = Darwin.read(clientFD, &buf, buf.count)
                    _ = welcomeData.withUnsafeBytes { Darwin.write(clientFD, $0.baseAddress!, $0.count) }
                }
            }
        }
        defer {
            lock.lock()
            stopServer = true
            let clients = acceptedClients
            acceptedClients.removeAll()
            lock.unlock()
            _ = serverDone.wait(timeout: .now() + 2)
            Darwin.close(serverFD)
            for client in clients { Darwin.close(client) }
        }

        // 1. Handshake timeout fires when server accepts socket without sending .welcome.
        let timedOut = expectation(description: "handshake timeout")
        var timeoutReason: String?
        let silent = ObserverConnection()
        silent.welcomeTimeout = 0.2
        silent.disconnected = { reason in
            timeoutReason = reason
            timedOut.fulfill()
        }
        silent.connect(path: sockPath, identity: identity)
        await fulfillment(of: [timedOut], timeout: 2.0)
        XCTAssertEqual(timeoutReason, "核心握手超时")
        silent.close()

        // 2. Receiving .welcome cancels the handshake timeout.
        lock.withLock { sendWelcomeNext = true }
        let gotWelcome = expectation(description: "welcome received")
        let healthy = ObserverConnection()
        defer { healthy.close() }
        var unexpectedDisconnect = false
        healthy.welcomeTimeout = 0.2
        healthy.receive = { response in
            if case .welcome = response { gotWelcome.fulfill() }
        }
        healthy.disconnected = { _ in unexpectedDisconnect = true }
        healthy.connect(path: sockPath, identity: identity)
        await fulfillment(of: [gotWelcome], timeout: 2.0)
        try await Task.sleep(for: .milliseconds(350))
        XCTAssertFalse(unexpectedDisconnect, "收到 welcome 后应取消握手超时")

        // 3. Rapid connect/close cycles do not race or crash on DispatchSource cancellation.
        for index in 0..<40 {
            let connection = ObserverConnection()
            connection.welcomeTimeout = 0.2
            connection.connect(path: sockPath, identity: identity)
            if index % 2 == 0 {
                usleep(1_000)
            }
            connection.close()
        }
        try await Task.sleep(for: .milliseconds(250))
    }
}
