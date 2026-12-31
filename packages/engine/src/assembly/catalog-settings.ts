/** 目录投影（技能/路径/规则/MCP）与配置热加载 —— 装配的观测与同步域。 */
import type {
  CollabMember,
  EventDataOf,
  EventKind,
  KernelEvent,
  MagicHome,
  RulesLoad,
  SkillCatalog,
} from '@magic/protocol'
import type { Materials, McpServers } from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { configStamp as configStampOf, loadConfig, type LoadedConfig } from '../state/index.ts'
import { mcpCatalog, noticesOf, pathsCatalog, skillsCatalog } from '../state/observation.ts'
import type { AgentSession } from './agent-assembly/session.ts'
import type { ModelDomain } from './model-registry.ts'
import type { SharedResources } from './shared-resources.ts'
import type { McpServerView } from './types.ts'

export type CatalogSettingsDeps = {
  readonly magic: MagicHome
  readonly loaded: LoadedConfig
  readonly savedAgent: CollabMember | undefined
  readonly resources: SharedResources
  readonly modelDomain: Pick<ModelDomain, 'refreshSettings'>
  readonly getChain: () => AgentSession | undefined
  readonly stampTransient: <K extends EventKind>(kind: K, data: EventDataOf[K]) => KernelEvent
}

export type CatalogSettingsDomain = {
  readonly mcpServers: () => readonly McpServerView[]
  readonly syncMcpSignature: () => void
  readonly emitMcpCatalogIfChanged: () => void
  readonly refreshMcpIfStale: () => void
  readonly listSkills: () => Promise<void>
  readonly listPaths: (query: string) => Promise<void>
  readonly identifyPath: (path: string, external?: true) => Promise<void>
  readonly listMcp: (note?: string) => Promise<void>
  readonly readRules: (targets?: readonly string[]) => Promise<RulesLoad>
  readonly readSkills: () => Promise<SkillCatalog>
  readonly notices: () => Promise<readonly string[]>
  readonly refreshSettings: () => Promise<void>
}

function collectMcpServers(mcp: McpServers): readonly McpServerView[] {
  return mcp.connections.map((connection) => ({
    server: connection.server,
    transport: connection.transport,
    state: connection.state,
    tools: connection.tools().map((tool) => tool.name),
    rejected: connection.rejected,
  }))
}

async function identifyPathImage(
  materials: Materials,
  blobs: RecordsStore['blobs'],
  path: string,
  external?: true,
): Promise<EventDataOf['paths.identified']['image']> {
  try {
    const found = await materials.load([
      { kind: 'file', source: path, ...(external === true ? { external: true as const } : {}) },
    ])
    const material = found.ok ? found.materials[0] : undefined
    if (material === undefined || material.kind !== 'image') return undefined
    return {
      mime: material.mime,
      name: material.name,
      bytes: material.bytes.length,
      blob: await blobs.put(material.bytes),
      label: material.label,
    }
  } catch {
    return undefined
  }
}

function readLatestConfig(loaded: LoadedConfig, magic: MagicHome): LoadedConfig {
  const stamp = configStampOf(loaded.path)
  if (stamp === null && loaded.stamp === undefined) return loaded
  return loadConfig({ path: loaded.path, magic })
}

export function createCatalogSettings(deps: CatalogSettingsDeps): CatalogSettingsDomain {
  const { magic, loaded, savedAgent, resources, modelDomain, getChain, stampTransient } = deps
  const { lifetime, mcp, ownsMcp, projectRules, skills, syncSources, materials, recordsStore, sink } = resources

  const mcpServers = (): readonly McpServerView[] => collectMcpServers(mcp)

  let lastMcpSignature = JSON.stringify(mcpServers())
  let lastSkillsSourcesSignature = JSON.stringify(loaded.config.skills?.sources ?? [])

  const skillCatalogOf = async (): Promise<EventDataOf['skills.catalog']> => skillsCatalog(await skills.discover())

  const mcpCatalogOf = (note?: string): EventDataOf['mcp.catalog'] => {
    const servers = mcpServers()
    lastMcpSignature = JSON.stringify(servers)
    return mcpCatalog(servers, note)
  }

  const emitMcpCatalogIfChanged = (): void => {
    const servers = mcpServers()
    const nextSignature = JSON.stringify(servers)
    if (nextSignature === lastMcpSignature) return
    lastMcpSignature = nextSignature
    if (getChain() !== undefined) {
      sink.emit(stampTransient('mcp.catalog', mcpCatalog(servers)))
    }
  }

  // 配置热加载串行合并：并发触发时先同步读盘校验，再交由 mcp.sync 增量合并建连/退连，避免旧配置反超覆盖。
  const refreshSettings = async (): Promise<void> => {
    await modelDomain.refreshSettings()
    const latest = readLatestConfig(loaded, magic)
    const nextSkillsSourcesSignature = JSON.stringify(latest.config.skills?.sources ?? [])
    const skillsSourcesChanged = nextSkillsSourcesSignature !== lastSkillsSourcesSignature
    syncSources(latest)
    if (skillsSourcesChanged) {
      lastSkillsSourcesSignature = nextSkillsSourcesSignature
    }
    if (ownsMcp) {
      const nextMcp = savedAgent?.readonly === true ? {} : (latest.config.mcp?.servers ?? {})
      await mcp.sync(nextMcp)
      if (lifetime.signal.aborted) return
    }
    emitMcpCatalogIfChanged()
    if (skillsSourcesChanged && getChain() !== undefined) {
      const catalog = await skillCatalogOf()
      if (!lifetime.signal.aborted && getChain() !== undefined) {
        sink.emit(stampTransient('skills.catalog', catalog))
      }
    }
  }

  const readRules = async (targets: readonly string[] = []): Promise<RulesLoad> =>
    await (getChain()?.roleRules ?? projectRules).load(targets)

  const readSkills = async (): Promise<SkillCatalog> => await skills.discover()

  return {
    mcpServers,
    syncMcpSignature: () => { lastMcpSignature = JSON.stringify(mcpServers()) },
    emitMcpCatalogIfChanged,
    refreshMcpIfStale: () => mcp.refreshIfStale(),
    listSkills: async () => {
      sink.emit(stampTransient('skills.catalog', await skillCatalogOf()))
    },
    listPaths: async (query) => {
      sink.emit(stampTransient('paths.catalog', await pathsCatalog(materials, query)))
    },
    identifyPath: async (path, external) => {
      const image = await identifyPathImage(materials, recordsStore.blobs, path, external)
      sink.emit(stampTransient('paths.identified', { path, ...(image === undefined ? {} : { image }) }))
    },
    listMcp: async (note) => {
      mcp.refreshIfStale()
      sink.emit(stampTransient('mcp.catalog', mcpCatalogOf(note)))
    },
    readRules,
    readSkills,
    notices: async () => noticesOf((await readRules()).problems, mcp.connections),
    refreshSettings,
  }
}
