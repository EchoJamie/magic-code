import { createHash, randomUUID } from 'node:crypto'
import { dlopen, FFIType, read } from 'bun:ffi'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { sameProcess, startTimeOf } from '@magic/agent-core'

/** 一把到手的锁（重复调用 `release()` 无副作用）。 */
export type HeldLock = { readonly release: () => void }

export type FileLockOptions = {
  readonly waitMs?: number
  readonly retryMs?: number
  readonly staleMs?: number
  readonly canonical?: boolean
}

/** 超过 `waitMs` 仍未取得文件锁时抛出。 */
export class FileLockTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FileLockTimeoutError'
  }
}

/** 授权、配置与缓存的短文件写入共用同一锁协议；Darwin 用 `O_EXLOCK`，Linux 优先 `flock(2)`，其余回退 `wx` + 同步复核回收。 */
export async function acquireFileLock(path: string, opts?: FileLockOptions): Promise<HeldLock> {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS
  const retryMs = opts?.retryMs ?? LOCK_RETRY_MS
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS
  const lockPath = resolveLockPath(path, opts?.canonical ?? true)
  if (process.platform === 'darwin') {
    return acquireExlock(lockPath, path, waitMs, retryMs)
  }
  if (process.platform === 'linux') {
    const flockApi = linuxFlock()
    if (flockApi !== null && probeFlockSupport(dirname(lockPath), flockApi)) {
      const locked = await acquireFlock(lockPath, path, waitMs, retryMs, flockApi)
      if (locked !== null) return locked
    }
  }
  return acquireFallbackLock(lockPath, path, waitMs, retryMs, staleMs)
}

/** 同步取得同一锁协议的独占锁（供启动引导等同步路径使用）。 */
export function acquireFileLockSync(path: string, opts?: FileLockOptions): HeldLock {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS
  const retryMs = opts?.retryMs ?? LOCK_RETRY_MS
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS
  const lockPath = resolveLockPath(path, opts?.canonical ?? true)
  if (process.platform === 'darwin') {
    return acquireExlockSync(lockPath, path, waitMs, retryMs)
  }
  if (process.platform === 'linux') {
    const flockApi = linuxFlock()
    if (flockApi !== null && probeFlockSupport(dirname(lockPath), flockApi)) {
      const locked = acquireFlockSync(lockPath, path, waitMs, retryMs, flockApi)
      if (locked !== null) return locked
    }
  }
  return acquireFallbackLockSync(lockPath, path, waitMs, retryMs, staleMs)
}

// ══ 独占锁 ════════════════════════════════════════════════════════════

/** 锁文件的后缀——与原子写的 `.tmp` 分开（两者可以同时存在：一个在写、一个在等）。 */
const LOCK_SUFFIX = '.lock'

/** 拿到锁的默认等待上界（毫秒）。 */
const LOCK_WAIT_MS = 1_000

/** 默认重试间隔（毫秒）。 */
const LOCK_RETRY_MS = 2

/** 非 Darwin 回退路径下判定陈旧残骸的阈值（毫秒）。 */
const LOCK_STALE_MS = 10_000

/** sys/fcntl.h: Darwin `O_EXLOCK = 0x20`（Node/Bun 未导出，直接传给内核）。 */
const DARWIN_O_EXLOCK = 0x20
const LINUX_LOCK_EX = 2
const LINUX_LOCK_NB = 4
const LINUX_EINTR = 4
const LINUX_EAGAIN = 11
const LINUX_EINVAL = 22
const LINUX_ENOSYS = 38
const LINUX_EOPNOTSUPP = 95

type FlockApi = {
  readonly flock: (fd: number, op: number) => number
  readonly errno: () => number
}
let cachedFlock: FlockApi | null | undefined

