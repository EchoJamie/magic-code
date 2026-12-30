/** 模型注册表与模型目录 —— 装配的模型域。 */
import type {
  AgentModelConfig,
  CollabMember,
  EventDataOf,
  EventKind,
  KernelEvent,
  MagicHome,
  ModelChoice,
  ModelSwitchRequest,
  SessionId,
  SettingsAction,
  Timestamp,
} from '@magic/protocol'
import {
  selectModel,
  type EventSink,
  type EventStamper,
  type FetchLike,
  type ModelGateway,
  type ModelInfoService,
  type ModelRegistry,
  type ModelSwitchResult,
} from '@magic/agent-core'
import type { CodingOrInjection } from '../coding-defaults.ts'
import type { RecordsStore } from '../data/index.ts'
import { effectiveDefaultTier, loadConfig, type LoadedConfig } from '../state/index.ts'
import { resolveModelChoice, validateSelection } from '../state/agent-models.ts'
import { modelCatalog, tierForModel, providerCatalog, providerRemovedNote, type ModelCatalogReader } from '../state/observation.ts'
import { createModelConfiguration } from './agent-assembly/model-configuration.ts'
import type { AgentSession } from './agent-assembly/session.ts'

const NO_REGISTRY = '本次装配没有供应商注册表（注入了替身网关）'

export type ModelDomainDeps = {
  readonly loaded: LoadedConfig
  readonly magic: MagicHome
  readonly environment: Readonly<Record<string, string>>
  readonly fetch: FetchLike
  readonly now: () => Timestamp
  readonly coding?: CodingOrInjection | undefined

  readonly sink: EventSink
  readonly forwardStamper: EventStamper
  readonly chain: () => AgentSession | undefined
  readonly recordsStore: RecordsStore
  readonly collaborationChanged?: (() => void) | undefined
  readonly ensureSession: () => Promise<void>
  readonly requireActiveStamper: () => EventStamper

  readonly modelGateway?: ((stamper: EventStamper) => ModelGateway) | undefined
  readonly startup?: SessionId | undefined
  readonly savedAgent?: CollabMember | undefined
  readonly readonlyWake?: true | undefined
}

export type ModelDomain = {
  readonly source: ReturnType<typeof createModelConfiguration>
  readonly info: ModelInfoService
  readonly modelsOf: () => ModelRegistry | undefined
  readonly rebuildRegistry: () => { readonly ok: true } | { readonly ok: false; readonly reason: string }
  readonly switchModel: (request: ModelSwitchRequest) => ModelSwitchResult
  readonly applyModel: (selection: AgentModelConfig) => ModelSwitchResult
  readonly listModels: (note?: string, saved?: boolean) => Promise<void>
  readonly listProviders: (note?: string, saved?: boolean) => Promise<void>
  readonly refreshModels: (provider?: string) => Promise<void>
  readonly saveModelSettings: (action: Extract<SettingsAction, { type: 'provider.save' | 'model.configure' | 'model.override' }>) => Promise<void>
  readonly removeProviderCommand: (provider: string) => Promise<void>
  readonly listWeb: () => Promise<void>
  readonly configureWebCommand: (provider: string | null) => Promise<void>
  readonly refreshSettings: () => Promise<void>
  readonly contextWindowOf: (registry: ModelRegistry | undefined) => number | null
  readonly suspend: () => void
}

function sessionlessStamp<K extends EventKind>(
  at: number,
  kind: K,
  data: EventDataOf[K],
): KernelEvent {
  return { id: 0, session: '', turn: null, step: null, at, kind, data } as KernelEvent
}

function transientStamp<K extends EventKind>(
  session: SessionId,
  at: number,
  kind: K,
  data: EventDataOf[K],
): KernelEvent {
  return { id: 0, session, turn: null, step: null, at, kind, data } as KernelEvent
}

