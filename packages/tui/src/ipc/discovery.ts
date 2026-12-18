import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path'
import {
  assertHostIdentity as protocolAssertHostIdentity,
  decodeHostDiscovery,
  resolveMagicHome,
  type HostDiscovery,
  type MagicHome,
  type ServiceIdentity,
} from '@magic/protocol'

const MAX_SOCKET_PATH = 103
const RUN_DIR_NAME = 'run'
const SOCKET_NAME = 'm.sock'
const RECORD_NAME = 'manager.json'
const RUNS_NAME = 'runs.json'

export type Components = {
  readonly engine: string
  readonly cli?: string
  readonly command?: string
}

export type HostLocationOptions = {
  readonly home: string
  readonly enginePath?: string
  readonly standalone?: boolean
  readonly discoveryPath?: string
}

export type HostLocation = {
  readonly home: string
  readonly source: string
  readonly discoveryPath: string
}

export type RunPaths = {
  readonly dir: string
  readonly socket: string
  readonly record: string
  readonly runs: string
  readonly dataDir: string
  readonly database: string
}

export class SocketPathTooLong extends Error {
  constructor(
    readonly socketPath: string,
    readonly limit: number,
  ) {
    super(
      `本机 socket 路径太长（${Buffer.byteLength(socketPath)} 字节 > ${limit}）：${socketPath}——` +
        '数据目录太深了（Unix socket 路径有 104 字节的硬上限），把基础路径选浅一点',
    )
    this.name = 'SocketPathTooLong'
  }
}

export function componentDirectory(home: string): string {
  return join(home, 'Library/Application Support/Magic Code')
}

