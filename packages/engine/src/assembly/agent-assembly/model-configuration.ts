import {
  PREFERENCES_FILE_NAME,
  type AgentModelConfig,
  type MagicConfig,
  type MagicHome,
  type ModelCacheAccess,
  type ModelInfo,
  type ModelSource,
  type PrefsSetRequest,
  type ProviderConfig,
  type SettingsAction,
} from '@magic/protocol'
import {
  createModelInfoService,
  createModelRegistry,
  createWebSource,
  DEEPSEEK_WEB_ORIGIN,
  resolveConnection,
  type EventStamper,
  type FetchLike,
  type ModelInfoService,
  type ModelRegistry,
  type WebServiceRef,
} from '@magic/agent-core'
import type { CodingOrInjection } from '../../coding-defaults.ts'
import {
  configStamp as configStampOf,
  loadConfig,
  removeProvider,
  saveDefaultTier,
  setPreferences,
  type LoadedConfig,
} from '../../state/index.ts'
import { bindModelChoice } from '../../state/agent-models.ts'
import { cacheAccessFor, connectionScopeChanged } from '../../state/cache-access.ts'
import { createFileModelInfoCache } from '../../state/model-cache.ts'
import { createModelsDevResource } from '../../state/models-dev-resource.ts'
import { createSettings } from '../../state/settings.ts'

