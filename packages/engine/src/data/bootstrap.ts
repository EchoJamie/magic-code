/**
 * 新库首启引导——旧库只备份移走，不读取、不迁移、不回填。
 *
 * 0.2.0 的记录库不保证与 0.1.0 兼容。启动前发现 `records.db` 不是 schema 2：
 * 1. 整个数据目录复制到 `<base>/backup/0.1.0-<时间>/`（base＝数据目录的上级）；
 * 2. 校验备份可读、文件数一致；
 * 3. 移走旧 `records.db` / `blobs/` / `runs.json`，保留 `config.json`；
 * 4. 任一步失败即拒绝启动——不静默重建，也不在旧库上写。
 *
 * 备份目录与运行目录分开；旧数据不作为迁移输入。
 */
import { Database } from 'bun:sqlite'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { FileLockTimeoutError, acquireFileLockSync, type HeldLock } from '../state/file-lock.ts'
import { SCHEMA_VERSION } from './schema.ts'

const DATABASE = 'records.db'
const BLOBS = 'blobs'
const RUNS = 'runs.json'
const LOCK = '.records.lock'
const LOCK_TARGET = '.records'
const DATA_LOCK_WAIT_MS = 50
const DATA_LOCK_RETRY_MS = 5

const BACKUP_DIR = 'backup'

/** 读 schema 版本；库不存在或读不出都返回 undefined。 */
export function schemaVersionOf(path: string): string | undefined {
  if (!existsSync(path)) return undefined
  try {
    const db = new Database(path, { readonly: true })
    try {
      const row = db.query<{ value: string }, []>(
        "SELECT value FROM records_meta WHERE key='schema_version'",
      ).get()
      return row?.value
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/** 当前记录库 schema 版本——`prepareDataDir` 据它认「已是新库」。 */
export { SCHEMA_VERSION } from './schema.ts'

function stampOf(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

/** 旧数据存在时备份并移走；新库 / 空目录无事。 */
export function prepareDataDir(dataDir: string, now = Date.now()): void {
  const databasePath = join(dataDir, DATABASE)
  if (!existsSync(databasePath)) return
  if (schemaVersionOf(databasePath) === SCHEMA_VERSION) return

  const backup = backupDirOf(dataDir, now)
  mkdirSync(backup, { recursive: true })

  const saved: string[] = []
  const copyFile = (name: string): void => {
    const from = join(dataDir, name)
    if (!existsSync(from)) return
    const to = join(backup, name)
    if (statSync(from).isDirectory()) cpSync(from, to, { recursive: true })
    else copyFileSync(from, to)
    saved.push(name)
  }

  copyFile(DATABASE)
  copyFile(`${DATABASE}-wal`)
  copyFile(`${DATABASE}-shm`)
  copyFile(BLOBS)

  // `runs.json` 在当前版本里位于 `run/<instance>/runs.json`；旧顶层位置一并认。
  copyFile(RUNS)
  const runDir = join(dataDir, 'run')
  if (existsSync(runDir)) {
    for (const entry of readdirSync(runDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const relative = join('run', entry.name, RUNS)
      const from = join(dataDir, relative)
      if (!existsSync(from)) continue
      mkdirSync(join(backup, 'run', entry.name), { recursive: true })
      copyFileSync(from, join(backup, relative))
      saved.push(relative)
    }
  }

  // 备份可读 + schema 仍可判（旧库可能是坏版本，此处只要求文件存在且非空）。
  const copied = join(backup, DATABASE)
  if (!existsSync(copied) || statSync(copied).size === 0) {
    throw new Error(`旧记录库备份失败，未移走原库：${backup}`)
  }
  for (const name of saved) {
    if (!existsSync(join(backup, name))) throw new Error(`旧数据备份不完整：${name}`)
  }

  // 移走旧事实；`config.json` 是用户配置，保留。
  for (const name of saved) {
    const target = join(dataDir, name)
    try {
      rmSync(target, { recursive: true, force: true })
    } catch (error) {
      throw new Error(`旧数据已备份但移走失败：${name}（${String(error)}）`)
    }
  }
  writeFileSync(join(backup, 'MANIFEST'), `${new Date(now).toISOString()}\n${saved.join('\n')}\n`)
}

/**
 * 数据目录独占锁——同一实例不允许两个进程同时开库。
 * 进程内支持可重入引用计数；跨进程复用统一文件锁（Darwin 上为内核 `O_EXLOCK`）。
 */
const processLocks = new Map<string, { count: number; release: () => void }>()

export function acquireDataLock(dataDir: string): () => void {
  const path = join(dataDir, LOCK)
  const existing = processLocks.get(path)
  if (existing !== undefined) {
    existing.count += 1
    let released = false
    return () => {
      if (released) return
      released = true
      const held = processLocks.get(path)
      if (held !== existing) return
      held.count -= 1
      if (held.count === 0) {
        processLocks.delete(path)
        held.release()
      }
    }
  }

  let lock: HeldLock
  try {
    lock = acquireFileLockSync(join(dataDir, LOCK_TARGET), {
      waitMs: DATA_LOCK_WAIT_MS,
      retryMs: DATA_LOCK_RETRY_MS,
      canonical: false,
    })
  } catch (error) {
    if (error instanceof FileLockTimeoutError) {
      throw new Error(`记录库已被另一个进程占用：${path}`, { cause: error })
    }
    throw error
  }

  const entry = { count: 1, release: lock.release }
  processLocks.set(path, entry)
  let released = false
  return () => {
    if (released) return
    released = true
    const held = processLocks.get(path)
    if (held !== entry) return
    held.count -= 1
    if (held.count === 0) {
      processLocks.delete(path)
      held.release()
    }
  }
}

/**
 * 备份目录——与运行目录分开，且每个数据目录一份（不落到共享父目录里）。
 * `.magic` → `.magic-backup/0.1.0-<时间>/`。
 */
function backupDirOf(dataDir: string, now: number): string {
  const trimmed = dataDir.length > 1 ? dataDir.replace(/\/+$/, '') : dataDir
  return join(dirname(trimmed), `${basename(trimmed)}-${BACKUP_DIR}`, `0.1.0-${stampOf(now)}`)
}
