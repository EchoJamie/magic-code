import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { ResolvedPath } from '@magic/protocol'
import {
  OUTPUT_REJECTED,
  PERMISSION_GATE_HOOK_ORDER,
  inspectTarget,
  resolveTarget,
  type AgentHookRegistry,
  type EngineCodingExtension,
  type GitObserver,
  type MaterialsProvider,
  type ProcessLedger,
  type RulesProvider,
  type WorkspaceIsolation,
  type WorkspaceResolver,
} from '@magic/agent-core'
import type { WorktreeStore } from './data/worktrees.ts'

export const DEFAULT_MATERIAL_CANDIDATES = 30

export type SudoValidateFn = (
  password: string,
  input: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string>>
    readonly signal?: AbortSignal
  },
) => Promise<{ readonly ok: boolean; readonly detail?: string }>

export type WorktreeIsolationDeps = {
  readonly magicBase: string
  readonly store: WorktreeStore
  readonly now: () => number
  readonly activeCollaboratorCheck?: (rootSession: string) => readonly string[]
}

export type CodingExtensionFactoryOptions = {
  readonly shell?: string | undefined
  readonly ledger?: ProcessLedger | undefined
  readonly backgroundDir?: string | undefined
  readonly executionId?: string | undefined
  readonly signal?: AbortSignal | undefined
}

/** 可选注入编码扩展：未注入时使用安全轻量兜底，避免 engine 反向依赖 `@magic/coding`。 */
export type CodingInjection = {
  readonly coding?: EngineCodingExtension | undefined
  readonly codingFactory?: ((options: CodingExtensionFactoryOptions) => EngineCodingExtension) | undefined
  readonly workspaceResolver?: EngineCodingExtension['workspace'] | undefined
  readonly gitObserver?: GitObserver | undefined
  readonly rulesProvider?: RulesProvider | undefined
  readonly materialsProvider?: MaterialsProvider | undefined
  readonly workspaceIsolation?: WorkspaceIsolation | undefined
  readonly createWorkspaceIsolation?: ((deps: WorktreeIsolationDeps) => WorkspaceIsolation) | undefined
  readonly sudoValidator?: SudoValidateFn | undefined
  readonly codingSession?: EngineCodingExtension['createSession'] | undefined
}

/** 多根/单根工作区轻量兜底：仅校验绝对/目录存在与规范路径解析，不含 coding 沙箱或 Git 检测。 */
export function createFallbackWorkspaceResolver(options: { readonly roots: readonly string[] }): WorkspaceResolver {
  if (options.roots.length === 0) {
    throw new Error('工作区至少需要一个根目录')
  }
  const declared = options.roots.map((entry) => {
    const abs = resolve(entry)
    if (!existsSync(abs) || !statSync(abs).isDirectory()) {
      throw new Error(`工作区目录不存在或不是目录：${abs}`)
    }
    return abs
  })
  const canonical = declared.map((abs) => resolveTarget(abs))
  const defaultRoot = canonical[0]!
  return {
    roots: () => canonical,
    declaredRoots: () => declared,
    defaultRoot: () => defaultRoot,
    resolve: (target: string): ResolvedPath => {
      const abs = resolveTarget(isAbsolute(target) ? target : resolve(defaultRoot, target))
      return inspectTarget(abs)
    },
  }
}

export const FALLBACK_GIT_OBSERVER: GitObserver = {
  readContext: () => null,
}

export const FALLBACK_RULES_PROVIDER: RulesProvider = {
  create: () => ({
    load: async () => ({ documents: [], problems: [], truncated: false }),
  }),
}

export const FALLBACK_MATERIALS_PROVIDER: MaterialsProvider = {
  create: () => ({
    candidates: async () => ({ rows: [] }),
    load: async () => ({ ok: true, materials: [] }),
  }),
}

/** 构造不支持持久化 worktree 变更的轻量工作树隔离端口。 */
export const FALLBACK_WORKSPACE_ISOLATION: WorkspaceIsolation = {
  async reconcileSession(input) {
    return { activeRoot: input.primaryRoot, worktreeId: null, git: null }
  },
  promptInfo(input) {
    return {
      primaryRoot: input.primaryRoot,
      activeRoot: input.activeRoot,
      git: input.git,
      ...(input.alias === undefined ? {} : { alias: input.alias }),
      ...(input.managed === undefined ? {} : { managed: input.managed }),
    }
  },
  async list(input) {
    return {
      primaryRoot: input.primaryRoot,
      activeRoot: input.activeRoot,
      activeWorktreeId: null,
      multiRepo: false,
      repos: [],
      worktrees: [],
    }
  },
  async create() {
    return { ok: false, error: '当前运行环境未启用工作树管理（未注入 coding 扩展）' }
  },
  async switchTo() {
    return { ok: false, error: '当前运行环境未启用工作树管理（未注入 coding 扩展）' }
  },
  async leave(input) {
    return { ok: true, activeRoot: input.primaryRoot }
  },
  async remove() {
    return { ok: false, error: '当前运行环境未启用工作树管理（未注入 coding 扩展）' }
  },
}

