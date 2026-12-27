import { diagnosticsOf, publicVoiceConfig, type MagicHome } from '@magic/protocol'
import { saveDiagnostics } from './diagnostics.ts'
/** 原生设置的应用动作；复用配置解析、保存、缓存和授权，不装配工作。 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { SettingsAction, SettingsSnapshot, ModelSelectionRef, ModelSwitchRequest } from '@magic/protocol'
import { CONFIG_FILE_NAME, PREFERENCES_FILE_NAME, expandHome, apiKeyEnvVarOf } from '@magic/protocol'
import { DEEPSEEK_WEB_ORIGIN } from '@magic/agent-core'
import { resolveWorkspaceFactory, type CodingOrInjection } from '../coding-defaults.ts'
import type { FetchLike, ModelInfoService } from '@magic/agent-core'
import { createModelInfoService, resolveConnection, selectModel, vendorCatalog } from '@magic/agent-core'
import { searchModelsDev as searchModelsDevCatalog } from '@magic/agent-core'
import { loadConfig, loadPreferences, parseConfig, webReferenceProblem, type LoadedConfig } from './index.ts'
import { editConfigFile, saveProvider, removeProvider, configureModel, saveDefaultTier, configureWeb, setPreferences } from './index.ts'
import { createFileModelInfoCache } from './model-cache.ts'
import { createModelsDevResource } from './models-dev-resource.ts'
import { configStamp } from './index.ts'
import { cacheAccessFor, connectionScopeChanged } from './cache-access.ts'
import { providerCatalog, readModelCatalog } from './observation.ts'
export type SettingsContext = {
  readonly magic: MagicHome
  readonly configPath?: string
  readonly preferencesPath?: string
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly fetch: FetchLike
  readonly now?: () => number
  readonly coding?: CodingOrInjection | undefined
}
const book = (v: unknown): Record<string, unknown> => Object.assign(Object.create(null), typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {})

export function createSettings(context: SettingsContext) {
  const configPath = context.configPath ?? `${context.magic.base}/${CONFIG_FILE_NAME}`
  const preferencesPath = context.preferencesPath ?? `${context.magic.base}/${PREFERENCES_FILE_NAME}`
  let currentLoaded: LoadedConfig | undefined
  let info: ModelInfoService | undefined
  /** 公共目录那份（模型信息与手动检索共用一份；按需从文件解析，不常驻轮询）。 */
  const modelsDev = createModelsDevResource(context.magic.base, context.fetch, context.now ?? Date.now)
  function modelInfo(loaded: LoadedConfig): ModelInfoService {
    if (info !== undefined && currentLoaded !== undefined) for (const [provider, config] of Object.entries(currentLoaded.config.providers)) {
      if (connectionScopeChanged(config, loaded.config.providers[provider])) info.drop(provider)
    }
    currentLoaded = loaded
    if (info === undefined) {
      info = createModelInfoService({ connections: () => Object.entries(currentLoaded!.config.providers).map(([providerId, config]) => {
        const resolved = resolveConnection({ providerId, config, env: context.environment })
        return { ...resolved, access: cacheAccessFor({ vendor: resolved.config.vendor, baseURL: resolved.baseURL, protocol: resolved.config.protocol }) }
      }), cache: createFileModelInfoCache(context.magic.base), now: context.now ?? Date.now, fetch: context.fetch,
      metadata: modelsDev })
    }
    return info
  }
  async function read(): Promise<Omit<SettingsSnapshot, 'preview'>> {
    const stamp = configStamp(configPath)
    const preferencesStamp = configStamp(preferencesPath)
    const loaded = loadConfig({ magic: context.magic, path: configPath })
    const loadedPrefs = loadPreferences({ magic: context.magic, path: preferencesPath })
    const config = loaded.config
    const prefs = loadedPrefs.preferences
    const providers = Object.fromEntries(Object.entries(config.providers).map(([id, { apiKey, ...entry }]) => [id, {
      ...entry, keyConfigured: entry.auth !== 'none' && !!apiKey?.trim(), keySource: entry.auth === 'none' ? 'none' : apiKey?.trim() ? 'config' : context.environment[apiKeyEnvVarOf(id)]?.trim() ? 'env' : 'missing',
    }]))
    const servers = Object.fromEntries(Object.entries(config.mcp?.servers ?? {}).map(([name, server]) => {
      if ('url' in server) return [name, { url: server.url, secretNames: Object.keys(server.headers ?? {}) }]
      return [name, { command: server.command, args: server.args ?? [], secretNames: Object.keys(server.env ?? {}) }]
    }))
    const raw = stamp === null ? {} : book(JSON.parse(readFileSync(configPath, 'utf8')))
    const configuration = {
      ...diagnosticsOf(config),
      providers, models: config.models ?? {}, web: config.web ?? {}, agentRoles: raw.agentRoles ?? {},
      defaultTier: config.defaultTier ?? 'cantrip',
      inputMode: prefs.inputMode ?? 'queue',
      turnDuration: prefs.turnDuration ?? 'elapsed',
      experimental: prefs.experimental ?? {},
      ...(prefs.voice === undefined ? {} : { voice: publicVoiceConfig(prefs.voice, context.environment) }),
      mcp: { servers }, rules: raw.rules ?? {}, skills: raw.skills ?? {},
      ...(raw.workspaceRoots === undefined ? {} : { workspaceRoots: raw.workspaceRoots }),
      statusLine: prefs.statusLine ?? { cells: ['session', 'branch', 'model', 'context'], color: true },
      motion: prefs.motion ?? {},
      theme: prefs.theme ?? {},
    }
    const sources = ['rules.sources', 'rules.linkSources', 'skills.sources'].flatMap(source => {
      const [section, key] = source.split('.') as [string, string]
      return ((book(raw[section])[key] ?? []) as string[]).map(path => {
        const expanded = expandHome(path, context.magic.home)
        let resolved = expanded, problem: string | undefined
        if (!isAbsolute(expanded)) problem = '须使用绝对路径或 ~ 开头的路径'
        else try { resolved = realpathSync(expanded); if (source === 'skills.sources' && !statSync(resolved).isDirectory()) problem = '技能来源须是目录' } catch { problem = '路径不存在或不可读取' }
        return { source, path, resolved, ...(problem === undefined ? {} : { problem }) }
      })
    })
    const currentInfo = modelInfo(loaded)
    if (Object.keys(config.providers).length) await currentInfo.refreshMetadata()
    const reader = await readModelCatalog(loaded, context.magic, undefined, undefined, context.now ?? Date.now, currentInfo)
    const catalog = providerCatalog({ ...reader, env: context.environment }).entries
    if (configStamp(configPath) !== stamp || configStamp(preferencesPath) !== preferencesStamp) throw new Error('配置在读取期间已改变，请重新读取')
    return {
      configPath, preferencesPath, base: context.magic.base, stamp, preferencesStamp, configuration, catalog,
      vendors: vendorCatalog(), sources,
    }
  }
  async function apply(action: SettingsAction, stamp: string | null): Promise<string> {
    if (action.type === 'prefs.set') {
      if (configStamp(preferencesPath) !== stamp) throw new Error('配置已被修改，请重新读取后再保存；输入已保留')
      const outcome = await setPreferences({ path: preferencesPath, expectedStamp: stamp, request: action })
      if (!outcome.ok) throw new Error(outcome.reason)
      return '已保存；运行中的入口随后采用，离线入口下次启动采用' + (outcome.note ? '；' + outcome.note : '')
    }
    if (configStamp(configPath) !== stamp) throw new Error('配置已被修改，请重新读取后再保存；输入已保留')
    const loaded = loadConfig({ magic: context.magic, path: configPath })
    if (action.type === 'diagnostics.set') {
      const { type, source, ...change } = action
      await saveDiagnostics(context.magic, change, stamp)
      return '诊断设置已保存；运行中的入口随后采用，离线入口下次启动采用'
    }
    const currentInfo = modelInfo(loaded)
    // 网页配置的保存与浏览不触发任何模型侧请求；其余设置沿用原有缓存预热。
    if (action.type !== 'web.configure') await currentInfo.warmup()
    const snapshots = Object.entries(loaded.config.providers).map(([provider, config]) => ({ provider, config, snapshot: currentInfo.peek(provider).snapshot }))
    // 角色保存只判结构与明显冲突（档位是否配置、地址／协议能否解析），
    // 对话与思考能力都留给创建成员或真实请求时解析。形制（字段、枚举、类型）
    // 由下方 `parseConfig` 校验；这里只多守一条——写了 model 就要指明档位。
    if (action.type === 'role.save' && action.role.model !== undefined) {
      const model = action.role.model
      const conflict = typeof model !== 'object' || model === null || Array.isArray(model)
        ? '须是对象' : model.choice === undefined ? '须明确选择模型档位（Cantrip / Spell / Arcane）' : undefined
      if (conflict !== undefined) throw new Error(`角色模型设置${conflict}`)
    }
    const validate = (raw: Record<string, unknown>) => {
      const config = parseConfig(raw, configPath, context.magic).config
      for (const [id, configEntry] of Object.entries(config.providers)) resolveConnection({ providerId: id, config: configEntry, env: context.environment })
      // 网页引用在**写**这一侧从严（加载侧容忍手工改坏的引用，见 `asWeb`）：
      // 只拦会动到它的动作，别让一份悬空引用挡住无关设置的保存。
      const touchesWeb = action.type === 'web.configure'
        || (action.type === 'provider.save' && config.web?.provider === action.provider)
      if (touchesWeb) {
        const problem = webReferenceProblem(config)
        if (problem !== undefined) throw new Error(problem)
        if (config.web !== undefined) {
          const entry = config.providers[config.web.provider]
          if (entry !== undefined) {
            const resolved = resolveConnection({ providerId: config.web.provider, config: entry, env: context.environment })
            if (resolved.baseURL !== DEEPSEEK_WEB_ORIGIN) {
              throw new Error(`网页服务连接「${config.web.provider}」的有效地址不是固定的 ${DEEPSEEK_WEB_ORIGIN}——首版只接 DeepSeek 官方地址`)
            }
          }
        }
      }
      if (action.type === 'provider.save' || action.type === 'model.configure') {
        for (const [choice, mapping] of Object.entries(config.models ?? {})) {
          if (mapping.provider !== action.provider) continue
          const selected = selectModel({ providers: config.providers }, { choice: choice as import('@magic/protocol').ModelChoice, ...mapping })
          if (!selected.ok) throw new Error(selected.reason)
        }
        if (action.type === 'provider.save') for (const model of Object.keys(config.providers[action.provider]?.modelOverrides ?? {})) {
          const selected = selectModel({ providers: config.providers }, { choice: 'cantrip', provider: action.provider, model })
          if (!selected.ok) throw new Error(selected.reason)
        }
      }
      if (action.type === 'workspace.set' && config.workspaceRoots !== undefined) resolveWorkspaceFactory(context.coding).create({ roots: config.workspaceRoots })
      if (action.type === 'sources.set') for (const path of action.paths) if (!isAbsolute(expandHome(path, context.magic.home))) throw new Error(`${action.source}：须使用绝对路径或 ~ 开头的路径`)
    }
    const input = { path: configPath, expectedStamp: stamp, validate }
    let outcome: Awaited<ReturnType<typeof editConfigFile>>
    switch (action.type) {
      case 'provider.save': outcome = await saveProvider({ ...input, request: action }); break
      case 'provider.remove': outcome = await removeProvider({ ...input, provider: action.provider }); break
      case 'model.configure': outcome = await configureModel({ ...input, request: action }); break
      case 'model.defaultTier': outcome = await saveDefaultTier({ path: configPath, expectedStamp: stamp, tier: action.tier }); break
      case 'web.configure': outcome = await configureWeb({ ...input, provider: action.provider }); break
      case 'model.refresh': {
        const providers = loaded.config.providers
        if (!providers[action.provider]) throw new Error('连接已不存在，请重新读取')
        const result = await currentInfo.refresh(action.provider)
        const metadataFailure = currentInfo.describe(action.provider, []).metadata?.failure
        if (result.failure || metadataFailure) throw new Error([result.failure?.reason, metadataFailure].filter(Boolean).join('；'))
        return currentInfo.canFetch(action.provider) ? '模型列表与 Models.dev 资料已刷新；未发起模型调用' : 'Models.dev 资料已刷新；未发起模型调用'
      }
      default: {
        outcome = await editConfigFile({ ...input, update(raw) {
          const next = { ...raw }
          switch (action.type) {
            case 'model.clear': { const configuredModels = book(raw.models); delete configuredModels[action.choice]; next.models = configuredModels; break }
            case 'model.override': {
              const providers = book(raw.providers), entry = book(providers[action.provider]), overrides = book(entry.modelOverrides)
              if (!Object.hasOwn(providers, action.provider)) return { ok: false, reason: '连接已不存在' }
              if (action.override === null) delete overrides[action.model]; else overrides[action.model] = action.override
              entry.modelOverrides = overrides; providers[action.provider] = entry; next.providers = providers; break
            }
            case 'mcp.save': case 'mcp.remove': {
              const mcp = book(raw.mcp), servers = book(mcp.servers)
              if (action.type === 'mcp.remove') delete servers[action.name]
              else {
                if ('url' in action.server && !['http:', 'https:'].includes(new URL(action.server.url).protocol)) return { ok: false, reason: 'MCP URL 须为 http:// 或 https://' }
                if (Object.keys(action.secrets).some(key => key.trim() === '')) return { ok: false, reason: '环境变量或请求头名称不能为空' }
                const previous = book(servers[action.name]), key = 'url' in action.server ? 'headers' : 'env'
                const secrets = book(previous[key])
                for (const [name, value] of Object.entries(action.secrets)) if (value === null) delete secrets[name]; else secrets[name] = value
                servers[action.name] = { ...action.server, ...(Object.keys(secrets).length ? { [key]: secrets } : {}) }
              }
              mcp.servers = servers; next.mcp = mcp; break
            }
            case 'sources.set': { const [section, field] = action.source.split('.') as [string, string]; next[section] = { ...book(raw[section]), [field]: action.paths }; break }
            case 'role.save': case 'role.remove': {
              const roles = book(raw.agentRoles)
              if (action.type === 'role.remove') delete roles[action.id]; else roles[action.id] = action.role
              next.agentRoles = roles; break
            }
            case 'workspace.set': if (action.roots === null) delete next.workspaceRoots; else next.workspaceRoots = action.roots; break
          }
          return { ok: true, raw: next }
        } })
      }
    }
    if (!outcome.ok) throw new Error(outcome.reason)
    let cacheNote = ''
    try {
    const reloaded = loadConfig({ magic: context.magic, path: configPath })
    const modelCache = createFileModelInfoCache(context.magic.base)
    for (const { provider, config, snapshot } of snapshots) {
      if (snapshot !== undefined && !connectionScopeChanged(config, reloaded.config.providers[provider])) {
        const after = reloaded.config.providers[provider]
        const resolved = after === undefined ? undefined : resolveConnection({ providerId: provider, config: after, env: context.environment })
        const access = cacheAccessFor({ vendor: resolved?.config.vendor, baseURL: resolved?.baseURL, protocol: resolved?.config.protocol })
        if (configStamp(configPath) !== reloaded.stamp) throw new Error('配置在读取期间已改变，请重新刷新列表')
        await modelCache.replace(snapshot, access)
      }
    }
    modelInfo(reloaded)
    } catch (error) { cacheNote = `；模型缓存未能更新：${error instanceof Error ? error.message : String(error)}` }
    if (action.type.startsWith('model.') || action.type.startsWith('provider.')) return '已保存；之后解析模型配置时采用，已有 Agent 的选择保留' + cacheNote
    if (action.type.startsWith('role.')) return '已保存；后续创建采用，已有成员保留'
    if (action.type === 'web.configure') return '已保存；下一次工具调用采用，已有工作保持原配置'
    if (action.type === 'mcp.save' || action.type === 'mcp.remove') return '已保存；运行中的会话将自动热加载，下一轮模型请求采用'
    if (action.type === 'sources.set') return '已保存；运行中的会话将自动热加载，下一轮请求或 /skills 采用'
    return '已保存；下次装配时采用，已有工作保持原配置'
  }
  async function catalog(selection?: ModelSelectionRef, request?: ModelSwitchRequest) {
    const loaded = loadConfig({ magic: context.magic, path: configPath })
    const reader = await readModelCatalog(loaded, context.magic, selection, request, context.now ?? Date.now, modelInfo(loaded))
    if (configStamp(configPath) !== loaded.stamp) throw new Error('配置在读取期间已改变，请重新读取')
    return { ...reader, env: context.environment, stamp: loaded.stamp ?? null, configuredModels: loaded.config.models }
  }
  /**
   * **检索 Models.dev 的型号**（手动对位）——读本地那份资料，**不替用户联网兜底**。
   *
   * 只读：不改配置。把挑中的那条抄进用户覆盖是界面那一步的事
   * （仍然走 `model.override`，抄进去的是**我们这条连接的原始型号**）。
   */
  async function search(query: string, limit = 20) {
    const read = modelsDev.read()
    const matches = searchModelsDevCatalog(read.snapshot?.providers ?? {}, query, limit)
    const note = read.snapshot === undefined
      ? '尚未获取 Models.dev 资料；请先在任一连接上刷新模型列表与资料'
      : matches.length === 0
        ? `没有匹配「${query.trim()}」的型号`
        : read.failure === undefined ? undefined : `Models.dev 资料可能不是最新：${read.failure}`
    return { matches, ...(note === undefined ? {} : { note }) }
  }
  return { read, apply, catalog, searchModelsDev: search }
}
