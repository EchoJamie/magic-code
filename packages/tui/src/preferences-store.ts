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
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import {
  PREFERENCES_FILE_NAME,
  applyPreferencesPatch,
  formatPreferencesPatchSummary,
  parsePreferences,
  type PreferencesPatch,
  type UserPreferences,
} from '@magic/protocol'

export type PreferencesReadResult =
  | {
      readonly ok: true
      readonly path: string
      readonly preferences: UserPreferences
      readonly stamp: string | null
    }
  | {
      readonly ok: false
      readonly path: string
      readonly error: string
    }

export type PreferencesUpdateResult =
  | {
      readonly ok: true
      readonly preferences: UserPreferences
      readonly stamp: string | undefined
      readonly note: string
    }
  | {
      readonly ok: false
      readonly preferences?: UserPreferences
      readonly reason: string
      readonly note: string
    }

export type PreferencesPort = {
  readonly path: string
  readonly read: () => PreferencesReadResult
  readonly update: (patch: PreferencesPatch) => Promise<PreferencesUpdateResult>
  readonly watch?: (
    onChange: (preferences: UserPreferences, stamp: string | null) => void,
    onError?: (error: string) => void,
  ) => () => void
}

type HeldLock = { readonly release: () => void }

type LockOptions = {
  readonly waitMs?: number
  readonly retryMs?: number
  readonly staleMs?: number
}

const LOCK_SUFFIX = '.lock'
const LOCK_WAIT_MS = 1_000
const LOCK_RETRY_MS = 2
const LOCK_STALE_MS = 10_000
const DEFAULT_WATCH_DEBOUNCE_MS = 30
const DEFAULT_WATCH_POLL_MS = 500
const MAX_SYMLINK_HOPS = 40
const MAX_SELF_STAMPS = 32
const MAX_WATCH_READ_RETRIES = 5
const MID_READ_CHANGED_ERROR = '偏好文件在读取期间已改变，请重新读取'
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

/** 与 `SettingsFile.swift` 及 Engine `configStamp` 完全一致的文件指纹。 */
export function preferencesStamp(path: string): string | null {
  try {
    const real = realpathSync(path)
    const stat = statSync(real, { bigint: true })
    return `${real}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`
  } catch {
    return null
  }
}

const WATCH_ERROR_STAMP_PREFIX = '\0err:'

function observeWatchStamp(path: string): string | null {
  try {
    const real = realpathSync(path)
    const stat = statSync(real, { bigint: true })
    return `${real}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`
  } catch (error) {
    if (isMissing(error)) return null
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'ERR'
    return `${WATCH_ERROR_STAMP_PREFIX}${code}`
  }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

function isLockBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EAGAIN' || code === 'EWOULDBLOCK'
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

const PROCESS_START_TOLERANCE_MS = 1_100
let selfStartedAt: Promise<number | undefined> | undefined

async function startTimeOf(pid: number): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  const procTime = readProcStartTimeSync(pid)
  if (procTime !== undefined) return procTime
  let out: Uint8Array
  try {
    const done = Bun.spawn(['/bin/ps', '-o', 'lstart=', '-p', String(pid)], {
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    })
    const output = new Response(done.stdout).arrayBuffer()
    if ((await done.exited) !== 0) return undefined
    out = new Uint8Array(await output)
  } catch {
    return undefined
  }
  const text = new TextDecoder().decode(out).trim()
  if (text === '') return undefined
  const at = Date.parse(`${text} UTC`)
  return Number.isFinite(at) ? at : undefined
}

function currentProcessStartTime(): Promise<number | undefined> {
  return (selfStartedAt ??= startTimeOf(process.pid))
}

function sameProcess(
  recorded: { readonly startedAt: number | undefined },
  now: number | undefined,
): boolean {
  if (recorded.startedAt === undefined || now === undefined) return false
  return Math.abs(recorded.startedAt - now) <= PROCESS_START_TOLERANCE_MS
}

/** 逐段 POSIX 符号链接展开（零 `mkdirSync` 副作用，不提前折叠 `..`），并归一化已存在前缀的大小写与 firmlink。 */
function canonicalizePath(inputPath: string): string {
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
      throw new Error(`偏好文件正被另一个进程写入，等了 ${waitMs} 毫秒仍拿不到独占锁（${path}）`)
    }
    if (attempt.kind === 'retry' && immediateRetries < 1) {
      immediateRetries += 1
      continue
    }
    immediateRetries = 0
    await sleepAsync(retryMs)
  }
}

type FallbackLockMetadata = {
  readonly pid: number
  readonly host: string
  readonly startedAt?: number
  readonly token: string
  readonly at: number
}

function tryAcquireExclusiveFile(lockPath: string, payload: FallbackLockMetadata): HeldLock | undefined {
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
        // 锁已不存在或已被回收
      } finally {
        if (checkFd !== undefined) {
          try { closeSync(checkFd) } catch {}
        }
      }
    },
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH'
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