export type CodingOrInjection = CodingInjection | EngineCodingExtension

export function isEngineCodingExtension(value: unknown): value is EngineCodingExtension {
  return (
    typeof value === 'object' &&
    value !== null &&
    'workspace' in value &&
    'git' in value &&
    'rules' in value &&
    'materials' in value &&
    'createSession' in value
  )
}

export function normalizeCodingInjection(input?: CodingOrInjection): CodingInjection {
  if (input === undefined) return {}
  return isEngineCodingExtension(input) ? { coding: input } : input
}

/** 解析注入的 coding 扩展或单端口兜底；未注入任何扩展时返回全兜底组合。 */
export function resolveCodingPorts(
  input?: CodingOrInjection,
  factoryOptions?: CodingExtensionFactoryOptions,
): EngineCodingExtension {
  const injection = normalizeCodingInjection(input)
  const base =
    factoryOptions !== undefined && injection.codingFactory !== undefined
      ? injection.codingFactory(factoryOptions)
      : injection.coding
  const workspace = injection.workspaceResolver ?? base?.workspace ?? { create: createFallbackWorkspaceResolver }
  const git = injection.gitObserver ?? base?.git ?? FALLBACK_GIT_OBSERVER
  const rules = injection.rulesProvider ?? base?.rules ?? FALLBACK_RULES_PROVIDER
  const materials = injection.materialsProvider ?? base?.materials ?? FALLBACK_MATERIALS_PROVIDER
  const createSession = injection.codingSession ?? base?.createSession
  return {
    workspace,
    git,
    rules,
    materials,
    ...(base?.knownToolNames === undefined ? {} : { knownToolNames: base.knownToolNames }),
    ...(base?.mayAffectGitState === undefined ? {} : { mayAffectGitState: base.mayAffectGitState }),
    createSession: createSession ?? (() => ({
      tools: [],
      gate: {
        decide: async () => 'reject',
      },
      toolExtension: {},
      ownNoteCall: () => false,
      promptSections: () => [],
      formatRules: (baseText) => baseText,
      tailBlocks: [],
      registerHooks(hooks: AgentHookRegistry) {
        hooks.register('beforeToolCall', {
          id: 'coding.permission-gate',
          tier: 'builtin',
          order: PERMISSION_GATE_HOOK_ORDER,
          run: () => ({ action: 'stop', status: 'rejected', reason: OUTPUT_REJECTED }),
        })
      },
    })),
  }
}

export function resolveGitObserver(input?: CodingOrInjection): GitObserver {
  const injection = normalizeCodingInjection(input)
  return injection.gitObserver ?? injection.coding?.git ?? FALLBACK_GIT_OBSERVER
}

export function resolveWorkspaceFactory(input?: CodingOrInjection): EngineCodingExtension['workspace'] {
  const injection = normalizeCodingInjection(input)
  return injection.workspaceResolver ?? injection.coding?.workspace ?? { create: createFallbackWorkspaceResolver }
}

export function resolveRulesProvider(input?: CodingOrInjection): RulesProvider {
  const injection = normalizeCodingInjection(input)
  return injection.rulesProvider ?? injection.coding?.rules ?? FALLBACK_RULES_PROVIDER
}

export function resolveMaterialsProvider(input?: CodingOrInjection): MaterialsProvider {
  const injection = normalizeCodingInjection(input)
  return injection.materialsProvider ?? injection.coding?.materials ?? FALLBACK_MATERIALS_PROVIDER
}

export function createRulesWithOptionalLinks(
  provider: RulesProvider,
  options: {
    readonly workspace: WorkspaceResolver
    readonly sources?: readonly string[]
    readonly linkSources?: readonly string[]
    readonly signal?: AbortSignal
  },
) {
  type ExtendedCreate = (opts: {
    readonly workspace: WorkspaceResolver
    readonly sources?: readonly string[]
    readonly linkSources?: readonly string[]
    readonly signal?: AbortSignal
  }) => ReturnType<RulesProvider['create']>
  return (provider.create as ExtendedCreate)(options)
}
