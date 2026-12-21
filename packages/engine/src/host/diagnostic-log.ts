import { chmod, lstat, mkdir, open, readdir, rename, stat, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_DEAD_STDERR_FILES = 32
const MAX_DEAD_STDERR_AGE_MS = 7 * 24 * 60 * 60 * 1000

function isPidMissing(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

function logFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code
  return `日志写入失败${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? `（${code}）` : ''}，请检查目录权限与磁盘空间`
}
import { LOG_LEVELS, isLogLevel, type LogLevel } from '@magic/protocol'

/** Only structural identifiers enter files. Text, errors, config and wire payloads do not. */
export type LogFields = Partial<Record<'hostInstance' | 'serviceInstance' | 'session' | 'run' | 'request', string>> & {
  count?: number
  /**
   * **连接这一层的诊断位**：`conn` 是窗口编号、`bytes` 是涉事字节数、
   * `by` 说谁先断、`reason` 只放**代码内生成的短码或短句**
   * （`identity-mismatch` / `send-backlog` 一类）——它不来自用户、供应商或工具输出，
   * 日志里不留内容这条规矩不变。
   */
  bytes?: number
  conn?: number
  by?: 'local' | 'peer'
  reason?: string
  /** 哪一类消息（`t` 或 `ev:kind` 的短 token）——只记形状，不记正文。 */
  kind?: string
  /** 本次积压 episode 里被拒发的帧数（终止时汇总）。 */
  dropped?: number
  /** 拒发时已有的欠账字节数。 */
  backlog?: number
  debugMode?: boolean
  previousDebugMode?: boolean
  logLevel?: LogLevel
  previousLogLevel?: LogLevel
  settingSource?: 'app' | 'cli' | 'config'
}
export class DiagnosticLog {
  readonly directory: string
  private level: LogLevel
  private queue: string[] = []
  private pumping: Promise<void> | undefined
  private file: FileHandle | undefined
  private path = ''
  private size = 0
  private part = 0
  private dropped = 0
  private closed = false
  private readonly start = `${Date.now()}-${crypto.randomUUID()}`
  problem: string | undefined
  constructor(readonly component: 'manager' | 'executor', dataDir: string, level: LogLevel, private readonly limits = { file: 10 * 1024 * 1024, total: 100 * 1024 * 1024, queue: 1024 }) {
    this.directory = join(dataDir, 'logs'); this.level = level
    this.startPump()
  }
  setLevel(level: LogLevel): void { this.level = level }
  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    if (this.closed || LOG_LEVELS.indexOf(level) > LOG_LEVELS.indexOf(this.level)) return
    if (this.queue.length >= this.limits.queue) {
      this.dropped++
      const low = level === 'error' || level === 'warn' ? this.queue.findIndex(line => /"level":"(info|debug|trace)"/.test(line)) : -1
      if (low < 0) return
      this.queue.splice(low, 1)
    }
    // Event names are code-owned tokens, never prose supplied by a provider/tool/user.
    if (!/^[a-z][a-z0-9.-]{0,79}$/.test(event)) return
    const safe: Record<string, unknown> = {}
    for (const key of ['hostInstance', 'serviceInstance', 'session', 'run', 'request'] as const) {
      const value = fields[key]
      if (value !== undefined && /^[a-zA-Z0-9_-]{1,100}$/.test(value)) safe[key] = value
    }
    if (Number.isSafeInteger(fields.count)) safe.count = fields.count
    /**
     * **连接诊断位**——类型里加了还不够，`write` 必须真的把它们拷进落盘那一份。
     * 上一版正是漏了这一步：日志里只剩事件名，`link.terminated` 没有 `reason`/`bytes`，
     * 「连不上」再次查不到原因。
     */
    const conn = fields.conn
    if (conn !== undefined && Number.isSafeInteger(conn) && conn >= 0) safe.conn = conn
    const bytes = fields.bytes
    if (bytes !== undefined && Number.isSafeInteger(bytes) && bytes >= 0) safe.bytes = bytes
    if (fields.by === 'local' || fields.by === 'peer') safe.by = fields.by
    if (typeof fields.reason === 'string' && fields.reason.length > 0 && fields.reason.length <= 120 && !/[\u0000-\u001f\u007f]/.test(fields.reason)) safe.reason = fields.reason
    if (typeof fields.kind === 'string' && /^[a-zA-Z0-9:._-]{1,64}$/.test(fields.kind)) safe.kind = fields.kind
    const dropped = fields.dropped
    if (dropped !== undefined && Number.isSafeInteger(dropped) && dropped >= 0) safe.dropped = dropped
    const backlog = fields.backlog
    if (backlog !== undefined && Number.isSafeInteger(backlog) && backlog >= 0) safe.backlog = backlog
    for (const key of ['debugMode', 'previousDebugMode'] as const) if (typeof fields[key] === 'boolean') safe[key] = fields[key]
    for (const key of ['logLevel', 'previousLogLevel'] as const) if (isLogLevel(fields[key])) safe[key] = fields[key]
    if (fields.settingSource && ['app', 'cli', 'config'].includes(fields.settingSource)) safe.settingSource = fields.settingSource
    this.queue.push(JSON.stringify({ time: Date.now(), level, component: this.component, event, message: ({ 'manager.started': '管理者已启动', 'manager.stopped': '管理者已停止', 'executor.started': '执行者已启动', 'executor.stopped': '执行者已停止', 'executor.failed': '执行者启动失败', 'diagnostics.applied': '诊断设置已采用', 'settings.ack': '收到执行者设置回执', 'native.settings.apply': '收到设置修改', 'native.settings.result': '设置处理完成' } as Record<string, string>)[event] ?? event, pid: process.pid, ...safe }) + '\n')
    this.startPump()
  }
  private startPump(): void {
    this.pumping ??= this.pump().finally(() => { this.pumping = undefined; if (this.queue.length) this.startPump() })
  }
  private async rotate(): Promise<void> {
    if (this.file) { await this.file.close(); this.file = undefined; await rename(this.path, this.path.replace('.active.jsonl', '.jsonl')) }
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const directory = await lstat(this.directory)
    if (!directory.isDirectory() || directory.uid !== process.getuid?.()) throw new Error('日志目录不可用')
    await chmod(this.directory, 0o700)
    this.path = join(this.directory, `${this.component}-${process.pid}-${this.start}-${this.part++}.active.jsonl`)
    this.file = await open(this.path, 'wx', 0o600); this.size = 0
    await this.prune()
  }
  private async prune(): Promise<void> {
    const now = Date.now()
    const files = await Promise.all((await readdir(this.directory)).map(async name => {
      if (name === 'manager-startup.jsonl') return undefined
      const isJsonl = /^(app|manager|executor)-.*\.jsonl$/.test(name)
      const stderrMatch = /^executor-stderr-(\d+)\.log$/.exec(name)
      if (!isJsonl && stderrMatch === null) return undefined
      const path = join(this.directory, name)
      try {
        const info = await stat(path)
        if (stderrMatch !== null) {
          const dead = isPidMissing(Number(stderrMatch[1]))
          return { path, name, size: info.size, time: info.mtimeMs, prunable: dead, isStderr: true }
        }
        // A crashed writer has no open file; preserve active or reused PIDs conservatively.
        if (name.endsWith('.active.jsonl')) {
          const pid = Number(name.split('-')[1])
          if (isPidMissing(pid)) {
            const closed = path.replace('.active.jsonl', '.jsonl')
            await rename(path, closed)
            return { path: closed, name: name.replace('.active.jsonl', '.jsonl'), size: info.size, time: info.mtimeMs, prunable: true, isStderr: false }
          }
          return { path, name, size: info.size, time: info.mtimeMs, prunable: false, isStderr: false }
        }
        return { path, name, size: info.size, time: info.mtimeMs, prunable: true, isStderr: false }
      } catch { return undefined }
    }))
    const present = files.filter(f => f !== undefined)
    let total = present.reduce((sum, f) => sum + f.size, 0)
    const deadStderr = present.filter(f => f.isStderr && f.prunable).sort((a, b) => a.time - b.time)
    const removed = new Set<string>()
    let removedCount = 0
    for (const file of deadStderr) {
      if (deadStderr.length - removedCount <= MAX_DEAD_STDERR_FILES && now - file.time <= MAX_DEAD_STDERR_AGE_MS) break
      try { await unlink(file.path); total -= file.size; removed.add(file.path); removedCount++ } catch { /* another writer may have pruned it */ }
    }
    for (const file of present.filter(f => f.prunable && !removed.has(f.path)).sort((a, b) => a.time - b.time)) {
      if (total <= this.limits.total - this.limits.file) break
      try { await unlink(file.path); total -= file.size } catch { /* another writer may have pruned it */ }
    }
  }
  private async pump(): Promise<void> {
    try {
      if (!this.file) await this.rotate()
      while (this.queue.length) {
        const line = this.queue.shift()!
        const bytes = Buffer.byteLength(line)
        if (!this.file || this.size + bytes > this.limits.file) await this.rotate()
        await this.file!.write(line); this.size += bytes; this.problem = undefined
        if (this.dropped && LOG_LEVELS.indexOf(this.level) >= LOG_LEVELS.indexOf('warn')) {
          const count = this.dropped; this.dropped = 0
          this.queue.push(JSON.stringify({ time: Date.now(), level: 'warn', component: this.component, event: 'log.dropped', message: 'log.dropped', pid: process.pid, count }) + '\n')
        }
      }
    } catch (error) { this.problem = logFailure(error); this.queue.length = 0 }
  }
  async flush(): Promise<void> { while (this.pumping) await this.pumping }
  async close(): Promise<void> {
    this.closed = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const drain = this.finish()
    await Promise.race([drain, new Promise<void>(resolve => { timer = setTimeout(() => { this.problem = '日志排空超时'; resolve() }, 2_000) })])
    if (timer) clearTimeout(timer)
  }
  private async finish(): Promise<void> {
    await this.flush()
    try { if (this.file) { await this.file.close(); this.file = undefined; await rename(this.path, this.path.replace('.active.jsonl', '.jsonl')); await this.prune() } } catch { this.problem = '日志关闭失败' }
  }
}