function linuxFlock(): FlockApi | null {
  if (cachedFlock !== undefined) return cachedFlock
  if (process.platform !== 'linux') {
    cachedFlock = null
    return null
  }
  for (const lib of ['libc.so.6', 'libc.so', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1']) {
    try {
      const opened = dlopen(lib, {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
        __errno_location: { args: [], returns: FFIType.ptr },
      })
      cachedFlock = {
        flock: (fd, op) => opened.symbols.flock(fd, op),
        errno: () => {
          const ptr = opened.symbols.__errno_location()
          return ptr ? read.i32(ptr, 0) : 0
        },
      }
      return cachedFlock
    } catch {
      // 尝试下一个 libc 名称
    }
  }
  cachedFlock = null
  return null
}

let cachedBootTimeSec: number | null | undefined

function readProcStartTimeSync(pid: number): number | undefined {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (cachedBootTimeSec === undefined) {
    try {
      const line = readFileSync('/proc/stat', 'utf8')
        .split('\n')
        .find((one) => one.startsWith('btime '))
      const parsed = line === undefined ? Number.NaN : Number(line.slice(6).trim())
      cachedBootTimeSec = Number.isFinite(parsed) ? parsed : null
    } catch {
      cachedBootTimeSec = null
    }
  }
  if (cachedBootTimeSec === null) return undefined
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rparen = statText.lastIndexOf(')')
    if (rparen === -1) return undefined
    const fields = statText.slice(rparen + 2).trim().split(/\s+/)
    const ticks = Number(fields[19])
    if (!Number.isFinite(ticks)) return undefined
    return Math.floor((cachedBootTimeSec + ticks / 100) * 1000)
  } catch {
    return undefined
  }
}

const SYNC_SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

let selfStartedAt: Promise<number | undefined> | undefined

function currentProcessStartTime(): Promise<number | undefined> {
  if (process.platform === 'linux') {
    const sync = readProcStartTimeSync(process.pid)
    if (sync !== undefined) return Promise.resolve(sync)
  }
  return (selfStartedAt ??= startTimeOf(process.pid))
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(SYNC_SLEEP_CELL, 0, 0, ms)
}

function isLockBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EAGAIN' || code === 'EWOULDBLOCK'
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function resolveLockPath(path: string, canonical: boolean): string {
  if (canonical) {
    const resolved = `${canonicalPath(path)}${LOCK_SUFFIX}`
    mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 })
    return resolved
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  return `${path}${LOCK_SUFFIX}`
}

const MAX_SYMLINK_HOPS = 40

/**
 * 逐段 POSIX 符号链接展开（零 `mkdirSync` 副作用，不提前折叠 `..`），
 * 与 `@magic/tui` `canonicalizePath` 及 Swift `SettingsFile.canonical` 完全一致。
 */
function canonicalPath(inputPath: string): string {
  const abs = isAbsolute(inputPath) ? inputPath : `${process.cwd()}/${inputPath}`
  let requireDir = inputPath.endsWith('/') && abs !== '/'
  try {
    const real = realpathSync(inputPath)
    if (requireDir && !statSync(real).isDirectory()) {
      throw Object.assign(new Error(`路径节点不是目录：${real}`), { code: 'ENOTDIR' })
    }
    return real
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
    // 仅对缺失路径与悬空符号链接进入逐段展开
  }
  let queue = abs.split('/').filter(Boolean)
  let built = '/'
  let hops = 0
  let unresolved = false
  while (queue.length > 0) {
    const part = queue.shift()!
    if (part === '.') continue
    if (part === '..') {
      if (unresolved) {
        throw Object.assign(new Error(`路径父目录不存在或不可遍历：${inputPath}`), { code: 'ENOENT' })
      }
      if (built !== '/') {
        const idx = built.lastIndexOf('/')
        built = idx <= 0 ? '/' : built.slice(0, idx)
      }
      continue
    }
    const next = built === '/' ? `/${part}` : `${built}/${part}`
    if (unresolved) {
      built = next
      continue
    }
    let isLink = false
    let isDir = false
    let exists = false
    try {
      const stat = lstatSync(next)
      isLink = stat.isSymbolicLink()
      isDir = stat.isDirectory()
      exists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
      isLink = false
    }
    if (isLink) {
      if (hops >= MAX_SYMLINK_HOPS) {
        throw Object.assign(new Error(`符号链接层数过多（可能存在循环引用）：${inputPath}`), { code: 'ELOOP' })
      }
      let linkTarget: string
      try {
        linkTarget = readlinkSync(next)
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
        unresolved = true
        built = next
        continue
      }
      hops += 1
      const targetParts = linkTarget.split('/').filter(Boolean)
      if (linkTarget.startsWith('/')) built = '/'
      if (queue.length === 0 && linkTarget.endsWith('/') && linkTarget !== '/') requireDir = true
      queue = [...targetParts, ...queue]
      continue
    }
    if (exists) {
      if ((queue.length > 0 || requireDir) && !isDir) {
        throw Object.assign(new Error(`路径节点不是目录：${next}`), { code: 'ENOTDIR' })
      }
      try {
        built = realpathSync(next)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT') {
          unresolved = true
          built = next
          continue
        }
        if (code !== 'EACCES') throw error
        built = next
      }
    } else {
      unresolved = true
      built = next
    }
  }
  return built
}

