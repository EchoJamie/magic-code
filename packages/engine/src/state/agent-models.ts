import { createHash } from 'node:crypto'
import { apiKeyEnvVarOf, type MagicConfig } from '@magic/protocol'
import type { AgentModelConfig, AgentRoleConfig, MagicHome, ModelSwitchRequest, ProviderConfig } from '@magic/protocol'
import { createModelInfoService, createModelRegistry, createModelGateway, modelSpecOf, resolveConnection, resolveApiKey, selectModel } from '@magic/agent-core'
import type { ModelRegistry, ModelRegistryOptions, ModelSelection, ModelSwitchResult } from '@magic/agent-core'
import { effectiveDefaultTier, loadConfig } from './index.ts'
import type { ModelChoice } from '@magic/protocol'
import { cacheAccessFor } from './cache-access.ts'
import { createFileModelInfoCache } from './model-cache.ts'
import { createModelsDevResource } from './models-dev-resource.ts'

/** 运行选择的唯一解析边界；缺失不猜测，思考修改不重新读取映射。 */
export function resolveModelChoice(input: {
  readonly providers: Readonly<Record<string, ProviderConfig>>
  readonly configuredModels?: NonNullable<MagicConfig['models']>
  /** 开局档位记录（config 的 defaultTier）——新会话与未指定档位的工作落在它指向的档。缺省走统一兜底（spell → arcane → cantrip）。 */
  readonly defaultTier?: ModelChoice
  readonly defaults?: AgentModelConfig
  readonly newAgent?: boolean
  readonly role?: ModelSwitchRequest
  readonly config?: ModelSwitchRequest
  readonly modelInfoOf?: ModelRegistryOptions['modelInfoOf']
}): ModelSwitchResult {
  let selection: Parameters<typeof selectModel>[1] | undefined = input.defaults
  if (input.newAgent && selection !== undefined) {
    const mapping = input.configuredModels?.[selection.choice]
    selection = mapping === undefined ? undefined : {
      choice: selection.choice, ...mapping,
      ...(mapping.provider === selection.provider && mapping.model === selection.model && selection.reasoning !== undefined ? { reasoning: selection.reasoning } : {}),
    }
  }
  for (const request of [input.config?.choice === undefined ? input.role : undefined, input.config]) {
    if (request === undefined) continue
    for (const key of Object.keys(request)) if (!['choice', 'reasoning'].includes(key)) return { ok: false, reason: `模型选择不接受 ${key}；请选择 Cantrip、Spell 或 Arcane` }
    if (request.choice === undefined && request.reasoning === undefined) return { ok: false, reason: '请选择模型档位，或设置思考等级' }
    if (request.choice !== undefined) {
      if (!['cantrip', 'spell', 'arcane'].includes(request.choice)) return { ok: false, reason: '未知模型档位；只能选择 cantrip / spell / arcane' }
      const mapping = input.configuredModels?.[request.choice]
      if (mapping === undefined) return { ok: false, reason: `${labelOf(request.choice)} 尚未配置；请在 /config · 模型与连接 中设置` }
      const changed = selection?.provider !== mapping.provider || selection.model !== mapping.model
      selection = { choice: request.choice, ...mapping, ...(request.reasoning === undefined
        ? changed ? {} : selection?.reasoning === undefined ? {} : { reasoning: selection.reasoning }
        : { reasoning: request.reasoning }) }
    } else {
      if (selection === undefined && input.newAgent) {
        // 新建 Agent 或其继承档位已被移除时，仅修改 reasoning 仍应回落到统一默认档位再应用思考参数。
        const choice = effectiveDefaultTier(input.defaultTier, input.configuredModels)
        const mapping = input.configuredModels?.[choice]
        if (mapping === undefined) return { ok: false, reason: `${labelOf(choice)} 尚未配置；请在 /config · 模型与连接 中设置` }
        selection = { choice, ...mapping }
      }
      if (selection !== undefined) selection = { ...selection, reasoning: request.reasoning }
      else return { ok: false, reason: '当前还没有模型；请先在 /model 选择模型档位' }
    }
  }
  if (selection === undefined) {
    // 未指定档位 ⇒ 落在开局档位记录指向的档（缺省走统一兜底：spell → arcane → cantrip）。
    const choice = effectiveDefaultTier(input.defaultTier, input.configuredModels)
    const mapping = input.configuredModels?.[choice]
    if (mapping === undefined) return { ok: false, reason: `${labelOf(choice)} 尚未配置；请在 /config · 模型与连接 中设置` }
    selection = { choice, ...mapping }
  }
  return selectModel({ providers: input.providers, modelInfoOf: input.modelInfoOf }, selection)
}

