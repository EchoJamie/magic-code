import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  createModelInfoService,
  createSkills,
  modelSpecOf,
  resolveApiKey,
  resolveConnection,
} from '@magic/agent-core'
import { createProjectRules, createWorkspaceService } from '@magic/coding'
import {
  cacheAccessFor,
  createFileModelInfoCache,
  createModelsDevResource,
  describeConfig,
  loadConfig,
  loadPreferences,
  normalizeDataDir,
  resolveModelChoice,
  type LoadedConfig,
} from '@magic/engine'
import {
  apiKeyEnvVarOf,
  CONFIG_FILE_NAME,
  ConfigError,
  isHttpConfig,
  PREFERENCES_FILE_NAME,
  resolveMagicHome,
  sanitizePreferences,
  type MagicHome,
  type McpServerConfig,
  type ModelChoice,
  type PublicPreferences,
  type RulesProblem,
  type SkillOrigin,
  type SkillProblem,
  type SkillSource,
} from '@magic/protocol'

export type DoctorBinaryCheck = {
  readonly name: 'rg' | 'git'
  readonly available: boolean
  readonly path: string | null
  readonly version: string | null
  readonly error?: string | undefined
}

export type DoctorProviderStatus = {
  readonly id: string
  readonly vendor: string | null
  readonly protocol: string
  readonly baseURL: string
  readonly auth: 'apiKey' | 'none'
  readonly keySource: 'none' | 'config' | 'env' | 'missing'
  readonly keyEnvVar: string | null
  readonly keyConfigured: boolean
  readonly keyError?: string | undefined
}

export type DoctorSkillItem = {
  readonly name: string
  readonly description: string
  readonly source: SkillSource
  readonly origin: SkillOrigin
  readonly label: string
  readonly path: string
  readonly disableModelInvocation?: boolean | undefined
}

export type DoctorMcpServerSummary = {
  readonly name: string
  readonly transport: 'stdio' | 'http'
  readonly command?: string | undefined
  readonly argsCount?: number | undefined
  readonly urlOrigin?: string | undefined
  readonly envKeys: readonly string[]
  readonly headerKeys: readonly string[]
}

export type DoctorReport = {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly home: string
  readonly cwd: string
  readonly dataLocation: string
  readonly config: {
    readonly ok: boolean
    readonly path: string
    readonly exists: boolean
    readonly summary: string
    readonly defaultTier: ModelChoice | null
    readonly error?: string | undefined
  }
  readonly preferences: {
    readonly ok: boolean
    readonly path: string
    readonly exists: boolean
    readonly values: PublicPreferences
    readonly error?: string | undefined
  }
  readonly workspace: {
    readonly ok: boolean
    readonly source: 'explicit' | 'config' | 'cwd'
    readonly roots: readonly string[]
    readonly declaredRoots: readonly string[]
    readonly defaultRoot: string | null
    readonly error?: string | undefined
  }
  readonly providers: {
    readonly configuredCount: number
    readonly defaultProvider: string | null
    readonly activeModel: {
      readonly provider: string
      readonly model: string
      readonly protocol: string
      readonly choice: ModelChoice
      readonly endpoint: string
      readonly inputBudget: number | null
    } | null
    readonly activeModelError?: string | undefined
    readonly items: readonly DoctorProviderStatus[]
  }
  readonly rules: {
    readonly ok: boolean
    readonly sources: readonly string[]
    readonly linkSources: readonly string[]
    readonly truncated: boolean
    readonly documentCount: number
    readonly documents: readonly {
      readonly kind: string
      readonly name: string
      readonly path: string
      readonly root: string | null
      readonly scope: string | null
    }[]
    readonly problems: readonly RulesProblem[]
    readonly errorCount: number
    readonly choiceCount: number
    readonly error?: string | undefined
  }
  readonly skills: {
    readonly ok: boolean
    readonly sources: readonly string[]
    readonly count: number
    readonly items: readonly DoctorSkillItem[]
    readonly problems: readonly SkillProblem[]
    readonly error?: string | undefined
  }
  readonly binaries: {
    readonly rg: DoctorBinaryCheck
    readonly git: DoctorBinaryCheck
  }
  readonly mcp: {
    readonly serverCount: number
    readonly servers: readonly DoctorMcpServerSummary[]
  }
}

