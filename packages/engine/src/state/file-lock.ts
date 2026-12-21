import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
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

/** 授权、配置与缓存的短文件写入共用同一锁协议；Darwin 上与 Swift `SettingsFile.swift` 共用内核 `O_EXLOCK`。 */
export async function acquireFileLock(path: string, opts?: FileLockOptions): Promise<HeldLock> {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS
  const retryMs = opts?.retryMs ?? LOCK_RETRY_MS
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS
  const lockPath = resolveLockPath(path, opts?.canonical ?? true)
  if (process.platform === 'darwin') {
    return acquireExlock(lockPath, path, waitMs, retryMs)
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

const SYNC_SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

let selfStartedAt: Promise<number | undefined> | undefined

function currentProcessStartTime(): Promise<number | undefined> {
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
  if (canonical) return `${canonicalPath(path)}${LOCK_SUFFIX}`
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  return `${path}${LOCK_SUFFIX}`
}

/**
 * **按规范化文件路径**算锁键（不是字符串路径）。
 *
 * 三层规范化，各自治一种「同一个文件、两个写法」：
 * ① 目录建出来（锁要落在目录里）→ ② 目录取 `realpath`（`/tmp` 与 `/private/tmp`、
 * 符号链接的目录、`..` 绕路都是同一处）→ ③ 文件若**已存在**再取它的 `realpath`
 * （文件本身是符号链接时，两个指向它的写法也锁在同一把锁上）。
 */
function canonicalPath(path: string): string {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  let realDir: string
  try {
    realDir = realpathSync(dir)
  } catch {
    realDir = resolve(dir) // 目录都读不动＝后面那一步自己会响亮地失败，不在这里替它报
  }

  const target = join(realDir, basename(path))
  try {
    return realpathSync(target)
  } catch {
    return target
  }
}

type ExlockAttempt =
  | { readonly kind: 'acquired'; readonly lock: HeldLock }
  | { readonly kind: 'busy' }
  | { readonly kind: 'retry' }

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

  try {
    const opened = fstatSync(fd)
    const onDisk = lstatSync(lockPath)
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
        // 先在仍持有 O_EXLOCK 时 unlink 再 close，避免删掉后来者新建的同路径锁文件。
        try { unlinkSync(lockPath) } catch {}
        try { closeSync(fd) } catch {}
      },
    },
  }
}

async function acquireExlock(lockPath: string, path: string, waitMs: number, retryMs: number): Promise<HeldLock> {
  const deadline = Date.now() + waitMs
  for (;;) {
    const attempt = tryAcquireExlock(lockPath)
    if (attempt.kind === 'acquired') return attempt.lock
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁（${lockPath}）——${path} 本次没有写。`,
      )
    }
    if (attempt.kind === 'retry') continue
    await sleepAsync(retryMs)
  }
}

function acquireExlockSync(lockPath: string, path: string, waitMs: number, retryMs: number): HeldLock {
  const deadline = Date.now() + waitMs
  for (;;) {
    const attempt = tryAcquireExlock(lockPath)
    if (attempt.kind === 'acquired') return attempt.lock
    if (Date.now() >= deadline) {
      throw new FileLockTimeoutError(
        `文件正被另一个进程写着，等了 ${waitMs} 毫秒仍拿不到独占锁（${lockPath}）——${path} 本次没有写。`,
      )
    }
    if (attempt.kind === 'retry') continue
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

  try {
    writeSync(fd, `${JSON.stringify(payload)}\n`)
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
      try {
        const current = JSON.parse(readFileSync(lockPath, 'utf8')) as { token?: unknown }
        if (current.token === payload.token) unlinkSync(lockPath)
      } catch {
        // 已不在或已被清理——不把释放变成二次失败
      }
    },
  }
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
      startedAt,
      token: randomUUID(),
      at: Date.now(),
    })
    if (acquired !== undefined) return acquired

    if ((reclaims < 1 || Date.now() < deadline) && await isAbandoned(lockPath, staleMs)) {
      reclaims += 1
      try { unlinkSync(lockPath) } catch {}
      continue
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
  const host = hostname()
  const deadline = Date.now() + waitMs
  let reclaims = 0

  for (;;) {
    const acquired = tryAcquireExclusiveFile(lockPath, {
      pid: process.pid,
      host,
      token: randomUUID(),
      at: Date.now(),
    })
    if (acquired !== undefined) return acquired

    if ((reclaims < 1 || Date.now() < deadline) && isAbandonedSync(lockPath, staleMs)) {
      reclaims += 1
      try { unlinkSync(lockPath) } catch {}
      continue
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
  | { readonly kind: 'abandoned' }
  | { readonly kind: 'check-pid'; readonly pid: number; readonly startedAt?: number }

/**
 * 分离 `statSync`（`ENOENT` 仅表示刚放开，不得删）与正文解析：
 * 超过 `staleMs` 的空文件或坏 JSON 属于崩溃残骸，允许回收；
 * 未超 `staleMs` 的一律保留，避免误删另一进程刚建好尚未落盘正文的锁。
 */
function inspectAbandonedLock(lockPath: string, staleMs: number): LockInspection {
  let mtimeMs: number
  try {
    mtimeMs = statSync(lockPath).mtimeMs
  } catch (error) {
    if (isMissing(error)) return { kind: 'keep' }
    throw error
  }

  if (Date.now() - mtimeMs <= staleMs) return { kind: 'keep' }

  let text: string
  try {
    text = readFileSync(lockPath, 'utf8')
  } catch {
    return { kind: 'keep' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'abandoned' }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'abandoned' }
  }

  const record = parsed as { pid?: unknown; host?: unknown; startedAt?: unknown }
  if (typeof record.host === 'string' && record.host !== hostname()) return { kind: 'keep' }
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) {
    return { kind: 'abandoned' }
  }

  return {
    kind: 'check-pid',
    pid: record.pid,
    ...(typeof record.startedAt === 'number' && Number.isFinite(record.startedAt)
      ? { startedAt: record.startedAt }
      : {}),
  }
}

async function isAbandoned(lockPath: string, staleMs: number): Promise<boolean> {
  const inspected = inspectAbandonedLock(lockPath, staleMs)
  if (inspected.kind === 'keep') return false
  if (inspected.kind === 'abandoned') return true
  if (!isAlive(inspected.pid)) return true
  if (inspected.startedAt === undefined) return false
  const currentStartedAt = await startTimeOf(inspected.pid)
  if (currentStartedAt === undefined) return !isAlive(inspected.pid)
  return !sameProcess({ startedAt: inspected.startedAt }, currentStartedAt)
}

function isAbandonedSync(lockPath: string, staleMs: number): boolean {
  const inspected = inspectAbandonedLock(lockPath, staleMs)
  if (inspected.kind === 'keep') return false
  if (inspected.kind === 'abandoned') return true
  return !isAlive(inspected.pid)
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
