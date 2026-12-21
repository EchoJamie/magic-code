/** 共享资源编排 —— 装配的资源构造域（无 @magic/coding 静态依赖，通过可选注入扩展）。 */
import type {
  CollabMember,
  EventKind,
  KernelEvent,
  MagicHome,
} from '@magic/protocol'
import { TRANSIENT_EVENT_KINDS } from '@magic/protocol'
import {
  createBunProcessPort,
  createMcpServers,
  createProcessLedger,
  createSkills,
  defineMcpTools,
  type EngineCodingExtension,
  type EventSink,
  type FetchLike,
  type Materials,
  type McpServers,
  type ProcessLedger,
  type ProjectRules,
  type Skills,
  type ToolDefinition,
  type WorkspaceResolver,
} from '@magic/agent-core'
import { tmpdir } from 'node:os'
import { createRecordsStore, type RecordsStore } from '../data/index.ts'
import type { LoadedConfig } from '../state/index.ts'
import { createControlHub } from '../transport/index.ts'
import {
  createRulesWithOptionalLinks,
  resolveCodingPorts,
  type CodingOrInjection,
} from '../coding-defaults.ts'
import { backgroundOutputDirOf, runPathsOf } from '../state/paths.ts'
import { createWorkEnvironment, type WorkEnvironment } from '../state/work-environment.ts'

/** 瞬时类不落库（记录 schema 规则）。 */
const TRANSIENT: ReadonlySet<EventKind> = new Set(TRANSIENT_EVENT_KINDS)

export type SharedResourcesDeps = {
  readonly options: {
    readonly ledger?: ProcessLedger | undefined
    readonly environment?: Readonly<Record<string, string>> | undefined
    readonly network?: WorkEnvironment | undefined
    readonly signal?: AbortSignal | undefined
    readonly records?: RecordsStore | undefined
    readonly modelFetch?: FetchLike | undefined
    readonly executionId?: string | undefined
    readonly mcpTimeouts?:
      | { readonly connectTimeoutMs?: number; readonly callTimeoutMs?: number }
      | undefined
  }
  readonly coding?: CodingOrInjection | undefined
  readonly magic: MagicHome
  readonly loaded: LoadedConfig
  readonly workspace: WorkspaceResolver
  readonly getActiveRoot?: (() => string | undefined) | undefined
  readonly savedAgent?: CollabMember | undefined
  readonly onHubError: (error: unknown) => void
  readonly onAfterEmit?: ((event: KernelEvent) => void) | undefined
}

export type SharedResources = {
  readonly coding: EngineCodingExtension
  readonly network: WorkEnvironment
  readonly environment: Readonly<Record<string, string>>
  readonly fetch: FetchLike
  readonly lifetime: AbortController
  readonly signal: AbortSignal
  readonly ledger: ProcessLedger
  readonly backgroundDir: string | undefined
  readonly mcp: McpServers
  readonly mcpTools: () => readonly ToolDefinition[]
  readonly projectRules: ProjectRules
  readonly skills: Skills
  readonly materials: Materials
  readonly recordsStore: RecordsStore
  readonly hub: ReturnType<typeof createControlHub>
  readonly sink: EventSink
}

export function createSharedResources(deps: SharedResourcesDeps): SharedResources {
  const { options, magic, loaded, workspace } = deps

  const network = options.network ?? createWorkEnvironment(options.environment ?? process.env)
  const environment = network.env
  const lifetime = new AbortController()
  const signal = options.signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, options.signal])
  const fetch: FetchLike = (input, init) => (options.modelFetch ?? network.fetch)(
    input,
    { ...init, signal: init?.signal == null ? signal : AbortSignal.any([signal, init.signal]) },
  )

  const ledger = options.ledger ?? createProcessLedger()
  const executionId = options.executionId ?? crypto.randomUUID()
  const backgroundDir = ((): string | undefined => {
    try {
      return `${backgroundOutputDirOf(runPathsOf(magic, tmpdir()))}/${executionId}`
    } catch {
      return undefined
    }
  })()

  const coding = resolveCodingPorts(deps.coding, {
    ...(environment['SHELL'] === undefined ? {} : { shell: environment['SHELL'] }),
    ledger,
    ...(backgroundDir === undefined ? {} : { backgroundDir }),
    executionId,
    signal,
  })

  const mcp: McpServers = createMcpServers({
    environment,
    cwd: workspace.defaultRoot(),
    signal,
    fetch: network.fetch,
    process: createBunProcessPort(),
    servers: deps.savedAgent?.readonly === true ? {} : loaded.config.mcp?.servers ?? {},
    ledger,
    ...(options.mcpTimeouts?.connectTimeoutMs === undefined
      ? {}
      : { connectTimeoutMs: options.mcpTimeouts.connectTimeoutMs }),
    ...(options.mcpTimeouts?.callTimeoutMs === undefined
      ? {}
      : { callTimeoutMs: options.mcpTimeouts.callTimeoutMs }),
  })

  const mcpTools = (): readonly ToolDefinition[] =>
    mcp.connections.flatMap((connection) => [...defineMcpTools(connection)])

  const discoveryRoots = (): readonly string[] => {
    const active = deps.getActiveRoot?.()
    const primary = workspace.roots()
    if (active === undefined || primary.includes(active)) return primary
    return [active, ...primary]
  }
  const discoveryDeclaredRoots = (): readonly string[] => {
    const active = deps.getActiveRoot?.()
    const declared = workspace.declaredRoots()
    if (active === undefined || declared.includes(active)) return declared
    return [active, ...declared]
  }
  const discoveryWorkspace: WorkspaceResolver = {
    roots: discoveryRoots,
    declaredRoots: discoveryDeclaredRoots,
    defaultRoot: () => deps.getActiveRoot?.() ?? workspace.defaultRoot(),
    resolve: (path) => workspace.resolve(path),
  }

  const projectRules = createRulesWithOptionalLinks(coding.rules, {
    signal,
    workspace: discoveryWorkspace,
    sources: loaded.config.rules?.sources ?? [],
    linkSources: loaded.config.rules?.linkSources ?? [],
  })

  const skills = createSkills({
    signal,
    roots: discoveryRoots,
    magicBase: magic.base,
    home: magic.home,
    sources: loaded.config.skills?.sources ?? [],
  })

  const materials = coding.materials.create({
    workspace: discoveryWorkspace,
    home: magic.home,
    ...(loaded.config.skills?.sources === undefined ? {} : { sources: loaded.config.skills.sources }),
  })

  const recordsStore = options.records?.forWorkspace(workspace.roots()) ?? createRecordsStore({
    dataDir: magic.base,
    workspace: workspace.roots(),
    busyTimeoutMs: 5_000,
  })

  const hub = createControlHub(deps.onHubError)
  const sink: EventSink = {
    emit(event) {
      hub.emit(event)
      if (event.session !== '' && !TRANSIENT.has(event.kind)) recordsStore.appendEvent(event)
      if (event.kind !== 'git.state') deps.onAfterEmit?.(event)
    },
  }

  return {
    coding,
    network,
    environment,
    fetch,
    lifetime,
    signal,
    ledger,
    backgroundDir,
    mcp,
    mcpTools,
    projectRules,
    skills,
    materials,
    recordsStore,
    hub,
    sink,
  }
}