type AbandonedInfo = {
  readonly fingerprint: string
  readonly dev: bigint
  readonly ino: bigint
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
      throw new Error(`偏好文件正被另一个进程写入，等了 ${waitMs} 毫秒仍拿不到独占锁（${path}）`)
    }
    if (attempt.kind === 'retry' && immediateRetries < 1) {
      immediateRetries += 1
      continue
    }
    immediateRetries = 0
    await sleepAsync(retryMs)
  }
}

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

async function tryReclaimAndAcquire(
  lockPath: string,
  host: string,
  startedAt: number | undefined,
  staleMs: number,
  expected: AbandonedInfo,
): Promise<HeldLock | undefined> {
  const meta = (): FallbackLockMetadata => ({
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
        const reclaimed = await tryReclaimAndAcquire(lockPath, host, startedAt, staleMs, stale)
        if (reclaimed !== undefined) return reclaimed
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`偏好文件正被另一个进程写入，等了 ${waitMs} 毫秒仍拿不到独占锁（${path}）`)
    }
    await sleepAsync(retryMs)
  }
}

async function acquirePreferencesLockForTarget(
  lockedTarget: string,
  displayPath: string,
  opts?: LockOptions,
): Promise<HeldLock> {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS
  const retryMs = opts?.retryMs ?? LOCK_RETRY_MS
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS
  mkdirSync(dirname(lockedTarget), { recursive: true, mode: 0o700 })
  const lockPath = `${lockedTarget}${LOCK_SUFFIX}`
  if (process.platform === 'darwin') {
    return acquireExlock(lockPath, displayPath, waitMs, retryMs)
  }
  if (process.platform === 'linux') {
    const flockApi = linuxFlock()
    if (flockApi !== null && probeFlockSupport(dirname(lockPath), flockApi)) {
      const locked = await acquireFlock(lockPath, displayPath, waitMs, retryMs, flockApi)
      if (locked !== null) return locked
    }
  }
  return acquireFallbackLock(lockPath, displayPath, waitMs, retryMs, staleMs)
}

/** Darwin 上与 Swift 共用 `O_EXLOCK`，Linux 优先 `flock(2)`，其余回退 `wx` + 同步复核回收。 */
export async function acquirePreferencesLock(path: string, opts?: LockOptions): Promise<HeldLock> {
  return acquirePreferencesLockForTarget(canonicalizePath(path), path, opts)
}

type RawRead =
  | { readonly ok: true; readonly raw: Record<string, unknown>; readonly existed: boolean }
  | { readonly ok: false; readonly reason: string; readonly existed: boolean }

function readRawObject(path: string): RawRead {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissing(error)) return { ok: true, raw: {}, existed: false }
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `读不到偏好文件（${reason}）`, existed: false }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: '偏好文件不是合法 JSON——请先修好它再改', existed: true }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: '偏好配置根须是对象', existed: true }
  }
  return { ok: true, raw: parsed as Record<string, unknown>, existed: true }
}

