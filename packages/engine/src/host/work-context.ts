/**
 * 节点本地工作上下文快照与目标工作区校验。
 *
 * 严格遵循「工作区与规则在目标节点生成与校验」的原则：
 * 入口节点不触碰远端磁盘，目标节点按自身 `magic.home` + `config.json` + `realpathSync`
 * 展开候选目录、验证目标路径并组装 `WorkContextSnapshot`。
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type {
  MagicHome,
  ModelSwitchRequest,
  ServiceIdentity,
  WorkContextSnapshot,
  WorkOrigin,
  WorkspaceCandidate,
} from '@magic/protocol'
import {
  createModelInfoService,
  modelSpecOf,
  resolveConnection,
  type EngineCodingExtension,
  type GitObserver,
  type ModelInfoService,
  type RulesProvider,
} from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import {
  createRulesWithOptionalLinks,
  normalizeCodingInjection,
  resolveGitObserver,
  resolveWorkspaceFactory,
  type CodingOrInjection,
} from '../coding-defaults.ts'
import { effectiveDefaultTier, loadConfig, type LoadedConfig } from '../state/index.ts'
import { resolveModelChoice } from '../state/agent-models.ts'
import { cacheAccessFor } from '../state/cache-access.ts'
import { createFileModelInfoCache } from '../state/model-cache.ts'
import { createModelsDevResource } from '../state/models-dev-resource.ts'
import { noModelAdvice, workspaceOf } from '../state/observation.ts'
import { normalizeDataDir } from '../state/paths.ts'

export type TargetWorkspaceValidation =
  | { readonly ok: true; readonly resolvedPath: string; readonly gitRepo?: string }
  | { readonly ok: false; readonly error: string }

function expandWorkspaceInput(home: string, rawPath: string): string {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/')) return join(home, rawPath.slice(2))
  return rawPath
}

function tryCanonicalDir(rawPath: string): string | undefined {
  try {
    if (!existsSync(rawPath)) return undefined
    const st = statSync(rawPath)
    if (!st.isDirectory()) return undefined
    return realpathSync(rawPath)
  } catch {
    return undefined
  }
}

export function validateTargetWorkspace(
  magic: MagicHome,
  rawPath: string,
  baseDir?: string,
  coding?: CodingOrInjection,
): TargetWorkspaceValidation {
  const trimmed = rawPath.trim()
  if (trimmed === '') {
    return { ok: false, error: '工作区路径不能为空' }
  }
  const expanded = expandWorkspaceInput(magic.home, trimmed)
  const candidate = resolve(baseDir ?? magic.home, expanded)
  try {
    if (!existsSync(candidate)) {
      return { ok: false, error: `目标工作区路径不存在：${candidate}` }
    }
    const st = statSync(candidate)
    if (!st.isDirectory()) {
      return { ok: false, error: `目标工作区不是目录：${candidate}` }
    }
    const resolvedPath = realpathSync(candidate)
    const gitRepo = resolveGitObserver(coding).readContext(resolvedPath)?.repoName
    return {
      ok: true,
      resolvedPath,
      ...(gitRepo === undefined ? {} : { gitRepo }),
    }
  } catch (error) {
    return {
      ok: false,
      error: `无法访问工作区路径 ${candidate}：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export function listNodeWorkspaces(magic: MagicHome, store: RecordsStore): readonly WorkspaceCandidate[] {
  const result: WorkspaceCandidate[] = []
  const seen = new Set<string>()

  const pushCandidate = (candidate: WorkspaceCandidate): void => {
    if (seen.has(candidate.path)) return
    seen.add(candidate.path)
    result.push(candidate)
  }

  for (const recent of store.listRecentWorkspaces(20)) {
    const canonical = tryCanonicalDir(recent.path)
    if (canonical === undefined) continue
    pushCandidate({
      path: canonical,
      label: basename(canonical) || canonical,
      source: 'recent',
      lastUsedAt: recent.lastUsedAt,
      sessionCount: recent.sessionCount,
    })
  }

  try {
    const loaded = loadConfig({ magic })
    for (const root of loaded.config.workspaceRoots ?? []) {
      const canonical = tryCanonicalDir(root)
      if (canonical === undefined) continue
      pushCandidate({
        path: canonical,
        label: basename(canonical) || canonical,
        source: 'configured',
      })
    }
  } catch {
    // 配置损坏时仍返回最近历史与 home 候选
  }

  const homeCanonical = tryCanonicalDir(magic.home)
  if (homeCanonical !== undefined) {
    pushCandidate({
      path: homeCanonical,
      label: basename(homeCanonical) || homeCanonical,
      source: 'home',
    })
  }

  return result
}

export function localWorkOriginOf(input: {
  readonly identity: ServiceIdentity
  readonly nodeName: string
  readonly base: string
  readonly isRemote?: boolean
}): WorkOrigin {
  return {
    ...(input.identity.nodeId === undefined ? {} : { nodeId: input.identity.nodeId }),
    nodeName: input.nodeName,
    dataLocation: normalizeDataDir(input.base),
    serviceInstance: input.identity.serviceInstance,
    isRemote: input.isRemote ?? false,
  }
}

export async function buildWorkContextSnapshot(input: {
  readonly magic: MagicHome
  readonly identity: ServiceIdentity
  readonly nodeName: string
  readonly cwd: string
  readonly explicitWorkspace?: string
  readonly switch?: ModelSwitchRequest
  readonly isRemote?: boolean
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly coding?: CodingOrInjection | undefined
  readonly rulesProvider?: RulesProvider | undefined
  readonly gitObserver?: GitObserver | undefined
  readonly workspaceResolver?: EngineCodingExtension['workspace'] | undefined
  readonly preloaded?: {
    readonly loaded: LoadedConfig
    readonly modelInfo: ModelInfoService
  } | undefined
}): Promise<WorkContextSnapshot> {
  const origin = localWorkOriginOf({
    identity: input.identity,
    nodeName: input.nodeName,
    base: input.magic.base,
    isRemote: input.isRemote,
  })

  const baseCoding = normalizeCodingInjection(input.coding)
  const codingInjection = {
    ...baseCoding,
    ...(input.rulesProvider === undefined ? {} : { rulesProvider: input.rulesProvider }),
    ...(input.gitObserver === undefined ? {} : { gitObserver: input.gitObserver }),
    ...(input.workspaceResolver === undefined ? {} : { workspaceResolver: input.workspaceResolver }),
  }

  let workspace: readonly string[] = [input.explicitWorkspace ?? input.cwd]
  let projectRules: { readonly path: string; readonly label: string }[] = []
  let brokenProjectRules: number | undefined
  let noModelAdviceText: string | undefined
  let modelSummary: WorkContextSnapshot['model']

  try {
    const loaded = input.preloaded?.loaded ?? loadConfig({ magic: input.magic })
    workspace = workspaceOf(loaded, input.cwd, input.explicitWorkspace, codingInjection).roots()

    const defaultTier = effectiveDefaultTier(loaded.config.defaultTier, loaded.config.models)
    let info = input.preloaded?.modelInfo
    if (info === undefined) {
      const offlineFetch = (async () => {
        throw new Error('工作上下文快照不联网')
      }) as unknown as Parameters<typeof createModelsDevResource>[1]
      info = createModelInfoService({
        connections: () => Object.entries(loaded.config.providers).map(([providerId, config]) => {
          const resolved = resolveConnection({
            providerId,
            config,
            ...(input.environment === undefined ? {} : { env: input.environment }),
          })
          return {
            ...resolved,
            access: cacheAccessFor({
              vendor: resolved.config.vendor,
              baseURL: resolved.baseURL,
              protocol: resolved.config.protocol,
            }),
          }
        }),
        cache: createFileModelInfoCache(input.magic.base),
        now: Date.now,
        metadata: createModelsDevResource(input.magic.base, offlineFetch, Date.now),
        fetch: offlineFetch,
      })
      try {
        await info.warmup()
      } catch {
        // 缓存预热失败时退回仅按显式配置解析规格
      }
    }

    const selected = resolveModelChoice({
      providers: loaded.config.providers,
      configuredModels: loaded.config.models,
      defaultTier,
      ...(input.switch === undefined ? {} : { config: input.switch }),
      modelInfoOf: (provider, model) => info.model(provider, model),
    })

    noModelAdviceText = noModelAdvice({
      connections: Object.keys(loaded.config.providers).length,
      hasModel: selected.ok,
    })

    if (selected.ok) {
      const providerConfig = loaded.config.providers[selected.selection.provider]
      const contextWindow = providerConfig === undefined
        ? null
        : (modelSpecOf(
            providerConfig,
            selected.selection.model,
            info.model(selected.selection.provider, selected.selection.model),
          ).inputBudget ?? null)
      modelSummary = {
        choice: selected.selection.choice,
        provider: selected.selection.provider,
        model: selected.selection.model,
        contextWindow,
      }
    } else {
      modelSummary = { choice: input.switch?.choice ?? defaultTier, contextWindow: null }
    }

    const rulesProvider = codingInjection.rulesProvider ?? codingInjection.coding?.rules
    if (rulesProvider !== undefined) {
      try {
        const wsService = resolveWorkspaceFactory(codingInjection).create({ roots: [...workspace] })
        const rules = await createRulesWithOptionalLinks(rulesProvider, {
          workspace: wsService,
          sources: loaded.config.rules?.sources ?? [],
          linkSources: loaded.config.rules?.linkSources ?? [],
        }).load([])
        projectRules = rules.documents.map((doc) => ({ path: doc.path, label: doc.name }))
        brokenProjectRules = rules.problems.filter((problem) => problem.kind === 'error').length
      } catch {
        projectRules = []
        brokenProjectRules = undefined
      }
    }
  } catch {
    noModelAdviceText = '当前配置文件无法解析，请检查 config.json 或在 /config 中重新保存'
  }

  return {
    origin,
    workspace,
    projectRules,
    ...(brokenProjectRules === undefined ? {} : { brokenProjectRules }),
    ...(noModelAdviceText === undefined ? {} : { noModelAdvice: noModelAdviceText }),
    ...(modelSummary === undefined ? {} : { model: modelSummary }),
  }
}