export type DoctorDeps = {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly cwd?: string | undefined
  readonly stdout?: ((line: string) => void) | undefined
  readonly stderr?: ((line: string) => void) | undefined
  readonly now?: (() => number) | undefined
  readonly inspectBinary?: ((name: 'rg' | 'git', env: Readonly<Record<string, string | undefined>>) => DoctorBinaryCheck) | undefined
}

type ParsedDoctorArgs = {
  readonly home?: string | undefined
  readonly cwd?: string | undefined
  readonly workspace?: string | undefined
  readonly json: boolean
}

const VALUE_FLAGS = new Set(['--home', '--cwd', '--workspace'])

function parseDoctorArgs(argv: readonly string[]): ParsedDoctorArgs {
  const fields: Record<string, string> = {}
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === '--json') {
      json = true
      continue
    }
    if (VALUE_FLAGS.has(token)) {
      const value = argv[i + 1]
      if (value === undefined || value.trim() === '' || value.startsWith('-')) {
        throw new Error(`参数无效或缺少值：${token}`)
      }
      if (fields[token] !== undefined) {
        throw new Error(`参数重复：${token}`)
      }
      fields[token] = value
      i += 1
      continue
    }
    if (token.startsWith('-')) {
      throw new Error(`未知 doctor 参数：${token}`)
    }
    throw new Error(`doctor 不接受位置参数：${token}`)
  }

  return {
    ...(fields['--home'] === undefined ? {} : { home: fields['--home'] }),
    ...(fields['--cwd'] === undefined ? {} : { cwd: fields['--cwd'] }),
    ...(fields['--workspace'] === undefined ? {} : { workspace: fields['--workspace'] }),
    json,
  }
}