type ExlockAttempt =
  | { readonly kind: 'acquired'; readonly lock: HeldLock }
  | { readonly kind: 'busy' }
  | { readonly kind: 'retry' }

type FlockAttempt = ExlockAttempt | { readonly kind: 'unsupported' }

/**
 * Darwin 内核 `O_EXLOCK`：持有者崩溃或被 SIGKILL 时由内核自动释放，
 * 不依赖 PID 或文件正文。拿到 fd 后校验 `fstat` 与 `lstat` 的 `(dev, ino)`，
 * 防止与刚 `unlink` 的上一任持有者撞在已脱链 inode 上。
 */
function tryAcquireExlock(lockPath: string): ExlockAttempt {
  let fd: number
  try {
    fd = openSync(
      lockPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | DARWIN_O_EXLOCK,
      0o600,
    )
  } catch (error) {
    if (isLockBusy(error)) return { kind: 'busy' }
    throw error
  }

  let opened: { readonly dev: bigint; readonly ino: bigint }
  try {
    opened = fstatSync(fd, { bigint: true })
    const onDisk = lstatSync(lockPath, { bigint: true })
    if (opened.dev !== onDisk.dev || opened.ino !== onDisk.ino) {
      closeSync(fd)
      return { kind: 'retry' }
    }
  } catch (error) {
    try { closeSync(fd) } catch {}
    if (isMissing(error)) return { kind: 'retry' }
    throw error
  }

  let released = false
  return {
    kind: 'acquired',
    lock: {
      release() {
        if (released) return
        released = true
        // 先在仍持有 O_EXLOCK 且确认 inode 未被替换时 unlink 再 close，避免删掉后来者新建的同路径锁文件。
        try {
          const current = lstatSync(lockPath, { bigint: true })
          if (current.dev === opened.dev && current.ino === opened.ino) unlinkSync(lockPath)
        } catch {}
        try { closeSync(fd) } catch {}
      },
    },
  }
}

async function acquireExlock(lockPath: string, path: string, waitMs: number, retryMs: number): Promise<HeldLock> {
  const deadline = Date.now() + waitMs
  let immediateRetries = 0
  for (;;) {
    const attempt = tryAcquireExlock(lockPath)
    if (attempt.kind === 'acquired') return attempt.lock
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁（${lockPath}）——${path} 本次没有写。`,
      )
    }
    if (attempt.kind === 'retry' && immediateRetries < 1) {
      immediateRetries += 1
      continue
    }
    immediateRetries = 0
    await sleepAsync(retryMs)
  }
}

function acquireExlockSync(lockPath: string, path: string, waitMs: number, retryMs: number): HeldLock {
  const deadline = Date.now() + waitMs
  let immediateRetries = 0
  for (;;) {
    const attempt = tryAcquireExlock(lockPath)
    if (attempt.kind === 'acquired') return attempt.lock
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁（${lockPath}）——${path} 本次没有写。`,
      )
    }
    if (attempt.kind === 'retry' && immediateRetries < 1) {
      immediateRetries += 1
      continue
    }
    immediateRetries = 0
    sleepSync(retryMs)
  }
}

const flockSupportByDev = new Map<bigint, boolean>()
const MAX_FLOCK_DEV_CACHE = 64

function setFlockSupport(dev: bigint, supported: boolean): void {
  if (flockSupportByDev.has(dev)) flockSupportByDev.delete(dev)
  while (flockSupportByDev.size >= MAX_FLOCK_DEV_CACHE) {
    const oldest = flockSupportByDev.keys().next().value
    if (oldest === undefined) break
    flockSupportByDev.delete(oldest)
  }
  flockSupportByDev.set(dev, supported)
}