function readJSON(path: string): Record<string, unknown> | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error(`文件不是合法 JSON：${path}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`文件内容须为对象：${path}`)
  }
  return value as Record<string, unknown>
}

export function readComponents(home: string): Components | undefined {
  const path = join(componentDirectory(home), 'components.json')
  const value = readJSON(path)
  if (value === undefined) return undefined
  if (
    typeof value.engine !== 'string' ||
    !isAbsolute(value.engine) ||
    ['cli', 'command'].some(
      (key) => value[key] !== undefined && (typeof value[key] !== 'string' || !isAbsolute(value[key] as string)),
    )
  ) {
    throw new Error('组件安装记录无效，请修复安装')
  }
  return value as Components
}

export function selectedParent(home: string): string {
  const value = readJSON(join(componentDirectory(home), 'engine.json'))
  if (value === undefined) return home
  if (typeof value.parent !== 'string' || !isAbsolute(value.parent)) {
    throw new Error('Engine 数据目标无效，请明确选择基础路径')
  }
  return value.parent
}

export function componentSource(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    throw new Error(`组件不存在：${path}；请修复安装`)
  }
}

/** 规范化数据目录路径（解析已有祖先软链接，不创建目录）。 */
export function normalizeDataDir(dataDir: string): string {
  const absolute = resolvePath(dataDir)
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

export function fingerprintOf(normalizedDataDir: string): string {
  return createHash('sha256').update(normalizedDataDir).digest('hex').slice(0, 10)
}

export function runPathsOf(magic: MagicHome, tmpdir: string): RunPaths {
  const base = normalizeDataDir(magic.base)
  const key = fingerprintOf(base)
  const preferred = pathsIn(join(base, RUN_DIR_NAME, key), base)
  if (fits(preferred.socket)) return preferred

  const fallback = pathsIn(join(tmpdir, `magic-run-${key}`), base)
  if (fits(fallback.socket)) return fallback

  throw new SocketPathTooLong(fallback.socket, MAX_SOCKET_PATH)
}

function pathsIn(dir: string, dataDir: string): RunPaths {
  return {
    dir,
    socket: join(dir, SOCKET_NAME),
    record: join(dir, RECORD_NAME),
    runs: join(dir, RUNS_NAME),
    dataDir,
    database: join(dataDir, 'records.db'),
  }
}

function fits(socketPath: string): boolean {
  return Buffer.byteLength(socketPath) <= MAX_SOCKET_PATH
}

/** 开发态或独立打包态的引擎入口命令行参数。 */
export function runtimeLaunch(entry?: string): readonly string[] {
  if (entry !== undefined) return [process.execPath, entry]
  return Bun.isStandaloneExecutable
    ? [realpathSync(process.execPath)]
    : [process.execPath, new URL('../../../../apps/engine/src/engine.ts', import.meta.url).pathname]
}

export function softwareSource(): string {
  return realpathSync(runtimeLaunch().at(-1)!)
}

export function hostDiscoveryPath(home: string): string {
  return join(home, 'Library/Application Support', 'Magic Code', 'runtime/host.json')
}

/** 仅在尚未写 components.json 时，解析同目录打包的 magic-engine（供独立 CLI 离线 doctor 诊断使用）。 */
export function bundledSiblingEngine(home: string): string | undefined {
  if (!Bun.isStandaloneExecutable) return undefined
  if (readComponents(home) !== undefined) return undefined
  const sibling = join(dirname(realpathSync(process.execPath)), 'magic-engine')
  return existsSync(sibling) ? realpathSync(sibling) : undefined
}

/** 客户端只读定位选定 Engine（读 components.json 或源码开发入口）。 */
export function locateHost(options: HostLocationOptions): HostLocation {
  const installed = options.enginePath ?? readComponents(options.home)?.engine
  const source =
    installed === undefined
      ? !(options.standalone ?? Bun.isStandaloneExecutable)
        ? softwareSource()
        : undefined
      : componentSource(installed)
  if (!source) throw new Error('Magic Engine 未安装，请运行终端安装或 App 完整安装')
  return {
    home: options.home,
    source,
    discoveryPath: options.discoveryPath ?? hostDiscoveryPath(options.home),
  }
}

export function assertHostIdentity(
  identity: ServiceIdentity,
  expected: Pick<ServiceIdentity, 'source'> & Partial<ServiceIdentity>,
): void {
  protocolAssertHostIdentity(identity, expected, normalizeDataDir)
}

/** 只读读取 Engine 原子发布的 host.json；不存在返回 undefined。 */
export function readHostDiscovery(location: HostLocation): HostDiscovery | undefined {
  let raw: string
  try {
    raw = readFileSync(location.discoveryPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`读不到 Engine 发现文件：${location.discoveryPath}`, { cause: error })
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(`Engine 发现文件不是有效 JSON：${location.discoveryPath}`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Engine 发现文件形状无效：${location.discoveryPath}`)
  }
  const decoded = decodeHostDiscovery(value)
  if (decoded === undefined) {
    assertHostIdentity(value as ServiceIdentity, { source: location.source })
    throw new Error(`Engine 发现文件形状无效：${location.discoveryPath}`)
  }
  assertHostIdentity(decoded, { source: location.source })
  if (!isAbsolute(decoded.socket)) {
    throw new Error(`Engine 发现文件 socket 必须是绝对路径：${location.discoveryPath}`)
  }
  return decoded
}

/** 只读读取当前 `host.json` 记录（用于 cluster observer 探测）。 */
export function readEngineDiscoveryRecord(path: string): HostDiscovery | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const decoded = decodeHostDiscovery(JSON.parse(raw))
  if (decoded === undefined || !['starting', 'ready', 'stopping', 'stopped', 'failed'].includes(decoded.state) || !decoded.lifecycle) {
    throw new Error('Engine 生命周期记录不可读')
  }
  return decoded
}

/** 解析并校验与发现记录匹配的 `MagicHome`（不读盘加载 config.json）。 */
export function selectedHostMagic(
  discovery: Pick<HostDiscovery, 'base'>,
  options: { readonly home: string; readonly cwd: string; readonly env: Readonly<Record<string, string | undefined>> },
): MagicHome {
  const explicit = (options.env['MAGIC_HOME']?.trim() ?? '') !== ''
  const base = explicit
    ? resolvePath(options.cwd, resolveMagicHome(options.env, options.home).base)
    : discovery.base
  if (normalizeDataDir(base) !== normalizeDataDir(discovery.base)) {
    throw new Error(
      `Magic Code 数据实例不匹配：CLI 基础目录=${base}；` +
        `Engine 基础目录=${discovery.base}。` +
        '请明确切换基础路径，或取消本次 MAGIC_HOME 后重试',
    )
  }
  return { home: options.home, base }
}
