import MagicKit
import Foundation

struct EngineControlResult: Codable {
    let state: String
    let base: String?
    let alive: Bool?
    let record: HostDiscovery?
    let error: String?
}

/// App 只调用选定 Engine 的管理入口；平台托管与收尾责任由 Engine 持有。
enum EngineControl {
    static func run(engine: URL, action: String, home: URL, parent: URL? = nil,
                    expected: ServiceIdentity? = nil, request: String = UUID().uuidString) async throws -> EngineControlResult {
        var arguments = ["service", action, "--home", home.path, "--request", request]
        if let parent { arguments += ["--parent", parent.path] }
        if let expected { arguments += ["--expected", String(decoding: try JSONEncoder().encode(expected), as: UTF8.self)] }
        let (code, data) = try await EngineCommand.run(engine, arguments)
        let result = try JSONDecoder().decode(EngineControlResult.self, from: data)
        guard code == 0 || result.base != nil else { throw WireError.invalid(result.error ?? "Engine 控制失败") }
        return result
    }
}

struct InstalledComponents: Codable {
    let engine: String
    let cli: String?
    let command: String?

    var engineURL: URL {
        get throws {
            guard FileManager.default.isExecutableFile(atPath: engine) else { throw WireError.invalid("缺少 Engine，请在设置中修复组件安装") }
            return URL(fileURLWithPath: engine).resolvingSymlinksInPath()
        }
    }
}
enum ComponentInstallation {
    static func directory(_ home: URL) -> URL { home.appendingPathComponent("Library/Application Support/Magic Code") }
    static func registry(_ home: URL) -> URL { directory(home).appendingPathComponent("components.json") }
    static func read(_ home: URL) throws -> InstalledComponents {
        let file = registry(home)
        guard let value = try? JSONDecoder().decode(InstalledComponents.self, from: Data(contentsOf: file)),
              value.engine.hasPrefix("/"), value.cli.map({ $0.hasPrefix("/") }) ?? true, value.command.map({ $0.hasPrefix("/") }) ?? true else {
            throw WireError.invalid("组件未安装或登记无效，请在设置中修复组件安装")
        }
        return value
    }
    static func cli(_ home: URL) throws -> URL {
        guard let path = try read(home).cli, FileManager.default.isExecutableFile(atPath: path) else {
            throw WireError.invalid("缺少终端组件，请在设置 → App → 管理命令中修复安装")
        }
        return URL(fileURLWithPath: path).resolvingSymlinksInPath()
    }
    static func install(app: URL, home: URL, bin: String? = nil, legacyParent: String? = nil, upgrade: Bool = false) async throws -> InstalledComponents {
        guard !app.path.hasPrefix("/Volumes/") else { throw WireError.invalid("请先把 App 移到 Applications，再完成组件安装") }
        let payload = app.appendingPathComponent("Contents/Helpers")
        var arguments = ["install", "--profile", "app", "--payload", payload.path, "--home", home.path]
        if let bin { arguments += ["--bin", bin] }; if let legacyParent { arguments += ["--legacy-parent", legacyParent] }
        if upgrade { arguments += ["--upgrade-engine", "--upgrade-cli"] }
        let (code, data) = try await EngineCommand.run(payload.appendingPathComponent("magic-engine"), arguments)
        struct Receipt: Decodable { let error: String?; let components: InstalledComponents? }
        let result = try JSONDecoder().decode(Receipt.self, from: data)
        guard code == 0, let components = result.components else { throw WireError.invalid(result.error ?? "组件安装未完成") }
        return components
    }
}

enum WireError: LocalizedError {
    case invalid(String)
    var errorDescription: String? { if case .invalid(let text) = self { return text }; return nil }
}