function unlinkOwnedEmptyLock(lockPath: string, opened: { readonly dev: bigint; readonly ino: bigint }): void {
  try {
    const onDisk = lstatSync(lockPath, { bigint: true })
    if (onDisk.dev === opened.dev && onDisk.ino === opened.ino && onDisk.size === 0n) {
      unlinkSync(lockPath)
    }
  } catch {
    // 锁文件已被移动或删除，不误删他人锁文件
  }
}

function probeFlockSupport(dir: string, flockApi: FlockApi): boolean {
  let dirDev: bigint
  try {
    dirDev = statSync(dir, { bigint: true }).dev
  } catch {
    return true
  }
  const cached = flockSupportByDev.get(dirDev)
  if (cached !== undefined) return cached

  const probePath = join(dir, `.magic-flock-probe-${process.pid}-${randomUUID()}`)
  let fd: number
  try {
    fd = openSync(probePath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  } catch {
    return true
  }
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (flockApi.flock(fd, LINUX_LOCK_EX | LINUX_LOCK_NB) === 0) {
        setFlockSupport(dirDev, true)
        return true
      }
      const err = flockApi.errno()
      if (err === LINUX_EINTR) continue
      if (err === LINUX_ENOSYS) {
        cachedFlock = null
        return false
      }
      if (err === LINUX_EOPNOTSUPP || err === LINUX_EINVAL) {
        setFlockSupport(dirDev, false)
        return false
      }
      return true
    }
    return true
  } finally {
    try { unlinkSync(probePath) } catch {}
    try { closeSync(fd) } catch {}
  }
}

function tryAcquireFlock(lockPath: string, flockApi: FlockApi): FlockAttempt {
  let fd: number
  let created = false
  try {
    fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    created = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') {
      if (isLockBusy(error)) return { kind: 'busy' }
      throw error
    }
    try {
      fd = openSync(lockPath, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    } catch (openError) {
      if (isMissing(openError)) return { kind: 'retry' }
      if (isLockBusy(openError)) return { kind: 'busy' }
      throw openError
    }
  }

  let opened: { readonly dev: bigint; readonly ino: bigint }
  try {
    opened = fstatSync(fd, { bigint: true })
  } catch (error) {
    try { closeSync(fd) } catch {}
    throw error
  }

  if (flockApi.flock(fd, LINUX_LOCK_EX | LINUX_LOCK_NB) < 0) {
    const err = flockApi.errno()
    if (err === LINUX_EOPNOTSUPP || err === LINUX_ENOSYS || err === LINUX_EINVAL) {
      if (err === LINUX_ENOSYS) cachedFlock = null
      else setFlockSupport(opened.dev, false)
      if (created) unlinkOwnedEmptyLock(lockPath, opened)
      try { closeSync(fd) } catch {}
      return { kind: 'unsupported' }
    }
    // 未持有 flock 前绝不 unlink 锁文件，避免 EINTR 等瞬态错误下误删他人刚取得锁的 inode。
    try { closeSync(fd) } catch {}
    if (err === LINUX_EAGAIN) return { kind: 'busy' }
    if (err === LINUX_EINTR) return { kind: 'retry' }
    throw new Error(`文件锁调用失败（flock errno=${err}）`)
  }
  try {
    const onDisk = lstatSync(lockPath, { bigint: true })
    if (opened.dev !== onDisk.dev || opened.ino !== onDisk.ino) {
      closeSync(fd)
      return { kind: 'retry' }
    }
  } catch (error) {
    try { closeSync(fd) } catch {}
    if (isMissing(error)) return { kind: 'retry' }
    throw error
  }
  let released = false
  return {
    kind: 'acquired',
    lock: {
      release() {
        if (released) return
        released = true
        try {
          const current = lstatSync(lockPath, { bigint: true })
          if (current.dev === opened.dev && current.ino === opened.ino) unlinkSync(lockPath)
        } catch {}
        try { closeSync(fd) } catch {}
      },
    },
  }
}

