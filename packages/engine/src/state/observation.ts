import { existsSync } from 'node:fs'
import type { MagicConfig, RulesProblem } from '@magic/protocol'
import type { McpConnection } from '@magic/agent-core'
/** 常驻核心的只读控制面：只取配置、目录、缓存和记录，不装配执行者或连接外部服务。 */
import type {
  Command,
  EventDataOf,
  EventKind,
  KernelEvent,
  MagicHome,
  McpCatalogRow,
  ModelCatalogRow,
  ModelInfoRead,
  ModelSelectionRef,
  ModelSwitchRequest,
  ProviderConfig,
  SkillCatalog,
} from '@magic/protocol'
import type {
  Materials,
  WorkspaceResolver as WorkspaceService,
} from '@magic/agent-core'
import { apiKeyEnvVarOf, mcpNoticesOf } from '@magic/protocol'
import { createSkills } from '@magic/agent-core'
import {
  DEFAULT_MATERIAL_CANDIDATES,
  resolveMaterialsProvider,
  resolveWorkspaceFactory,
  type CodingOrInjection,
} from '../coding-defaults.ts'
export { mcpNoticesOf }
import type { ModelInfoService } from '@magic/agent-core'
import {
  createModelInfoService,
  effectiveReasoningSupportOf,
  modelSpecOf,
  resolveConnection,
  vendorCatalog,
} from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { resolveModelChoice } from './agent-models.ts'
import { cacheAccessFor } from './cache-access.ts'
import { ConfigError, effectiveDefaultTier, loadConfig, type LoadedConfig } from './index.ts'
import { createFileModelInfoCache } from './model-cache.ts'
import { createModelsDevResource } from './models-dev-resource.ts'

export function workspaceOf(
  loaded: LoadedConfig,
  cwd: string,
  explicitWorkspace?: string,
  coding?: CodingOrInjection,
): WorkspaceService {
  try {
    return resolveWorkspaceFactory(coding).create({
      roots: explicitWorkspace !== undefined ? [explicitWorkspace] : (loaded.config.workspaceRoots ?? [cwd]),
    })
  } catch (error) {
    throw new ConfigError(loaded.path, error instanceof Error ? error.message : String(error))
  }
}

/** assembly 与观察面共用投影；调用者提供真实内存读数或纯缓存读数。 */
export type ModelCatalogReader = {
  readonly describe?: ModelInfoService['describe']
  readonly providers: Readonly<Record<string, ProviderConfig>>
  readonly configuredModels?: MagicConfig['models']
  readonly entries: readonly { readonly id: string; readonly model?: string }[]
  readonly current?: ModelSelectionRef
  readonly read: (provider: string) => ModelInfoRead
  readonly inputBudget: (provider: string, model: string) => number | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
}

export function modelCatalogRows(reader: ModelCatalogReader): readonly ModelCatalogRow[] {
  return reader.entries.map((entry) => {
    const config = reader.providers[entry.id]
    const fromEnv = (reader.env ?? process.env)[apiKeyEnvVarOf(entry.id)]
    const keySource = config?.auth === 'none' ? 'none' : config?.apiKey?.trim() ? 'config' : fromEnv?.trim() ? 'env' : undefined
    const budget = entry.model === undefined ? undefined : reader.inputBudget(entry.id, entry.model)
    const cache = reader.read(entry.id)
    const modelIds = new Set([
      ...(cache.snapshot?.models.map(model => model.id) ?? []), ...Object.keys(config?.modelOverrides ?? {}),
      ...Object.values(reader.configuredModels ?? {}).filter(mapping => mapping.provider === entry.id).map(mapping => mapping.model),
      ...(reader.current?.provider === entry.id ? [reader.current.model] : []),
    ])
    const described = reader.describe?.(entry.id, [...modelIds])
    const effectiveReasoning = Object.fromEntries([...modelIds].flatMap(model => {
      if (config === undefined) return []
      const effective = reader.current?.provider === entry.id && reader.current.model === model
        ? { ...config, protocol: reader.current.protocol } : config
      const known = described?.modelInfo && Object.hasOwn(described.modelInfo, model) ? described.modelInfo[model] : cache.snapshot?.models.find(info => info.id === model)
      const support = effectiveReasoningSupportOf(effective, model, known)
      return support === undefined ? [] : [[model, support]]
    }))
    return {
      provider: entry.id,
      ...described,
      ...(Object.keys(effectiveReasoning).length === 0 ? {} : { effectiveReasoning }),
      ...(config?.name === undefined ? {} : { name: config.name }),
      ...(config?.vendor === undefined ? {} : { vendor: config.vendor }),
      ...(config?.region === undefined ? {} : { region: config.region }),
      ...(config?.baseURL === undefined ? {} : { baseURL: config.baseURL }),
      ...(config?.protocol === undefined ? {} : { protocol: config.protocol }),
      ...(config?.auth === undefined ? {} : { auth: config.auth }),
      ...(config?.modelOverrides === undefined ? {} : { modelOverrides: config.modelOverrides }),
      ...(entry.model === undefined ? {} : { model: entry.model }),
      ...(keySource === undefined ? {} : { keySource }),
      ...(budget === undefined ? {} : { contextWindow: budget }),
      ...(Object.keys(cache).length === 0 ? {} : { cache }),
    }
  })
}