/** 连接资料、配置水位与可重建缓存；每个 Agent 的模型选择由调用者独立持有。 */
export function createModelConfiguration(input: {
  readonly loaded: LoadedConfig
  readonly magic: MagicHome
  readonly environment: Readonly<Record<string, string>>
  readonly fetch: FetchLike
  readonly now: () => number
  readonly coding?: CodingOrInjection | undefined
  readonly onError: (message: string) => void
  readonly onChange: () => void
}) {
  const { loaded, magic, environment, fetch, now, onError, onChange } = input
  let providerBook: Readonly<Record<string, ProviderConfig>> = loaded.config.providers

  let configuredModels: MagicConfig['models'] = loaded.config.models
  let defaultTier: MagicConfig['defaultTier'] = loaded.config.defaultTier
  let webConfig: MagicConfig['web'] = loaded.config.web

  const modelCache = createFileModelInfoCache(magic.base)

  let configStamp = loaded.stamp === undefined ? configStampOf(loaded.path) : loaded.stamp
  const preferencesPath = `${magic.base}/${PREFERENCES_FILE_NAME}`
  let preferencesStamp = configStampOf(preferencesPath)

  const cacheAccessOf = (provider: string, config: ProviderConfig | undefined): ModelCacheAccess => {
    const resolved = config === undefined ? undefined : resolveConnection({ providerId: provider, config, env: environment })
    return cacheAccessFor({ vendor: resolved?.config.vendor, baseURL: resolved?.baseURL, protocol: resolved?.config.protocol })
  }

  const twoNotes = (...said: readonly (string | undefined)[]): string | undefined => {
    const parts = said.filter((one): one is string => one !== undefined)
    return parts.length === 0 ? undefined : parts.join('；')
  }

  const dropCacheQuietly = async (
    target: { readonly provider: string; readonly access: ModelCacheAccess } | undefined,
  ): Promise<string | undefined> => {
    if (target === undefined) return undefined

    try {
      await modelCache.drop(target.provider, target.access)
      return undefined
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return `旧缓存没能清掉（${reason}）——它不会串进当前范围，但会占着磁盘`
    }
  }

  const syncProviderBook = (): Promise<string | undefined> | undefined => {
    const stamp = configStampOf(loaded.path)
    if (stamp === configStamp) return
    const reloaded = loadConfig({ path: loaded.path, magic })
    const previous = providerBook
    const nextProviders = reloaded.config.providers
    const dropTargets = Object.entries(previous)
      .filter(([provider, config]) => connectionScopeChanged(config, nextProviders[provider]))
      .map(([provider, config]) => ({ provider, access: cacheAccessOf(provider, config) }))
    // 先更新配置水位防重入递归，再保持 providerBook 指向旧范围以让 modelInfo.drop 作废旧 scope。
    configStamp = stamp
    const dropped = dropTargets.map(target => {
      let task: Promise<void>
      try {
        task = modelInfo.drop(target.provider)
      } catch (error) {
        task = Promise.reject(error)
      }
      return task.then(
        () => undefined,
        async error => {
          const fallback = await dropCacheQuietly(target)
          const note = twoNotes(
            `模型缓存未能更新：${error instanceof Error ? error.message : String(error)}`,
            fallback,
          )!
          onError(note)
          return note
        },
      )
    })
    providerBook = nextProviders
    configuredModels = reloaded.config.models
    defaultTier = reloaded.config.defaultTier
    webConfig = reloaded.config.web
    return Promise.all(dropped).then(notes => twoNotes(...notes))
  }

  const modelInfo: ModelInfoService = createModelInfoService({
    connections: () => {
      syncProviderBook()

      return Object.entries(providerBook).map(([id, config]) => {
        const resolved = resolveConnection({ providerId: id, config, env: environment })
        return { ...resolved, access: cacheAccessOf(id, config) }
      })
    },
    cache: modelCache,
    metadata: createModelsDevResource(magic.base, fetch, now),
    fetch,
    now,
    onChange,
  })

  modelInfo.warmup()

  const knownModelOf = (provider: string, model: string): ModelInfo | undefined =>
    modelInfo.model(provider, model)

  const registryOf = (
    selection: (Omit<AgentModelConfig, 'protocol' | 'endpoint'> & Partial<ModelSource>) | undefined,
    stamper: EventStamper,
  ): ModelRegistry => {
    const registry = createModelRegistry({
      providers: providerBook,
      providersOf: () => {
        syncProviderBook()
        return providerBook
      },
      stamper,
      fetch,
      env: environment,
      configPath: loaded.path,
      modelInfoOf: knownModelOf,
    })
    if (selection !== undefined) {
      if (typeof selection.provider !== 'string' || selection.provider.trim() === '') {
        throw new Error('这条工作保存的模型组合缺少连接（provider）——请在 /config · 模型与连接 确认连接；历史记录已保留')
      }
      if (typeof selection.model !== 'string' || selection.model.trim() === '') {
        throw new Error('这条工作保存的模型组合缺少模型（model）——请在 /config · 模型与连接 为该连接设置精确型号；历史记录已保留')
      }
      const result = registry.use(selection)
      if (!result.ok) throw new Error(`这条工作保存的模型组合按当前配置接不回来：${result.reason}——请在 /config · 模型与连接 检查档位映射与连接设置；历史记录已保留`)
    }
    return registry
  }

  const cantrip = (stamper: EventStamper) => {
    syncProviderBook()
    return bindModelChoice({
      configuredModels,
      request: { choice: 'cantrip' },
      options: {
        providers: providerBook,
        stamper,
        fetch,
        env: environment,
        configPath: loaded.path,
        modelInfoOf: knownModelOf,
      },
    })
  }

  const webSource = (): WebServiceRef => {
    syncProviderBook()

    if (webConfig === undefined) {
      return {
        ok: false,
        reason: '网页服务尚未配置——请通过 /web（或设置 · 工具接入）选择 DeepSeek 连接，或接入外部 MCP 网页工具；临时读取公开页面可改用 exec 跑 curl',
      }
    }

    const config = providerBook[webConfig.provider]
    if (config === undefined) {
      return {
        ok: false,
        reason: `网页服务引用的连接「${webConfig.provider}」已不存在——请通过 /web 重新选择 DeepSeek 连接，或改用已接入的 MCP 网页工具`,
      }
    }
    if (config.vendor !== 'deepseek') {
      return {
        ok: false,
        reason: `网页服务连接「${webConfig.provider}」不是 DeepSeek 官方连接——内置网页工具仅支持 DeepSeek，请通过 /web 切换连接或改用外部 MCP 网页工具`,
      }
    }

    const resolved = resolveConnection({ providerId: webConfig.provider, config, env: environment })
    if (resolved.baseURL !== DEEPSEEK_WEB_ORIGIN) {
      return {
        ok: false,
        reason: `网页服务连接「${webConfig.provider}」的有效地址不是固定的 ${DEEPSEEK_WEB_ORIGIN}——内置网页工具仅支持 DeepSeek 官方地址，请通过 /web 调整或改用外部 MCP 网页工具`,
      }
    }
    const apiKey = resolved.apiKey?.trim() ?? ''
    if (apiKey === '') {
      return {
        ok: false,
        reason: `网页服务连接「${webConfig.provider}」缺少凭据——请在 /model 连接设置中填写 API Key（或配置对应环境变量），也可改用外部 MCP 网页工具`,
      }
    }

    return {
      ok: true,
      provider: webConfig.provider,
      scope: `${webConfig.provider}\u0000${apiKey}`,
      web: createWebSource({ apiKey, fetch }),
    }
  }

  let configWrites: Promise<void> = Promise.resolve()

  function persistDefaultTier(tier: 'cantrip' | 'spell' | 'arcane'): Promise<boolean> {
    const run = configWrites.then(async (): Promise<boolean> => {
      try {
        const outcome = await saveDefaultTier({ path: loaded.path, expectedStamp: configStamp, tier })
        if (!outcome.ok) return false
        defaultTier = tier
        configStamp = configStampOf(loaded.path)
        return true
      } catch { return false }
    })
    configWrites = run.then(() => undefined, () => undefined)
    return run
  }

  function save(action: Extract<SettingsAction, { type: 'provider.save' | 'model.configure' | 'model.override' | 'web.configure' }>): Promise<{ note: string; saved: boolean }> {
    const run = configWrites.then(async (): Promise<{ note: string; saved: boolean }> => {
      let note: string
      let saved = false
      try {
        const expected = 'expectedStamp' in action && action.expectedStamp !== undefined ? action.expectedStamp : configStamp
        note = await createSettings({
          magic,
          configPath: loaded.path,
          environment,
          fetch,
          now,
          ...(input.coding === undefined ? {} : { coding: input.coding }),
        }).apply(action, expected)
        saved = true
        note = twoNotes(note, await syncProviderBook())!
        await modelInfo.warmup()
      } catch (error) { note = error instanceof Error ? error.message : String(error) }
      return { note, saved }
    })
    configWrites = run.then(() => undefined, () => undefined)
    return run
  }

  function remove(provider: string) {
    const run = configWrites.then(async () => {
      const removed = providerBook[provider]
      const removedTarget =
        removed === undefined ? undefined : { provider, access: cacheAccessOf(provider, removed) }

      const outcome = await removeProvider({
        path: loaded.path,
        expectedStamp: configStamp,
        provider,
      })
      if (!outcome.ok) {
        return outcome
      }

      // 先推进 configStamp 防止 modelInfo.drop 读取 connections 时重入 syncProviderBook，
      // 再在删除 providerBook 条目前对旧范围发起 drop。
      configStamp = configStampOf(loaded.path)
      let dropTask: Promise<void>
      try {
        dropTask = modelInfo.drop(provider)
      } catch (error) {
        dropTask = Promise.reject(error)
      }
      const dropResult = dropTask.then(
        () => undefined,
        error => {
          const reason = error instanceof Error ? error.message : String(error)
          onError(`模型缓存未能更新：${reason}`)
          return `旧缓存没能清掉（${reason}）——它不会串进当前范围，但会占着磁盘`
        },
      )

      const next = { ...providerBook }
      delete next[provider]
      providerBook = next
      const reloaded = loadConfig({ path: loaded.path, magic }).config
      configuredModels = reloaded.models
      defaultTier = reloaded.defaultTier
      webConfig = reloaded.web

      const dropNote = await dropResult
      const cleared = dropNote ?? await dropCacheQuietly(removedTarget)

      return { ok: true as const, note: cleared }
    })
    configWrites = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    info: modelInfo,
    get providers() { return providerBook },
    get configured() { return configuredModels },
    get defaultTier() { return defaultTier },
    get stamp() { return configStamp },
    persistDefaultTier,
    sync: syncProviderBook,
    registry: registryOf,
    knownModel: knownModelOf,
    cantrip,
    webSource,
    save,
    remove,
    async setPrefs(request: PrefsSetRequest) {
      const outcome = await setPreferences({ path: preferencesPath, expectedStamp: preferencesStamp, request })
      if (outcome.ok) preferencesStamp = configStampOf(preferencesPath)
      return outcome
    },
    syncPreferences: () => { preferencesStamp = configStampOf(preferencesPath) },
  }
}