async function acquireFlock(
  lockPath: string,
  path: string,
  waitMs: number,
  retryMs: number,
  flockApi: FlockApi,
): Promise<HeldLock | null> {
  const deadline = Date.now() + waitMs
  let immediateRetries = 0
  for (;;) {
    const attempt = tryAcquireFlock(lockPath, flockApi)
    if (attempt.kind === 'acquired') return attempt.lock
    if (attempt.kind === 'unsupported') return null
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁（${lockPath}）——${path} 本次没有写。`,
      )
    }
    if (attempt.kind === 'retry' && immediateRetries < 1) {
      immediateRetries += 1
      continue
    }
    immediateRetries = 0
    await sleepAsync(retryMs)
  }
}

function acquireFlockSync(
  lockPath: string,
  path: string,
  waitMs: number,
  retryMs: number,
  flockApi: FlockApi,
): HeldLock | null {
  const deadline = Date.now() + waitMs
  let immediateRetries = 0
  for (;;) {
    const attempt = tryAcquireFlock(lockPath, flockApi)
    if (attempt.kind === 'acquired') return attempt.lock
    if (attempt.kind === 'unsupported') return null
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁（${lockPath}）——${path} 本次没有写。`,
      )
    }
    if (attempt.kind === 'retry' && immediateRetries < 1) {
      immediateRetries += 1
      continue
    }
    immediateRetries = 0
    sleepSync(retryMs)
  }
}

type FileLockMetadata = {
  readonly pid: number
  readonly host?: string
  readonly startedAt?: number
  readonly token: string
  readonly at: number
}