export function tierForModel(models: MagicConfig['models'], provider: string, model: string, defaultTier: MagicConfig['defaultTier']) {
  return (['cantrip', 'spell', 'arcane'] as const).find(tier => {
    const ref = models?.[tier]
    return ref?.provider === provider && ref.model === model
  }) ?? effectiveDefaultTier(defaultTier, models)
}

export function modelCatalog(reader: ModelCatalogReader, configuredModels?: NonNullable<MagicConfig['models']>): EventDataOf['model.catalog'] {
  const current = reader.current
  const budget = current === undefined ? undefined : reader.inputBudget(current.provider, current.model)
  return {
    entries: modelCatalogRows(reader),
    ...(current === undefined ? {} : { current }),
    ...(budget === undefined ? {} : { currentInputBudget: budget }),
    ...(configuredModels === undefined ? {} : { configuredModels }),
  }
}

export function providerCatalog(reader: ModelCatalogReader, note?: string): EventDataOf['provider.catalog'] {
  return { entries: modelCatalogRows(reader), vendors: vendorCatalog(), ...(note === undefined ? {} : { note }) }
}

export function skillsCatalog(found: SkillCatalog): EventDataOf['skills.catalog'] {
  return {
    skills: found.skills.map(({ name, description, path, label, source, origin }) => ({ name, description, path, label, source, origin })),
    problems: found.problems.map(({ path, message, kind }) => ({ path, message, kind })),
  }
}

export async function pathsCatalog(materials: Materials, query: string): Promise<EventDataOf['paths.catalog']> {
  const found = await materials.candidates(query, DEFAULT_MATERIAL_CANDIDATES)
  return {
    query,
    rows: found.rows.map(({ path, display, kind, external }) => ({ path, display, kind, external })),
    ...(found.note === undefined ? {} : { note: found.note }),
  }
}

export function mcpCatalog(servers: readonly McpCatalogRow[], note?: string): EventDataOf['mcp.catalog'] {
  return { servers, ...(note === undefined ? {} : { note }) }
}

export type ObservationContext = {
  readonly magic: MagicHome
  readonly cwd: string
  /** 显式指定的目标工作区路径（`--workspace` / `/target <path>`），优先于 `config.workspaceRoots`。 */
  readonly explicitWorkspace?: string
  readonly store: Pick<RecordsStore, 'readEntries' | 'blobs' | 'listSessions'> &
    Partial<Pick<RecordsStore, 'collaboration' | 'worktrees'>>
  readonly session?: string | null
  /** 无执行者时保存的明确模型选择；缺省读配置默认，不构造注册表。 */
  readonly selection?: ModelSelectionRef
  readonly switch?: ModelSwitchRequest
  /** 管理者的预检原始目录，不在查询时连接 MCP。 */
  readonly mcp: readonly McpCatalogRow[]
  /** 可选覆盖用于检测 env API key 的环境变量集合。 */
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => number
  readonly coding?: CodingOrInjection | undefined
}

