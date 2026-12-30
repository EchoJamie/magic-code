import MagicKit
import XCTest
import AppKit
import SwiftUI
import UserNotifications

final class NativeTests: XCTestCase {
    func testTerminalPreviewKeepsCustomOrderWhenDroppingLowerPriorityFields() {
        let fields: [StatusLineCell] = [.workspace, .model, .branch, .session]
        XCTAssertEqual(TerminalStatusSample.visible(fields, width: 80).map(\.kind), fields)
        XCTAssertEqual(TerminalStatusSample.visible(fields, width: 40).map(\.kind), [.model, .branch, .session])
        XCTAssertTrue(TerminalStatusSample.visible([], width: 40).isEmpty)
    }

    func testDiagnosticsArgumentsAndWireAreIndependentOfBuildMode() throws {
        XCTAssertEqual(try Diagnostics.arguments(["--debug", "--log-level", "trace"]), ["--debug", "--log-level", "trace"])
        XCTAssertThrowsError(try Diagnostics.arguments(["--debug", "--no-debug"]))
        XCTAssertThrowsError(try Diagnostics.arguments(["--log-level"]))
        XCTAssertThrowsError(try Diagnostics.arguments(["--log-level", "verbose"]))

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
    var helperApp: URL { ProcessInfo.processInfo.environment["MAGIC_NATIVE_TEST_APP"].map { URL(fileURLWithPath: $0) } ?? root.appendingPathComponent(".artifacts/macos/Magic Code.app") }
    private var root: URL { URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() }
    func temp() throws -> URL {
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
        if case .nativeWelcome(let message) = try JSONDecoder().decode(CompanionResponse.self, from: fixture("welcome")) { return try XCTUnwrap(message.projection.works.first) }
        throw WireError.invalid("fixture 没有工作")
    }
    private func changed(_ work: NativeWork, _ changes: [String: Any]) throws -> NativeWork {
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(work)) as? [String: Any])
        changes.forEach { if $0.key == "currentNotice", $0.value is NSNull { object.removeValue(forKey: $0.key) } else { object[$0.key] = $0.value } }
        return try JSONDecoder().decode(NativeWork.self, from: JSONSerialization.data(withJSONObject: object))
    }
    func testPrivateAtomicFileWrite() throws {
        let file = try temp().appendingPathComponent("runtime/state.json")
        try PrivateFiles.write(Data("one".utf8), to: file)
        try PrivateFiles.write(Data("two".utf8), to: file)
        XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), "two")
        XCTAssertEqual((try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? NSNumber)?.intValue, 0o600)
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
    @MainActor private func controlledModel(options: [String: Any]) throws -> (AppModel, URL) {
        let room = try temp(); let app = room.appendingPathComponent("Controlled.app")
        let helper = room.appendingPathComponent("components/magic-engine")
        try PrivateFiles.write(Data(contentsOf: root.appendingPathComponent("apps/apple/MagicCodeTests/Fixtures/controlled-helper.py")), to: helper, mode: 0o700)
        try registerFixtureComponents(helper, home: room)
        try FileManager.default.createDirectory(at: app.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        addTeardownBlock {
            _ = try? await EngineCommand.run(helper, ["service", "stop", "--home", room.path, "--request", UUID().uuidString])
        }
        let plist: [String: Any] = ["CFBundleIdentifier": "com.magiccode.controlled.dev", "CFBundleShortVersionString": "0.0.0", "CFBundleExecutable": "control", "CFBundlePackageType": "APPL", "MagicProtocolVersion": 1]
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
        try JSONSerialization.data(withJSONObject: options).write(to: room.appendingPathComponent("control.json"))
        let model = AppModel(appURL: app, validationRoot: room)
        return (model, room)
    }
    private func registerFixtureComponents(_ engine: URL, home: URL) throws {
        let cli = home.appendingPathComponent("components/magic-cli")
        try PrivateFiles.write(Data("#!/bin/sh\nexit 0\n".utf8), to: cli, mode: 0o700)
        let components = InstalledComponents(engine: engine.path, cli: cli.path, command: nil)
        try PrivateFiles.write(JSONEncoder().encode(components), to: ComponentInstallation.registry(home))
    }
    @MainActor private func eventually(_ condition: () -> Bool, seconds: Double = 5, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(seconds)
        while !condition() && Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), "没有观察到所需事实", file: file, line: line)
    }
    @MainActor func testAppUpdateConnectsToRegisteredEngineWithoutInstalling() async throws {
        let (model, _) = try controlledModel(options: ["protocol": NATIVE_PROTOCOL, "version": "0.2.0"])
        let installer = model.appURL.appendingPathComponent("Contents/Helpers/magic-engine")
        try PrivateFiles.write(Data("#!/bin/sh\nexit 1\n".utf8), to: installer, mode: 0o700)
        model.start()
        try await eventually { model.phase != .starting }
        XCTAssertEqual(model.phase, .ready)
        XCTAssertTrue(model.store.connected)
        await model.close()
    }
    @MainActor func testEngineOnlyInstallCanConnectEvenWhenCLISetupFails() async throws {
        let (model, home) = try controlledModel(options: ["protocol": NATIVE_PROTOCOL])
        let engineOnly = InstalledComponents(engine: try ComponentInstallation.read(home).engine, cli: nil, command: nil)
        try PrivateFiles.write(JSONEncoder().encode(engineOnly), to: ComponentInstallation.registry(home))
        let installer = model.appURL.appendingPathComponent("Contents/Helpers/magic-engine")
        try PrivateFiles.write(Data("#!/bin/sh\necho '{\"error\":\"CLI unavailable\"}'\nexit 1\n".utf8), to: installer, mode: 0o700)
        model.start()
        try await eventually { model.engineReady && model.integrationNote.text == "CLI unavailable" }
        XCTAssertTrue(model.store.connected)
        await model.close()
    }
    @MainActor func testTerminalTitlesFollowClientLanguage() throws {
        let model = AppModel(validationRoot: try temp())
        model.preferredTerminal = .copyOnly
        model.language = .en
        XCTAssertEqual(PreferredTerminal.auto.title(model.language), "Automatic")
        XCTAssertEqual(model.terminalActionTitle, "Copy Command Only")
        model.language = .zhHans
        XCTAssertEqual(PreferredTerminal.auto.title(model.language), "自动检测")
        XCTAssertEqual(model.terminalActionTitle, "仅复制命令")
    }

    @MainActor func testCopyOnlyKeepsTheCommandOnTheClipboardAndFeedbackBrief() async {
        var clipboard = ""
        let result = await TerminalLauncher.launch(preferred: .copyOnly, target: .copyOnly, openMode: .newTab,
            workspace: URL(fileURLWithPath: "/tmp"), customMagicHome: nil, session: "thread", lang: .zhHans) {
                clipboard = $0
            }
        XCTAssertEqual(clipboard, TerminalCommand.copyCommand(session: "thread", nodeId: nil))
        XCTAssertEqual(result, .copied("已复制接回命令"))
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

    }
    private func json(_ value: some Encodable) throws -> Any {
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(value))
    }

    @MainActor func testChangingLocalBaseKeepsRemoteDrafts() {
        let state = WorkbenchState()
        let local = DesktopTarget("one", nodeId: nil)
        let remote = DesktopTarget("one", nodeId: "peer")
        state.drafts = [local: "本机", remote: "对端"]
        state.createSession()
        state.newSessionText = "新会话"
        XCTAssertTrue(state.hasLocalDrafts)
        state.changeLocalBase()
        XCTAssertEqual(state.drafts, [remote: "对端"])
        XCTAssertFalse(state.hasLocalDrafts)
        XCTAssertTrue(state.hasDrafts)
    }

    @MainActor func testSentinelKeepsUnreadResultsAndIdleTerminalsAccessible() async throws {
        let finished = try reasonWork(reason(session: "finished"))
        var failure = reason(session: "failed")
        failure.kind = .failed
        var terminal = try reasonWork(reason(session: "terminal"), terminalOpen: true)
        terminal.currentNotice = nil
        let (model, _) = try controlledModel(options: [
            "protocol": NATIVE_PROTOCOL, "works": try json([finished, reasonWork(failure, terminalOpen: true), terminal])
        ])
        model.start()
        try await eventually { model.works.count == 3 }
        XCTAssertEqual(model.unreadResults.map(\.session), ["finished", "failed"])
        XCTAssertEqual(model.idleTerminals.map(\.session), ["terminal"])
        await model.close()
    }

    @MainActor private func scrollView(_ view: NSView, matching matches: (NSScrollView) -> Bool = { _ in true }) -> NSScrollView? {
        if let scroll = view as? NSScrollView, matches(scroll) { return scroll }
        for child in view.subviews {
            if let scroll = scrollView(child, matching: matches) { return scroll }
        }
        return nil
    }

    @MainActor func testWorkbenchTitleBarZoom() async throws {
        let (model, _) = try controlledModel(options: ["protocol": NATIVE_PROTOCOL])
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 960, height: 560),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.contentView = NSHostingView(rootView: MacWorkbenchWindow(model: model)
            .magicAppearance(theme: .obsidian, language: .zhHans))
        window.center()
        window.orderBack(nil)
        defer { window.close() }
        window.contentView?.layoutSubtreeIfNeeded()
        let original = window.frame
        let available = try XCTUnwrap(window.screen).visibleFrame
        func doubleClick(x: CGFloat, fromTop: CGFloat) throws {
            let point = NSPoint(x: x, y: window.frame.height - fromTop)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 1, clickCount: 2, pressure: 1))
                window.sendEvent(event)
            }
        }
        try doubleClick(x: 540, fromTop: 20)
        try await eventually { window.frame.size == available.size }
        XCTAssertFalse(window.styleMask.contains(.fullScreen))
        try doubleClick(x: 100, fromTop: 30)
        try await eventually { window.frame == original }
    }

    @MainActor func testWorkbenchKeepsTranscriptPositionAcrossResize() async throws {
        let session = NativeWork(session: "resize", title: "窗口缩放", workspace: ["/tmp/magic-code"],
            state: .idle, since: 0, gen: 1, affected: false, archived: false, canArchive: true, terminalOpen: false)
        let history = (1...32).map { index -> RichEntry in
            let id = Double(index)
            if index.isMultiple(of: 2) {
                let text = String(repeating: "检查工作台窗口大小改变后的会话布局。", count: 5 + index % 9)
                return .init(id: id, kind: .assistant, blocks: [.prose(.init(spans: [.init(text: text)]))])
            }
            let output = (1...(index % 12 + 2)).map { "Test case \($0) passed" }.joined(separator: "\n")
            let step = RichStep(id: id, name: "exec", detail: "bun test", ok: true, output: output)
            return .init(id: id, kind: .activity, blocks: [], activity: .init(steps: [step], inspections: 0, tests: 0, failed: false))
        }
        var other = session
        other.session = "other"
        other.workspace = ["/tmp/other"]
        let (model, _) = try controlledModel(options: [
            "protocol": NATIVE_PROTOCOL, "works": try json([session, other]), "history": [session.session: try json(history)]
        ])
        model.start()
        try await eventually { model.store.connected }
        model.workbench.showSession(DesktopTarget(session.session, nodeId: nil))
        let window = offscreenWindow(titled: "工作台")
        defer { window.close() }
        let initial = NSSize(width: 1120, height: 720)
        window.setContentSize(initial)
        let host = NSHostingView(rootView: MacWorkbenchWindow(model: model).magicAppearance(theme: .obsidian, language: .zhHans))
        window.contentView = host
        window.orderBack(nil)
        let enlarged = NSSize(width: 1680, height: 1020)
        try await eventually { self.scrollView(host) { $0.bounds.width > initial.width / 2 } != nil }
        let scroll = try XCTUnwrap(scrollView(host) { $0.bounds.width > initial.width / 2 })
        let document = try XCTUnwrap(scroll.documentView)
        func atBottom() -> Bool {
            let visible = scroll.documentVisibleRect
            return abs(document.bounds.maxY - visible.maxY) <= 1
        }
        try await eventually { document.bounds.height > 2 * scroll.bounds.height && atBottom() }
        for size in [enlarged, initial] {
            let width = scroll.bounds.width
            window.setContentSize(size)
            try await eventually { scroll.bounds.width != width && atBottom() }
        }

        scroll.contentView.scroll(to: NSPoint(x: 0, y: scroll.documentVisibleRect.minY - 2 * scroll.bounds.height))
        scroll.reflectScrolledClipView(scroll.contentView)
        try await eventually { !atBottom() }
        let width = scroll.bounds.width
        model.workbench.collapsedProjects.insert(DesktopTarget(other.workspace[0], nodeId: nil))
        window.setFrame(NSRect(origin: window.frame.origin, size: enlarged), display: true, animate: true)
        try await eventually { scroll.bounds.width > width }
        XCTAssertFalse(atBottom())
        await model.close()
    }

    @MainActor func testFilePreviewCanScrollToLaterLongLines() async throws {
        let patch = FilePatch(path: "Notes.md", lines: [
            .init(kind: .context, row: 0, newLine: 1, tokens: [.init(text: "# Notes", role: .plain)]),
            .init(kind: .context, row: 1, newLine: 2, tokens: [.init(text: String(repeating: "long ", count: 40), role: .plain)])
        ])
        let window = offscreenWindow(titled: "Notes.md")
        defer { window.close() }
        window.setContentSize(NSSize(width: 480, height: 180))
        let host = NSHostingView(rootView: UnifiedAndSplitDiffView(patch: patch).frame(width: 480, height: 180))
        window.contentView = host
        window.orderBack(nil)
        host.layoutSubtreeIfNeeded()
        let scroll = try XCTUnwrap(scrollView(host))
        let document = try XCTUnwrap(scroll.documentView)
        try await eventually { document.bounds.width > scroll.documentVisibleRect.width }
        document.scrollToVisible(NSRect(x: document.bounds.maxX - 1, y: 0, width: 1, height: 1))
        XCTAssertGreaterThan(scroll.documentVisibleRect.minX, 0)
        XCTAssertEqual(scroll.documentVisibleRect.maxX, document.bounds.maxX, accuracy: 1)
    }

    @MainActor private func hostView<V: View>(_ content: V, size: NSSize, appearance: NSAppearance.Name) async throws -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: appearance); window.isReleasedWhenClosed = false
        let controller = NSHostingController(rootView: content)
        controller.view.frame = NSRect(origin: .zero, size: size); window.contentViewController = controller
        try await Task.sleep(for: .milliseconds(400))
        return window
    }

    @MainActor private func assertFrameRender(_ window: NSWindow, name: String) async throws {
        let view = try XCTUnwrap(window.contentView)
        window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        window.orderBack(nil)
        XCTAssertLessThan(window.frame.maxX, 0, "验收窗口不得移到用户桌面")
        defer { window.orderOut(nil) }
        try await Task.sleep(for: .milliseconds(350))
        view.layoutSubtreeIfNeeded(); view.displayIfNeeded()
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
        XCTAssertGreaterThan(png.count, 2000, name)
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = name
        add(attachment)
    }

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

    @MainActor func testLongLivedWindowsKeepDockAccessUntilTheLastClose() {
        _ = NSApplication.shared
        let policy = LongLivedWindows(), spy = PolicySpy(); spy.install(policy)
        let settings = offscreenWindow(titled: "设置"), workbench = offscreenWindow(titled: "工作台")
        policy.show(settings)
        XCTAssertEqual(spy.log, [.regular])
        settings.orderOut(nil)
        XCTAssertTrue(policy.hasUnminimizedWindow, "暂时不可见时仍可通过 Dock 返回")
        policy.show(settings)
        policy.show(workbench)
        policy.show(settings)
        XCTAssertEqual(policy.presentCount, 2)
        workbench.performClose(nil)
        XCTAssertEqual(policy.presentCount, 1)
        XCTAssertEqual(spy.log, [.regular])
        settings.performClose(nil)
        XCTAssertFalse(policy.hasUnminimizedWindow)
        XCTAssertEqual(policy.presentCount, 0)
        XCTAssertEqual(spy.log, [.regular, .accessory])
        policy.show(workbench)
        workbench.close()
        XCTAssertEqual(spy.log, [.regular, .accessory, .regular, .accessory])
    }
    @MainActor func testUnregisteredTransientWindowLeavesPolicyAlone() async throws {
        _ = NSApplication.shared
        let policy = LongLivedWindows(), spy = PolicySpy(); spy.install(policy)
        let panel = offscreenWindow(titled: "菜单栏面板")
        defer { panel.orderOut(nil) }
        panel.orderBack(nil)
        policy.settle()
        XCTAssertTrue(spy.log.isEmpty, "瞬时面板不是长期窗口：不为它切策略")
        XCTAssertEqual(policy.presentCount, 0)
    }
    private var testIdentity: ServiceIdentity { ServiceIdentity(protocol: 1, version: "0.1.0", source: "/tmp/helper", serviceInstance: "generation", base: "/tmp/native-data") }
    private func reason(_ id: String = "source-one", session: String = "one", entry: Double? = 1, event: Double? = nil) -> AttentionItem {
        AttentionItem(id: id, session: session, kind: .done, at: Date().timeIntervalSince1970 * 1000,
                      detail: "这是实际回复，保留中文组合字符", source: AttentionItemSource(session: session, event: event, entry: entry), unread: true, deliveredTo: [], fact: "event:\(id)")
    }
    private func reasonWork(_ notice: AttentionItem, archived: Bool = false, terminalOpen: Bool = false) throws -> NativeWork {
        try changed(work(), ["session": notice.session, "state": "idle", "affected": false, "gen": NSNull(),
                            "archived": archived, "canArchive": !archived, "terminalOpen": terminalOpen,
                            "currentNotice": JSONSerialization.jsonObject(with: JSONEncoder().encode(notice))])
    }
    func testNotificationPayloadKeepsSourceAndStableSessionDeliveryIdentity() throws {
        let first = reason("old"), second = reason("new")
        let a = NoticeDelivery(work: try reasonWork(first), notice: first, identity: testIdentity)
        let b = NoticeDelivery(work: try reasonWork(second), notice: second, identity: testIdentity)
        XCTAssertEqual(a.identifier, b.identifier); XCTAssertNotEqual(a.route.notice.id, b.route.notice.id)
        XCTAssertEqual(a.body, first.detail); XCTAssertEqual(a.route.notice.source, first.source)
        XCTAssertEqual(NotificationCoordinator.decodeRoute(try a.request().content.userInfo), a.route)
        let content = "第一行\n  " + String(repeating: "中文 e\u{301} ", count: 100) + "\n末尾关键说明"
        for kind in [NoticeKind.done, .needsYou, .failed] {
            let notice = AttentionItem(id: "long", session: "one", kind: kind, at: 1, detail: content,
                source: first.source, unread: true, deliveredTo: [], fact: "long")
            let delivery = NoticeDelivery(work: try reasonWork(notice), notice: notice, identity: testIdentity)
            let payload = try delivery.request().content
            XCTAssertEqual(payload.body, content, "系统负责布局，通知载荷不提前固定截断或压平文本")
            XCTAssertEqual(payload.interruptionLevel, kind == .done ? UNMutableNotificationContent().interruptionLevel : .timeSensitive)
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
            return NativeProjection(serviceInstance: identity.serviceInstance, revision: Double(revision), accepting: true, works: works)
        }
        // 1. 两个接收端互不阻塞：receiver-b 对已有 ["receiver-a"] 投递记录仍正常送达，unread=false 统一撤回
        var sentB: [NoticeDelivery] = [], removedB: [String] = [], ackedB: [(String, [String])] = []
        let coordB = NotificationCoordinator(send: { sentB.append($0) }, remove: { removedB += $0 })
        coordB.receiverId = "receiver-b"
        coordB.deliveredForKey = { receiver, _, ids in ackedB.append((receiver, ids)) }
        await coordB.refreshAuthorization()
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
        var failures: [String] = []; port.failure = { failures.append($0) }; port.deliveredForKey = { _, _, ids in acknowledged += ids }
        await port.refreshAuthorization()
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
        await port.refreshAuthorization()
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
    @MainActor func testTerminalDoesNotSuppressDeliveryWhenSilencingIsOff() async throws {
        var receipts = [String]()
        let port = NotificationCoordinator(send: { _ in }, coalescingDelay: .zero)
        port.suppressWhenTerminalOpen = { false }
        port.deliveredForKey = { _, _, ids in receipts += ids }
        await port.refreshAuthorization()
        port.beginConnection(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: testIdentity)
        let bound = try reasonWork(reason("bound"), terminalOpen: true)
        port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 2, accepting: true, works: [bound]), identity: testIdentity)
        try await eventually({ receipts == ["bound"] })
        port.disconnect()
    }
    @MainActor func testDeliveryAcceptedAfterTerminalReturnIsWithdrawnWithoutReceipt() async throws {
        var pending: CheckedContinuation<Void, Never>?, removed: [String] = [], receipts: [String] = []
        let port = NotificationCoordinator(send: { _ in await withCheckedContinuation { pending = $0 } }, remove: { removed += $0 })
        await port.refreshAuthorization(); port.deliveredForKey = { _, _, ids in receipts += ids }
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
            await port.refreshAuthorization()
            let notice = reason(), candidate = try reasonWork(notice)
            let refreshed = try reasonWork(target == "changed" ? reason("new") : notice, archived: target == "archived", terminalOpen: target == "bound")
            port.currentWorksByKey = { sessions in inspected += 1; XCTAssertEqual(sessions, [WorkKey(session: "one")]); return [refreshed] }
            port.beginConnection(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 1, accepting: true, works: []), identity: testIdentity)
            port.observe(NativeProjection(serviceInstance: testIdentity.serviceInstance, revision: 2, accepting: true, works: [candidate]), identity: testIdentity)
            try await eventually({ inspected == 1 }); XCTAssertEqual(deliveries, 0, target)
            port.disconnect()
        }
    }
    func testRemoteTerminalCommandsAndGhosttyScriptOmitLocalCd() throws {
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

}

