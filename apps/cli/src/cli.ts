#!/usr/bin/env bun
/** CLI 极薄终端入口：所有运行时状态与业务均交由选定 Engine 处理。 */

import { homedir } from 'node:os'
import {
  ConfigError,
  NATIVE_PROTOCOL,
  SOFTWARE_BUILD,
  SOFTWARE_VERSION,
  formatSoftwareVersion,
  parseDiagnosticsArgs,
  publicVoiceConfig,
  type ClusterNodeId,
  type ClusterProjection,
  type DiagnosticsChange,
  type ModelChoice,
  type ModelSwitchRequest,
} from '@magic/protocol'
import type { AppConnection, AppConnectionOptions } from '@magic/tui'

const USAGE = `magic —— 软件工程智能体

用法：
  magic [选项]
  magic resume <id> [选项]
  magic doctor [--workspace <path>] [--json]
  magic insights overview|trace|entry [选项]
  magic cluster [--home <路径>] [--parent <路径>]
  magic engine status|start|stop
  magic help

选项：
  -h, --help             显示帮助
  -v, --version          显示版本
  --model <tier>         选择模型（默认 default）
  --node <name|id|local> 指定工作节点（默认本机；可用名称、前缀或节点 ID）
  --workspace <path>     指定目标工作区目录（可配合 --node 指定远端目录）
  --debug                保存并开启调试模式
  --no-debug             保存并关闭调试模式
  --log-level <level>    保存日志等级：error / warn / info / debug / trace

模型选择：cantrip / spell / arcane

说明：
  magic 打开交互界面，首次发送消息时创建会话。
  会话 id 可在 /resume 中查看；接回时只展示已有记录，输入后继续执行。
  magic doctor 检查本机配置、工作区、项目规约、技能与外部工具状态。
  magic insights 只读提取历史会话全景、轮次因果脉络与单条原文核查。
  默认放行：未命中禁止清单的工具调用与命令不再逐次询问。
  禁止清单：rm / shred / srm 那类删除被拒并指路 trash；su 被拒。
  sudo 走专用密码组件：只接受单行短命令，密码不回显、不进模型与记录。

示例：
  magic --model spell
  magic --node mac-mini --workspace '~/project'
  magic resume <id>
  magic doctor

界面内帮助：/help；模型设置：/model。
`

export type Args = {
  readonly diagnostics?: DiagnosticsChange
  readonly version?: boolean
  readonly versionJson?: boolean
  readonly help: boolean
  readonly session?: string | undefined
  readonly node?: string | undefined
  readonly workspace?: string | undefined
  readonly switch?: ModelSwitchRequest | undefined
}

export function resolveCliNodeTarget(
  raw: string,
  projection: ClusterProjection | undefined,
  options: { readonly requireOnline?: boolean } = {},
): { readonly ok: true; readonly nodeId?: ClusterNodeId } | { readonly ok: false; readonly error: string } {
  const needle = raw.trim()
  if (needle === '') return { ok: false, error: '--node 不能为空（见 magic --help）' }
  const lower = needle.toLowerCase()
  if (lower === 'local' || lower === '本机') return { ok: true }
  if (projection === undefined) {
    return { ok: false, error: `未能读取集群配置，无法解析节点「${needle}」；请先执行 magic cluster 添加节点` }
  }
  if (projection.nodeId !== undefined && needle === projection.nodeId) {
    return { ok: true }
  }

  const candidateNames = (p: ClusterProjection['peers'][number]) =>
    [p.label, p.summary?.name, p.name]
      .map((v) => v?.trim().toLowerCase())
      .filter((v): v is string => v !== undefined && v !== '')

  const peers = projection.peers
  const exactId = peers.find((p) => p.nodeId === needle)
  const matches =
    exactId !== undefined
      ? [exactId]
      : (() => {
          const exactName = peers.filter((p) => candidateNames(p).includes(lower))
          if (exactName.length > 0) return exactName
          return peers.filter(
            (p) => p.nodeId.toLowerCase().startsWith(lower) || candidateNames(p).some((n) => n.startsWith(lower)),
          )
        })()

  if (matches.length === 0) {
    return { ok: false, error: `未找到集群节点「${needle}」；可运行 magic cluster 查看已配对节点` }
  }
  if (matches.length > 1) {
    const labels = matches.map((p) => p.label ?? p.summary?.name ?? p.name ?? p.nodeId.slice(0, 8)).join('、')
    return { ok: false, error: `节点「${needle}」匹配多个对端（${labels}），请指定更精确名称或节点 ID` }
  }
  const peer = matches[0]!
  const display = peer.label ?? peer.summary?.name ?? peer.name ?? peer.nodeId.slice(0, 8)
  if (!peer.enabled && peer.state !== 'online') {
    return { ok: false, error: `节点「${display}」当前已暂停；请在 magic cluster 恢复后再试` }
  }
  if (options.requireOnline === true && peer.state !== 'online') {
    return { ok: false, error: `节点「${display}」当前不在线（${peer.state}）；请先检查对端联通或运行 magic cluster` }
  }
  return { ok: true, nodeId: peer.nodeId }
}