const READ_COMMANDS = new Set<Command['type']>([
  'model.list', 'provider.list', 'skills.list', 'paths.list', 'mcp.list',
])

/** undefined 只表示这不是本出口处理的只读命令；读取失败抛出具体错误，由管理者回报。 */
export async function query(command: Command, context: ObservationContext): Promise<KernelEvent | undefined> {
  if (!READ_COMMANDS.has(command.type)) return undefined
  const now = context.now ?? Date.now
  const stamp = <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent => ({
    id: 0, session: context.session ?? '', turn: null, at: now(), kind, data,
  }) as KernelEvent
  if (command.type === 'mcp.list') return stamp('mcp.catalog', mcpCatalog(context.mcp))

  const loaded = loadConfig({ magic: context.magic })
  if (command.type === 'model.list' || command.type === 'provider.list') {
    const reader = await readModelCatalog(loaded, context.magic, context.selection, context.switch, now, undefined, context.env)
    if (command.type !== 'model.list') return stamp('provider.catalog', { ...providerCatalog(reader), stamp: loaded.stamp })
    const data = modelCatalog(reader, loaded.config.models)
    // 沿用会话实际选择，仅旧记录缺少档位时才从当前映射推断。
    const saved = context.session == null
      ? undefined
      : (await context.store.listSessions({ ids: [context.session] }))[0]
    if (saved?.model !== undefined && saved.modelProvider !== undefined) {
      const providerConfig = loaded.config.providers[saved.modelProvider]
      const resolved = providerConfig === undefined
        ? undefined
        : resolveConnection({ providerId: saved.modelProvider, config: providerConfig })
      if (resolved !== undefined) {
        return stamp('model.catalog', {
          ...data,
          stamp: loaded.stamp,
          current: {
            protocol: resolved.config.protocol ?? 'responses',
            endpoint: resolved.baseURL,
            provider: saved.modelProvider,
            model: saved.model,
            choice: saved.modelChoice ?? tierForModel(loaded.config.models, saved.modelProvider, saved.model, loaded.config.defaultTier),
            ...(data.current?.reasoning === undefined ? {} : { reasoning: data.current.reasoning }),
          },
        })
      }
    }
    return stamp('model.catalog', { ...data, stamp: loaded.stamp })
  }

  // 观察已选会话时沿用记录归属（若会话或协作成员挂载了活跃 Git Worktree，优先对齐活跃工作树根）；
  // 空白窗口使用当前工作区配置（显式指定路径优先于 workspaceRoots）。
  let activeWorktreeRoot: string | undefined
  if (context.session != null) {
    const member = context.store.collaboration?.getMemberBySession(context.session)
    const wtSession =
      member?.workspaceMode === 'worktree' ? context.session : (member?.collabId ?? context.session)
    const wtId = context.store.worktrees?.getSessionActiveWorktree(wtSession) ?? null
    const activeWt = wtId === null ? undefined : context.store.worktrees?.getWorktree(wtId)
    if (activeWt !== undefined && activeWt.state === 'active' && existsSync(activeWt.path)) {
      activeWorktreeRoot = activeWt.path
    } else if (
      member?.workspaceMode === 'worktree' &&
      member.worktreePath !== undefined &&
      existsSync(member.worktreePath)
    ) {
      activeWorktreeRoot = member.worktreePath
    }
  }
  const saved =
    context.session == null
      ? undefined
      : (await context.store.listSessions({ ids: [context.session] }))[0]?.workspace
  const primaryRoots = saved ?? workspaceOf(loaded, context.cwd, context.explicitWorkspace, context.coding).roots()
  const workspace =
    activeWorktreeRoot !== undefined
      ? resolveWorkspaceFactory(context.coding).create({
          roots: [activeWorktreeRoot, ...primaryRoots.filter((r) => r !== activeWorktreeRoot)],
        })
      : saved === undefined
        ? workspaceOf(loaded, context.cwd, context.explicitWorkspace, context.coding)
        : resolveWorkspaceFactory(context.coding).create({ roots: saved })
  if (command.type === 'skills.list') return stamp('skills.catalog', skillsCatalog((await createSkills({
    roots: () => workspace.roots(), magicBase: context.magic.base, home: context.magic.home,
    sources: loaded.config.skills?.sources ?? [],
  }).discover())))
  if (command.type === 'paths.list') return stamp('paths.catalog', await pathsCatalog(
    resolveMaterialsProvider(context.coding).create({ workspace, home: context.magic.home, sources: loaded.config.skills?.sources }),
    command.query,
  ))
  return undefined
}