extension NativeTests {
    func testFixedTemplateAndRibbon() {
        for state in MenuMark.allCases {
            let image = state.image
            XCTAssertTrue(image.isTemplate)
            XCTAssertEqual(image.size, NSSize(width: 23.6, height: 18))
            XCTAssertNotNil(image.tiffRepresentation)
        }
        let bounds = CGRect(x: 0, y: 0, width: 192, height: 176)
        XCTAssertEqual(MagicBrandMark().path(in: bounds).boundingRect, bounds)
    }

    @MainActor func testScheduleAlertOnlyForNewFaults() async throws {
        var plan = CompanionSchedule(id: "sync", title: "Sync", workspace: "/tmp", prompt: "Sync",
            trigger: .interval(.init(everyMs: 3600000)), status: .faulted, consecutiveFailures: 3, nextRunAt: nil,
            lastRunAt: 1, lastRunOutcome: .failed, lastRunSummary: "Exit 1", createdAt: 0, updatedAt: 1, nodeId: "mini", nodeName: "mini")
        var sent = [String]()
        var removed = [String]()
        let port = NotificationCoordinator(send: { _ in }, schedule: { sent.append($0.identifier) },
                                           remove: { removed += $0 })
        await port.refreshAuthorization()
        port.observeSchedules([plan])
        port.observeSchedules([])
        port.observeSchedules([plan])
        await Task.yield()
        XCTAssertTrue(sent.isEmpty)
        XCTAssertEqual(removed, ["schedule:mini:sync"])
        plan.status = .active
        port.observeSchedules([plan])
        port.preference = false
        plan.status = .faulted
        port.observeSchedules([plan])
        port.preference = true
        port.observeSchedules([plan])
        await Task.yield()
        XCTAssertTrue(sent.isEmpty)
        plan.status = .active
        port.observeSchedules([plan])
        plan.status = .faulted
        port.observeSchedules([plan])
        port.observeSchedules([plan])
        try await eventually { sent.count == 1 }
        XCTAssertEqual(sent, ["schedule:mini:sync"])
        removed.removeAll()
        plan.status = .active
        port.observeSchedules([plan])
        XCTAssertEqual(removed, sent)
    }

