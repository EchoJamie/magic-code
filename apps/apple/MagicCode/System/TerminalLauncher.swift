import MagicKit
import AppKit
import Foundation

enum PreferredTerminal: String, CaseIterable, Codable, Sendable {
    case auto
    case ghostty
    case terminal
    case iterm2
    case warp
    case copyOnly

    var bundleIdentifier: String? {
        switch self {
        case .auto, .copyOnly: return nil
        case .ghostty: return "com.mitchellh.ghostty"
        case .terminal: return "com.apple.Terminal"
        case .iterm2: return "com.googlecode.iterm2"
        case .warp: return "dev.warp.Warp-Stable"
        }
    }

    var title: String {
        switch self {
        case .auto: return "自动检测"
        case .ghostty: return "Ghostty"
        case .terminal: return "Terminal.app"
        case .iterm2: return "iTerm2"
        case .warp: return "Warp"
        case .copyOnly: return "仅复制命令"
        }
    }

    static let concreteTerminals: [PreferredTerminal] = [.ghostty, .iterm2, .terminal, .warp]
    static let autoSearchOrder: [PreferredTerminal] = [.ghostty, .iterm2, .terminal]
}

enum TerminalOpenMode: String, CaseIterable, Codable, Sendable {
    case newTab
    case newWindow

    var title: String {
        switch self {
        case .newTab: return "新建标签页"
        case .newWindow: return "新建窗口"
        }
    }
}

enum TerminalLaunchStatus: Equatable, Sendable {
    case launched(PreferredTerminal)
    case warpOpenedAndCopied
    case copiedOnly
    case fallbackCopied(reason: String, needsAutomationPermission: Bool)
}

struct TerminalLaunchOutcome: Equatable, Sendable {
    let terminal: PreferredTerminal
    let status: TerminalLaunchStatus
    let copiedCommand: String
    let message: String

    var needsAutomationPermission: Bool {
        if case .fallbackCopied(_, let needs) = status { return needs }
        return false
    }
}

enum TerminalLauncherError: LocalizedError, Equatable {
    case invalidAppleScriptCharacter

    var errorDescription: String? {
        switch self {
        case .invalidAppleScriptCharacter:
            return "路径或会话标识包含不支持的控制字符，已转为复制接回命令。"
        }
    }
}

