import MagicKit
import XCTest

extension NativeTests {
    @MainActor func testEngineStartIsOfferedOnlyWhenStoppedOrFailed() {
        for phase in [AppModel.Phase.ready, .starting, .stopping, .unreachable] {
            XCTAssertFalse(phase.offersStart)
        }
        XCTAssertTrue(AppModel.Phase.stopped.offersStart)
        XCTAssertTrue(AppModel.Phase.fault("failed").offersStart)
    }

    func testSettingsRefreshKeepsTheActualOutcomeAndAdditionalDetails() {
        let note = "Models.dev 资料已刷新；未发起模型调用；demo"
        XCTAssertEqual(MagicLanguage.zhHans.settingsNote(note), note)
        let english = MagicLanguage.en.settingsNote(note)
        XCTAssertTrue(english.contains("refreshed"))
        XCTAssertFalse(english.contains("Saved"))
        XCTAssertTrue(english.contains("demo"))
    }

    func testSettingsEditorDistinguishesAddFromEdit() {
        let item = JSONValue.object(["demo": .object([:])])
        let config: [String: JSONValue] = ["providers": item, "agentRoles": item, "mcp": .object(["servers": item])]
        let changes: [SettingsAction] = [
            .providerSave(.init(provider: "demo")),
            .roleSave(.init(id: "demo", role: .init(name: "Demo", instructions: "Test"))),
            .mcpSave(.init(name: "demo", server: .mcpStdioConfig(.init(command: "demo")), secrets: [:])),
        ]
        for change in changes {
            XCTAssertNotNil(change.editorIssue(creating: true, configuration: config, lang: .en))
            XCTAssertNil(change.editorIssue(creating: false, configuration: config, lang: .en))
            XCTAssertNil(change.editorIssue(creating: true, configuration: [:], lang: .en))
        }
    }

    func testSettingsEditorRequiresWireFieldsButAllowsUnlistedModelsAndEmptyRootList() {
        let incomplete: [SettingsAction] = [
            .providerSave(.init(provider: "  ")),
            .modelConfigure(.init(choice: .spell, provider: "demo", model: "")),
            .modelOverride(.init(provider: "demo", model: "", override: nil)),
            .roleSave(.init(id: "", role: .init(name: "Demo", instructions: "Test"))),
            .mcpSave(.init(name: "demo", server: .mcpStdioConfig(.init(command: "")), secrets: [:])),
            .mcpSave(.init(name: "demo", server: .mcpHttpConfig(.init(url: "")), secrets: [:])),
            .sourcesSet(.init(source: .rulesSources, paths: [""])),
            .workspaceSet(.init(roots: ["/tmp", " "])),
        ]
        for change in incomplete {
            XCTAssertNotNil(change.editorIssue(creating: true, configuration: [:], lang: .en))
        }
        let allowed: [SettingsAction] = [
            .modelConfigure(.init(choice: .spell, provider: "demo", model: "unlisted")),
            .workspaceSet(.init(roots: [])),
        ]
        for change in allowed {
            XCTAssertNil(change.editorIssue(creating: false, configuration: [:], lang: .en))
        }
    }