/** 创建客户端本机 `preferences.json` 读写与热同步存储（串行写队列 + 0o600 原子替换 + 父目录多路复用监听）。 */
export function createPreferencesStore(input: {
  readonly magicBase: string
  readonly path?: string | undefined
  readonly watchDebounceMs?: number | undefined
  readonly watchPollMs?: number | undefined
}): PreferencesPort {
  const path = input.path ?? join(input.magicBase, PREFERENCES_FILE_NAME)
  const debounceMs = input.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS
  const pollMs = input.watchPollMs ?? DEFAULT_WATCH_POLL_MS
  let writeQueue: Promise<void> = Promise.resolve()
  let lastObservedStamp: string | null | undefined
  const selfTransitions = new Map<string, string | null>()

  const recordSelfTransition = (afterStamp: string, beforeStamp: string | null): void => {
    if (selfTransitions.has(afterStamp)) selfTransitions.delete(afterStamp)
    while (selfTransitions.size >= MAX_SELF_STAMPS) {
      const oldest = selfTransitions.keys().next().value
      if (oldest === undefined) break
      selfTransitions.delete(oldest)
    }
    selfTransitions.set(afterStamp, beforeStamp)
  }

  const isPureSelfTransition = (fromStamp: string | null, toStamp: string | null): boolean => {
    if (toStamp === null) return false
    let cursor: string | null = toStamp
    let steps = 0
    while (cursor !== null && steps < MAX_SELF_STAMPS) {
      if (!selfTransitions.has(cursor)) return false
      const prev: string | null = selfTransitions.get(cursor)!
      if (prev === fromStamp) return true
      cursor = prev
      steps += 1
    }
    return false
  }

  type ReadAttempt = {
    readonly result: PreferencesReadResult
    readonly verifiedStamp: string | null | undefined
  }

  const readOnce = (): ReadAttempt => {
    const watchStamp = observeWatchStamp(path)
    const stamp = watchStamp !== null && watchStamp.startsWith(WATCH_ERROR_STAMP_PREFIX) ? null : watchStamp
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (isMissing(error)) {
        if (watchStamp !== null && observeWatchStamp(path) !== null) {
          return { result: { ok: false, path, error: MID_READ_CHANGED_ERROR }, verifiedStamp: undefined }
        }
        return { result: { ok: true, path, preferences: {}, stamp: null }, verifiedStamp: null }
      }
      const afterWatchStamp = observeWatchStamp(path)
      if (watchStamp === null || afterWatchStamp !== watchStamp) {
        return { result: { ok: false, path, error: MID_READ_CHANGED_ERROR }, verifiedStamp: undefined }
      }
      const reason = error instanceof Error ? error.message : String(error)
      return { result: { ok: false, path, error: `读不到偏好文件（${reason}）` }, verifiedStamp: watchStamp }
    }

    if (stamp === null || preferencesStamp(path) !== stamp) {
      return { result: { ok: false, path, error: MID_READ_CHANGED_ERROR }, verifiedStamp: undefined }
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        result: { ok: false, path, error: `偏好文件不是合法 JSON，请修复文件后重新读取（${path}）` },
        verifiedStamp: stamp,
      }
    }

    try {
      const validated = parsePreferences(parsed, path)
      return { result: { ok: true, path, preferences: validated.preferences, stamp }, verifiedStamp: stamp }
    } catch (error) {
      return {
        result: { ok: false, path, error: error instanceof Error ? error.message : String(error) },
        verifiedStamp: stamp,
      }
    }
  }

  const read = (): PreferencesReadResult => {
    let attempt = readOnce()
    for (let retry = 0; retry < 2 && !attempt.result.ok && attempt.result.error === MID_READ_CHANGED_ERROR; retry += 1) {
      attempt = readOnce()
    }
    if (attempt.verifiedStamp !== undefined) {
      lastObservedStamp = attempt.verifiedStamp
    }
    return attempt.result
  }

  const failureResult = (summary: string, reason: string): PreferencesUpdateResult => {
    const current = read()
    return {
      ok: false,
      ...(current.ok ? { preferences: current.preferences } : {}),
      reason,
      note: `${summary}没改成——${reason}`,
    }
  }

  const updateUnlocked = async (patch: PreferencesPatch): Promise<PreferencesUpdateResult> => {
    const summary = formatPreferencesPatchSummary(patch) || '偏好'
    const patchCheck = applyPreferencesPatch({}, patch, path)
    if (!patchCheck.ok) return failureResult(summary, patchCheck.reason)

    // 加锁前先做只读预检，避免损坏文件在只读目录误报锁错误或替悬空符号链接建父目录。
    const preRead = readRawObject(path)
    if (!preRead.ok) return failureResult(summary, preRead.reason)
    try {
      parsePreferences(preRead.raw, path)
    } catch (error) {
      const reason = error instanceof Error ? error.message : '偏好文件损坏，请先修复后再修改'
      return failureResult(summary, reason)
    }
    const prePatched = applyPreferencesPatch(preRead.raw, patch, path)
    if (!prePatched.ok) return failureResult(summary, prePatched.reason)

    let lockedTarget: string
    try {
      lockedTarget = canonicalizePath(path)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return failureResult(summary, `写不进偏好文件（${reason}）`)
    }

    let lock: HeldLock
    try {
      lock = await acquirePreferencesLockForTarget(lockedTarget, path)
    } catch (error) {
      const reason = error instanceof Error ? error.message : '偏好文件正在写入或不可写，请稍后重试'
      return failureResult(summary, reason)
    }

    const sameTarget = (): boolean => {
      try {
        return canonicalizePath(path) === lockedTarget
      } catch {
        return false
      }
    }

    let failureReason: string | undefined
    let savedResult: PreferencesUpdateResult | undefined
    try {
      let preStamp: string | null = null
      let raw: RawRead = { ok: false, reason: MID_READ_CHANGED_ERROR, existed: false }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const targetBefore = sameTarget()
        const before = preferencesStamp(lockedTarget)
        const readTry = readRawObject(lockedTarget)
        const after = preferencesStamp(lockedTarget)
        const targetAfter = sameTarget()
        if (!targetBefore || !targetAfter) {
          raw = { ok: false, reason: '偏好文件路径指向已改变，请重试保存', existed: false }
          break
        }
        if (before === after && !(readTry.existed && before === null)) {
          preStamp = before
          raw = readTry
          break
        }
      }
      if (!raw.ok) {
        failureReason = raw.reason
      } else {
        let existingValid = true
        try {
          parsePreferences(raw.raw, path)
        } catch (error) {
          failureReason = error instanceof Error ? error.message : '偏好文件损坏，请先修复后再修改'
          existingValid = false
        }
        if (existingValid) {
          const patched = applyPreferencesPatch(raw.raw, patch, path)
          if (!patched.ok) {
            failureReason = patched.reason
          } else {
            let tempStat: { readonly dev: bigint; readonly ino: bigint; readonly mtimeNs: bigint; readonly size: bigint } | undefined
            try {
              mkdirSync(dirname(lockedTarget), { recursive: true, mode: 0o700 })
              const temp = `${lockedTarget}.tmp-${process.pid}-${randomUUID()}`
              try {
                writeFileSync(temp, `${JSON.stringify(patched.raw, null, 2)}\n`, {
                  encoding: 'utf8',
                  mode: 0o600,
                  flag: 'wx',
                })
                tempStat = statSync(temp, { bigint: true })
                if (!sameTarget() || preferencesStamp(lockedTarget) !== preStamp) {
                  try { rmSync(temp, { force: true }) } catch {}
                  failureReason = '偏好文件已被外部修改，请重试保存'
                } else {
                  renameSync(temp, lockedTarget)
                }
              } catch (error) {
                try { rmSync(temp, { force: true }) } catch {}
                throw error
              }
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              failureReason = `写不进偏好文件（${reason}）`
            }

            if (failureReason === undefined && tempStat !== undefined) {
              // 释放锁前按 (dev, ino, mtimeNs, size) 全量复核；不一致或路径重定向时不污染 lastObservedStamp，也不抑制外部指纹。
              let stamp: string | undefined
              try {
                const realAfter = realpathSync(lockedTarget)
                const afterStat = statSync(realAfter, { bigint: true })
                if (
                  afterStat.dev === tempStat.dev &&
                  afterStat.ino === tempStat.ino &&
                  afterStat.mtimeNs === tempStat.mtimeNs &&
                  afterStat.size === tempStat.size
                ) {
                  stamp = `${realAfter}:${afterStat.dev}:${afterStat.ino}:${afterStat.mtimeNs}:${afterStat.ctimeNs}:${afterStat.size}`
                  if (sameTarget()) {
                    recordSelfTransition(stamp, preStamp)
                    if (
                      lastObservedStamp === undefined ||
                      lastObservedStamp === preStamp ||
                      isPureSelfTransition(lastObservedStamp, stamp)
                    ) {
                      lastObservedStamp = stamp
                    }
                    for (const sub of subscribers) {
                      if (!sub.closed && (sub.lastStamp === preStamp || isPureSelfTransition(sub.lastStamp, stamp))) {
                        sub.lastStamp = stamp
                      }
                    }
                  }
                }
              } catch {
                stamp = undefined
              }
              savedResult = {
                ok: true,
                preferences: patched.preferences,
                stamp,
                note: `已更新：${summary}`,
              }
            }
          }
        }
      }
    } finally {
      lock.release()
    }

    if (savedResult !== undefined) return savedResult
    return failureResult(summary, failureReason ?? '偏好文件写入失败')
  }

  const update = (patch: PreferencesPatch): Promise<PreferencesUpdateResult> => {
    const run = writeQueue.then(() => updateUnlocked(patch))
    writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  type Subscriber = {
    readonly onChange: (preferences: UserPreferences, stamp: string | null) => void
    readonly onError?: (error: string) => void
    lastStamp: string | null
    closed: boolean
  }

  type WatchedDir = {
    readonly watcher: ReturnType<typeof watch>
    readonly dev: bigint
    readonly ino: bigint
    names: Set<string>
    stableTimer?: ReturnType<typeof setTimeout> | undefined
  }

  const subscribers = new Set<Subscriber>()
  const primaryDir = dirname(path)
  const watchedDirs = new Map<string, WatchedDir>()
  let watchTimer: ReturnType<typeof setTimeout> | undefined
  let dirRetryTimer: ReturnType<typeof setTimeout> | undefined
  let dirRetryDeadline = 0
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let retryCount = 0
  let watchGeneration = 0

  const safeNotifyError = (sub: Subscriber, error: string): void => {
    try {
      sub.onError?.(error)
    } catch {}
  }

  const safeNotifyChange = (sub: Subscriber, prefs: UserPreferences, stamp: string | null): void => {
    try {
      sub.onChange(prefs, stamp)
    } catch {}
  }

  const notifyWatchError = (error: string): void => {
    for (const sub of [...subscribers]) {
      if (!sub.closed) safeNotifyError(sub, error)
    }
  }

  const scheduleCheck = (delayMs: number): void => {
    if (subscribers.size === 0) return
    if (watchTimer !== undefined) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = undefined
      deliverChange({ advanceDirRetry: false })
    }, delayMs)
    watchTimer.unref?.()
  }

  const scheduleDirRetryAt = (targetTime: number, exact = false): void => {
    if (subscribers.size === 0) return
    if (dirRetryTimer !== undefined && !exact && targetTime >= dirRetryDeadline) return
    if (dirRetryTimer !== undefined && exact && targetTime === dirRetryDeadline) return
    if (dirRetryTimer !== undefined) clearTimeout(dirRetryTimer)
    dirRetryDeadline = targetTime
    const delayMs = Math.max(1, targetTime - Date.now())
    dirRetryTimer = setTimeout(() => {
      dirRetryTimer = undefined
      dirRetryDeadline = 0
      deliverChange({ advanceDirRetry: true })
    }, delayMs)
    dirRetryTimer.unref?.()
  }

  const watchNameKey = (name: string): string => (process.platform === 'darwin' ? name.toLowerCase() : name)

  const errorDirKey = (dir: string): string => {
    try { return realpathSync(dir) } catch {}
    try { return canonicalizePath(dir) } catch {}
    const suffix: string[] = []
    let current = dir
    for (;;) {
      const parent = dirname(current)
      if (parent === current) break
      suffix.unshift(basename(current))
      current = parent
      try {
        return join(realpathSync(current), ...suffix)
      } catch {}
    }
    return dir
  }

  const clearDirErrorState = (realDir: string): void => {
    dirErrorState.delete(realDir)
    missingDirRetryAt.delete(realDir)
    for (const key of [...dirErrorState.keys()]) {
      try {
        if (realpathSync(key) === realDir) dirErrorState.delete(key)
      } catch {}
    }
    for (const key of [...missingDirRetryAt.keys()]) {
      try {
        if (realpathSync(key) === realDir) missingDirRetryAt.delete(key)
      } catch {}
    }
  }

  const collectWatchSpecs = (inputPath: string): {
    readonly specs: Map<string, Set<string>>
    readonly failedDirs: readonly { readonly dir: string; readonly error: unknown }[]
    readonly traversalErrors: readonly { readonly dir: string; readonly parent: string; readonly error: unknown }[]
  } => {
    const specs = new Map<string, Set<string>>()
    const failedDirs: Array<{ readonly dir: string; readonly error: unknown }> = []
    const seenFailedDirs = new Set<string>()
    const traversalErrors: Array<{ readonly dir: string; readonly parent: string; readonly error: unknown }> = []
    const seenTraversalKeys = new Set<string>()
    const recordFailedDir = (dir: string, error: unknown): void => {
      const key = errorDirKey(dir)
      if (!seenFailedDirs.has(key)) {
        seenFailedDirs.add(key)
        failedDirs.push({ dir: key, error })
      }
    }
    const recordTraversalError = (target: string, error: unknown): void => {
      const key = errorDirKey(target)
      if (!seenTraversalKeys.has(key)) {
        seenTraversalKeys.add(key)
        traversalErrors.push({ dir: key, parent: errorDirKey(dirname(target)), error })
      }
    }
    const addSpec = (targetPath: string): void => {
      let current = targetPath
      for (;;) {
        const parent = dirname(current)
        const child = basename(current)
        let parentExists = false
        try {
          parentExists = statSync(parent).isDirectory()
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
            parentExists = false
          } else {
            recordFailedDir(parent, error)
            break
          }
        }
        if (parentExists) {
          try {
            const realParent = realpathSync(parent)
            let names = specs.get(realParent)
            if (names === undefined) {
              names = new Set<string>()
              specs.set(realParent, names)
            }
            names.add(watchNameKey(child))
          } catch (error) {
            recordFailedDir(parent, error)
          }
          break
        }
        if (parent === current) break
        current = parent
      }
    }

    addSpec(inputPath)
    const DARWIN_SYSTEM_ROOT_LINKS = new Set(['/var', '/tmp', '/etc'])
    const startPath = isAbsolute(inputPath) ? inputPath : `${process.cwd()}/${inputPath}`
    let queue = startPath.split('/').filter(Boolean)
    let built = '/'
    let hops = 0
    let unresolved = false
    while (queue.length > 0) {
      const part = queue.shift()!
      if (part === '.') continue
      if (part === '..') {
        if (unresolved) break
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
      try {
        const stat = lstatSync(next)
        isLink = stat.isSymbolicLink()
        isDir = stat.isDirectory()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
          recordTraversalError(next, error)
        }
        unresolved = true
        built = next
        continue
      }
      if (isLink) {
        if (hops < MAX_SYMLINK_HOPS) {
          if (dirname(next) !== '/' || !(process.platform === 'darwin' && DARWIN_SYSTEM_ROOT_LINKS.has(next))) {
            addSpec(next)
          }
          let linkTarget: string
          try {
            linkTarget = readlinkSync(next)
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code
            if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
              recordTraversalError(next, error)
            }
            unresolved = true
            built = next
            continue
          }
          hops += 1
          const targetParts = linkTarget.split('/').filter(Boolean)
          if (linkTarget.startsWith('/')) built = '/'
          queue = [...targetParts, ...queue]
          continue
        }
        unresolved = true
        built = next
        break
      }
      if (queue.length > 0 && !isDir) {
        unresolved = true
        built = next
        break
      }
      built = next
    }
    addSpec(built)
    return { specs, failedDirs, traversalErrors }
  }

  const dirErrorState = new Map<string, { retries: number; lastError?: string; nextRetryAt: number }>()
  const missingDirRetryAt = new Map<string, number>()

  const closeWatchedDir = (dir: string): void => {
    const entry = watchedDirs.get(dir)
    if (entry === undefined) return
    watchedDirs.delete(dir)
    if (entry.stableTimer !== undefined) {
      clearTimeout(entry.stableTimer)
      entry.stableTimer = undefined
    }
    try { entry.watcher.close() } catch {}
  }

  const closeAllWatchers = (): void => {
    if (watchTimer !== undefined) {
      clearTimeout(watchTimer)
      watchTimer = undefined
    }
    if (dirRetryTimer !== undefined) {
      clearTimeout(dirRetryTimer)
      dirRetryTimer = undefined
      dirRetryDeadline = 0
    }
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
    retryCount = 0
    watchGeneration += 1
    dirErrorState.clear()
    missingDirRetryAt.clear()
    for (const dir of [...watchedDirs.keys()]) closeWatchedDir(dir)
  }

  const recordDirWatchError = (dir: string, error: unknown, advanceRetry = true, now = Date.now()): number => {
    const key = errorDirKey(dir)
    const message = error instanceof Error ? error.message : String(error)
    const state = dirErrorState.get(key) ?? { retries: 0, nextRetryAt: 0 }
    dirErrorState.set(key, state)
    if (message !== state.lastError) {
      state.lastError = message
      notifyWatchError(message)
    }
    if (state.retries === 0 || (advanceRetry && now >= state.nextRetryAt)) {
      state.retries = Math.min(state.retries + 1, 6)
      const delay = Math.min(Math.max(debounceMs * 4, 100) * (2 ** (state.retries - 1)), 5_000)
      state.nextRetryAt = now + delay
    } else if (state.nextRetryAt <= now) {
      const delay = Math.min(Math.max(debounceMs * 4, 100) * (2 ** (state.retries - 1)), 5_000)
      state.nextRetryAt = now + delay
    }
    return state.nextRetryAt
  }

  const syncWatchers = (opts?: { readonly retryFailed?: boolean; readonly advanceRetry?: boolean; readonly eagerProbe?: boolean }): ReadonlySet<string> => {
    const failedMessages = new Set<string>()
    const advanceRetry = opts?.advanceRetry !== false
    if (subscribers.size === 0) {
      closeAllWatchers()
      return failedMessages
    }
    const gen = watchGeneration
    const now = Date.now()
    const baseRetryMs = Math.max(debounceMs * 4, 100)
    const { specs, failedDirs, traversalErrors } = collectWatchSpecs(path)
    for (const [dir, entry] of [...watchedDirs.entries()]) {
      const nextNames = specs.get(dir)
      if (nextNames === undefined) {
        closeWatchedDir(dir)
        continue
      }
      try {
        const info = statSync(dir, { bigint: true })
        if (info.dev !== entry.dev || info.ino !== entry.ino) {
          closeWatchedDir(dir)
          continue
        }
      } catch {
        closeWatchedDir(dir)
        continue
      }
      entry.names = nextNames
    }
    let earliestNextRetryAt: number | undefined
    const trackRetryAt = (due: number): void => {
      if (earliestNextRetryAt === undefined || due < earliestNextRetryAt) earliestNextRetryAt = due
    }
    const recordMissingDirRetry = (dir: string): number => {
      const key = errorDirKey(dir)
      const existing = missingDirRetryAt.get(key)
      const due = existing !== undefined && now < existing ? existing : now + baseRetryMs
      missingDirRetryAt.set(key, due)
      return due
    }
    if (opts?.retryFailed === true) {
      for (const failed of failedDirs) {
        if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
        if (isMissing(failed.error)) {
          trackRetryAt(recordMissingDirRetry(failed.dir))
        } else {
          const due = recordDirWatchError(failed.dir, failed.error, advanceRetry, now)
          if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
          failedMessages.add(failed.error instanceof Error ? failed.error.message : String(failed.error))
          trackRetryAt(due)
        }
      }
    }
    for (const [dir, names] of specs.entries()) {
      if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
      if (watchedDirs.has(dir)) continue
      if (opts?.retryFailed === true && opts?.eagerProbe !== true) {
        const key = errorDirKey(dir)
        const errState = dirErrorState.get(key)
        if (errState !== undefined && errState.retries > 0 && now < errState.nextRetryAt) {
          if (errState.lastError !== undefined) failedMessages.add(errState.lastError)
          trackRetryAt(errState.nextRetryAt)
          continue
        }
        const missDue = missingDirRetryAt.get(key)
        if (missDue !== undefined && now < missDue) {
          trackRetryAt(missDue)
          continue
        }
      }
      try {
        const info = statSync(dir, { bigint: true })
        const entry: WatchedDir = {
          watcher: undefined as unknown as ReturnType<typeof watch>,
          dev: info.dev,
          ino: info.ino,
          names,
        }
        const watcher = watch(dir, (_event, filename) => {
          if (watchedDirs.get(dir) !== entry || subscribers.size === 0) return
          if (filename != null && !entry.names.has(watchNameKey(filename.toString()))) return
          syncWatchers()
          scheduleCheck(debounceMs)
        })
        watcher.unref?.()
        watcher.on('error', (error) => {
          if (watchedDirs.get(dir) !== entry) return
          closeWatchedDir(dir)
          const errGen = watchGeneration
          const nextRetryAt = recordDirWatchError(dir, error)
          if (subscribers.size > 0 && watchGeneration === errGen && !watchedDirs.has(dir)) {
            scheduleDirRetryAt(nextRetryAt)
          }
        })
        ;(entry as { watcher: ReturnType<typeof watch> }).watcher = watcher
        watchedDirs.set(dir, entry)
        missingDirRetryAt.delete(dir)
        missingDirRetryAt.delete(errorDirKey(dir))
        const stableMs = Math.max(debounceMs * 8, 500)
        const stableTimer = setTimeout(() => {
          if (watchedDirs.get(dir) === entry) {
            entry.stableTimer = undefined
            clearDirErrorState(dir)
          }
        }, stableMs)
        stableTimer.unref?.()
        entry.stableTimer = stableTimer
      } catch (error) {
        if (opts?.retryFailed === true) {
          if (isMissing(error)) {
            trackRetryAt(recordMissingDirRetry(dir))
          } else {
            const due = recordDirWatchError(dir, error, advanceRetry, now)
            if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
            failedMessages.add(error instanceof Error ? error.message : String(error))
            trackRetryAt(due)
          }
        }
      }
    }
    if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
    const failedDirKeys = new Set(failedDirs.map((failed) => failed.dir))
    const activeTraversalErrors = traversalErrors.filter(
      (item) => watchedDirs.has(item.parent) && !failedDirKeys.has(item.dir),
    )
    if (opts?.retryFailed === true) {
      for (const item of activeTraversalErrors) {
        if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
        if (opts?.eagerProbe !== true) {
          const errState = dirErrorState.get(item.dir)
          if (errState !== undefined && errState.retries > 0 && now < errState.nextRetryAt) {
            if (errState.lastError !== undefined) failedMessages.add(errState.lastError)
            trackRetryAt(errState.nextRetryAt)
            continue
          }
        }
        const due = recordDirWatchError(item.dir, item.error, advanceRetry, now)
        if (subscribers.size === 0 || watchGeneration !== gen) return failedMessages
        failedMessages.add(item.error instanceof Error ? item.error.message : String(item.error))
        trackRetryAt(due)
      }
    }
    if (watchedDirs.size > 0) {
      const activeDirKeys = new Set<string>()
      for (const dir of specs.keys()) {
        activeDirKeys.add(dir)
        activeDirKeys.add(errorDirKey(dir))
      }
      for (const failed of failedDirs) {
        activeDirKeys.add(failed.dir)
        activeDirKeys.add(errorDirKey(failed.dir))
      }
      for (const item of activeTraversalErrors) {
        activeDirKeys.add(item.dir)
        activeDirKeys.add(errorDirKey(item.dir))
      }
      for (const key of [...dirErrorState.keys()]) {
        if (activeDirKeys.has(key)) continue
        let resolvedKey = key
        try { resolvedKey = realpathSync(key) } catch {}
        if (!activeDirKeys.has(resolvedKey)) {
          dirErrorState.delete(key)
        }
      }
      for (const key of [...missingDirRetryAt.keys()]) {
        if (activeDirKeys.has(key)) continue
        let resolvedKey = key
        try { resolvedKey = realpathSync(key) } catch {}
        if (!activeDirKeys.has(resolvedKey)) {
          missingDirRetryAt.delete(key)
        }
      }
    }
    if (earliestNextRetryAt !== undefined) {
      scheduleDirRetryAt(earliestNextRetryAt, opts?.retryFailed === true)
    } else if (opts?.retryFailed === true && dirRetryTimer !== undefined) {
      clearTimeout(dirRetryTimer)
      dirRetryTimer = undefined
      dirRetryDeadline = 0
    }
    return failedMessages
  }

  const deliverChange = (opts?: { readonly advanceDirRetry?: boolean }): void => {
    if (subscribers.size === 0) return
    const gen = watchGeneration
    syncWatchers({ retryFailed: true, advanceRetry: opts?.advanceDirRetry === true })
    if (subscribers.size === 0 || watchGeneration !== gen) return
    const stamp = observeWatchStamp(path)
    const staleSubs = [...subscribers].filter((sub) => !sub.closed && sub.lastStamp !== stamp)
    if (staleSubs.length === 0) {
      retryCount = 0
      return
    }
    const notifySubs: Subscriber[] = []
    for (const sub of staleSubs) {
      if (isPureSelfTransition(sub.lastStamp, stamp)) {
        sub.lastStamp = stamp
      } else {
        notifySubs.push(sub)
      }
    }
    if (notifySubs.length === 0) {
      retryCount = 0
      return
    }
    const loaded = read()
    if (subscribers.size === 0 || watchGeneration !== gen) return
    if (loaded.ok) {
      retryCount = 0
      for (const sub of notifySubs) {
        if (watchGeneration !== gen) break
        if (sub.closed || sub.lastStamp === loaded.stamp) continue
        if (isPureSelfTransition(sub.lastStamp, loaded.stamp)) {
          sub.lastStamp = loaded.stamp
          continue
        }
        sub.lastStamp = loaded.stamp
        safeNotifyChange(sub, loaded.preferences, loaded.stamp)
      }
      return
    }
    const afterStamp = observeWatchStamp(path)
    const transient = afterStamp !== stamp || loaded.error === MID_READ_CHANGED_ERROR
    if (transient) {
      if (retryCount < MAX_WATCH_READ_RETRIES) {
        retryCount += 1
        scheduleCheck(debounceMs)
        return
      }
      retryCount = 0
      for (const sub of notifySubs) {
        if (watchGeneration !== gen) break
        if (!sub.closed) safeNotifyError(sub, loaded.error)
      }
      if (watchGeneration === gen) scheduleCheck(Math.max(debounceMs * 4, 100))
      return
    }
    retryCount = 0
    for (const sub of notifySubs) {
      if (watchGeneration !== gen) break
      if (!sub.closed) {
        sub.lastStamp = afterStamp
        safeNotifyError(sub, loaded.error)
      }
    }
  }

  const syncWatchersForSubscriber = (sub: Subscriber): void => {
    const gen = watchGeneration
    const deliveredToSub = new Set<string>()
    const origOnError = sub.onError
    if (origOnError !== undefined) {
      ;(sub as { onError?: (error: string) => void }).onError = (message: string) => {
        deliveredToSub.add(message)
        origOnError(message)
      }
    }
    let activeErrors: ReadonlySet<string>
    try {
      activeErrors = syncWatchers({ retryFailed: true, advanceRetry: false, eagerProbe: true })
    } finally {
      if (origOnError !== undefined) {
        ;(sub as { onError?: (error: string) => void }).onError = origOnError
      }
    }
    for (const message of activeErrors) {
      if (sub.closed || subscribers.size === 0 || watchGeneration !== gen) break
      if (!deliveredToSub.has(message)) {
        safeNotifyError(sub, message)
      }
    }
  }

  const watchFile = (
    onChange: (preferences: UserPreferences, stamp: string | null) => void,
    onError?: (error: string) => void,
  ): (() => void) => {
    const currentStamp = observeWatchStamp(path)
    const sub: Subscriber = {
      onChange,
      ...(onError === undefined ? {} : { onError }),
      lastStamp: lastObservedStamp !== undefined ? lastObservedStamp : currentStamp,
      closed: false,
    }
    const isFirst = subscribers.size === 0
    let gen = watchGeneration
    if (isFirst) {
      let realPrimary: string
      try {
        const targetPrimaryDir = canonicalizePath(primaryDir)
        mkdirSync(targetPrimaryDir, { recursive: true, mode: 0o700 })
        realPrimary = realpathSync(primaryDir)
      } catch (error) {
        safeNotifyError(sub, error instanceof Error ? error.message : String(error))
        return () => {}
      }
      subscribers.add(sub)
      gen = watchGeneration
      syncWatchers()
      if (watchGeneration !== gen || sub.closed) {
        return () => {}
      }
      if (!watchedDirs.has(realPrimary)) {
        subscribers.delete(sub)
        closeAllWatchers()
        safeNotifyError(sub, `无法监听偏好目录（${primaryDir}）`)
        return () => {}
      }
      // 主目录挂接成功后再对非主目录（如符号链接目标目录）补跑错误上报、重放与退避重试
      syncWatchersForSubscriber(sub)
    } else {
      subscribers.add(sub)
      gen = watchGeneration
      syncWatchersForSubscriber(sub)
    }
    if (watchGeneration === gen && subscribers.size > 0 && pollMs > 0 && pollTimer === undefined) {
      pollTimer = setInterval(() => {
        if (subscribers.size === 0 || watchTimer !== undefined) return
        deliverChange({ advanceDirRetry: false })
      }, pollMs)
      pollTimer.unref?.()
    }
    if (watchGeneration === gen && !sub.closed && subscribers.size > 0) {
      const latestStamp = observeWatchStamp(path)
      const waitingOnDirBackoff =
        dirRetryTimer !== undefined &&
        latestStamp !== null &&
        latestStamp.startsWith(WATCH_ERROR_STAMP_PREFIX)
      if (sub.lastStamp !== latestStamp && !waitingOnDirBackoff) {
        scheduleCheck(0)
      }
    }

    return () => {
      if (sub.closed) return
      sub.closed = true
      subscribers.delete(sub)
      if (subscribers.size === 0) closeAllWatchers()
    }
  }

  return {
    path,
    read,
    update,
    watch: watchFile,
  }
}