export function createModelDomain(deps: ModelDomainDeps): ModelDomain {
  const { loaded, magic, environment, fetch, now, sink, forwardStamper, recordsStore } = deps
  const savedAgent = deps.savedAgent

  const modelSource = createModelConfiguration({
    loaded,
    magic,
    environment,
    fetch,
    now,
    ...(deps.coding === undefined ? {} : { coding: deps.coding }),
    onError: message => {
      if (deps.readonlyWake === true) return
      const session = deps.chain()
      if (session !== undefined) sink.emit(session.stamper.stamp('error', { message }))
    },
    onChange: () => {
      const session = deps.chain()
      if (session !== undefined) {
        sink.emit(transientStamp(session.session, deps.now(), 'model.catalog', catalogOf(modelsOf())))
      }
    },
  })
  const modelInfo = modelSource.info

  let initialModels: ModelRegistry | undefined
  const modelsOf = (): ModelRegistry | undefined => deps.chain() === undefined ? initialModels : deps.chain()!.models
  if (deps.modelGateway === undefined) {
    // 尚无对话条目的战报也可以在首次回复前选定模型。
    const { startup } = deps
    const summary = startup === undefined ? undefined : recordsStore.readSessionSummary(startup)
    const { model, modelProvider: provider, modelChoice } = summary ?? {}
    const savedSelection = savedAgent?.model ?? (provider !== undefined && model !== undefined
      ? { choice: modelChoice ?? tierForModel(modelSource.configured, provider, model, modelSource.defaultTier), provider, model }
      : undefined)
    if (savedSelection === undefined && savedAgent === undefined && startup !== undefined && recordsStore.hasEntries(startup)) {
      throw new Error('该工作缺少已保存的模型组合，无法按历史接回——请在 /config · 模型与连接 配置模型档位，/model 切到档位后继续；历史记录已保留')
    }
    const initial = savedSelection === undefined
      ? resolveModelChoice({ providers: modelSource.providers, configuredModels: modelSource.configured, defaultTier: modelSource.defaultTier, modelInfoOf: modelSource.knownModel })
      : { ok: true as const, selection: savedSelection }
    initialModels = modelSource.registry(initial.ok ? initial.selection : undefined, forwardStamper)
  }

  const rebuildRegistry = (): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    if (deps.modelGateway !== undefined) return { ok: true }

    const kept = modelsOf()?.current()
    const session = deps.chain()

    try {
      const candidate = modelSource.registry(kept, session?.stamper ?? forwardStamper)
      if (session === undefined) initialModels = candidate
      else session.models = candidate
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return { ok: false, reason: `配置已保存，但这次装配还用不上它：${reason}` }
    }

    return { ok: true }
  }

  const commitModel = (checked: ModelSwitchResult, defaultTier?: ModelChoice): ModelSwitchResult => {
    const models = modelsOf()
    const session = deps.chain()
    if (deps.readonlyWake === true) {
      if (models === undefined) return { ok: false, reason: NO_REGISTRY }
      if (!checked.ok) return checked
      try {
        const candidate = modelSource.registry(checked.selection, session?.stamper ?? forwardStamper)
        if (session === undefined) initialModels = candidate
        else session.models = candidate
        return checked
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }
    let identity: CollabMember | undefined
    let result: ModelSwitchResult
    if (session === undefined) {
      if (models === undefined) result = { ok: false, reason: NO_REGISTRY }
      else if (!checked.ok) result = checked
      else {
        try {
          initialModels = modelSource.registry(checked.selection, forwardStamper)
          result = checked
        } catch (error) {
          result = { ok: false, reason: error instanceof Error ? error.message : String(error) }
        }
      }
    } else if (models === undefined) {
      result = { ok: false, reason: NO_REGISTRY }
    } else if (!checked.ok) {
      result = checked
    } else {
      try {
        const candidate = modelSource.registry(checked.selection, session.stamper)
        identity = recordsStore.collaboration.getMemberBySession(session.session)
        if (identity !== undefined) {
          recordsStore.collaboration.updateMemberModel(identity.collabId, identity.name, checked.selection, now())
        }
        const { model, provider, choice } = checked.selection
        recordsStore.setSessionModel(session.session, model, provider, choice)
        session.models = candidate
        result = checked
      } catch (error) {
        result = { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }

    const budget = result.ok
      ? modelsOf()?.capacityOf(result.selection.provider, result.selection.model)?.inputBudget
      : undefined

    const switchedData = result.ok
      ? {
          ok: true,
          choice: result.selection.choice,
          ...(result.selection.reasoning === undefined ? {} : { reasoning: result.selection.reasoning }),
          provider: result.selection.provider,
          model: result.selection.model,
          protocol: result.selection.protocol,
          endpoint: result.selection.endpoint,
          ...(budget === undefined ? {} : { inputBudget: budget }),
        }
      : { ok: false, reason: result.reason }

    if (session === undefined) {
      sink.emit(sessionlessStamp(now(), 'model.switched', switchedData))
      return result
    }

    sink.emit(forwardStamper.stamp('model.switched', switchedData))

    if (result.ok) {
      if (defaultTier !== undefined && (identity === undefined || identity.name === 'coordinator')) {
        const recordMiss = forwardStamper.stamp('error', { message: '模型已切换，但开局档位记录未写回（配置可能被并发修改）；下次切档会再试' })
        void modelSource.persistDefaultTier(defaultTier).then(ok => {
          if (!ok) { try { sink.emit(recordMiss) } catch { /* 迟到通知无处可去 */ } }
        }).catch(() => {
          try { sink.emit(recordMiss) } catch { /* 同上 */ }
        })
      }
      try { deps.collaborationChanged?.() }
      catch (error) { sink.emit(forwardStamper.stamp('error', { message: `模型已切换，但协作状态通知失败：${String(error)}` })) }
    }
    return result
  }

  const switchModel = (request: ModelSwitchRequest): ModelSwitchResult => {
    modelSource.sync()
    const models = modelsOf()
    const checked = models === undefined
      ? { ok: false as const, reason: NO_REGISTRY }
      : validateSelection({
          models,
          configuredModels: modelSource.configured,
          providers: modelSource.providers,
          config: request,
          modelInfoOf: modelSource.knownModel,
        })
    return commitModel(checked, request.choice)
  }

  const applyModel = (selection: AgentModelConfig): ModelSwitchResult =>
    commitModel((modelsOf() === undefined ? undefined : selectModel({ providers: modelSource.providers, modelInfoOf: modelSource.knownModel }, selection)) ?? { ok: false, reason: NO_REGISTRY })

  const listModels = async (note?: string, saved?: boolean): Promise<void> => {
    if (deps.chain() === undefined) {
      sink.emit(sessionlessStamp(deps.now(), 'model.catalog', {
        ...catalogOf(modelsOf()),
        stamp: modelSource.stamp,
        ...(note === undefined ? {} : { note }),
        ...(saved === undefined ? {} : { saved }),
      }))
      return
    }
    await deps.ensureSession()
    const catalog = catalogOf(modelsOf())
    sink.emit(transientStamp(deps.chain()?.session ?? '', deps.now(), 'model.catalog', {
      ...catalog,
      stamp: modelSource.stamp,
      ...(note === undefined ? {} : { note }),
      ...(saved === undefined ? {} : { saved }),
    }))
  }

  const catalogReader = (registry: ModelRegistry | undefined): ModelCatalogReader => {
    modelSource.sync()
    const current = registry?.current()
    return {
      providers: modelSource.providers,
      configuredModels: modelSource.configured,
      entries: Object.keys(modelSource.providers).map(id => ({ id })),
      ...(current === undefined ? {} : { current }),
      read: (provider) => modelInfo.read(provider),
      describe: modelInfo.describe,
      inputBudget: (provider, model) => registry?.capacityOf(provider, model)?.inputBudget,
    }
  }

  const catalogOf = (registry: ModelRegistry | undefined): EventDataOf['model.catalog'] =>
    registry === undefined ? { entries: [], note: NO_REGISTRY } : modelCatalog(catalogReader(registry), modelSource.configured)

  const providerCatalogOf = (note?: string): EventDataOf['provider.catalog'] => providerCatalog(catalogReader(modelsOf()), note)

  const listProviders = async (note?: string, saved?: boolean): Promise<void> => {
    if (deps.chain() === undefined) {
      sink.emit(sessionlessStamp(deps.now(), 'provider.catalog', {
        ...providerCatalogOf(note),
        stamp: modelSource.stamp,
        ...(saved === undefined ? {} : { saved }),
      }))
      return
    }
    await deps.ensureSession()
    sink.emit(transientStamp(deps.chain()?.session ?? '', deps.now(), 'provider.catalog', {
      ...providerCatalogOf(note),
      stamp: modelSource.stamp,
      ...(saved === undefined ? {} : { saved }),
    }))
  }

  const refreshModels = async (provider?: string): Promise<void> => {
    const target = provider ?? modelsOf()?.current()?.provider ?? modelSource.configured?.[effectiveDefaultTier(modelSource.defaultTier, modelSource.configured)]?.provider
    if (target === undefined) {
      await listModels('还没有可刷新的连接——先接入一个供应商')
      return
    }
    await listModels()
    await modelInfo.refresh(target)
  }

  const saveModelSettings = async (action: Extract<SettingsAction, { type: 'provider.save' | 'model.configure' | 'model.override' }>): Promise<void> => {
    const { note, saved } = await modelSource.save(action)
    if (action.type === 'provider.save') await listProviders(note, saved)
    else await listModels(note, saved)
  }

  const emitWebState = (note?: string, saved?: boolean): void => {
    const config = loadConfig({ path: loaded.path, magic }).config
    sink.emit(transientStamp(deps.chain()?.session ?? '', deps.now(), 'web.state', {
      ...(config.web === undefined ? {} : { provider: config.web.provider }),
      ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
      ...(saved === undefined ? {} : { saved }),
      ...(note === undefined ? {} : { note }),
    }))
  }

  const listWeb = async (): Promise<void> => {
    if (deps.chain() === undefined) {
      const config = loadConfig({ path: loaded.path, magic }).config
      sink.emit(sessionlessStamp(deps.now(), 'web.state', {
        ...(config.web === undefined ? {} : { provider: config.web.provider }),
        ...(config.models?.cantrip === undefined ? {} : { cantrip: config.models.cantrip }),
        note: '读的是已保存的配置；浏览不发起网页或模型调用',
      }))
      return
    }
    await deps.ensureSession()
    emitWebState('读的是已保存的配置；浏览不发起网页或模型调用')
  }

  const configureWebCommand = async (provider: string | null): Promise<void> => {
    await deps.ensureSession()
    const { note, saved } = await modelSource.save({ type: 'web.configure', provider })
    emitWebState(note, saved)
  }

  const removeProviderCommand = async (provider: string): Promise<void> => {
    const outcome = await modelSource.remove(provider)
    if (!outcome.ok) {
      await listProviders(outcome.reason)
      return
    }
    const rebuilt = rebuildRegistry()
    const note = providerRemovedNote(provider, {
      connections: Object.keys(modelSource.providers).length,
      hasModel: modelsOf() === undefined || modelsOf()?.current() !== undefined,
    })
    await listProviders([note, rebuilt.ok ? undefined : rebuilt.reason, outcome.note].filter(one => one !== undefined).join('；'))
  }

  const contextWindowOf = (registry: ModelRegistry | undefined): number | null => {
    if (registry === undefined) return null
    const current = registry.current()
    if (current === undefined) return null
    return registry.capacityOf(current.provider, current.model)?.inputBudget ?? null
  }

  return {
    source: modelSource,
    info: modelInfo,
    modelsOf,
    rebuildRegistry,
    switchModel,
    applyModel,
    listModels,
    listProviders,
    refreshModels,
    saveModelSettings,
    removeProviderCommand,
    listWeb,
    configureWebCommand,
    refreshSettings: async () => {
      await modelSource.sync()
    },
    contextWindowOf,
    suspend: () => { initialModels = modelsOf() },
  }
}