    @MainActor func testOfflineSettingsProtectDraftAndKeepPreferencesLocal() async throws {
        let home = try temp()
        let base = home.appendingPathComponent(".magic")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        let store = CompanionStore()
        store.configureLocal(executable: helperApp.appendingPathComponent("Contents/Helpers/magic-engine"), home: home)
        let settings = SettingsForm(store: store, nodeID: nil, localPreferences: false, notice: .init())
        let preferences = SettingsForm(store: store, nodeID: nil, localPreferences: true, notice: .init())
        let remote = SettingsForm(store: store, nodeID: "remote", localPreferences: false, notice: .init())

        await settings.submit()
        await preferences.submit()
        XCTAssertNotNil(settings.result?.snapshot)
        XCTAssertNotNil(preferences.result?.preferences)
        XCTAssertNil(preferences.result?.snapshot)
        await remote.submit()
        XCTAssertNotNil(remote.problem)
        XCTAssertNil(remote.result?.snapshot)

        await preferences.submit(.prefsSet(.init(voiceConfig: .init(openai: .init(model: " ")))))
        XCTAssertTrue(preferences.problem?.contains("voice.openai.model") == true)
        let voice = VoiceConfigPatchOpenai(baseURL: "https://voice.invalid/v1", model: "asr", apiKey: "FAKE_VOICE_KEY")
        await preferences.submit(.prefsSet(.init(voiceConfig: .init(backend: .openai, openai: voice), voice: true)))
        XCTAssertEqual(preferences.result?.preferences?.experimental?.voice, true)
        XCTAssertEqual(preferences.result?.preferences?.voice?.openai.keySource, .config)
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(preferences.result), as: UTF8.self).contains("FAKE_VOICE_KEY"))
        await preferences.submit(.prefsSet(.init(voiceConfig: .init(openai: .init(apiKey: .some(nil))))))
        XCTAssertNotEqual(preferences.result?.preferences?.voice?.openai.keySource, .config)
        XCTAssertFalse(FileManager.default.fileExists(atPath: base.appendingPathComponent("config.json").path))

        settings.selectedTier = .spell
        await settings.submit(.providerSave(.init(protocol: .responses, provider: "demo", baseURL: "https://demo.invalid/v1", apiKey: "FAKE_KEY")))
        XCTAssertEqual(settings.selectedTier, .spell)
        let snapshot = try XCTUnwrap(settings.result?.snapshot)
        XCTAssertEqual(JSONValue.object(snapshot.configuration)["providers"]["demo"]["keyConfigured"], .bool(true))
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self).contains("FAKE_KEY"))
        await settings.submit(.modelConfigure(.init(choice: .spell, provider: "demo", model: "unlisted", initialize: true)))
        XCTAssertNil(settings.problem)
        XCTAssertEqual(settings.selectedTier, .spell)
        await settings.submit(.modelDefaultTier(.init(tier: try XCTUnwrap(settings.selectedTier))))
        XCTAssertNil(settings.selectedTier)
        let config = try XCTUnwrap(settings.result?.snapshot)
        XCTAssertEqual(config.configuration["defaultTier"], .string("spell"))
        let choices = JSONValue.object(config.configuration)["models"]
        for tier in ModelChoice.allCases {
            XCTAssertEqual(choices[tier.rawValue]["model"], .string("unlisted"))
        }
        let concurrent = Data(#"{"defaultTier":"arcane"}"#.utf8)
        try concurrent.write(to: URL(fileURLWithPath: config.configPath))
        await settings.submit(.modelDefaultTier(.init(tier: .cantrip)))
        XCTAssertNotNil(settings.problem)
        XCTAssertEqual(settings.result?.snapshot?.stamp, config.stamp)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: config.configPath)), concurrent)
        settings.selectedTier = .cantrip
        await settings.submit()
        XCTAssertNil(settings.selectedTier)
        XCTAssertNil(settings.problem)
        XCTAssertEqual(settings.result?.snapshot?.configuration["defaultTier"], .string("arcane"))
    }

    @MainActor func testOfflineRepairUsesStampOfInvalidConfiguration() async throws {
        let home = try temp()
        let base = home.appendingPathComponent(".magic")
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        let file = base.appendingPathComponent("config.json")
        try Data(#"{"defaultTier":"invalid","keep":1}"#.utf8).write(to: file)
        let store = CompanionStore()
        store.configureLocal(executable: helperApp.appendingPathComponent("Contents/Helpers/magic-engine"), home: home)
        let form = SettingsForm(store: store, nodeID: nil, localPreferences: false, notice: .init())
        await form.submit()
        XCTAssertNotNil(form.problem)
        XCTAssertNotNil(form.result?.snapshot?.stamp)
        await form.submit(.modelDefaultTier(.init(tier: .spell)))
        XCTAssertNil(form.problem)
        XCTAssertEqual(form.result?.snapshot?.configuration["defaultTier"], .string("spell"))
        let preserved = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: file))
        XCTAssertEqual(preserved["keep"], .number(1))

        try Data(#"{"models":{"spell":{"provider":"missing","model":"m"}},"keep":1}"#.utf8).write(to: file)
        await form.submit()
        XCTAssertNotNil(form.result?.error)
        await form.submit(.modelClear(.init(choice: "spell")))
        XCTAssertNil(form.problem)
        let repaired = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: file))
        XCTAssertEqual(repaired["models"]["spell"], .null)
        XCTAssertEqual(repaired["keep"], .number(1))
    }
}
