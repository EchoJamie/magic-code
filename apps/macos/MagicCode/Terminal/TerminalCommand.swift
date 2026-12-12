import Foundation

struct TerminalCommand {
    static func quote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    static func isPlainToken(_ value: String) -> Bool {
        !value.isEmpty && value.allSatisfy { scalar in
            scalar.isASCII && (scalar.isLetter || scalar.isNumber || scalar == "." || scalar == "_" || scalar == "-")
        }
    }

    static func shellToken(_ value: String) -> String {
        isPlainToken(value) ? value : quote(value)
    }

    /// Pure clipboard command (D2): never emits `MAGIC_HOME=` or `cd --`.
    static func copyCommand(session: String, nodeId: String? = nil) -> String {
        if let nodeId {
            return "magic --node \(shellToken(nodeId)) resume \(shellToken(session))"
        }
        return "magic resume \(shellToken(session))"
    }

    /// In-process AppleScript command when launching terminals that lack separate cwd/env properties.
    static func shellExecutionCommand(
        workspace: URL,
        customMagicHome: URL? = nil,
        executable: URL? = nil,
        session: String,
        nodeId: String? = nil
    ) -> String {
        let prefix = customMagicHome.map { "MAGIC_HOME=\(quote($0.path)) " } ?? ""
        let bin = executable.map { quote($0.path) } ?? "magic"
        if let nodeId {
            return "\(prefix)\(bin) --node \(shellToken(nodeId)) resume \(shellToken(session))"
        }
        return "cd -- \(quote(workspace.path)) && \(prefix)\(bin) resume \(shellToken(session))"
    }
}