function tryAcquireExclusiveFile(lockPath: string, payload: FileLockMetadata): HeldLock | undefined {
  let fd: number
  try {
    fd = openSync(lockPath, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') return undefined
    throw error
  }

  let created: { readonly dev: bigint; readonly ino: bigint }
  try {
    writeSync(fd, `${JSON.stringify(payload)}\n`)
    created = fstatSync(fd, { bigint: true })
  } catch (error) {
    try { closeSync(fd) } catch {}
    try { unlinkSync(lockPath) } catch {}
    throw error
  }
  closeSync(fd)

  let released = false
  return {
    release() {
      if (released) return
      released = true
      let checkFd: number | undefined
      try {
        checkFd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const currentStat = fstatSync(checkFd, { bigint: true })
        if (!currentStat.isFile()) return
        if (currentStat.dev !== created.dev || currentStat.ino !== created.ino) return
        const current = JSON.parse(readFileSync(checkFd, 'utf8')) as { token?: unknown }
        if (current.token === payload.token) unlinkSync(lockPath)
      } catch {
        // 已不在或已被清理——不把释放变成二次失败
      } finally {
        if (checkFd !== undefined) {
          try { closeSync(checkFd) } catch {}
        }
      }
    },
  }
}

type AbandonedInfo = {
  readonly fingerprint: string
  readonly dev: bigint
  readonly ino: bigint
}

function sameAbandonedMatch(
  lockPath: string,
  staleMs: number,
  expected: AbandonedInfo,
): boolean {
  const current = inspectAbandonedLock(lockPath, staleMs)
  return (
    current.kind !== 'keep' &&
    current.fingerprint === expected.fingerprint &&
    current.dev === expected.dev &&
    current.ino === expected.ino
  )
}

const MAX_RECLAIM_SLOTS = 64

async function tryReclaimAndAcquireAsync(
  lockPath: string,
  host: string,
  startedAt: number | undefined,
  staleMs: number,
  expected: AbandonedInfo,
): Promise<HeldLock | undefined> {
  const meta = (): FileLockMetadata => ({
    pid: process.pid,
    host,
    ...(startedAt === undefined ? {} : { startedAt }),
    token: randomUUID(),
    at: Date.now(),
  })
  const deadSlots: Array<{ readonly path: string; readonly info: AbandonedInfo }> = []
  for (let slot = 0; slot < MAX_RECLAIM_SLOTS; slot += 1) {
    const slotPath = `${lockPath}.reclaim.${expected.fingerprint}.${slot}`
    const reclaim = tryAcquireExclusiveFile(slotPath, meta())
    if (reclaim !== undefined) {
      try {
        // 同步复核指纹与 inode 后立刻 unlink，中间不插入任何 await
        if (!sameAbandonedMatch(lockPath, staleMs, expected)) return undefined
        try { unlinkSync(lockPath) } catch {}
        return tryAcquireExclusiveFile(lockPath, meta())
      } finally {
        if (!sameAbandonedMatch(lockPath, staleMs, expected)) {
          for (const dead of deadSlots) {
            if (sameAbandonedMatch(dead.path, staleMs, dead.info)) {
              try { unlinkSync(dead.path) } catch {}
            }
          }
        }
        reclaim.release()
      }
    }

    const slotStale = await abandonedLockInfo(slotPath, staleMs)
    if (slotStale === undefined) return undefined
    deadSlots.push({ path: slotPath, info: slotStale })
  }
  return undefined
}

function tryReclaimAndAcquireSync(
  lockPath: string,
  host: string,
  startedAt: number | undefined,
  staleMs: number,
  expected: AbandonedInfo,
): HeldLock | undefined {
  const meta = (): FileLockMetadata => ({
    pid: process.pid,
    host,
    ...(startedAt === undefined ? {} : { startedAt }),
    token: randomUUID(),
    at: Date.now(),
  })
  const deadSlots: Array<{ readonly path: string; readonly info: AbandonedInfo }> = []
  for (let slot = 0; slot < MAX_RECLAIM_SLOTS; slot += 1) {
    const slotPath = `${lockPath}.reclaim.${expected.fingerprint}.${slot}`
    const reclaim = tryAcquireExclusiveFile(slotPath, meta())
    if (reclaim !== undefined) {
      try {
        if (!sameAbandonedMatch(lockPath, staleMs, expected)) return undefined
        try { unlinkSync(lockPath) } catch {}
        return tryAcquireExclusiveFile(lockPath, meta())
      } finally {
        if (!sameAbandonedMatch(lockPath, staleMs, expected)) {
          for (const dead of deadSlots) {
            if (sameAbandonedMatch(dead.path, staleMs, dead.info)) {
              try { unlinkSync(dead.path) } catch {}
            }
          }
        }
        reclaim.release()
      }
    }

    const slotStale = abandonedLockInfoSync(slotPath, staleMs)
    if (slotStale === undefined) return undefined
    deadSlots.push({ path: slotPath, info: slotStale })
  }
  return undefined
}

async function acquireFallbackLock(
  lockPath: string,
  path: string,
  waitMs: number,
  retryMs: number,
  staleMs: number,
): Promise<HeldLock> {
  const startedAt = await currentProcessStartTime()
  const host = hostname()
  const deadline = Date.now() + waitMs
  let reclaims = 0

  for (;;) {
    const acquired = tryAcquireExclusiveFile(lockPath, {
      pid: process.pid,
      host,
      ...(startedAt === undefined ? {} : { startedAt }),
      token: randomUUID(),
      at: Date.now(),
    })
    if (acquired !== undefined) return acquired

    if (reclaims < 1 || Date.now() < deadline) {
      const stale = await abandonedLockInfo(lockPath, staleMs)
      if (stale !== undefined) {
        reclaims += 1
        const reclaimed = await tryReclaimAndAcquireAsync(lockPath, host, startedAt, staleMs, stale)
        if (reclaimed !== undefined) return reclaimed
      }
    }
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁` +
          `（${lockPath}；${holderOf(lockPath)}）——${path} 本次没有写。`,
      )
    }
    await sleepAsync(retryMs)
  }
}

function acquireFallbackLockSync(
  lockPath: string,
  path: string,
  waitMs: number,
  retryMs: number,
  staleMs: number,
): HeldLock {
  const startedAt = readProcStartTimeSync(process.pid)
  const host = hostname()
  const deadline = Date.now() + waitMs
  let reclaims = 0

  for (;;) {
    const acquired = tryAcquireExclusiveFile(lockPath, {
      pid: process.pid,
      host,
      ...(startedAt === undefined ? {} : { startedAt }),
      token: randomUUID(),
      at: Date.now(),
    })
    if (acquired !== undefined) return acquired

    if (reclaims < 1 || Date.now() < deadline) {
      const stale = abandonedLockInfoSync(lockPath, staleMs)
      if (stale !== undefined) {
        reclaims += 1
        const reclaimed = tryReclaimAndAcquireSync(lockPath, host, startedAt, staleMs, stale)
        if (reclaimed !== undefined) return reclaimed
      }
    }
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁` +
          `（${lockPath}；${holderOf(lockPath)}）——${path} 本次没有写。`,
      )
    }
    sleepSync(retryMs)
  }
}