export async function readModelCatalog(
  loaded: LoadedConfig,
  magic: MagicHome,
  selection: ModelSelectionRef | undefined,
  request: ModelSwitchRequest | undefined,
  now: () => number,
  providedInfo?: ModelInfoService,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<ModelCatalogReader> {
  const providers = loaded.config.providers
  const info = providedInfo ?? createModelInfoService({
    connections: () => Object.entries(providers).map(([providerId, config]) => {
      const resolved = resolveConnection({ providerId, config, ...(env === undefined ? {} : { env }) })
      return { ...resolved, access: cacheAccessFor({ vendor: resolved.config.vendor, baseURL: resolved.baseURL, protocol: resolved.config.protocol }) }
    }),
    cache: createFileModelInfoCache(magic.base), now, fetch: globalThis.fetch,
    metadata: createModelsDevResource(magic.base, globalThis.fetch, now),
  })
  await info.warmup() // 仅读缓存并核接入范围；peek 不会触发刷新。
  const picked = request === undefined && selection !== undefined ? { ok: true as const, selection } : resolveModelChoice({
    providers, configuredModels: loaded.config.models, defaultTier: loaded.config.defaultTier, defaults: selection,
    config: request, modelInfoOf: (provider, model) => info.model(provider, model)
  })
  if (request !== undefined && !picked.ok) throw new Error(picked.reason)
  const current = picked.ok ? picked.selection : undefined
  return {
    providers,
    describe: info.describe,
    configuredModels: loaded.config.models,
    entries: Object.keys(providers).map(id => ({ id })),
    ...(current === undefined ? {} : { current }),
    ...(env === undefined ? {} : { env }),
    read: (provider) => info.peek(provider),
    inputBudget: (provider, model) => {
      const config = providers[provider]
      return config === undefined ? undefined : modelSpecOf(config, model, info.model(provider, model)).inputBudget
    },
  }
}

export function noModelAdvice(input: {
  /** 配好的连接条数（**不是**「缺省是谁」——两者答的是不同的问题）。 */
  readonly connections: number
  /** 此刻真会走的那一条定下来了没有（注册表的 `current()`，不是配置里的缺省）。 */
  readonly hasModel: boolean
}): string | undefined {
  if (input.hasModel) return undefined
  if (input.connections === 0) return '还没有接上供应商——敲 /model connect 接一条'

  return '还没有选好走哪个模型——敲 /model 挑一个'
}

export function noModelRefusal(input: {
  readonly connections: number
  readonly hasModel: boolean
}): string | undefined {
  const advice = noModelAdvice(input)
  if (advice === undefined) return undefined

  return `${advice}（原稿在 ↑ 里）`
}

export function providerRemovedNote(
  provider: string,
  state: { readonly connections: number; readonly hasModel: boolean },
): string {
  const advice = noModelAdvice(state)

  return advice === undefined ? `「${provider}」已断开` : `「${provider}」已断开，${advice}`
}

export function noticesOf(
  rulesProblems: readonly RulesProblem[],
  connections: readonly McpConnection[],
): readonly string[] {
  const said: string[] = []

  // **只数「坏了」那一类**（2026-09-20 裁）：取舍那类（原生顶掉同名的兼容规则、AGENTS
  // 顶掉 CLAUDE）是**产品按设计做的选择**——为它每次开屏报一句就是噪音，而它**不是故障**。
  const broken = rulesProblems.filter((problem) => problem.kind === 'error')
  if (broken.length > 0) {
    said.push(`项目规约里有 ${broken.length} 条没能加载（\`magic doctor\` 看缘由）`)
  }
  said.push(
    ...mcpNoticesOf(
      connections.map((connection) => ({
        server: connection.server,
        state: connection.state,
        rejected: connection.rejected.length,
      })),
    ),
  )

  return said
}