struct TerminalLauncher {
    static func appleScriptString(_ value: String) throws -> String {
        for scalar in value.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F {
                throw TerminalLauncherError.invalidAppleScriptCharacter
            }
        }
        let escaped = value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        return "\"\(escaped)\""
    }

    static func applicationURL(for terminal: PreferredTerminal) -> URL? {
        guard let bundleID = terminal.bundleIdentifier else { return nil }
        return NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
    }

    static func isInstalled(_ terminal: PreferredTerminal) -> Bool {
        applicationURL(for: terminal) != nil
    }

    static func installedTerminals(
        probe: (PreferredTerminal) -> Bool = { isInstalled($0) }
    ) -> [PreferredTerminal] {
        PreferredTerminal.concreteTerminals.filter(probe)
    }

    static func resolveTerminal(
        preferred: PreferredTerminal,
        isInstalled probe: (PreferredTerminal) -> Bool = { isInstalled($0) }
    ) -> PreferredTerminal {
        switch preferred {
        case .copyOnly:
            return .copyOnly
        case .auto:
            return PreferredTerminal.autoSearchOrder.first(where: probe) ?? .copyOnly
        case .ghostty, .terminal, .iterm2, .warp:
            return probe(preferred) ? preferred : .copyOnly
        }
    }

    static func ghosttyScript(
        workspace: URL,
        customMagicHome: URL?,
        executable: URL? = nil,
        session: String,
        openMode: TerminalOpenMode,
        nodeId: String? = nil
    ) throws -> String {
        let bin = executable.map { TerminalCommand.quote($0.path) } ?? "magic"
        let commandText = if let nodeId {
            "\(bin) --node \(TerminalCommand.shellToken(nodeId)) resume \(TerminalCommand.shellToken(session))"
        } else {
            "\(bin) resume \(TerminalCommand.shellToken(session))"
        }
        let inputLiteral = try appleScriptString(commandText)
        var lines = [
            "tell application id \"com.mitchellh.ghostty\"",
            "    set cfg to new surface configuration",
        ]
        if nodeId == nil {
            let cwdLiteral = try appleScriptString(workspace.path)
            lines.append("    set initial working directory of cfg to \(cwdLiteral)")
        }
        lines.append("    set initial input of cfg to \(inputLiteral) & linefeed")
        if let customMagicHome {
            let envLiteral = try appleScriptString("MAGIC_HOME=\(customMagicHome.path)")
            lines.append("    set environment variables of cfg to {\(envLiteral)}")
        }
        if openMode == .newTab {
            lines.append("    if (count of windows) > 0 then")
            lines.append("        new tab in front window with configuration cfg")
            lines.append("    else")
            lines.append("        new window with configuration cfg")
            lines.append("    end if")
        } else {
            lines.append("    new window with configuration cfg")
        }
        lines.append("    activate")
        lines.append("end tell")
        return lines.joined(separator: "\n")
    }

    static func terminalAppScript(
        workspace: URL,
        customMagicHome: URL?,
        executable: URL? = nil,
        session: String,
        nodeId: String? = nil
    ) throws -> String {
        let command = TerminalCommand.shellExecutionCommand(
            workspace: workspace,
            customMagicHome: customMagicHome,
            executable: executable,
            session: session,
            nodeId: nodeId
        )
        let cmdLiteral = try appleScriptString(command)
        return [
            "tell application id \"com.apple.Terminal\"",
            "    do script \(cmdLiteral)",
            "    activate",
            "end tell"
        ].joined(separator: "\n")
    }

    static func iterm2Script(
        workspace: URL,
        customMagicHome: URL?,
        executable: URL? = nil,
        session: String,
        openMode: TerminalOpenMode,
        nodeId: String? = nil
    ) throws -> String {
        let command = TerminalCommand.shellExecutionCommand(
            workspace: workspace,
            customMagicHome: customMagicHome,
            executable: executable,
            session: session,
            nodeId: nodeId
        )
        let cmdLiteral = try appleScriptString(command)
        if openMode == .newTab {
            return [
                "tell application id \"com.googlecode.iterm2\"",
                "    if (count of windows) > 0 then",
                "        tell current window",
                "            create tab with default profile",
                "            tell current session",
                "                write text \(cmdLiteral)",
                "            end tell",
                "        end tell",
                "    else",
                "        set newWin to (create window with default profile)",
                "        tell current session of newWin",
                "            write text \(cmdLiteral)",
                "        end tell",
                "    end if",
                "    activate",
                "end tell"
            ].joined(separator: "\n")
        }
        return [
            "tell application id \"com.googlecode.iterm2\"",
            "    set newWin to (create window with default profile)",
            "    tell current session of newWin",
            "        write text \(cmdLiteral)",
            "    end tell",
            "    activate",
            "end tell"
        ].joined(separator: "\n")
    }

    static func warpURL(workspace: URL, openMode: TerminalOpenMode) -> URL? {
        var components = URLComponents()
        components.scheme = "warp"
        components.host = "action"
        components.path = openMode == .newWindow ? "/new_window" : "/new_tab"
        components.queryItems = [URLQueryItem(name: "path", value: workspace.path)]
        return components.url
    }

    static func openAutomationPrivacySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation") {
            NSWorkspace.shared.open(url)
        }
    }

    @MainActor
    static func launch(
        preferred: PreferredTerminal,
        openMode: TerminalOpenMode,
        workspace: URL,
        customMagicHome: URL?,
        executable: URL? = nil,
        session: String,
        nodeId: String? = nil,
        lang: MagicLanguage = .system,
        copyText: (String) -> Void
    ) async -> TerminalLaunchOutcome {
        let copied = TerminalCommand.copyCommand(session: session, nodeId: nodeId)
        let target = resolveTerminal(preferred: preferred)
        guard target != .copyOnly else {
            copyText(copied)
            let message: String
            if preferred != .copyOnly, preferred != .auto {
                message = lang("未检测到 \(preferred.title)，已复制接回命令", "\(preferred.title) not found. Resume command copied.")
            } else {
                message = lang("已复制接回命令：\(copied)", "Resume command copied: \(copied)")
            }
            return TerminalLaunchOutcome(
                terminal: .copyOnly,
                status: .copiedOnly,
                copiedCommand: copied,
                message: message
            )
        }

        if target == .warp {
            copyText(copied)
            let localWarpPath = nodeId == nil ? workspace : FileManager.default.homeDirectoryForCurrentUser
            guard let appURL = applicationURL(for: .warp),
                  let url = warpURL(workspace: localWarpPath, openMode: openMode) else {
                return TerminalLaunchOutcome(
                    terminal: .copyOnly,
                    status: .fallbackCopied(reason: "无法构造 Warp 打开链接", needsAutomationPermission: false),
                    copiedCommand: copied,
                    message: lang("无法直接打开 Warp，已复制接回命令", "Could not open Warp directly. Resume command copied.")
                )
            }
            let activated = await activateSingleInstance(appURL: appURL)
            let opened = activated && NSWorkspace.shared.open(url)
            if opened {
                return TerminalLaunchOutcome(
                    terminal: .warp,
                    status: .warpOpenedAndCopied,
                    copiedCommand: copied,
                    message: lang("已在 Warp 打开目录，已复制接回命令，按 ⌘V 运行", "Opened the directory in Warp. Paste the resume command with ⌘V.")
                )
            }
            return TerminalLaunchOutcome(
                terminal: .warp,
                status: .fallbackCopied(reason: "Warp 打开失败", needsAutomationPermission: false),
                copiedCommand: copied,
                message: lang("Warp 打开失败，已复制接回命令", "Could not open Warp. Resume command copied.")
            )
        }

        guard let appURL = applicationURL(for: target) else {
            copyText(copied)
            return TerminalLaunchOutcome(
                terminal: .copyOnly,
                status: .fallbackCopied(reason: "未检测到 \(target.title)", needsAutomationPermission: false),
                copiedCommand: copied,
                message: lang("未检测到 \(target.title)，已复制接回命令", "\(target.title) not found. Resume command copied.")
            )
        }

        let script: String
        do {
            switch target {
            case .ghostty:
                script = try ghosttyScript(
                    workspace: workspace,
                    customMagicHome: customMagicHome,
                    executable: executable,
                    session: session,
                    openMode: openMode,
                    nodeId: nodeId
                )
            case .terminal:
                script = try terminalAppScript(
                    workspace: workspace,
                    customMagicHome: customMagicHome,
                    executable: executable,
                    session: session,
                    nodeId: nodeId
                )
            case .iterm2:
                script = try iterm2Script(
                    workspace: workspace,
                    customMagicHome: customMagicHome,
                    executable: executable,
                    session: session,
                    openMode: openMode,
                    nodeId: nodeId
                )
            case .auto, .warp, .copyOnly:
                copyText(copied)
                return TerminalLaunchOutcome(
                    terminal: .copyOnly,
                    status: .copiedOnly,
                    copiedCommand: copied,
                    message: lang("已复制接回命令：\(copied)", "Resume command copied: \(copied)")
                )
            }
        } catch {
            copyText(copied)
            return TerminalLaunchOutcome(
                terminal: target,
                status: .fallbackCopied(reason: error.localizedDescription, needsAutomationPermission: false),
                copiedCommand: copied,
                message: error.localizedDescription
            )
        }

        _ = await activateSingleInstance(appURL: appURL)
        if let appleScript = NSAppleScript(source: script) {
            var errorInfo: NSDictionary?
            appleScript.executeAndReturnError(&errorInfo)
            if errorInfo == nil {
                return TerminalLaunchOutcome(
                    terminal: target,
                    status: .launched(target),
                    copiedCommand: copied,
                    message: lang("已在 \(target.title) 中接回会话", "Session resumed in \(target.title)")
                )
            }
            let errorNumber = (errorInfo?[NSAppleScript.errorNumber] as? NSNumber)?.intValue
            let brief = (errorInfo?[NSAppleScript.errorBriefMessage] as? String)
                ?? (errorInfo?[NSAppleScript.errorMessage] as? String)
                ?? lang("未知自动化错误", "Unknown automation error")
            let needsPermission = errorNumber == -1743 || errorNumber == -1744
            copyText(copied)
            let message = needsPermission
                ? lang("请在「系统设置 › 隐私与安全性 › 自动化」允许控制 \(target.title)；已复制接回命令", "Allow control of \(target.title) in System Settings › Privacy & Security › Automation. Resume command copied.")
                : lang("打开 \(target.title) 失败（\(brief)），已复制接回命令", "Could not open \(target.title) (\(brief)). Resume command copied.")
            return TerminalLaunchOutcome(
                terminal: target,
                status: .fallbackCopied(reason: brief, needsAutomationPermission: needsPermission),
                copiedCommand: copied,
                message: message
            )
        }

        copyText(copied)
        return TerminalLaunchOutcome(
            terminal: target,
            status: .fallbackCopied(reason: "无法编译 AppleScript", needsAutomationPermission: false),
            copiedCommand: copied,
            message: lang("无法启动 \(target.title)，已复制接回命令", "Could not launch \(target.title). Resume command copied.")
        )
    }

    /// Always reuses a single host terminal process (D3: never `createsNewApplicationInstance = true`).
    @MainActor
    private static func activateSingleInstance(appURL: URL) async -> Bool {
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = false
        config.activates = true
        return await withCheckedContinuation { continuation in
            NSWorkspace.shared.openApplication(at: appURL, configuration: config) { app, error in
                continuation.resume(returning: app != nil && error == nil)
            }
        }
    }
}