    @MainActor func testFailedRunsAlertOnceAndRouteToReportUnlessFaulted() async throws {
        var sent = [UNNotificationRequest]()
        var removed = [String]()
        let port = NotificationCoordinator(send: { _ in }, schedule: { sent.append($0) }, remove: { removed += $0 })
        await port.refreshAuthorization()
        port.observeSchedules([])
        var plan = CompanionSchedule(id: "sync", title: "Sync", workspace: "/tmp", prompt: "Sync",
            trigger: .interval(.init(everyMs: 3600000)), status: .active, consecutiveFailures: 1, nextRunAt: nil,
            lastRunAt: 10, lastRunOutcome: .failed, lastRunSummary: "Exit 1", createdAt: 0, updatedAt: 10, nodeName: "local")
        plan.recent = [.init(id: "first", startedAt: 9, endedAt: 10, outcome: .failed, inboxStatus: .unread)]
        port.observeSchedules([plan])
        try await eventually { sent.count == 1 }
        XCTAssertEqual(sent[0].content.userInfo["report"] as? String, "first")
        XCTAssertEqual(sent[0].content.body, "Exit 1")

        var once = plan
        once.trigger = .once(.init(runAt: 18))
        once.nodeId = "mini"
        once.nodeName = "mini"
        once.recent = []
        once.lastRunAt = nil
        port.observeSchedules([plan, once])
        once.status = .completed
        once.lastRunAt = 20
        plan.status = .faulted
        plan.consecutiveFailures = 3
        plan.lastRunAt = 20
        let next = CompanionScheduleRecent(id: "next", startedAt: 19, endedAt: 20, outcome: .failed, inboxStatus: .unread)
        plan.recent?.insert(next, at: 0)
        once.recent = [next]
        port.observeSchedules([plan, once])
        port.observeSchedules([plan, once])
        try await eventually { sent.count == 3 }
        XCTAssertEqual(sent.map(\.identifier).sorted(), ["report:local:first", "report:mini:next", "schedule:local:sync"])
        XCTAssertTrue(sent.allSatisfy { $0.content.interruptionLevel == .timeSensitive })
        let content = try XCTUnwrap(sent.first { $0.identifier == "report:mini:next" }?.content)
        XCTAssertEqual(content.userInfo["report"] as? String, "next")
        XCTAssertEqual(content.userInfo["node"] as? String, "mini")
        plan.lastRunAt = 30
        plan.recent?.insert(.init(id: "retry", startedAt: 29, endedAt: 30, outcome: .failed, inboxStatus: .unread), at: 0)
        port.observeSchedules([plan, once])
        try await eventually { sent.count == 4 }
        XCTAssertEqual(sent.last?.identifier, "report:local:retry")

        once.recent?[0].inboxStatus = .promoted
        plan.status = .active
        plan.consecutiveFailures = 0
        plan.lastRunAt = 40
        plan.lastRunOutcome = .succeeded
        plan.recent = (36...40).reversed().map { end in
            .init(id: "run-\(end)", startedAt: Double(end - 1), endedAt: Double(end), outcome: .succeeded, inboxStatus: .unread)
        }
        port.observeSchedules([plan, once])
        XCTAssertEqual(removed.sorted(), ["report:mini:next", "schedule:local:sync"])
    }

