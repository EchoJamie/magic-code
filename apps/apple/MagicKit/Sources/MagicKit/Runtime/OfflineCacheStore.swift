import CryptoKit
import Darwin
import Foundation

public struct CachedGatewaySnapshot: Codable, Hashable, Sendable {
    public var sessions: [NativeSession]
    public var workspaces: [CompanionWorkspace]
    public var schedules: [CompanionSchedule]
    public var unreadReports: [CompanionReport]
    public var archivedReports: [CompanionReport]
    public var peers: [ClusterPeerStatus]
    public var updatedAt: Double

    public init(sessions: [NativeSession] = [],
                workspaces: [CompanionWorkspace] = [],
                schedules: [CompanionSchedule] = [],
                unreadReports: [CompanionReport] = [],
                archivedReports: [CompanionReport] = [],
                peers: [ClusterPeerStatus] = [],
                updatedAt: Double = Date.now.timeIntervalSince1970 * 1000) {
        self.sessions = sessions
        self.workspaces = workspaces
        self.schedules = schedules
        self.unreadReports = unreadReports
        self.archivedReports = archivedReports
        self.peers = peers
        self.updatedAt = updatedAt
    }
}

public struct CachedTranscript: Codable, Hashable, Sendable {
    public var rows: [RichEntry]
    public var before: Double?
    public var note: String?
    public var modelChoice: ModelChoice?
    public var updatedAt: Double

    public init(rows: [RichEntry] = [],
                before: Double? = nil,
                note: String? = nil,
                modelChoice: ModelChoice? = nil,
                updatedAt: Double = Date.now.timeIntervalSince1970 * 1000) {
        self.rows = rows
        self.before = before
        self.note = note
        self.modelChoice = modelChoice
        self.updatedAt = updatedAt
    }
}

public struct CachedReportBody: Codable, Hashable, Sendable {
    public var blocks: [RichBlock]
    public var updatedAt: Double

    public init(blocks: [RichBlock] = [],
                updatedAt: Double = Date.now.timeIntervalSince1970 * 1000) {
        self.blocks = blocks
        self.updatedAt = updatedAt
    }
}

