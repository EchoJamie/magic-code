import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import {
  acquirePlatformLock,
  currentProcessStartTime,
  isAlive,
  readProcStartTimeSync,
  sameProcess,
  sleepAsync,
  startTimeOf,
  type HeldLock,
} from './preferences-store-os.ts'
import { canonicalizePath } from './preferences-store-path.ts'

export type { HeldLock }

export type LockOptions = {
  readonly waitMs?: number
  readonly retryMs?: number
  readonly staleMs?: number
}

const LOCK_SUFFIX = '.lock'
const LOCK_WAIT_MS = 1_000
const LOCK_RETRY_MS = 2
const LOCK_STALE_MS = 10_000
const MAX_RECLAIM_SLOTS = 64

type FallbackLockMetadata = {
  readonly pid: number
  readonly host: string
  readonly startedAt?: number
  readonly token: string
  readonly at: number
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

export async function acquirePreferencesLockForTarget(
  lockedTarget: string,
  displayPath: string,
  opts?: LockOptions,
): Promise<HeldLock> {
  const waitMs = opts?.waitMs ?? LOCK_WAIT_MS
  const retryMs = opts?.retryMs ?? LOCK_RETRY_MS
  const staleMs = opts?.staleMs ?? LOCK_STALE_MS
  mkdirSync(dirname(lockedTarget), { recursive: true, mode: 0o700 })
  const lockPath = `${lockedTarget}${LOCK_SUFFIX}`
  const platformLock = await acquirePlatformLock(lockPath, displayPath, waitMs, retryMs)
  if (platformLock !== null) return platformLock
  return acquireFallbackLock(lockPath, displayPath, waitMs, retryMs, staleMs)
}

/** Darwin 上与 Swift 共用 `O_EXLOCK`，Linux 优先 `flock(2)`，其余回退 `wx` + 同步复核回收。 */
export async function acquirePreferencesLock(path: string, opts?: LockOptions): Promise<HeldLock> {
  return acquirePreferencesLockForTarget(canonicalizePath(path), path, opts)
}
