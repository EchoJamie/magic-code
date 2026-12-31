/** 装配主编排器：按阶段串联共享资源、Git/工作树、模型、会话、目录、控制路由与生命周期。 */
import type { CollabMember, ControlTransport, KernelEvent, MagicHome } from '@magic/protocol'
import type { WorkspaceResolver } from '@magic/agent-core'
import { normalizeCodingInjection, type CodingInjection } from '../coding-defaults.ts'
import { createRecordsStore } from '../data/index.ts'
import { loadConfig, type LoadedConfig } from '../state/index.ts'
import { workspaceOf } from '../state/observation.ts'
import { createInProcessTransportPair } from '../transport/index.ts'
import { createCatalogSettings, type CatalogSettingsDomain } from './catalog-settings.ts'
import { bindControlHub } from './control-bindings.ts'
import { createGitStateDomain, type GitStateDomain } from './git-state.ts'
import { createAssemblyLifecycle, type AssemblyLifecycle } from './lifecycle.ts'
import { createModelDomain, type ModelDomain } from './model-registry.ts'
import { createSessionConversation, createSessionRegistry, type SessionConversation } from './session-runtime.ts'
import { createSharedResources, type SharedResources } from './shared-resources.ts'
import type { AssembleOptions, Assembly } from './types.ts'
import { createActiveRootTracker, createWorktreeDomain } from './worktree-domain.ts'

function readSavedStartupMeta(
  options: AssembleOptions,
): { readonly member: CollabMember | undefined; readonly workspace: readonly string[] | undefined } {
  const startup = options.session
  if (startup === undefined) return { member: undefined, workspace: undefined }
  const lookup = options.records ?? createRecordsStore({ dataDir: options.magic.base, workspace: [options.cwd], busyTimeoutMs: 5_000 })
  try {
    const member = lookup.collaboration.getMemberBySession(startup)
    if (member === undefined) return { member: undefined, workspace: undefined }
    let persistedWorkspace: readonly string[] | undefined
    try {
      persistedWorkspace = lookup.readSessionSummary(startup)?.workspace
        ?? (member.collabId !== startup ? lookup.readSessionSummary(member.collabId)?.workspace : undefined)
    } catch {
      persistedWorkspace = undefined
    }
    return { member, workspace: persistedWorkspace }
  } finally {
    if (!options.records) lookup.close()
  }
}

function resolveStartupWorkspace(
  options: AssembleOptions,
  loaded: LoadedConfig,
  codingInjection: CodingInjection,
): { readonly savedAgent: CollabMember | undefined; readonly workspace: WorkspaceResolver } {
  const savedMeta = readSavedStartupMeta(options)
  const workspace = savedMeta.workspace !== undefined && savedMeta.workspace.length > 0
    ? codingInjection.workspaceResolver?.create({ roots: savedMeta.workspace })
      ?? codingInjection.coding?.workspace.create({ roots: savedMeta.workspace })
      ?? workspaceOf({ ...loaded, config: { ...loaded.config, workspaceRoots: [...savedMeta.workspace] } }, options.cwd, undefined, codingInjection)
    : workspaceOf(loaded, options.cwd, options.explicitWorkspace, codingInjection)

  return { savedAgent: savedMeta.member, workspace }
}

function initSharedResources(deps: {
  readonly options: AssembleOptions
  readonly codingInjection: CodingInjection
  readonly loaded: LoadedConfig
  readonly workspace: WorkspaceResolver
  readonly savedAgent: CollabMember | undefined
  readonly getActiveRoot: () => string | undefined
  readonly onHubError: (error: unknown) => void
  readonly onAfterEmit: (event: KernelEvent) => void
  readonly onMcpChange: () => void
}): SharedResources {
  const { options } = deps
  return createSharedResources({
    options: {
      ledger: options.ledger,
      environment: options.environment,
      network: options.network,
      signal: options.signal,
      records: options.records,
      modelFetch: options.modelFetch,
      executionId: options.executionId,
      mcp: options.mcp,
      mcpTimeouts: options.mcpTimeouts,
      ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
    },
    coding: deps.codingInjection,
    magic: options.magic,
    loaded: deps.loaded,
    workspace: deps.workspace,
    getActiveRoot: deps.getActiveRoot,
    savedAgent: deps.savedAgent,
    onHubError: deps.onHubError,
    onAfterEmit: deps.onAfterEmit,
    onMcpChange: deps.onMcpChange,
  })
}

function cleanupOnAssembleFailure(resources: SharedResources, options: AssembleOptions): void {
  resources.lifetime.abort()
  void resources.mcp.shutdown().catch(() => {})
  if (options.records === undefined) {
    try { resources.recordsStore.close() } catch { /* 清理阶段忽略二次失败 */ }
  }
  if (options.network === undefined) {
    try { void resources.network.close().catch(() => {}) } catch { /* 清理阶段忽略二次失败 */ }
  }
}