/// 按网关隔离的离线只读缓存，使用 SHA-256 文件名与 0600 权限，并排除出备份。
public actor OfflineCacheStore {
    private let root: URL
    private let maxEntriesPerGateway: Int
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(root: URL? = nil, maxEntriesPerGateway: Int = 60) {
        let base = root ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
            .first!
            .appending(path: "MagicMobile/OfflineCache", directoryHint: .isDirectory)
        self.root = base
        self.maxEntriesPerGateway = max(1, maxEntriesPerGateway)
        Self.prepareDirectory(base, excludeFromBackup: true)
    }

    public func loadSnapshot(gateway: String) -> CachedGatewaySnapshot? {
        load(CachedGatewaySnapshot.self, from: snapshotURL(gateway: gateway), touch: false)
    }

    public func saveSnapshot(_ snapshot: CachedGatewaySnapshot, gateway: String) {
        var copy = snapshot
        copy.updatedAt = Date.now.timeIntervalSince1970 * 1000
        save(copy, to: snapshotURL(gateway: gateway))
    }

    public func updateSnapshot(gateway: String, mutate: @Sendable (inout CachedGatewaySnapshot) -> Void) {
        var current = loadSnapshot(gateway: gateway) ?? CachedGatewaySnapshot()
        mutate(&current)
        current.updatedAt = Date.now.timeIntervalSince1970 * 1000
        save(current, to: snapshotURL(gateway: gateway))
    }

    public func loadTranscript(gateway: String, session: String, nodeId: String?) -> CachedTranscript? {
        load(CachedTranscript.self, from: entryURL(gateway: gateway, bucket: "transcripts",
                                                    nodeId: nodeId, id: session), touch: true)
    }

    public func saveTranscript(_ transcript: CachedTranscript, gateway: String,
                               session: String, nodeId: String?) {
        let url = entryURL(gateway: gateway, bucket: "transcripts", nodeId: nodeId, id: session)
        save(transcript, to: url)
        pruneLRU(in: url.deletingLastPathComponent())
    }

    public func loadReportBody(gateway: String, runId: String, nodeId: String?) -> CachedReportBody? {
        load(CachedReportBody.self, from: entryURL(gateway: gateway, bucket: "reports",
                                                   nodeId: nodeId, id: runId), touch: true)
    }

    public func saveReportBody(_ body: CachedReportBody, gateway: String,
                               runId: String, nodeId: String?) {
        let url = entryURL(gateway: gateway, bucket: "reports", nodeId: nodeId, id: runId)
        save(body, to: url)
        pruneLRU(in: url.deletingLastPathComponent())
    }

    public func loadScheduleRuns(gateway: String, scheduleId: String, nodeId: String?) -> [CompanionReport]? {
        load([CompanionReport].self, from: entryURL(gateway: gateway, bucket: "schedule-runs",
                                                    nodeId: nodeId, id: scheduleId), touch: true)
    }

    public func saveScheduleRuns(_ runs: [CompanionReport], gateway: String,
                                 scheduleId: String, nodeId: String?) {
        let url = entryURL(gateway: gateway, bucket: "schedule-runs", nodeId: nodeId, id: scheduleId)
        save(runs, to: url)
        pruneLRU(in: url.deletingLastPathComponent())
    }

    public func removeGateway(_ gateway: String) {
        let dir = gatewayURL(gateway)
        guard FileManager.default.fileExists(atPath: dir.path) else { return }
        try? FileManager.default.removeItem(at: dir)
    }

    private func gatewayURL(_ gateway: String) -> URL {
        root.appending(path: Self.hashKey(gateway), directoryHint: .isDirectory)
    }

    private func snapshotURL(gateway: String) -> URL {
        gatewayURL(gateway).appending(path: "snapshot.json")
    }

    private func entryURL(gateway: String, bucket: String, nodeId: String?, id: String) -> URL {
        let scoped = (nodeId ?? "__default__") + "\u{0}" + id
        return gatewayURL(gateway)
            .appending(path: bucket, directoryHint: .isDirectory)
            .appending(path: "\(Self.hashKey(scoped)).json")
    }

    private func load<T: Decodable>(_ type: T.Type, from url: URL, touch: Bool) -> T? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        guard let decoded = try? decoder.decode(type, from: data) else { return nil }
        if touch {
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
        }
        return decoded
    }

    private func save<T: Encodable>(_ value: T, to url: URL) {
        guard let data = try? encoder.encode(value) else { return }
        let dir = url.deletingLastPathComponent()
        Self.prepareDirectory(dir, excludeFromBackup: false)
        let tempURL = dir.appending(path: ".\(UUID().uuidString).tmp")
        let fd = tempURL.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return open(path, O_WRONLY | O_CREAT | O_TRUNC, 0o600)
        }
        guard fd >= 0 else { return }
        let wroteAll = data.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return true }
            var offset = 0
            while offset < raw.count {
                let written = Darwin.write(fd, base.advanced(by: offset), raw.count - offset)
                if written <= 0 { return false }
                offset += written
            }
            return true
        }
        let closed = Darwin.close(fd) == 0
        guard wroteAll && closed else {
            try? FileManager.default.removeItem(at: tempURL)
            return
        }
        let renamed = tempURL.withUnsafeFileSystemRepresentation { src in
            url.withUnsafeFileSystemRepresentation { dst -> Int32 in
                guard let src, let dst else { return -1 }
                return Darwin.rename(src, dst)
            }
        }
        if renamed != 0 {
            try? FileManager.default.removeItem(at: tempURL)
        }
    }

    private func pruneLRU(in directory: URL) {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .isRegularFileKey]
        guard let items = try? FileManager.default.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]
        ) else { return }
        var entries: [(url: URL, modified: Date)] = []
        for url in items {
            guard let values = try? url.resourceValues(forKeys: Set(keys)),
                  values.isRegularFile == true else { continue }
            entries.append((url, values.contentModificationDate ?? .distantPast))
        }
        guard entries.count > maxEntriesPerGateway else { return }
        entries.sort { $0.modified < $1.modified }
        for entry in entries.prefix(entries.count - maxEntriesPerGateway) {
            try? FileManager.default.removeItem(at: entry.url)
        }
    }

    private static func prepareDirectory(_ url: URL, excludeFromBackup: Bool) {
        let fm = FileManager.default
        if !fm.fileExists(atPath: url.path) {
            try? fm.createDirectory(at: url, withIntermediateDirectories: true,
                                    attributes: [.posixPermissions: 0o700])
        }
        if excludeFromBackup {
            var mutable = url
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try? mutable.setResourceValues(values)
        }
    }

    private static func hashKey(_ raw: String) -> String {
        SHA256.hash(data: Data(raw.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