    @MainActor func testCompletedReportOptInAndNodeRouting() async throws {
        func plan(_ id: String, _ node: String, _ end: Double) -> CompanionSchedule {
            CompanionSchedule(id: "daily", title: "Audit", workspace: "/tmp", prompt: "Audit",
                trigger: .interval(.init(everyMs: 3600000)), status: .active, consecutiveFailures: 0, nextRunAt: nil,
                lastRunAt: end, lastRunOutcome: .succeeded, lastRunSummary: nil, createdAt: 0, updatedAt: end,
                nodeId: node, nodeName: node,
                recent: [.init(id: id, startedAt: end - 1, endedAt: end, outcome: .succeeded, inboxStatus: .unread)])
        }
        var sent = [UNNotificationRequest]()
        var removed = [String]()
        let port = NotificationCoordinator(send: { _ in }, schedule: { sent.append($0) }, remove: { removed += $0 })
        await port.refreshAuthorization()
        port.observeSchedules([])
        let initial = plan("initial", "mini", 100)
        port.observeSchedules([initial])
        port.observeSchedules([plan("quiet", "mini", 101)])
        await Task.yield()
        XCTAssertTrue(sent.isEmpty)
        port.preference = false
        port.routinePreference = true
        port.observeSchedules([initial, plan("offline", "studio", 5)])
        var plans = [plan("next", "mini", 110), plan("next", "studio", 10)]
        port.observeSchedules(plans)
        port.observeSchedules(plans)
        try await eventually { sent.count == 2 }
        XCTAssertEqual(sent.map(\.identifier).sorted(), ["report:mini:next", "report:studio:next"])
        let content = try XCTUnwrap(sent.first { $0.identifier == "report:studio:next" }?.content)
        XCTAssertNotEqual(content.interruptionLevel, .timeSensitive)
        XCTAssertEqual(content.userInfo["report"] as? String, "next")
        XCTAssertEqual(content.userInfo["node"] as? String, "studio")
        plans[1].recent?[0].inboxStatus = .archived
        port.observeSchedules(plans)
        XCTAssertEqual(removed.last, "report:studio:next")
    }