const labelOf = (choice: string): string => choice[0]!.toUpperCase() + choice.slice(1)

/** 每个成员独立 registry；继承的是此前有效组合，显式选择才解析当前映射。 */
export function createAgentModels(input: {
  readonly options: ModelRegistryOptions
  readonly configuredModels?: NonNullable<MagicConfig['models']>
  readonly defaults: ModelSelection
  readonly role?: AgentRoleConfig
  readonly config?: ModelSwitchRequest
}): { readonly ok: true; readonly models: ModelRegistry; readonly selection: ModelSelection } | { readonly ok: false; readonly reason: string } {
  const resolved = resolveModelChoice({ newAgent: true, ...input.options, configuredModels: input.configuredModels, defaults: input.defaults, role: input.role?.model, config: input.config })
  if (!resolved.ok) return resolved
  const models = createModelRegistry(input.options)
  const chosen = models.use(resolved.selection)
  return chosen.ok ? { ...chosen, models } : chosen
}

export function validateSelection(input: { readonly models: ModelRegistry; readonly configuredModels?: NonNullable<MagicConfig['models']>; readonly providers: Readonly<Record<string, ProviderConfig>>; readonly config: ModelSwitchRequest; readonly modelInfoOf?: ModelRegistryOptions['modelInfoOf'] }) {
  return resolveModelChoice({ ...input, defaults: input.models.current() })
}

/** 同步离线预检配置与缓存（不联网）；供调度器启动与异步入口共用。 */
export function resolveManagedModelSync(input: {
  readonly magic: MagicHome
  readonly environment: Readonly<Record<string, string>>
  readonly defaults?: AgentModelConfig
  readonly role?: string
  readonly model?: ModelSwitchRequest
  /** 默认 true（新派生/无活模型重读档位映射）；在位仅调 reasoning 时可设为 false 保持运行中会话原锁定模型。 */
  readonly newAgent?: boolean
  /** 默认 true；调用方仅需解析映射与思考能力时可设为 false 跳过密钥校验。 */
  readonly requireApiKey?: boolean
}): AgentModelConfig {
  const { loaded, info } = managedModelContextSync(input.magic, input.environment)
  const role = input.role === undefined ? undefined : loaded.config.agentRoles?.[input.role]
  if (input.role !== undefined && (!Object.hasOwn(loaded.config.agentRoles ?? {}, input.role) || role === undefined)) throw new Error(`未知角色「${input.role}」`)
  const resolved = resolveModelChoice({
    providers: loaded.config.providers, configuredModels: loaded.config.models,
    defaultTier: loaded.config.defaultTier,
    newAgent: input.newAgent ?? true, defaults: input.defaults, role: role?.model, config: input.model,
    modelInfoOf: (provider, model) => info.model(provider, model),
  })
  if (!resolved.ok) throw new Error(resolved.reason)
  if (input.requireApiKey !== false) {
    resolveApiKey({ providerId: resolved.selection.provider, config: loaded.config.providers[resolved.selection.provider]!, env: input.environment, configPath: loaded.path })
  }
  return resolved.selection
}