export function parseArgs(argv: readonly string[]): Args {
  if (argv.some((arg) => arg === '--help' || arg === '-h') || argv[0] === 'help') return { help: true }
  const isVersion =
    (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v')) ||
    (argv.length === 2 && argv.includes('--json') && (argv.includes('--version') || argv.includes('-v')))
  if (isVersion) {
    return { help: false, version: true, versionJson: argv.includes('--json') }
  }

  const diagnostics = parseDiagnosticsArgs(argv)
  let model: ModelChoice | undefined
  let session: string | undefined
  let node: string | undefined
  let workspace: string | undefined

  const valueOf = (flag: string, index: number): string => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} 缺值（见 magic --help）`)
    }
    return value
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--debug' || arg === '--no-debug') continue
    if (arg === '--log-level') {
      i += 1
      continue
    }
    if (arg === '--model') {
      const value = valueOf('--model', i)
      if (!['cantrip', 'spell', 'arcane'].includes(value)) {
        throw new Error('--model 只能选择 cantrip / spell / arcane；档位映射在 /config · 模型与连接 配置')
      }
      model = value as ModelChoice
      i += 1
      continue
    }
    if (arg === '--node') {
      const value = valueOf('--node', i).trim()
      if (value === '') throw new Error('--node 不能为空（见 magic --help）')
      node = value
      i += 1
      continue
    }
    if (arg === '--workspace') {
      const value = valueOf('--workspace', i).trim()
      if (value === '') throw new Error('--workspace 不能为空（见 magic --help）')
      workspace = value
      i += 1
      continue
    }
    if (arg === 'resume' && session === undefined) {
      session = valueOf('resume', i)
      if (session.trim() === '' || session.startsWith('-')) {
        throw new Error('resume 缺少有效会话 id（见 magic --help）')
      }
      i += 1
      continue
    }
    throw new Error(`不认得的参数「${arg}」（见 magic --help）`)
  }

  return {
    ...(diagnostics === undefined ? {} : { diagnostics }),
    help: false,
    session,
    ...(node === undefined ? {} : { node }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(model === undefined ? {} : { switch: { choice: model } }),
  }
}

export async function runDoctor(
  argv: readonly string[],
  deps: {
    readonly home?: string
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly enginePath?: string
  } = {},
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：magic doctor [--workspace <path>] [--json]\n检查本机配置、工作区、项目规约、技能与外部工具状态。')
    return 0
  }
  let workspace: string | undefined
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--workspace') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--') || value.trim() === '') {
        throw new Error('--workspace 缺值或为空（用法：magic doctor [--workspace <path>] [--json]）')
      }
      if (workspace !== undefined) throw new Error('--workspace 不能重复指定')
      workspace = value.trim()
      i += 1
      continue
    }
    throw new Error(`magic doctor 仅支持本机诊断（可选 --workspace <path> 与 --json），不支持参数「${arg}」`)
  }
  const { runEngineDoctor } = await import('@magic/tui')
  return runEngineDoctor({
    home: deps.home ?? homedir(),
    cwd: deps.cwd ?? process.cwd(),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.enginePath === undefined ? {} : { enginePath: deps.enginePath }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(json ? { json: true } : {}),
  })
}

const INSIGHTS_USAGE = `用法：
  magic insights overview [--days <N>] [--workspace <path>] [--limit <N>] [--offset <N>]
  magic insights trace --session <id> [--after-turn <seq>]
  magic insights entry --session <id> --entry <entryId> [--offset <N>]

说明：
  只读提取本机历史会话（默认覆盖全部工作区，包含已归档会话，排除空会话与自指 /insights 会话）。
  overview  全局工作区分布与轻量选片目录（--days 默认 14，0 表示全部历史；--limit 默认 40）
  trace     单会话轮次因果脉络（去执行泡沫，保留真实意图、工具动作链与失败摘录）
  entry     按条目号分页回查原始正文或大输出 blob`

function parseInsightsCliArgs(argv: readonly string[]): readonly string[] {
  const subcommand = argv[0]!
  const rest = argv.slice(1)
  const checkInt = (raw: string, flag: string, allowZero: boolean): void => {
    const pattern = allowZero ? /^(?:0|[1-9][0-9]*)$/ : /^[1-9][0-9]*$/
    if (!pattern.test(raw)) {
      throw new Error(`${flag} 必须为${allowZero ? '非负' : '正'}整数（收到：${raw}）`)
    }
    if (!Number.isSafeInteger(Number(raw))) throw new Error(`${flag} 超出安全整数范围：${raw}`)
  }
  const collect = (allowed: ReadonlySet<string>): Map<string, string> => {
    const seen = new Map<string, string>()
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i]!
      if (!allowed.has(token)) {
        throw new Error(`magic insights ${subcommand} 不支持参数「${token}」（见 magic insights --help）`)
      }
      if (seen.has(token)) throw new Error(`${token} 不能重复指定`)
      const val = rest[i + 1]
      if (val === undefined || val.startsWith('--') || val.trim() === '') {
        throw new Error(`${token} 缺值或为空（见 magic insights --help）`)
      }
      seen.set(token, val)
      i += 1
    }
    return seen
  }

  if (subcommand === 'overview') {
    const flags = collect(new Set(['--days', '--workspace', '--limit', '--offset']))
    const normalized: string[] = ['overview']
    if (flags.has('--days')) {
      checkInt(flags.get('--days')!, '--days', true)
      normalized.push('--days', flags.get('--days')!)
    }
    if (flags.has('--workspace')) {
      normalized.push('--workspace', flags.get('--workspace')!.trim())
    }
    if (flags.has('--limit')) {
      checkInt(flags.get('--limit')!, '--limit', false)
      normalized.push('--limit', flags.get('--limit')!)
    }
    if (flags.has('--offset')) {
      checkInt(flags.get('--offset')!, '--offset', true)
      normalized.push('--offset', flags.get('--offset')!)
    }
    return normalized
  }

  if (subcommand === 'trace') {
    const flags = collect(new Set(['--session', '--after-turn']))
    const session = flags.get('--session')?.trim()
    if (session === undefined || session === '') {
      throw new Error('magic insights trace 必须指定 --session <id>')
    }
    if (session.includes(',')) {
      throw new Error('magic insights trace 仅支持单个 --session <id>，不支持逗号分隔多会话')
    }
    const normalized: string[] = ['trace', '--session', session]
    if (flags.has('--after-turn')) {
      checkInt(flags.get('--after-turn')!, '--after-turn', true)
      normalized.push('--after-turn', flags.get('--after-turn')!)
    }
    return normalized
  }

  if (subcommand === 'entry') {
    const flags = collect(new Set(['--session', '--entry', '--offset']))
    const session = flags.get('--session')?.trim()
    if (session === undefined || session === '') {
      throw new Error('magic insights entry 必须指定 --session <id>')
    }
    if (session.includes(',')) {
      throw new Error('magic insights entry 仅支持单个 --session <id>')
    }
    const entryId = flags.get('--entry')
    if (entryId === undefined) {
      throw new Error('magic insights entry 必须指定 --entry <entryId>')
    }
    checkInt(entryId, '--entry', false)
    const normalized: string[] = ['entry', '--session', session, '--entry', entryId]
    if (flags.has('--offset')) {
      checkInt(flags.get('--offset')!, '--offset', true)
      normalized.push('--offset', flags.get('--offset')!)
    }
    return normalized
  }

  throw new Error(`未知 insights 子命令「${subcommand}」（可用：overview / trace / entry；见 magic insights --help）`)
}

export async function runInsights(
  argv: readonly string[],
  deps: {
    readonly home?: string
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly enginePath?: string
  } = {},
): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(INSIGHTS_USAGE)
    return 0
  }
  const normalized = parseInsightsCliArgs(argv)
  const { runEngineInsights } = await import('@magic/tui')
  return runEngineInsights({
    home: deps.home ?? homedir(),
    cwd: deps.cwd ?? process.cwd(),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.enginePath === undefined ? {} : { enginePath: deps.enginePath }),
    args: normalized,
  })
}

export async function runClusterStandalone(argv: readonly string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：magic cluster [--home <路径>] [--parent <路径>]\n打开引擎集群互联视图（自动复用已在运行的 Engine，或离线调用 magic-engine cluster；不创建会话或启动执行者）。')
    return 0
  }
  const fields: Record<string, string> = {}
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]!
    const value = argv[i + 1]
    if (!['--home', '--parent'].includes(key) || !value || fields[key] !== undefined) {
      throw new Error(`magic cluster 参数无效：${key}`)
    }
    fields[key] = value
  }
  if (process.stdin.isTTY !== true) {
    throw new Error('集群界面需要一个终端（stdin 不是 TTY）——请在终端里运行 magic cluster')
  }
  const { createPreferencesStore, createStandaloneClusterPort, resolveClusterMagicHome, runTui, writeClipboardText } = await import('@magic/tui')
  const magic = resolveClusterMagicHome({
    ...(fields['--home'] === undefined ? {} : { home: fields['--home'] }),
    ...(fields['--parent'] === undefined ? {} : { parent: fields['--parent'] }),
    env: process.env,
  })
  const prefsStore = createPreferencesStore({ magicBase: magic.base })
  const loadedPrefs = prefsStore.read()
  const prefs = loadedPrefs.ok ? loadedPrefs.preferences : {}
  const startupNotes = loadedPrefs.ok
    ? []
    : [{ tone: 'warn' as const, text: `偏好文件读取失败，已按默认偏好启动：${loadedPrefs.error}` }]
  const clusterPort = await createStandaloneClusterPort(magic)
  try {
    const tui = await runTui({
      settingsOnly: true,
      initialOverlay: 'cluster',
      cluster: clusterPort,
      transport: { send() {}, subscribe() { return () => {} } },
      copyText: writeClipboardText,
      magicBase: magic.base,
      dataDir: magic.base,
      home: magic.home,
      workspaceRoots: [process.cwd()],
      preferences: prefsStore,
      ...(startupNotes.length === 0 ? {} : { startupNotes }),
      statusLine: prefs.statusLine,
      themePreset: prefs.theme?.preset,
      themeMode: prefs.theme?.mode,
      spinnerStyle: prefs.motion?.style ?? 'starburst',
      voiceEnabled: prefs.experimental?.voice === true,
      voiceConfig: publicVoiceConfig(prefs.voice, process.env),
      turnDuration: prefs.turnDuration,
      inputMode: prefs.inputMode ?? 'queue',
      receipts: [
        clusterPort.running()
          ? '集群管理：已连接到本地运行中的 Magic Engine（未创建会话或执行者）。'
          : '集群管理（离线模式）：未启动 Magic Engine。',
      ],
    })
    await tui.waitUntilExit()
    return 0
  } finally {
    clusterPort.close()
  }
}

/** 主动终端接入；测试可显式注入沙地发现与 Engine 路径。 */
export async function connectTerminal(args: Args, options: AppConnectionOptions = {}): Promise<AppConnection> {
  const { connectApp, createStandaloneClusterPort, resolveClusterMagicHome } = await import('@magic/tui')
  let resolvedNodeId: ClusterNodeId | undefined = options.connect?.nodeId
  if (args.node !== undefined && resolvedNodeId === undefined) {
    const clusterMagic =
      options.expectedInstance?.base !== undefined
        ? { base: options.expectedInstance.base, home: options.home ?? homedir() }
        : resolveClusterMagicHome({
            ...(options.home === undefined ? {} : { home: options.home }),
            env: options.env ?? process.env,
          })
    const clusterPort = await createStandaloneClusterPort(clusterMagic)
    try {
      const projection = await clusterPort.refresh()
      const matched = resolveCliNodeTarget(args.node, projection, { requireOnline: clusterPort.running() })
      if (!matched.ok) throw new Error(matched.error)
      resolvedNodeId = matched.nodeId
    } finally {
      clusterPort.close()
    }
  }
  const workspace = args.workspace ?? options.connect?.workspace
  const needsExtendedTimeout =
    args.node !== undefined ||
    args.session !== undefined ||
    resolvedNodeId !== undefined ||
    options.connect?.session !== undefined
  return connectApp({
    ...options,
    ...(options.timeoutMs === undefined && needsExtendedTimeout ? { timeoutMs: 15_000 } : {}),
    intent: 'open',
    ...(args.diagnostics === undefined ? {} : { diagnostics: args.diagnostics }),
    connect: {
      cwd: process.cwd(),
      label: 'terminal',
      ...(options.connect ?? {}),
      ...(args.session === undefined ? {} : { session: args.session }),
      ...(resolvedNodeId === undefined ? {} : { nodeId: resolvedNodeId }),
      ...(workspace === undefined ? {} : { workspace }),
      ...(args.switch === undefined ? {} : { switch: args.switch }),
    },
  })
}

/** 终端重连入口：携带调用方环境以支持重连后 `/target local`。 */
export async function reconnectTerminal(
  params: {
    readonly magicBase: string
    readonly session?: string | undefined
    readonly target?: { readonly nodeId?: ClusterNodeId; readonly workspace?: string } | undefined
    readonly switch?: ModelSwitchRequest | undefined
  },
  options: Omit<AppConnectionOptions, 'intent'> = {},
): Promise<AppConnection> {
  const { reopenApp } = await import('@magic/tui')
  const callerEnv = options.env ?? process.env
  return reopenApp({
    ...options,
    env: callerEnv,
    expectedInstance: options.expectedInstance ?? { base: params.magicBase },
    timeoutMs: options.timeoutMs ?? 15_000,
    connect: {
      cwd: process.cwd(),
      label: 'terminal',
      reattach: true,
      environment: callerEnv,
      ...(options.connect ?? {}),
      ...(params.target?.nodeId === undefined ? {} : { nodeId: params.target.nodeId }),
      ...(params.target?.workspace === undefined ? {} : { workspace: params.target.workspace }),
      ...(params.session === undefined ? {} : { session: params.session }),
      ...(params.switch === undefined ? {} : { switch: params.switch }),
    },
  })
}

async function runTerminal(args: Args): Promise<number> {
  if (process.stdin.isTTY !== true) {
    console.error('外壳需要一个终端（stdin 不是 TTY）——请在终端里启动。')
    return 1
  }
  const { client, magic } = await connectTerminal(args)
  let closingClient = client
  try {
    const { effectiveResumeSession, terminalConnection, terminalOptions } = await import('./run/terminal.ts')
    const effectiveSession = effectiveResumeSession(client.resume, args.session)
    const { runTui } = await import('@magic/tui')
    const connection = terminalConnection(
      client,
      async (session, target) => {
        const reopened = await reconnectTerminal({
          magicBase: magic.base,
          session,
          target,
          switch: args.switch,
        })
        return reopened.client
      },
      effectiveSession,
    )
    closingClient = connection.client
    const tui = await runTui(
      await terminalOptions({
        client: connection.client,
        reopen: connection.reopen,
        magic,
        ...(effectiveSession === undefined ? {} : { session: effectiveSession }),
      }),
    )
    await tui.waitUntilExit()
    return 0
  } finally {
    closingClient.close()
  }
}

async function main(): Promise<number> {
  if (process.argv[2] === 'doctor') {
    try {
      return await runDoctor(process.argv.slice(3))
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  if (process.argv[2] === 'insights') {
    try {
      return await runInsights(process.argv.slice(3))
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  if (process.argv[2] === 'cluster') {
    try {
      return await runClusterStandalone(process.argv.slice(3))
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }
  if (process.argv[2] === 'engine') {
    const action = process.argv[3]
    if (!['status', 'start', 'stop'].includes(action ?? '') || process.argv.length !== 4) {
      console.error('用法：magic engine status|start|stop')
      return 1
    }
    try {
      const { controlEngine } = await import('@magic/tui')
      const result = await controlEngine(action as 'status' | 'start' | 'stop', { home: homedir() })
      console.log(`Magic Engine：${result.state}${result.error ? `（${result.error}）` : ''}\n数据实例：${result.base}`)
      return result.state === 'failed' || result.state === 'unreachable' ? 1 : 0
    } catch (error) {
      console.error(String(error))
      return 1
    }
  }

  let args: Args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }

  if (args.help) {
    console.log(USAGE)
    return 0
  }

  if (args.version) {
    console.log(
      args.versionJson
        ? JSON.stringify({
            component: 'cli',
            version: SOFTWARE_VERSION,
            ...(SOFTWARE_BUILD ? { build: SOFTWARE_BUILD } : {}),
            protocol: NATIVE_PROTOCOL,
          })
        : `magic ${formatSoftwareVersion({ version: SOFTWARE_VERSION, build: SOFTWARE_BUILD }, 'standard', { devFallback: true })}`,
    )
    return 0
  }

  try {
    return await runTerminal(args)
  } catch (error) {
    console.error(`${error instanceof ConfigError ? '配置有问题：' : ''}${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.main) process.exit(await main())
