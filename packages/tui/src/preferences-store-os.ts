import { randomUUID } from 'node:crypto'
import { dlopen, FFIType, read } from 'bun:ffi'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isLockBusy, isMissing } from './preferences-store-path.ts'

export type HeldLock = { readonly release: () => void }

/** sys/fcntl.h: Darwin `O_EXLOCK = 0x20`（Node/Bun 未导出，直接传给内核）。 */
const DARWIN_O_EXLOCK = 0x20
const LINUX_LOCK_EX = 2
const LINUX_LOCK_NB = 4
const LINUX_EINTR = 4
const LINUX_EAGAIN = 11
const LINUX_EINVAL = 22
const LINUX_ENOSYS = 38
const LINUX_EOPNOTSUPP = 95
const PROCESS_START_TOLERANCE_MS = 1_100
const MAX_FLOCK_DEV_CACHE = 64

type FlockApi = {
  readonly flock: (fd: number, op: number) => number
  readonly errno: () => number
}

type ExlockAttempt =
  | { readonly kind: 'acquired'; readonly lock: HeldLock }
  | { readonly kind: 'busy' }
  | { readonly kind: 'retry' }

type FlockAttempt = ExlockAttempt | { readonly kind: 'unsupported' }

let cachedFlock: FlockApi | null | undefined
let cachedBootTimeSec: number | null | undefined
let selfStartedAt: Promise<number | undefined> | undefined
const flockSupportByDev = new Map<bigint, boolean>()

export function sleepAsync(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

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

export function readProcStartTimeSync(pid: number): number | undefined {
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

export async function startTimeOf(pid: number): Promise<number | undefined> {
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

export function currentProcessStartTime(): Promise<number | undefined> {
  return (selfStartedAt ??= startTimeOf(process.pid))
}

export function sameProcess(
  recorded: { readonly startedAt: number | undefined },
  now: number | undefined,
): boolean {
  if (recorded.startedAt === undefined || now === undefined) return false
  return Math.abs(recorded.startedAt - now) <= PROCESS_START_TOLERANCE_MS
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH'
  }
}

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

/** 优先使用内核独占锁（Darwin `O_EXLOCK` / Linux `flock(2)`）；不支持时返回 `null` 交由上层回退。 */
export async function acquirePlatformLock(
  lockPath: string,
  displayPath: string,
  waitMs: number,
  retryMs: number,
): Promise<HeldLock | null> {
  if (process.platform === 'darwin') {
    return acquireExlock(lockPath, displayPath, waitMs, retryMs)
  }
  if (process.platform === 'linux') {
    const flockApi = linuxFlock()
    if (flockApi !== null && probeFlockSupport(dirname(lockPath), flockApi)) {
      return acquireFlock(lockPath, displayPath, waitMs, retryMs, flockApi)
    }
  }
  return null
}