type LockInspection =
  | { readonly kind: 'keep' }
  | { readonly kind: 'abandoned'; readonly fingerprint: string; readonly dev: bigint; readonly ino: bigint }
  | {
      readonly kind: 'check-pid'
      readonly pid: number
      readonly startedAt?: number
      readonly fingerprint: string
      readonly dev: bigint
      readonly ino: bigint
    }

/**
 * 通过 `O_NOFOLLOW` fd 原子读取元数据与正文并生成内容指纹：
 * 超过 `staleMs` 的空文件或坏 JSON 属于崩溃残骸，允许按指纹互斥回收；
 * 未超 `staleMs` 的一律保留，避免误删另一进程刚建好尚未落盘正文的锁。
 */
function inspectAbandonedLock(lockPath: string, staleMs: number): LockInspection {
  let fd: number
  try {
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ELOOP') return { kind: 'keep' }
    return { kind: 'keep' }
  }
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!info.isFile()) return { kind: 'keep' }
    const mtimeMs = Number(info.mtimeNs / 1_000_000n)
    if (Date.now() - mtimeMs <= staleMs) return { kind: 'keep' }
    const text = readFileSync(fd, 'utf8')
    const fingerprint = createHash('sha256')
      .update(`${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${text}`)
      .digest('hex')
      .slice(0, 16)

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { kind: 'abandoned', fingerprint, dev: info.dev, ino: info.ino }
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { kind: 'abandoned', fingerprint, dev: info.dev, ino: info.ino }
    }

    const record = parsed as { pid?: unknown; host?: unknown; startedAt?: unknown }
    if (typeof record.host === 'string' && record.host !== hostname()) return { kind: 'keep' }
    if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) {
      return { kind: 'abandoned', fingerprint, dev: info.dev, ino: info.ino }
    }

    return {
      kind: 'check-pid',
      pid: record.pid,
      ...(typeof record.startedAt === 'number' && Number.isFinite(record.startedAt)
        ? { startedAt: record.startedAt }
        : {}),
      fingerprint,
      dev: info.dev,
      ino: info.ino,
    }
  } catch {
    return { kind: 'keep' }
  } finally {
    try { closeSync(fd) } catch {}
  }
}

async function abandonedLockInfo(lockPath: string, staleMs: number): Promise<AbandonedInfo | undefined> {
  const inspected = inspectAbandonedLock(lockPath, staleMs)
  if (inspected.kind === 'keep') return undefined
  const info: AbandonedInfo = { fingerprint: inspected.fingerprint, dev: inspected.dev, ino: inspected.ino }
  if (inspected.kind === 'abandoned') return info
  if (!isAlive(inspected.pid)) return info
  if (inspected.startedAt === undefined) return undefined
  const currentStartedAt = readProcStartTimeSync(inspected.pid) ?? (await startTimeOf(inspected.pid))
  if (currentStartedAt === undefined) return !isAlive(inspected.pid) ? info : undefined
  return !sameProcess({ startedAt: inspected.startedAt }, currentStartedAt) ? info : undefined
}

function abandonedLockInfoSync(lockPath: string, staleMs: number): AbandonedInfo | undefined {
  const inspected = inspectAbandonedLock(lockPath, staleMs)
  if (inspected.kind === 'keep') return undefined
  const info: AbandonedInfo = { fingerprint: inspected.fingerprint, dev: inspected.dev, ino: inspected.ino }
  if (inspected.kind === 'abandoned') return info
  if (!isAlive(inspected.pid)) return info
  if (inspected.startedAt === undefined) return undefined
  const currentStartedAt = readProcStartTimeSync(inspected.pid)
  if (currentStartedAt === undefined) return !isAlive(inspected.pid) ? info : undefined
  return !sameProcess({ startedAt: inspected.startedAt }, currentStartedAt) ? info : undefined
}

/** 那个进程还在不在——`kill(pid, 0)` 不发信号，只问道（`ESRCH` ＝查无此人）。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH'
  }
}

/** 锁的持有者（报错时说得具体些）——读不出来就如实说读不出来。 */
function holderOf(lockPath: string): string {
  try {
    const said = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; at?: number }
    const since = said.at === undefined ? '' : `，${new Date(said.at).toISOString()} 起`
    return `持锁的是进程 ${said.pid ?? '(未记)'}${since}`
  } catch {
    return '锁文件读不出持有者（形态不对）——确认没有别的 magic 在跑就把它删掉'
  }
}