function buildAssemblyFacade(parts: {
  readonly magic: MagicHome
  readonly loaded: LoadedConfig
  readonly workspace: WorkspaceResolver
  readonly shell: ControlTransport
  readonly resources: SharedResources
  readonly modelDomain: ModelDomain
  readonly sessionConversation: SessionConversation
  readonly catalogSettings: CatalogSettingsDomain
  readonly lifecycle: AssemblyLifecycle
}): Assembly {
  const { magic, loaded, workspace, shell, resources, modelDomain, sessionConversation, catalogSettings, lifecycle } = parts
  return {
    ...sessionConversation.delegates,
    ...lifecycle,
    refreshSettings: catalogSettings.refreshSettings,
    shell,
    get session() { return sessionConversation.conversation.active() },
    config: loaded,
    magic,
    get models() { return modelDomain.modelsOf() },
    modelInfo: modelDomain.info,
    switchModel: modelDomain.switchModel,
    applyModel: modelDomain.applyModel,
    records: resources.recordsStore,
    paths: resources.recordsStore.paths,
    readRules: catalogSettings.readRules,
    readSkills: catalogSettings.readSkills,
    notices: catalogSettings.notices,
    mcpServers: catalogSettings.mcpServers,
    emitMcpCatalogIfChanged: catalogSettings.emitMcpCatalogIfChanged,
    ledger: resources.ledger,
    get contextWindow() { return modelDomain.contextWindowOf(modelDomain.modelsOf()) },
    workspaceRoots: workspace.roots(),
  }
}

export function assemble(options: AssembleOptions): Assembly {
  const magic = options.magic
  const loaded = options.config ?? loadConfig({ magic })
  const now = options.now ?? Date.now
  const startup = options.session
  const codingInjection = normalizeCodingInjection(options.coding)
  const { savedAgent, workspace } = resolveStartupWorkspace(options, loaded, codingInjection)

  const sessions = createSessionRegistry({ now })
  const activeRoots = createActiveRootTracker({
    startup,
    savedWorktreePath: savedAgent?.worktreePath,
    explicitActiveRoot: options.activeWorktreeRoot,
    getActiveSessionId: () => sessions.current()?.session,
  })

  let handleHubError: ((error: unknown) => void) | undefined
  let gitState: GitStateDomain | undefined
  let catalogSettings: CatalogSettingsDomain | undefined

  const resources = initSharedResources({
    options,
    codingInjection,
    loaded,
    workspace,
    savedAgent,
    getActiveRoot: activeRoots.current,
    onHubError: (error) => {
      if (handleHubError === undefined) throw error
      handleHubError(error)
    },
    onAfterEmit: (event) => {
      if (event.kind === 'turn.start') catalogSettings?.refreshMcpIfStale()
      gitState?.handleAfterEmit(event)
    },
    onMcpChange: () => {
      catalogSettings?.emitMcpCatalogIfChanged()
    },
  })

  try {
    const executionId = options.executionId ?? crypto.randomUUID()
    handleHubError = (error) => {
      const message = `控制操作失败：${error instanceof Error ? error.message : String(error)}`
      resources.sink.emit(sessions.stampOrEphemeral('error', { message }))
    }

    gitState = createGitStateDomain({
      coding: resources.coding,
      workspace,
      getActiveRoot: activeRoots.current,
      sink: resources.sink,
      getChain: sessions.current,
      stampOrEphemeral: sessions.stampOrEphemeral,
    })

    const worktree = createWorktreeDomain({
      magic,
      now,
      codingInjection,
      workspace,
      worktreeStore: resources.recordsStore.worktrees,
      arbitrator: options.worktreeArbitrator,
      activeRoots,
      sink: resources.sink,
      getChain: sessions.current,
      getSessionChain: sessions.get,
      stampOrEphemeral: sessions.stampOrEphemeral,
      emitGitState: gitState.emitGitState,
    })

    const modelDomain = createModelDomain({
      loaded,
      magic,
      environment: resources.network.env,
      fetch: resources.fetch,
      now,
      coding: codingInjection,
      sink: resources.sink,
      forwardStamper: sessions.forwardStamper,
      chain: sessions.current,
      recordsStore: resources.recordsStore,
      collaborationChanged: options.collaborationChanged,
      modelGateway: options.modelGateway,
      startup,
      savedAgent,
      ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
    })

    const sessionConversation = createSessionConversation({
      options,
      loaded,
      now,
      workspace,
      resources,
      sessions,
      modelDomain,
      worktree,
      gitState,
    })

    catalogSettings = createCatalogSettings({
      magic,
      loaded,
      savedAgent,
      resources,
      modelDomain,
      getChain: sessions.current,
      stampTransient: sessionConversation.stampTransient,
    })

    bindControlHub({
      executionId,
      now,
      resources,
      sessions,
      conversation: sessionConversation.conversation,
      modelDomain,
      catalogSettings,
      worktree,
      gitState,
    })

    const { kernel, shell } = createInProcessTransportPair()
    resources.hub.attach(kernel)

    const lifecycle = createAssemblyLifecycle({
      startup,
      explicitActiveWorktreeRoot: options.activeWorktreeRoot,
      readonlyWake: options.readonlyWake,
      ownsNetwork: options.network === undefined,
      resources,
      modelDomain,
      sessions,
      actions: sessionConversation.actions,
      catalogSettings,
      worktree,
      gitState,
    })

    return buildAssemblyFacade({
      magic,
      loaded,
      workspace,
      shell,
      resources,
      modelDomain,
      sessionConversation,
      catalogSettings,
      lifecycle,
    })
  } catch (error) {
    cleanupOnAssembleFailure(resources, options)
    throw error
  }
}