function defaultInspectBinary(
  name: 'rg' | 'git',
  env: Readonly<Record<string, string | undefined>>,
): DoctorBinaryCheck {
  const resolved = env['PATH'] === undefined ? Bun.which(name) : Bun.which(name, { PATH: env['PATH'] })
  if (resolved === null) {
    return {
      name,
      available: false,
      path: null,
      version: null,
      error: `未在 PATH 中找到 ${name}`,
    }
  }
  try {
    const res = spawnSync(resolved, ['--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    })
    if (res.error) {
      return {
        name,
        available: false,
        path: resolved,
        version: null,
        error: res.error.message,
      }
    }
    if (res.status !== 0) {
      const detail = res.stderr?.trim() || res.stdout?.trim() || `exit ${res.status ?? 'unknown'}`
      return {
        name,
        available: false,
        path: resolved,
        version: null,
        error: detail,
      }
    }
    const line = (res.stdout ?? '').trim().split(/\r?\n/, 1)[0]?.trim() || null
    return {
      name,
      available: true,
      path: resolved,
      version: line,
    }
  } catch (error) {
    return {
      name,
      available: false,
      path: resolved,
      version: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function inspectMcpServers(servers: Readonly<Record<string, McpServerConfig>>): readonly DoctorMcpServerSummary[] {
  return Object.entries(servers).map(([name, cfg]) => {
    if (isHttpConfig(cfg)) {
      let urlOrigin: string | undefined
      try {
        urlOrigin = new URL(cfg.url).origin
      } catch {
        urlOrigin = undefined
      }
      return {
        name,
        transport: 'http',
        ...(urlOrigin === undefined ? {} : { urlOrigin }),
        envKeys: [],
        headerKeys: Object.keys(cfg.headers ?? {}).sort(),
      }
    }
    return {
      name,
      transport: 'stdio',
      command: cfg.command,
      argsCount: cfg.args?.length ?? 0,
      envKeys: Object.keys(cfg.env ?? {}).sort(),
      headerKeys: [],
    }
  })
}

function inspectProviders(
  loaded: LoadedConfig,
  env: Readonly<Record<string, string | undefined>>,
): readonly DoctorProviderStatus[] {
  return Object.entries(loaded.config.providers).map(([id, cfg]) => {
    const connection = resolveConnection({ providerId: id, config: cfg, env })
    const auth = cfg.auth === 'none' ? 'none' : 'apiKey'
    const envVar = auth === 'none' ? null : apiKeyEnvVarOf(id)

    try {
      resolveApiKey({ providerId: id, config: cfg, env, configPath: loaded.path })
      const keySource = auth === 'none'
        ? 'none'
        : cfg.apiKey?.trim()
          ? 'config'
          : 'env'
      return {
        id,
        vendor: cfg.vendor ?? null,
        protocol: connection.config.protocol ?? 'responses',
        baseURL: connection.baseURL,
        auth,
        keySource,
        keyEnvVar: envVar,
        keyConfigured: true,
      }
    } catch (error) {
      return {
        id,
        vendor: cfg.vendor ?? null,
        protocol: connection.config.protocol ?? 'responses',
        baseURL: connection.baseURL,
        auth,
        keySource: 'missing',
        keyEnvVar: envVar,
        keyConfigured: false,
        keyError: error instanceof Error ? error.message : String(error),
      }
    }
  })
}

function inspectDirectoryExists(path: string, label: string): string | undefined {
  if (!existsSync(path)) return `${label}不存在：${path}`
  try {
    if (!statSync(path).isDirectory()) return `${label}不是目录：${path}`
    return undefined
  } catch (error) {
    return `${label}不可访问（${path}）：${error instanceof Error ? error.message : String(error)}`
  }
}

async function collectActiveModel(
  loaded: LoadedConfig,
  magic: MagicHome,
  env: Readonly<Record<string, string | undefined>>,
  now: () => number,
): Promise<{
  readonly activeModel: DoctorReport['providers']['activeModel']
  readonly activeModelError?: string | undefined
}> {
  const providers = loaded.config.providers
  if (Object.keys(providers).length === 0) {
    return { activeModel: null }
  }
  const offlineFetch = (async () => {
    throw new Error('doctor 诊断不联网')
  }) as unknown as Parameters<typeof createModelsDevResource>[1]
  const info = createModelInfoService({
    connections: () => Object.entries(providers).map(([providerId, config]) => {
      const resolved = resolveConnection({ providerId, config, env })
      return {
        ...resolved,
        access: cacheAccessFor({
          vendor: resolved.config.vendor,
          baseURL: resolved.baseURL,
          protocol: resolved.config.protocol,
        }),
      }
    }),
    cache: createFileModelInfoCache(magic.base),
    now,
    fetch: offlineFetch,
    metadata: createModelsDevResource(magic.base, offlineFetch, now),
  })
  try {
    await info.warmup()
  } catch {
    // 离线缓存预热失败不影响继续诊断本地配置
  }
  const picked = resolveModelChoice({
    providers,
    configuredModels: loaded.config.models,
    defaultTier: loaded.config.defaultTier,
    modelInfoOf: (provider, model) => info.model(provider, model),
  })
  if (!picked.ok) {
    return { activeModel: null, activeModelError: picked.reason }
  }
  const cfg = providers[picked.selection.provider]
  const inputBudget = cfg === undefined
    ? null
    : (modelSpecOf(cfg, picked.selection.model, info.model(picked.selection.provider, picked.selection.model)).inputBudget ?? null)
  return {
    activeModel: {
      provider: picked.selection.provider,
      model: picked.selection.model,
      protocol: picked.selection.protocol,
      choice: picked.selection.choice,
      endpoint: picked.selection.endpoint,
      inputBudget,
    },
  }
}

export async function runDoctorDiagnostic(
  argv: readonly string[],
  deps: DoctorDeps = {},
): Promise<DoctorReport> {
  const env = deps.env ?? process.env
  const baseCwd = deps.cwd ?? process.cwd()
  const now = deps.now ?? Date.now
  const parsed = parseDoctorArgs(argv)
  const rawHome = parsed.home ? resolve(baseCwd, parsed.home) : (env['HOME']?.trim() || homedir())
  const home = normalizeDataDir(rawHome)
  const cwd = parsed.cwd ? resolve(baseCwd, parsed.cwd) : normalizeDataDir(baseCwd)
  const magicRaw = resolveMagicHome(env, home)
  const magic: MagicHome = { home, base: normalizeDataDir(magicRaw.base) }
  const errors: string[] = []

  const cwdProblem = inspectDirectoryExists(cwd, '当前目录 --cwd ')
  if (cwdProblem !== undefined) errors.push(cwdProblem)

  const checkBin = deps.inspectBinary ?? defaultInspectBinary
  const binaries = {
    rg: checkBin('rg', env),
    git: checkBin('git', env),
  }

  let loaded: LoadedConfig | undefined
  let configOk = true
  let configSummary = ''
  let configError: string | undefined
  const configPath = join(magic.base, CONFIG_FILE_NAME)
  try {
    loaded = loadConfig({ magic })
    configSummary = describeConfig(loaded)
  } catch (error) {
    configOk = false
    configError = error instanceof Error ? error.message : String(error)
    configSummary = `配置错误（${configPath}）：${configError}`
    errors.push(configSummary)
  }

  let prefsOk = true
  let prefsPath = join(magic.base, PREFERENCES_FILE_NAME)
  let prefsExists = false
  let prefsValues: PublicPreferences = {}
  let prefsError: string | undefined
  try {
    const loadedPrefs = loadPreferences({ magic })
    prefsPath = loadedPrefs.path
    prefsExists = loadedPrefs.stamp !== null
    prefsValues = sanitizePreferences(loadedPrefs.preferences, env)
  } catch (error) {
    prefsOk = false
    prefsError = error instanceof Error ? error.message : String(error)
    errors.push(`偏好文件错误（${prefsPath}）：${prefsError}`)
  }

  const workspaceSource: 'explicit' | 'config' | 'cwd' = parsed.workspace !== undefined
    ? 'explicit'
    : (loaded?.config.workspaceRoots !== undefined ? 'config' : 'cwd')
  const requestedRoots = parsed.workspace !== undefined
    ? [resolve(cwd, parsed.workspace)]
    : (loaded?.config.workspaceRoots ?? [cwd])

  let workspace: ReturnType<typeof createWorkspaceService> | undefined
  let workspaceOk = true
  let workspaceError: string | undefined
  if (cwdProblem === undefined || parsed.workspace !== undefined || loaded?.config.workspaceRoots !== undefined) {
    try {
      workspace = createWorkspaceService({ roots: requestedRoots })
    } catch (error) {
      workspaceOk = false
      workspaceError = error instanceof Error ? error.message : String(error)
      errors.push(`工作区不可用：${workspaceError}`)
    }
  } else {
    workspaceOk = false
    workspaceError = cwdProblem
  }

  const providerItems = loaded === undefined ? [] : inspectProviders(loaded, env)
  const modelState = loaded === undefined
    ? { activeModel: null }
    : await collectActiveModel(loaded, magic, env, now)

  const ruleSources = loaded?.config.rules?.sources ?? []
  const ruleLinkSources = loaded?.config.rules?.linkSources ?? []
  let rulesReport: DoctorReport['rules'] = {
    ok: true,
    sources: ruleSources,
    linkSources: ruleLinkSources,
    truncated: false,
    documentCount: 0,
    documents: [],
    problems: [],
    errorCount: 0,
    choiceCount: 0,
  }
  if (workspace !== undefined) {
    try {
      const rules = createProjectRules({
        workspace,
        ...(loaded?.config.rules?.sources === undefined ? {} : { sources: loaded.config.rules.sources }),
        ...(loaded?.config.rules?.linkSources === undefined ? {} : { linkSources: loaded.config.rules.linkSources }),
      })
      const loadedRules = await rules.load(workspace.roots())
      const errorCount = loadedRules.problems.filter((p) => p.kind === 'error').length
      const choiceCount = loadedRules.problems.filter((p) => p.kind === 'choice').length
      rulesReport = {
        ok: true,
        sources: ruleSources,
        linkSources: ruleLinkSources,
        truncated: loadedRules.truncated,
        documentCount: loadedRules.documents.length,
        documents: loadedRules.documents.map(({ kind, name, path, root, scope }) => ({
          kind,
          name,
          path,
          root,
          scope,
        })),
        problems: loadedRules.problems,
        errorCount,
        choiceCount,
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      rulesReport = {
        ok: false,
        sources: ruleSources,
        linkSources: ruleLinkSources,
        truncated: false,
        documentCount: 0,
        documents: [],
        problems: [],
        errorCount: 0,
        choiceCount: 0,
        error: msg,
      }
      errors.push(`项目规约加载失败：${msg}`)
    }
  }

  const skillSources = loaded?.config.skills?.sources ?? []
  let skillsReport: DoctorReport['skills'] = {
    ok: true,
    sources: skillSources,
    count: 0,
    items: [],
    problems: [],
  }
  try {
    const rootsFn = workspace !== undefined
      ? () => workspace.roots()
      : () => [] as readonly string[]
    const skills = createSkills({
      roots: rootsFn,
      magicBase: magic.base,
      home: magic.home,
      sources: skillSources,
    })
    const discovered = await skills.discover()
    skillsReport = {
      ok: true,
      sources: skillSources,
      count: discovered.skills.length,
      items: discovered.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        source: skill.source,
        origin: skill.origin,
        label: skill.label,
        path: skill.path,
        ...(skill.disableModelInvocation === undefined
          ? {}
          : { disableModelInvocation: skill.disableModelInvocation }),
      })),
      problems: discovered.problems,
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    skillsReport = {
      ok: false,
      sources: skillSources,
      count: 0,
      items: [],
      problems: [],
      error: msg,
    }
    errors.push(`Skills 扫描失败：${msg}`)
  }

  const mcpServers = inspectMcpServers(loaded?.config.mcp?.servers ?? {})

  return {
    ok: errors.length === 0,
    errors,
    home,
    cwd,
    dataLocation: magic.base,
    config: {
      ok: configOk,
      path: loaded?.path ?? configPath,
      exists: loaded !== undefined && loaded.stamp !== null,
      summary: configSummary,
      defaultTier: loaded?.config.defaultTier ?? null,
      ...(configError === undefined ? {} : { error: configError }),
    },
    preferences: {
      ok: prefsOk,
      path: prefsPath,
      exists: prefsExists,
      values: prefsValues,
      ...(prefsError === undefined ? {} : { error: prefsError }),
    },
    workspace: {
      ok: workspaceOk,
      source: workspaceSource,
      roots: workspace?.roots() ?? [],
      declaredRoots: workspace?.declaredRoots() ?? [],
      defaultRoot: workspace?.defaultRoot() ?? null,
      ...(workspaceError === undefined ? {} : { error: workspaceError }),
    },
    providers: {
      configuredCount: providerItems.length,
      defaultProvider: loaded?.providerId ?? null,
      activeModel: modelState.activeModel,
      ...(modelState.activeModelError === undefined ? {} : { activeModelError: modelState.activeModelError }),
      items: providerItems,
    },
    rules: rulesReport,
    skills: skillsReport,
    binaries,
    mcp: {
      serverCount: mcpServers.length,
      servers: mcpServers,
    },
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = []
  lines.push(`配置：${report.config.summary}`)
  lines.push(`个人偏好：${report.preferences.path}（${report.preferences.ok ? (report.preferences.exists ? '已配置' : '未创建，使用默认值') : `错误：${report.preferences.error}`}）`)
  lines.push(`数据落点：${report.dataLocation}`)
  if (report.workspace.ok) {
    lines.push(`工作区（${report.workspace.source}）：${report.workspace.roots.join(', ')}`)
  } else {
    lines.push(`工作区：错误（${report.workspace.error ?? '未知错误'}）`)
  }

  lines.push(`供应商（${report.providers.configuredCount}）：`)
  if (report.providers.items.length === 0) {
    lines.push('  - （未配置供应商）')
  } else {
    for (const item of report.providers.items) {
      const keyDesc = item.keyConfigured
        ? (item.keySource === 'none' ? '免鉴权 (none)' : item.keySource === 'config' ? 'API Key 来自配置' : `API Key 来自环境变量 ${item.keyEnvVar}`)
        : `API Key 缺失（${item.keyEnvVar ?? '未配置'}）`
      lines.push(`  - ${item.id}: ${item.protocol} · ${item.baseURL} · ${keyDesc}`)
    }
  }
  if (report.providers.activeModel !== null) {
    const active = report.providers.activeModel
    lines.push(`  默认选中：${active.provider}/${active.model}（档位 ${active.choice} · ${active.protocol}）`)
  } else if (report.providers.activeModelError !== undefined) {
    lines.push(`  默认模型解析：${report.providers.activeModelError}`)
  }

  lines.push(`项目规约：${report.rules.documentCount} 份文档，${report.rules.errorCount} 条 error，${report.rules.choiceCount} 条 choice${report.rules.truncated ? '（已截断）' : ''}`)
  for (const problem of report.rules.problems) {
    lines.push(`  - [${problem.kind}] ${problem.path}: ${problem.message}`)
  }

  lines.push(`Skills（${report.skills.count}）：`)
  if (report.skills.items.length === 0) {
    lines.push('  - （未发现 Skill）')
  } else {
    for (const skill of report.skills.items) {
      lines.push(`  - ${skill.name} [${skill.source}/${skill.origin}] ${skill.path}`)
    }
  }
  if (report.skills.problems.length > 0) {
    lines.push(`  加载失败/提示（${report.skills.problems.length}）：`)
    for (const problem of report.skills.problems) {
      lines.push(`    - [${problem.kind}] ${problem.path}: ${problem.message}`)
    }
  }

  const formatBin = (bin: DoctorBinaryCheck) =>
    bin.available ? `${bin.path}（${bin.version ?? '版本未知'}）` : `不可用（${bin.error ?? '未找到'}）`
  lines.push(`外部工具：`)
  lines.push(`  - rg: ${formatBin(report.binaries.rg)}`)
  lines.push(`  - git: ${formatBin(report.binaries.git)}`)

  lines.push(`MCP 服务器（${report.mcp.serverCount}）：`)
  if (report.mcp.servers.length === 0) {
    lines.push('  - （未配置 MCP 服务器）')
  } else {
    for (const server of report.mcp.servers) {
      const target = server.transport === 'http'
        ? `http (${server.urlOrigin ?? 'invalid-url'})`
        : `stdio (${server.command ?? ''}, args=${server.argsCount ?? 0})`
      lines.push(`  - ${server.name}: ${target}`)
    }
  }

  if (report.errors.length > 0) {
    lines.push(`阻断错误（${report.errors.length}）：`)
    for (const err of report.errors) {
      lines.push(`  - ${err}`)
    }
  }

  return lines.join('\n')
}

export async function runDoctorCommand(
  argv: readonly string[],
  deps: DoctorDeps = {},
): Promise<number> {
  const writeOut = deps.stdout ?? ((line: string) => console.log(line))
  const writeErr = deps.stderr ?? ((line: string) => console.error(line))
  const wantsJson = argv.includes('--json')

  try {
    const report = await runDoctorDiagnostic(argv, deps)
    if (wantsJson) {
      writeOut(JSON.stringify(report))
    } else {
      writeOut(formatDoctorReport(report))
    }
    return report.ok ? 0 : 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof ConfigError || wantsJson) {
      if (wantsJson) {
        writeOut(JSON.stringify({ ok: false, error: message }))
      } else {
        writeErr(message)
      }
      return 1
    }
    writeErr(message)
    return 1
  }
}