/** manager 预检只读配置与匹配接入身份的缓存，不联网。 */
export async function resolveManagedModel(input: {
  readonly magic: MagicHome
  readonly environment: Readonly<Record<string, string>>
  readonly defaults?: AgentModelConfig
  readonly role?: string
  readonly model?: ModelSwitchRequest
  readonly newAgent?: boolean
}): Promise<AgentModelConfig> {
  return resolveManagedModelSync(input)
}

function managedModelContextSync(magic: MagicHome, environment: Readonly<Record<string, string>>) {
  const loaded = loadConfig({ magic })
  const info = createModelInfoService({
    connections: () => Object.entries(loaded.config.providers).map(([providerId, config]) => {
      const resolved = resolveConnection({ providerId, config, env: environment })
      return { ...resolved, access: cacheAccessFor({ vendor: resolved.config.vendor, baseURL: resolved.baseURL, protocol: resolved.config.protocol }) }
    }),
    cache: createFileModelInfoCache(magic.base), now: Date.now,
    metadata: createModelsDevResource(magic.base, async () => { throw new Error('配置预检不允许联网') }),
    fetch: async () => { throw new Error('配置预检不允许联网') },
  })
  info.warmup()
  return { loaded, info }
}

/** 协调者只读已配置的档位及已知能力；不发分类或模型请求。 */
export async function managedModelChoices(magic: MagicHome, environment: Readonly<Record<string, string>>) {
  const { loaded, info } = managedModelContextSync(magic, environment)
  return (['cantrip', 'spell', 'arcane'] as const).map(choice => {
    const mapping = loaded.config.models?.[choice]
    if (mapping === undefined) return { choice, configured: false }
    const known = info.model(mapping.provider, mapping.model)
    const override = loaded.config.providers[mapping.provider]?.modelOverrides?.[mapping.model]
    return { choice, configured: true, ...mapping,
      capabilities: known?.capabilities === undefined ? override?.capabilities : { ...known.capabilities, ...override?.capabilities },
      reasoning: override?.reasoningSupport ?? known?.reasoning }
  })
}

/** 独立内务调用：先验证默认组合，再按实际能力及适配选择是否关闭思考。 */
export function bindModelChoice(input: {
  readonly options: ModelRegistryOptions
  readonly configuredModels: MagicConfig['models']
  readonly request: ModelSwitchRequest
}): import('@magic/agent-core').CompressionPreparation {
  const mapping = input.configuredModels?.[input.request.choice ?? 'cantrip']
  const config = mapping === undefined ? undefined : input.options.providers[mapping.provider]
  const known = structuredClone(mapping === undefined ? undefined : input.options.modelInfoOf?.(mapping.provider, mapping.model))
  // 仅供本会话内比较；不向事件或记录输出连接凭据。
  const identity = createHash('sha256').update(JSON.stringify([mapping, config, known,
    mapping === undefined ? undefined : input.options.apiKeys?.[mapping.provider], mapping === undefined ? undefined : (input.options.env ?? process.env)[apiKeyEnvVarOf(mapping.provider)]])).digest('hex')
  try {
    const resolved = resolveModelChoice({ ...input.options, configuredModels: input.configuredModels,
      config: { ...input.request, choice: input.request.choice ?? 'cantrip', reasoning: { mode: 'default' } } })
    if (!resolved.ok) return { failure: resolved.reason, identity }
    const off = selectModel(input.options, { ...resolved.selection, reasoning: { mode: 'off' } })
    const chosen = off.ok ? off.selection : resolved.selection
    const captured = structuredClone(config!)
    const gateway = createModelGateway({ ...input.options, providerId: chosen.provider,
      model: chosen.model, reasoning: chosen.reasoning, config: captured,
      apiKey: input.options.apiKeys?.[chosen.provider], modelInfoOf: () => known })
    return { gateway, identity, inputBudget: modelSpecOf(captured, chosen.model, known)?.inputBudget,
      location: `${input.options.configPath} → providers.${chosen.provider}.modelOverrides.${chosen.model}.limits` }
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error), identity }
  }
}
