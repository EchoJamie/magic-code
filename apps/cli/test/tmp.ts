/**
 * 测试用地——**临时目录**（数据落点 · 工作区根 · 配置文件）。
 *
 * 每个用例一块沙地：数据该写哪儿、工作区认哪儿、配置从哪儿读——都在这里量。
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { MagicHome } from '@magic/protocol'
import { resolveMagicHome } from '@magic/protocol'

/** 造一个空目录（`mkdtemp`——名字不撞车）。 */
export function tempDir(prefix = 'magic-app-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 用例收尾——删干净，不留垃圾。 */
export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
}

function pidOwnedAndAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // 隔离测试宿主归属当前用户；EPERM（其他用户/系统守护进程）说明原 PID 已被复用，非本测试宿主。
    return false
  }
}

function normalizePath(path: string): string {
  const absolute = resolve(path)
  const missing: string[] = []
  let head = absolute
  while (!existsSync(head)) {
    const parent = dirname(head)
    if (parent === head) return absolute
    missing.unshift(head.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
    head = parent
  }
  try {
    return missing.length === 0 ? realpathSync(head) : join(realpathSync(head), ...missing)
  } catch {
    return absolute
  }
}

export type SweepHostRecord = {
  readonly pid: number
  readonly state?: string
  readonly startedAt?: number
  readonly socket?: string
}

export type SweepOptions = {
  readonly baseDir?: string
  readonly isHostAlive?: (host: SweepHostRecord) => boolean
}

/** 检测该临时沙箱内是否仍记录着存活的隔离 Engine，避免清扫目录时把运行期元数据从活宿主脚下抽走。 */
function hasLiveIsolatedHost(
  dir: string,
  isHostAlive: (host: SweepHostRecord) => boolean = (host) => pidOwnedAndAlive(host.pid),
): boolean {
  const dirNorm = normalizePath(dir)
  const candidates = [
    join(dir, 'home', 'Library/Application Support/Magic Code/runtime/host.json'),
    join(dir, 'Library/Application Support/Magic Code/runtime/host.json'),
  ]
  for (const hostPath of candidates) {
    if (!existsSync(hostPath)) continue
    try {
      const parsed = JSON.parse(readFileSync(hostPath, 'utf8')) as {
        pid?: unknown
        base?: unknown
        state?: unknown
        socket?: unknown
        startedAt?: unknown
      }
      if (parsed.state === 'stopped' || parsed.state === 'failed') continue
      if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 1) continue
      if (typeof parsed.base === 'string') {
        const baseNorm = normalizePath(parsed.base)
        if (baseNorm !== dirNorm && !baseNorm.startsWith(dirNorm + sep)) continue
      }
      if (typeof parsed.socket === 'string' && parsed.socket !== '' && !existsSync(parsed.socket)) continue
      const record: SweepHostRecord = {
        pid: parsed.pid,
        ...(typeof parsed.state === 'string' ? { state: parsed.state } : {}),
        ...(typeof parsed.startedAt === 'number' ? { startedAt: parsed.startedAt } : {}),
        ...(typeof parsed.socket === 'string' ? { socket: parsed.socket } : {}),
      }
      if (isHostAlive(record)) return true
    } catch {
      // 损坏的旧记录不阻断过期目录清扫
    }
  }
  return false
}

/**
 * 清扫**过期**的临时目录（前缀匹配、mtime 早于 maxAge，且跳过仍有存活隔离宿主的目录）。
 *
 * 失败/超时用例的产物现场（帧、步进日志）必须活到能被查看——所以产物根不在
 * afterEach 里用后即焚，而是留在原地、由这里按龄清扫。litter 有界，现场可查。
 */
export function sweepStaleTempDirs(
  prefix: string,
  maxAgeMs = 24 * 60 * 60 * 1000,
  baseDirOrOptions: string | SweepOptions = tmpdir(),
): void {
  const baseDir = typeof baseDirOrOptions === 'string' ? baseDirOrOptions : (baseDirOrOptions.baseDir ?? tmpdir())
  const isHostAlive = typeof baseDirOrOptions === 'string' ? undefined : baseDirOrOptions.isHostAlive
  let entries
  try { entries = readdirSync(baseDir) } catch { return }
  const cutoff = Date.now() - maxAgeMs
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue
    const path = join(baseDir, name)
    try {
      if (statSync(path).mtimeMs >= cutoff) continue
      if (hasLiveIsolatedHost(path, isHostAlive)) continue
      rmSync(path, { recursive: true, force: true })
    } catch {}
  }
}

/** 把一份配置写进目录，返回路径。 */
export function writeConfig(dir: string, body: unknown): string {
  const path = join(dir, 'config.json')
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8')
  return path
}

/**
 * **统一基础路径**——用例一律**显式**给基址，不读进程环境。
 *
 * 给的是空环境：家目录＝传入的那一处，Magic 的东西落在它下面的 `.magic` 里
 * （`resolveMagicHome({}, home)`）；要用 `MAGIC_HOME` 那条路，就把环境显式传进去
 * ——别让它从跑测试的那个 shell 漏进来（那会让用例的落点随开发者的环境漂）。
 */
export function magicAt(home: string): MagicHome {
  return resolveMagicHome({}, home)
}

/** 一份能用的配置（形制照冻结的字面）——各用例按需改字段。 */
export function validConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map(choice => [choice, { provider: 'minimax', model: 'MiniMax-M3' }])),
    providers: {
      minimax: {
        baseURL: 'https://api.minimaxi.com/v1',
        apiKey: 'sk-test-not-a-real-key',
        vendor: 'minimax',
        protocol: 'chat-completions',
      },
    },
    ...overrides,
  }
}
