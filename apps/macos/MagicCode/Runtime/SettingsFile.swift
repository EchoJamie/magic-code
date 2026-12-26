import Foundation
import Darwin

/// 与 `@magic/engine` 文件锁模块（`packages/engine/src/state/file-lock.ts`）共用文件身份、`O_EXLOCK` 内核锁与原子替换协议。
enum SettingsFile {
    /// 逐段 POSIX 符号链接展开（零创建目录副作用，不提前折叠 `..`，根目录不产生 `//`），并归一化已存在前缀的大小写与 firmlink。
    private static func resolveCanonical(_ path: String, strict: Bool) throws -> String {
        let abs = path.hasPrefix("/") ? path : FileManager.default.currentDirectoryPath + "/" + path
        var requireDir = path.hasSuffix("/") && abs != "/"
        if let pointer = realpath(path, nil) {
            defer { free(pointer) }
            let real = String(cString: pointer)
            if requireDir {
                var realSt = stat()
                if stat(real, &realSt) != 0 {
                    let stErr = errno
                    if strict {
                        if stErr == EACCES || stErr == EPERM { throw WireError.invalid("路径无访问权限") }
                        if stErr == ENOTDIR { throw WireError.invalid("路径节点不是目录") }
                        throw WireError.invalid("路径无法解析（errno \(stErr)）")
                    }
                    return real + "/"
                }
                if (realSt.st_mode & S_IFMT) != S_IFDIR {
                    if strict { throw WireError.invalid("路径节点不是目录") }
                    return real + "/"
                }
            }
            return real
        }
        let topErr = errno
        if strict && topErr != ENOENT {
            if topErr == ELOOP { throw WireError.invalid("符号链接层数过多（可能存在循环引用）") }
            if topErr == ENOTDIR { throw WireError.invalid("路径节点不是目录") }
            if topErr == EACCES || topErr == EPERM { throw WireError.invalid("路径无访问权限") }
            throw WireError.invalid("路径无法解析（errno \(topErr)）")
        }
        var queue = abs.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        var built = "/"
        var hops = 0
        var unresolved = false
        while !queue.isEmpty {
            let part = queue.removeFirst()
            if part == "." { continue }
            if part == ".." {
                if unresolved {
                    if strict { throw WireError.invalid("路径父目录不存在或不可遍历") }
                    built = built == "/" ? "/.." : built + "/.."
                    continue
                }
                if built != "/" {
                    if let idx = built.lastIndex(of: "/"), idx > built.startIndex {
                        built = String(built[..<idx])
                    } else {
                        built = "/"
                    }
                }
                continue
            }
            let next = built == "/" ? "/" + part : built + "/" + part
            if unresolved {
                built = next
                continue
            }
            var st = stat()
            let statOk = lstat(next, &st) == 0
            let statErr = statOk ? 0 : errno
            if !statOk {
                if strict && statErr != ENOENT {
                    if statErr == ELOOP { throw WireError.invalid("符号链接层数过多（可能存在循环引用）") }
                    if statErr == ENOTDIR { throw WireError.invalid("路径节点不是目录") }
                    if statErr == EACCES || statErr == EPERM { throw WireError.invalid("路径无访问权限") }
                    throw WireError.invalid("路径无法解析（errno \(statErr)）")
                }
                unresolved = true
                built = next
                continue
            }
            let isLink = (st.st_mode & S_IFMT) == S_IFLNK
            let isDir = (st.st_mode & S_IFMT) == S_IFDIR
            if isLink {
                if hops >= 40 {
                    if strict { throw WireError.invalid("符号链接层数过多（可能存在循环引用）") }
                    unresolved = true
                    built = next
                    continue
                }
                do {
                    let linkTarget = try FileManager.default.destinationOfSymbolicLink(atPath: next)
                    hops += 1
                    let targetParts = linkTarget.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
                    if linkTarget.hasPrefix("/") { built = "/" }
                    if queue.isEmpty && linkTarget.hasSuffix("/") && linkTarget != "/" { requireDir = true }
                    queue = targetParts + queue
                    continue
                } catch let error as NSError {
                    let isNoSuchFile =
                        (error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError) ||
                        (error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT))
                    if strict && !isNoSuchFile {
                        throw WireError.invalid("符号链接无法读取")
                    }
                    unresolved = true
                    built = next
                    continue
                }
            }
            if (!queue.isEmpty || requireDir) && !isDir {
                if strict { throw WireError.invalid("路径节点不是目录") }
                unresolved = true
                built = (queue.isEmpty && requireDir) ? (next + "/") : next
                continue
            }
            if let pointer = realpath(next, nil) {
                defer { free(pointer) }
                built = String(cString: pointer)
            } else {
                let realErr = errno
                if realErr == ENOENT {
                    unresolved = true
                    built = next
                    continue
                }
                if strict && realErr != EACCES {
                    if realErr == ELOOP { throw WireError.invalid("符号链接层数过多（可能存在循环引用）") }
                    if realErr == ENOTDIR { throw WireError.invalid("路径节点不是目录") }
                    throw WireError.invalid("路径无法解析（errno \(realErr)）")
                }
                built = next
            }
        }
        return built
    }
    static func canonical(_ path: String) -> String {
        (try? resolveCanonical(path, strict: false)) ?? path
    }
    static func canonicalStrict(_ path: String) throws -> String {
        try resolveCanonical(path, strict: true)
    }
    static func stamp(_ path: String) -> String? {
        guard let pointer = realpath(path, nil) else { return nil }
        defer { free(pointer) }
        let real = String(cString: pointer)
        var info = stat()
        guard stat(real, &info) == 0 else { return nil }
        let modified = Int64(info.st_mtimespec.tv_sec) * 1_000_000_000 + Int64(info.st_mtimespec.tv_nsec)
        let changed = Int64(info.st_ctimespec.tv_sec) * 1_000_000_000 + Int64(info.st_ctimespec.tv_nsec)
        return "\(real):\(info.st_dev):\(info.st_ino):\(modified):\(changed):\(info.st_size)"
    }
    static func readChecked(_ path: String) throws -> (value: SettingsValue, existed: Bool) {
        let data: Data
        do { data = try Data(contentsOf: URL(fileURLWithPath: path)) }
        catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError { return (.object([:]), false) }
        catch { throw WireError.invalid("文件无法读取，请检查路径与权限") }
        guard let value = try? JSONDecoder().decode(SettingsValue.self, from: data), case .object = value else {
            throw WireError.invalid("文件须是合法 JSON 对象，请先修复再修改")
        }
        return (value, true)
    }
    static func read(_ path: String) throws -> SettingsValue {
        try readChecked(path).value
    }
    private static func withLockedTarget<T>(_ path: String, cache: Bool = false, _ body: (String) throws -> T) throws -> T {
        let lockTarget = cache ? path : try canonicalStrict(path)
        let directory = URL(fileURLWithPath: lockTarget).deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let lock = lockTarget + ".lock"
        let deadline = Date().addingTimeInterval(cache ? 2 : 1)
        let lockFD: Int32
        let lockDev: dev_t
        let lockIno: ino_t
        var immediateRetries = 0
        while true {
            let fd = open(lock, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK, 0o600)
            if fd < 0 {
                guard errno == EAGAIN || errno == EWOULDBLOCK else { throw WireError.invalid("文件不可写，请检查路径与权限") }
                guard Date() < deadline else { throw WireError.invalid("文件正在写入，请稍后重试；输入已保留") }
                immediateRetries = 0
                Thread.sleep(forTimeInterval: cache ? 0.005 : 0.002)
                continue
            }
            var fdInfo = stat()
            var pathInfo = stat()
            if fstat(fd, &fdInfo) == 0 && lstat(lock, &pathInfo) == 0 && fdInfo.st_dev == pathInfo.st_dev && fdInfo.st_ino == pathInfo.st_ino {
                lockFD = fd
                lockDev = fdInfo.st_dev
                lockIno = fdInfo.st_ino
                break
            }
            Darwin.close(fd)
            guard Date() < deadline else { throw WireError.invalid("文件正在写入，请稍后重试；输入已保留") }
            if immediateRetries < 1 {
                immediateRetries += 1
            } else {
                immediateRetries = 0
                Thread.sleep(forTimeInterval: cache ? 0.005 : 0.002)
            }
        }
        // 先在仍持有 O_EXLOCK 且确认 inode 未被替换时 unlink 再 close，避免删掉后来者新建的同路径锁文件。
        defer {
            var curInfo = stat()
            if lstat(lock, &curInfo) == 0 && curInfo.st_dev == lockDev && curInfo.st_ino == lockIno {
                unlink(lock)
            }
            Darwin.close(lockFD)
        }
        return try body(lockTarget)
    }
    static func withLock<T>(_ path: String, cache: Bool = false, _ body: () throws -> T) throws -> T {
        try withLockedTarget(path, cache: cache) { _ in try body() }
    }
    static func replace(_ value: SettingsValue, at path: String, expected: String?, lockedTarget: String? = nil) throws {
        let target = try lockedTarget ?? canonicalStrict(path)
        if let locked = lockedTarget {
            guard try canonicalStrict(path) == locked else { throw WireError.invalid("文件路径指向已改变，请重新读取后再保存；输入已保留") }
        }
        let directory = URL(fileURLWithPath: target).deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let temp = target + ".tmp-\(getpid())-\(UUID().uuidString)"
        let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        var data = try encoder.encode(value); data.append(10)
        let fd = open(temp, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw WireError.invalid("临时文件无法创建") }
        defer { close(fd); unlink(temp) }
        var offset = 0
        try data.withUnsafeBytes { bytes in
            while offset < bytes.count {
                let count = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw WireError.invalid("文件无法写入") }
                offset += count
            }
        }
        if let locked = lockedTarget {
            guard try canonicalStrict(path) == locked else { throw WireError.invalid("文件路径指向已改变，请重新读取后再保存；输入已保留") }
        }
        guard stamp(target) == expected else { throw WireError.invalid("文件已被修改，请重新读取后再保存；输入已保留") }
        guard rename(temp, target) == 0 else { throw WireError.invalid("文件无法原子保存") }
    }
    static func edit(_ path: String, expected: String?, _ update: (SettingsValue) throws -> SettingsValue) throws {
        try withLockedTarget(path) { lockedTarget in
            guard try canonicalStrict(path) == lockedTarget else { throw WireError.invalid("文件路径指向已改变，请重新读取后再保存；输入已保留") }
            guard stamp(lockedTarget) == expected else { throw WireError.invalid("文件已被修改，请重新读取后再保存；输入已保留") }
            let (current, existed) = try readChecked(lockedTarget)
            guard try canonicalStrict(path) == lockedTarget, stamp(lockedTarget) == expected, !(existed && expected == nil) else {
                throw WireError.invalid("文件已被修改，请重新读取后再保存；输入已保留")
            }
            let next = try update(current)
            try replace(next, at: path, expected: expected, lockedTarget: lockedTarget)
        }
    }
}

extension SettingsValue {
    var isObject: Bool { if case .object = self { return true }; return false }
    var isArray: Bool { if case .array = self { return true }; return false }
    var isText: Bool { if case .string = self { return true }; return false }
    var isBool: Bool { if case .bool = self { return true }; return false }
    var nonempty: Bool { isText && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    mutating func put(_ key: String, _ value: SettingsValue?) { var fields = object; fields[key] = value; self = .object(fields) }
}