    @MainActor func testScheduledImpactAndNativeFrames() async throws {
        let now = Date().timeIntervalSince1970 * 1000
        let plan = CompanionSchedule(id: "sync", title: "Registry Container Sync Check", workspace: "/tmp/magic-infra", prompt: "Sync",
            trigger: .interval(.init(everyMs: 3600000)), status: .faulted, consecutiveFailures: 3, nextRunAt: nil, lastRunAt: now,
            lastRunOutcome: .failed, lastRunSummary: "Exit 1", createdAt: now, updatedAt: now, nodeName: "mini")
        let reports = ["Nightly Auth & Token Rotation Audit", "Workspace Unit & Cold-Boot Benchmark", plan.title, "Build"].enumerated().map { index, title in
            CompanionReport(id: "r\(index)", scheduleId: "nightly", sessionId: "audit", scheduledFor: now,
                startedAt: now - Double([18, 120, 180, 240][index]) * 60000, endedAt: now, outcome: index == 2 ? .failed : .succeeded,
                summary: index == 0 ? "2 files modified (+34 −12)" : "3,138 unit tests passed", error: nil,
                inboxStatus: index == 3 ? .archived : .unread, promotedAt: nil, nodeId: index == 1 ? nil : "mini", nodeName: "mini",
                title: title, workspace: index == 2 ? plan.workspace : "/tmp/magic-code")
        }
        let ask = ChoiceInputQuestion(requestId: "ask", session: "ask", title: "Confirm Nightly CVE Schedule", summary: ["Cron 0 3 * * * (Asia/Shanghai)"], approveLabel: "Approve", feedbackLabel: "Adjust")
        let question = NativeWork(session: "ask", title: ask.title, workspace: ["/tmp/magic-code"], state: .waiting, since: now, gen: 2,
                                  affected: true, archived: false, canArchive: false, terminalOpen: false, pendingQuestion: .choiceInput(ask))
        let scheduled = NativeWork(session: "daily", title: "Scheduled Memory Dream", workspace: ["/tmp/magic-code"],
            state: .running, since: now - 68000, gen: 3, affected: true, archived: false, canArchive: false, terminalOpen: false)
        let members = ["coordinator", "proto-codegen", "transport-spki", "swift-verifier", "bundle-packager"].enumerated().map { index, name in
            NativeMember(session: name, name: name, state: index == 2 ? .running : .idle,
                         elapsedMs: [252000, 78000, 0, 52000, 0][index], activeSince: index == 2 ? now - 164000 : nil,
                         model: index == 2 ? "Arcane" : "Spell", taskId: "T\(index)", action: "Run tests for \(name)")
        }
        let swarm = NativeWork(session: "coordinator", title: "Companion Protocol & MagicKit Refactor", workspace: ["/tmp/magic-code"],
            state: .running, since: now - 252000, gen: 1, affected: true, archived: false, canArchive: false, terminalOpen: false,
            members: members, git: .init(branch: "feat/magic-kit", repoName: "magic-code", isWorktree: false, path: "/tmp/magic-code"),
            board: .init(collabId: "protocol", tasks: [
                .init(id: "T1", title: "Generate protocol", status: .done, dependsOn: [], owner: "proto-codegen", blocked: false),
                .init(id: "T2", title: "Connect transport", status: .inProgress, dependsOn: ["T1"], owner: "transport-spki", blocked: false),
                .init(id: "T3", title: "Run Swift tests", status: .pending, dependsOn: ["T1"], owner: "swift-verifier", blocked: false),
                .init(id: "T4", title: "Package", status: .pending, dependsOn: ["T2","T3"], owner: "bundle-packager", blocked: true)
            ], messages: []),
            goal: .init(text: "Unify MagicKit Swift", setAt: now, status: .active, elapsedMs: 252000, activeSince: now, verdicts: []),
            plan: .init(steps: [.init(text: "Configure routing", status: .completed), .init(text: "Wire SPKI certificate", status: .inProgress)], notes: ""))
        let patch = FilePatch(path: "MagicKit/Runtime/KeychainTokenStore.swift", added: 28, removed: 9, lines: [
            .init(kind: .hunk, row: 0, tokens: [.init(text: "@@ −40,10 +40,14 @@ public class KeychainTokenStore", role: .function)]),
            .init(kind: .context, row: 1, oldLine: 41, newLine: 41, tokens: [.init(text: "    guard let token = storedToken else { return nil }", role: .plain)]),
            .init(kind: .del, row: 2, oldLine: 42, tokens: [.init(text: "    let leeway: TimeInterval = ", role: .plain), .init(text: "30.0", role: .number, changed: true)]),
            .init(kind: .add, row: 2, newLine: 42, tokens: [.init(text: "    let leeway: TimeInterval = ", role: .plain), .init(text: "60.0", role: .number, changed: true)]),
            .init(kind: .add, row: 3, newLine: 43, tokens: [.init(text: "    scheduleProactiveRefresh()", role: .function)])
        ])
        let rows = [["Test Suite", "Assertions", "Elapsed", "Outcome"], ["MagicKitAuthTests", "84 / 84", "0.62 s", "Passed"], ["SPKIPinningTransportTests", "64 / 64", "0.85 s", "Passed"]]
        let text = "Rotated expiring companion bearer validation in KeychainTokenStore and tightened clock-skew tolerance from 300s to 60s. All 148 authorization and SPKI pinning unit tests passed on Mac mini."
        let history: [RichEntry] = [
            .init(id: 1, kind: .assistant, blocks: [.prose(.init(spans: [.init(text: text)])), .table(.init(rows: rows.map { $0.map { [.init(text: $0)] } }))]),
            .init(id: 2, kind: .activity, blocks: [.diff(.init(patch: patch))], activity: .init(steps: [
                .init(id: 2, name: "read", detail: "TokenStore", ok: true),
                .init(id: 3, name: "edit", detail: "KeychainTokenStore", ok: true)
            ], inspections: 6, tests: 2, elapsedMs: 1400, failed: false))
        ]
        let (model, _) = try controlledModel(options: [
            "protocol": NATIVE_PROTOCOL, "reports": try json(reports), "schedules": try json([plan]),
            "works": try json([swarm, question, scheduled]), "history": ["audit": try json(history), "transport-spki": try json(history)],
            "summary": try json(ScheduleSummary(revision: 1, runningCount: 1, unreadCount: 3, faultedCount: 1))
        ])
        model.start()
        try await eventually { model.store.connected && model.unread.count == 3 }
        XCTAssertEqual(model.mark, .attention)
        XCTAssertEqual(model.localImpact.map(\.session), ["coordinator", "ask", "daily"])
        XCTAssertEqual(model.active.map(\.session), ["coordinator", "daily"])
        XCTAssertEqual(model.store.runningSessionCount, 1)
        XCTAssertTrue(question.acceptsFollowUp)
        await model.connectDirect { XCTAssertFalse($0 === model.sentinel) }
        XCTAssertFalse(model.store === model.sentinel)
        XCTAssertEqual(model.localImpact.map(\.session), ["coordinator", "ask", "daily"])
        XCTAssertEqual(model.mark, .attention)
        await model.connectLocal()
        XCTAssertTrue(model.store === model.sentinel)
        let size = NSSize(width: 1120, height: 720)
        for dark in [true, false] {
            let window = try await hostView(MacWorkbenchWindow(model: model).magicAppearance(theme: .obsidian, language: .en)
                .environment(\.colorScheme, dark ? .dark : .light).frame(width: 1120, height: 720),
                size: size, appearance: dark ? .darkAqua : .aqua)
            try await assertFrameRender(window, name: dark ? "Inbox-Dark" : "Inbox-Light")
        }
        model.workbench.showSession(DesktopTarget("coordinator", nodeId: nil))
        model.workbench.inspector = true
        let sessions = try await hostView(MacWorkbenchWindow(model: model).magicAppearance(theme: .obsidian, language: .en)
            .environment(\.colorScheme, .dark).frame(width: 1120, height: 720), size: size, appearance: .darkAqua)
        try await assertFrameRender(sessions, name: "Swarm")
        let panel = try await hostView(StatusSentinelPanel(model: model).magicAppearance(theme: .obsidian, language: .en)
            .environment(\.colorScheme, .dark), size: NSSize(width: 336, height: 440), appearance: .darkAqua)
        try await assertFrameRender(panel, name: "Sentinel")
        await model.close()
    }

    @MainActor func testStoppedSettings() async throws {
        let home = try temp()
        let model = AppModel(appURL: helperApp, validationRoot: home)
        model.defaults.set("models", forKey: "settingsCategory")
        model.phase = .stopped
        let window = try await hostView(MacSettingsWindow(model: model).defaultAppStorage(model.defaults).magicAppearance(theme: .obsidian, language: .en)
            .environment(\.colorScheme, .dark).frame(width: 760, height: 540), size: NSSize(width: 760, height: 540), appearance: .darkAqua)
        try await assertFrameRender(window, name: "Settings")
        await model.close()
    }
}
