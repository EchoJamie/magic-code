/** 装配入口：构造共享资源，按会话建立执行链，绑定控制与恢复端口。
 * 共享配置不携带 Agent 选择；当前展示只指向一条会话链。
 * 调用方先订阅 shell，再 boot/恢复，最后放开输入。
 */
import { createAgentSession, type AgentSession, type EnvironmentVars } from './agent-assembly/session.ts'
import { noticesOf } from '@magic/host'
import type { WorkEnvironment } from '@magic/host'
export type { EnvironmentVars } from './agent-assembly/session.ts'
export { createStamper } from './agent-assembly/events.ts'
export { workspaceOf } from '@magic/host'
import { createModelDomain } from './model-registry.ts'
import { createSharedResources } from './shared-resources.ts'

import type { SessionPorts } from '@magic/host'
import { createActions } from '@magic/host'
import type {
  AgentModelConfig,
  CollaborationReply,
  CollaborationRequest,
  ControlTransport,
  EventDataOf,
  EventStamper,
  GitStateEventData,
  KernelEvent,
  MagicHome,
  McpConnectionState,
  McpToolRejection,
  ModelGateway,
  ModelSwitchRequest,
  ProcessLedger,
  RulesLoad,
  SessionId,
  SkillCatalog,
  SudoAuth,
  Timestamp,
  UserInput,
  WebSource,
  WorktreeArbitrator,
  WorktreeOperation,
  WorktreeOperationReply,
} from '@magic/contracts'
import { pendingViews } from '@magic/contracts'
import { createInProcessTransportPair } from '@magic/transport'
import type { ContextPolicy, SessionInstance } from '@magic/conversation'
import { createConversationService, createPlanReader, materializeInputImages } from '@magic/conversation'
import {
  type BackgroundRegistry,
  createWorktreePort,
  createWorkspaceService,
  readGitContext,
  reapOwned,
} from '@magic/resources'
import { existsSync } from 'node:fs'
import { basename, sep } from 'node:path'
import type { FetchLike, ModelInfoService, ModelRegistry, ModelSwitchResult } from '@magic/model'
import { selectModel } from '@magic/model'
import type { RecordsStore } from '@magic/data'
import { createRecordsStore } from '@magic/data'
import type { LoadedConfig } from '@magic/state'
import { loadConfig } from '@magic/state'
import {
  mcpCatalog,
  pathsCatalog,
  skillsCatalog,
  workspaceOf,
} from '@magic/host'

/** 装配入参——一切「从外面拿的」都经此进来（测试与入口复用同一条路径）。 */
export type AssembleOptions = {
  readonly ledger?: ProcessLedger
  readonly environment?: Readonly<Record<string, string>>
  readonly network?: WorkEnvironment
  readonly signal?: AbortSignal

  readonly records?: RecordsStore

  readonly collaboration?: ((session: SessionId, request: CollaborationRequest) => Promise<CollaborationReply>) | undefined
  readonly collaborationChanged?: (() => void) | undefined
  readonly executionId?: string | undefined
  /** **启动目录**——首站单根＝默认根（技术方案 · 执行 · 工作区）。须是**已存在**的路径。 */
  readonly cwd: string
  /** 显式指定的目标工作区路径（`--workspace` / `/target <path>`），优先于 `config.workspaceRoots`。 */
  readonly explicitWorkspace?: string | undefined
  /** 已加载的配置——缺省 `loadConfig({ magic })`（读 `<基础目录>/config.json`）。 */
  readonly config?: LoadedConfig | undefined

  readonly modelGateway?: ((stamper: EventStamper) => ModelGateway) | undefined

  readonly modelFetch?: FetchLike | undefined

  readonly webSource?: WebSource | undefined
  /**
   * **显式接续**：给 id ＝ 开局就装载这条会话（并跑一次恢复处置在途）。
   * **不给 ＝ 启动＝新会话**（D4）：一个会话都不开，首条消息按下回车才建立（D5）。
   */
  readonly session?: SessionId | undefined
  /** 时钟——条目 / 信封的时间戳（域不各自取时钟）；缺省 `Date.now`。 */
  readonly now?: (() => Timestamp) | undefined

  readonly context?: Partial<ContextPolicy> | undefined
  /** 提示词的环境注入项（见 `EnvironmentVars`）。 */
  readonly prompt?: EnvironmentVars | undefined
  /** 入口已确定的系统家目录与 Magic 基础目录；装配不读取环境补位置。 */
  readonly magic: MagicHome

  readonly mcpTimeouts?:
  | { readonly connectTimeoutMs?: number; readonly callTimeoutMs?: number }
  | undefined

  /**
   * **sudo 专用认证端口**（U129）——由执行者（经 UI 通道）提供。
   * 不给 ＝ 这次装配没有认证通道，`exec` 遇到 sudo 时如实回一句「用不了」。
   */
  readonly sudoAuth?: SudoAuth | undefined

  /**
   * **AI 标题**（docs/会话标题方案.md）——首条真实用户交代落账后，旁路调当前模型起标题，
   * 写入与改名同一个字段（装配接自己的 `recordsStore.setSessionTitle`）。
   * **缺省＝不做**（行为与加它之前一字不动——脚本对齐的用例不受影响）。
   */
  readonly aiTitle?: true | undefined

  /** Worktree 事务仲裁端口（执行者子进程连回 Manager 唯一写者；同进程直落 localWorktreePort）。 */
  readonly worktreeArbitrator?: WorktreeArbitrator | undefined
  /** 启动期继承挂载的工作树路径（DAG 成员或委派任务从主会话继承）。 */
  readonly activeWorktreeRoot?: string | undefined
}

/** 装配产物——外壳侧一端 ＋ 自检 / 验收要用的把手。 */

export type McpServerView = {
  readonly server: string
  /** 哪一种接入（`stdio` / `http`）——这一屏有两条来路，读数上分得开。 */
  readonly transport: 'stdio' | 'http'
  readonly state: McpConnectionState
  readonly tools: readonly string[]

  readonly rejected: readonly McpToolRejection[]
}

export type Assembly = {
  compact(session: string, request: { requestId: string; focus?: string }, signal: AbortSignal, started: () => void): Promise<import('@magic/contracts').CompactState>
  tidyMemory(session: string, request: { requestId: string; focus?: string }, signal: AbortSignal): Promise<EventDataOf['memory.tidy.state']>
  setGoal(session: string, request: { action: 'set'; text: string } | { action: 'pause' | 'resume' | 'stop' }): void
  refreshSettings(): void
  reconnectMcp(server: string): Promise<string>
  /** 当前执行实例仍有明确输入消费意图；遗留持久输入不算自动继续授权。 */
  hasPendingInput(): boolean
  /** 账本上还有本会话的待办（含被「下一件」收束判据持有的行）——收缩前必看，防提前退场。 */
  hasPendingLedgerInput(): boolean
  /** 只唤起已装配的同一身份，持久收件在主循环边界消费。 */
  wakeCollaboration(): void
  /** 原样保留输入引用，由会话读取、接收并发布共享约束。 */
  supplementCollaboration(input: UserInput, shared: boolean): Promise<void>
  /** 消费信号（T2.1）：账本 pending 行准入+出队后入队消费 ＋ 协作收件箱唤起。
   * `shared` ＝ 这次信号是共同补充（shared 位随信号走），消费的行按补充发布给成员。 */
  consumeLedgerInputs(shared?: boolean): Promise<void>
  /**
   * **换模型**——装配侧的**唯一**切换入口：命令面（`model.switch`）与 `--script` 的
   * `{switch}` 都调它，**成败都发一条 `model.switched`（落库）**（缺陷 D16 收拢的产出路径）。
   * 结果原样交回调用方（脚本据以决定继续还是当场停）。
   */
  readonly applyModel: (selection: AgentModelConfig) => ModelSwitchResult
  readonly switchModel: (request: ModelSwitchRequest) => ModelSwitchResult

  readonly modelInfo: ModelInfoService
  /**
   * **外壳侧一端**（契约 `ControlTransport`）——接外壳。
   * 用法＝先 `subscribe(…)`、后 `send(…)`（顺序纪律见文件头注）。
   */
  readonly shell: ControlTransport
  /**
   * **当下活跃**的会话 id（单活跃——切换之后跟着变）；
   * **`undefined` ＝ 还没有会话**（空手打开；首条消息按下回车才建立——D5）。
   */
  readonly session: SessionId | undefined
  /** 本次装配用的配置（自检报告用；**不含 key**）。 */
  readonly config: LoadedConfig

  readonly magic: MagicHome

  readonly models: ModelRegistry | undefined
  /** 库把手——收尾（`close`）· 入口那道 `magic resume` 校验（U28）· 验收脚本用。 */
  readonly records: RecordsStore
  /** 数据落点（`records.db` 与 `blobs/` 的绝对路径）。 */
  readonly paths: { readonly database: string; readonly blobs: string }

  notices(): Promise<readonly string[]>

  readonly mcpServers: () => readonly McpServerView[]

  ready(): Promise<void>

  shutdown(): Promise<void>

  readonly contextWindow: number | null
  readonly readRules: (targets?: readonly string[]) => Promise<RulesLoad>

  readonly readSkills: () => Promise<SkillCatalog>

  readonly workspaceRoots: readonly string[]

  boot(): Promise<void>
  /**
   * 关库（blob 无需收尾）＋ **发起**外部服务器的释放（不等它——要等请 `await shutdown()`）。
   */
  close(): void

  readonly ledger: ProcessLedger

  readonly background: BackgroundRegistry | undefined
}

export function assemble(options: AssembleOptions): Assembly {
  const magic = options.magic
  const loaded = options.config ?? loadConfig({ magic })
  const now = options.now ?? Date.now
  const startup = options.session
  // 先读持久身份，再建立执行边界。此查询不创建会话，也不采信后来变更的全局根。
  const savedAgent = (() => {
    if (startup === undefined) return undefined
    const lookup = options.records ?? createRecordsStore({ dataDir: magic.base, workspace: [options.cwd] })
    try { return lookup.collaboration.agentForSession(startup) }
    finally { if (!options.records) lookup.close() }
  })()

  const workspace = savedAgent === undefined
    ? workspaceOf(loaded, options.cwd, options.explicitWorkspace)
    : createWorkspaceService({ roots: savedAgent.workspace })

  // 共享资源构造归编排域（shared-resources.ts）；这里只交入参与收把手。
  let lastGitKey: string | undefined
  const execCallIds = new Set<number>()
  const handleAfterEmit = (event: KernelEvent): void => {
    if (event.kind === 'tool.call' && event.data.name === 'exec') execCallIds.add(event.id)
    if (event.kind === 'turn.start' || event.kind === 'turn.end') {
      emitGitState(false)
      return
    }
    if (event.kind === 'tool.result' && (execCallIds.delete(event.data.call) || event.data.cwd !== undefined)) {
      emitGitState(false)
    }
  }
  const resources = createSharedResources({
    options: {
      ledger: options.ledger, environment: options.environment, network: options.network,
      signal: options.signal, records: options.records, modelFetch: options.modelFetch,
      executionId: options.executionId, mcpTimeouts: options.mcpTimeouts,
    },
    magic, loaded, workspace, savedAgent,
    onHubError: onHubErrorOf,
    onAfterEmit: handleAfterEmit,
  })
  const { network, environment, fetch, lifetime, signal, ledger, backgroundRuns, sandbox, mcp, mcpTools, projectRules, skills, materials, recordsStore, hub, sink } = resources
  if (options.activeWorktreeRoot !== undefined && existsSync(options.activeWorktreeRoot)) {
    try { sandbox.setActiveRoot?.(options.activeWorktreeRoot) } catch { /* 继承路径失效时保持 Primary */ }
  }
  const executionId = options.executionId ?? crypto.randomUUID()
  const localWorktreePort = createWorktreePort({
    magicBase: magic.base,
    store: recordsStore.worktrees,
    now,
  })

  const runWorktreeOp = async (session: SessionId, request: WorktreeOperation): Promise<WorktreeOperationReply> => {
    if (options.worktreeArbitrator !== undefined) return options.worktreeArbitrator(session, request)
    try {
      switch (request.action) {
        case 'list':
          return { ok: true, list: await localWorktreePort.list(request) }
        case 'create':
          return { ok: true, mutation: await localWorktreePort.create(request.input) }
        case 'switch':
          return { ok: true, mutation: await localWorktreePort.switchTo(request.input) }
        case 'leave':
          return { ok: true, mutation: await localWorktreePort.leave(request.input) }
        case 'remove':
          return { ok: true, mutation: await localWorktreePort.remove(request.input) }
        case 'reconcile':
          return { ok: true, reconcile: await localWorktreePort.reconcileSession(request) }
      }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  const bgRunningInside = (dir: string) => {
    const prefix = dir.endsWith(sep) ? dir : dir + sep
    return backgroundRuns?.running().filter(r => r.cwd !== undefined && (r.cwd === dir || r.cwd.startsWith(prefix))) ?? []
  }

  const stampOrEphemeral = <K extends import('@magic/contracts').EventKind>(
    kind: K,
    data: EventDataOf[K],
  ): KernelEvent => chain !== undefined
    ? chain.stamper.stamp(kind, data)
    : ({ id: 0, session: '', turn: null, at: now(), kind, data } as KernelEvent)

  const readCurrentGitState = (): GitStateEventData => {
    const primaryRoot = workspace.defaultRoot()
    const activeRoot = (sandbox as { activeRoot?: () => string }).activeRoot?.() ?? primaryRoot
    const git = readGitContext(activeRoot)
    const primaryIsGit = activeRoot === primaryRoot ? git !== null : readGitContext(primaryRoot) !== null
    return { primaryRoot, activeRoot, git, primaryIsGit }
  }

  const emitGitState = (force = false): void => {
    // **无会话链一律静默**（D5）：boot 尾部与事件边沿的刷新是启动/过程流的一部分——
    // 无会话时一个事件都不发（「空手打开 boot 是空操作」由测试钉死）。
    if (chain === undefined) return
    const data = readCurrentGitState()
    const key = JSON.stringify(data)
    if (!force) {
      if (lastGitKey === undefined && data.git === null) {
        lastGitKey = key
        return
      }
      if (key === lastGitKey) return
    }
    lastGitKey = key
    sink.emit(chain.stamper.stamp('git.state', data))
  }

  /** **显式连接级查询**（`git.refresh` · 三期 docker 化）——预热件就是这条连接的工作容器：
   *  无会话链按连接的 workspace 回答开屏状态栏；无束广播只发不落库（同 worktree.catalog）。 */
  const emitGitStateForConnection = (force = false): void => {
    if (chain === undefined) {
      const data = readCurrentGitState()
      const key = JSON.stringify(data)
      if (!force && key === lastGitKey) return
      lastGitKey = key
      sink.emit(stampOrEphemeral('git.state', data))
      return
    }
    emitGitState(force)
  }

  /** 当前展示会话的控制面事件使用转发铸造器；执行链使用自己的铸造器。 */
  const forwardStamper: EventStamper = {
    stamp: (kind, data) => requireActiveStamper().stamp(kind, data),
    beginTurn: (turn) => requireActiveStamper().beginTurn(turn),
    beginStep: (step) => requireActiveStamper().beginStep?.(step),
    setGeneration: (generation) => requireActiveStamper().setGeneration?.(generation),
  }

  const requireActiveStamper = (): EventStamper => {
    if (chain === undefined) {
      throw new Error('信封铸造器还没就位——装配次序错了（会话链要先开一条）')
    }
    return chain.stamper
  }

  /** 控制广播出错——有活跃会话就发一条 error 事件；没有就原样上抛（装配次序错误）。 */
  function onHubErrorOf(error: unknown): void {
    if (chain === undefined) throw error
    sink.emit(chain.stamper.stamp('error', { message: `控制操作失败：${error instanceof Error ? error.message : String(error)}` }))
  }

  const modelDomain = createModelDomain({
    loaded, magic, environment, fetch, now,
    sink,
    forwardStamper,
    chain: () => chain,
    recordsStore,
    collaborationChanged: options.collaborationChanged,
    ensureSession: () => ensureSession(),
    requireActiveStamper: () => requireActiveStamper(),
    modelGateway: options.modelGateway,
    startup,
    savedAgent,
  })
  const modelInfo = modelDomain.info

  let chain: AgentSession | undefined
  const chains = new Map<SessionId, AgentSession>()
  // **唤醒早于会话建立**时记下（wake 是幂等的「有输入待消费，看一眼」）——
  // 多终端并发首跑时，协作唤醒会先于成员会话的装配完成到达，此处丢弃后无人再喊。
  let pendingWake = false

  const open = (session: SessionId): SessionInstance => {
    const previous = chains.get(session)
    if (previous !== undefined) {
      chain = previous
      return previous
    }
    const worktreeHost: import('@magic/tools').WorktreeToolHost = {
      currentSession: () => session,
      async list() {
        const primaryRoot = workspace.defaultRoot()
        const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
        const reply = await runWorktreeOp(session, { action: 'list', session, primaryRoot, activeRoot })
        if (!reply.ok || reply.list === undefined) throw new Error(reply.ok ? 'worktree.list 应答缺数据' : reply.reason)
        return reply.list
      },
      async create(input) {
        const primaryRoot = workspace.defaultRoot()
        const reply = await runWorktreeOp(session, {
          action: 'create',
          input: { ...input, session, primaryRoot, workRoot: session },
        })
        if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
        if (reply.mutation.ok) {
          const next = reply.mutation.activeRoot ?? primaryRoot
          sandbox.setActiveRoot?.(next === primaryRoot ? null : next)
          emitGitState(true)
        }
        return reply.mutation
      },
      async switchTo(input) {
        const primaryRoot = workspace.defaultRoot()
        const prevRoot = sandbox.activeRoot?.() ?? primaryRoot
        const reply = await runWorktreeOp(session, {
          action: 'switch',
          input: { ...input, session, primaryRoot, workRoot: session },
        })
        if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
        if (reply.mutation.ok) {
          const next = reply.mutation.activeRoot ?? primaryRoot
          sandbox.setActiveRoot?.(next === primaryRoot ? null : next)
          emitGitState(true)
          if (prevRoot !== primaryRoot && next !== prevRoot && !reply.mutation.warning) {
            const bgs = bgRunningInside(prevRoot)
            if (bgs.length > 0) {
              return {
                ...reply.mutation,
                warning: `提醒：旧工作树 ${prevRoot} 尚有后台命令运行中（${bgs.map(b => b.id).join('、')}），未强行终止`,
              }
            }
          }
        }
        return reply.mutation
      },
      async leave() {
        const primaryRoot = workspace.defaultRoot()
        const prevRoot = sandbox.activeRoot?.() ?? primaryRoot
        const reply = await runWorktreeOp(session, {
          action: 'leave',
          input: { session, primaryRoot, workRoot: session },
        })
        if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
        if (reply.mutation.ok) {
          sandbox.setActiveRoot?.(null)
          emitGitState(true)
          if (prevRoot !== primaryRoot && !reply.mutation.warning) {
            const bgs = bgRunningInside(prevRoot)
            if (bgs.length > 0) {
              return {
                ...reply.mutation,
                warning: `提醒：已退回主工作区，工作树 ${prevRoot} 尚有后台命令运行中（${bgs.map(b => b.id).join('、')}）`,
              }
            }
          }
        }
        return reply.mutation
      },
      async remove(input) {
        const primaryRoot = workspace.defaultRoot()
        const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
        const target = input.target ?? activeRoot
        if (target === primaryRoot) {
          return { ok: false, error: '当前位于主工作区（Primary），请传入具体 worktree 别名或路径' }
        }
        if ((backgroundRuns?.running().length ?? 0) > 0) {
          const listed = await runWorktreeOp(session, { action: 'list', session, primaryRoot, activeRoot })
          if (listed.ok && listed.list !== undefined) {
            const hit = listed.list.worktrees.find(w =>
              !w.isMain && (w.id === target || w.alias === target || w.path === target || w.branch === target),
            )
            if (hit !== undefined) {
              const bgs = bgRunningInside(hit.path)
              if (bgs.length > 0) {
                return {
                  ok: false,
                  error: `worktree「${hit.alias}」（${hit.path}）尚有运行中的后台命令（${bgs.map(b => `${b.id}: ${b.command}`).join('；')}），请先等待结束或使用 background_stop 停止后再移除`,
                }
              }
            }
          }
        }
        const reply = await runWorktreeOp(session, {
          action: 'remove',
          input: { ...input, target, session, primaryRoot, workRoot: session },
        })
        if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
        if (reply.mutation.ok) {
          const next = reply.mutation.activeRoot ?? primaryRoot
          sandbox.setActiveRoot?.(next === primaryRoot ? null : next)
          emitGitState(true)
        }
        return reply.mutation
      },
    }
    const opened = createAgentSession({
      session, magic, context: options.context, prompt: options.prompt,
      webSource: options.webSource, modelGateway: options.modelGateway,
      collaboration: options.collaboration, collaborationChanged: options.collaborationChanged,
      loaded, recordsStore, workspace, sudoAuth: options.sudoAuth, sink, now,
      signal, network, executionId, backgroundRuns,
      sandbox, projectRules, skills, materials, mcpTools,
      worktree: worktreeHost,
      goal: recordsStore.goal,
      workGraph: recordsStore.workGraph,
      setTitle: options.aiTitle === true
        ? (session, title, at) => {
          recordsStore.setSessionTitle(session, title, at)
          // **写入成功 → 广播目录**——AI 标题旁路写库全程不产生事件（`session-title.ts`
          // 护栏 2），外壳状态行 ② 与终端页签的名字要这条才跟得上，否则运行中的界面
          // 永远停在「首条交代摘要」兜底（2026-11-28 排查）。
          // `conversation` 在本工厂**之后**才构造——但写入发生在标题生成完成时
          // （实例已开张、装配早已跑完），此刻它必已就位；写库若抛，广播不启，
          // attempt 那头的失败降级照旧。
          void conversation.announceTitleWritten()
        }
        : undefined,
      model: {
        create: (selection, stamper) => {
          const current = modelDomain.modelsOf()
          return current === undefined ? undefined : modelDomain.source.registry(selection ?? current.current(), stamper)
        },
        cantrip: modelDomain.source.cantrip,
        canDistill: () => { modelDomain.source.sync(); return modelDomain.source.configured?.cantrip !== undefined },
        canConsult: () => { modelDomain.source.sync(); return modelDomain.source.configured?.arcane !== undefined },
        connections: () => Object.keys(modelDomain.source.providers).length,
        webSource: modelDomain.source.webSource,
      },
    })
    chains.set(session, opened)
    chain = opened
    lastGitKey = undefined
    if (pendingWake) { pendingWake = false; opened.service.wake() }
    sink.emit(opened.stamper.stamp('background.state', opened.background?.view() ?? { commands: [], waiting: [] }))
    return opened
  }

  const actionPorts = (): SessionPorts => {
    const current = active()
    return {
      session: current.session,
      records: current.records,
      tools: current.tools,
      stamper: current.stamper,
    }
  }

  /** 当下这束——路由转发用（`open` 至少跑过一次，见 `createConversationService` 的构造）。 */
  const active = (): AgentSession => {
    if (chain === undefined) throw new Error('会话链还没开——装配次序错了')
    return chain
  }

  const conversation = createConversationService({
    session: startup,
    open,
    // 记录域**读面**（窄口）：会话未定时也要能读（目录 / 首条消息 / 重建展示）
    records: {
      listSessions: async query => (await recordsStore.listSessions(query)).filter(row => {
        const collaboration = recordsStore.collaboration.collaborationForSession(row.id)
        return collaboration === undefined || collaboration.originSessionId === row.id
      }),
      readEntries: recordsStore.readEntries,
      readEntriesBack: recordsStore.readEntriesBack,
      readEvents: session => recordsStore.serviceFor(session).readEvents(session),
      blobs: recordsStore.blobs,
    },
    readPlan: session => createPlanReader({ records: recordsStore.serviceFor(session), session }).readPlan(),
    setTitle: (session, title, at) => recordsStore.setSessionTitle(session, title, at),
    sink,
    now,
  })

  const actions = createActions({ conversation, sink, now })

  /** 与 `listModels` 同一条起手：还没有会话就先开一条（信封铸造器要它就位）。 */
  const ensureSession = async (): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })
  }

  const listSkills = async (): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })
    sink.emit(requireActiveStamper().stamp('skills.catalog', (await skillCatalogOf())))
  }

  const listPaths = async (query: string): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })

    sink.emit(requireActiveStamper().stamp('paths.catalog', await pathsCatalog(materials, query)))
  }

  const identifyPath = async (path: string, external?: true): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })

    let image: EventDataOf['paths.identified']['image']
    try {
      const found = await materials.load([
        { kind: 'file', source: path, ...(external === true ? { external: true as const } : {}) },
      ])
      const material = found.ok ? found.materials[0] : undefined

      image =
        material === undefined || material.kind !== 'image'
          ? undefined
          : {
            mime: material.mime,
            name: material.name,
            bytes: material.bytes.length,
            blob: await recordsStore.blobs.put(material.bytes),
            label: material.label,
          }
    } catch {
      image = undefined
    }

    sink.emit(
      requireActiveStamper().stamp('paths.identified', {
        path,
        ...(image === undefined ? {} : { image }),
      }),
    )
  }

  const skillCatalogOf = async (): Promise<EventDataOf['skills.catalog']> => skillsCatalog((await skills.discover()))

  const listMcp = async (note?: string): Promise<void> => {
    if (conversation.active() === undefined) await conversation.handle({ type: 'session.new' })
    sink.emit(requireActiveStamper().stamp('mcp.catalog', mcpCatalogOf(note)))
  }

  const mcpServers = (): readonly McpServerView[] =>
    mcp.connections.map((connection) => ({
      server: connection.server,
      transport: connection.transport,
      state: connection.state,
      tools: connection.tools().map((tool) => tool.name),
      rejected: connection.rejected,
    }))

  /** 那一屏 → 契约载荷（照列一排：端口形态到此为止，事件面只出现读得出来的那几格）。 */
  const mcpCatalogOf = (note?: string): EventDataOf['mcp.catalog'] => mcpCatalog(mcpServers(), note)

  /**
   * **显式重连一台**（U39）——重走一趟起手与发现，**不重放任何业务调用**。
   *
   * 认不出的名字不当作错误：名录照给，缘由写在答复的 `note` 上（那一屏照旧说得出全部内容）。
   */
  const reconnectMcp = async (server: string): Promise<string> => {
    const connection = await mcp.reconnect(server)
    if (connection === undefined) return `没有配这一台：「${server}」——配置里 mcp.servers 的条目名才是身份`
    return connection.state.status === 'available' ? `已重连「${server}」` : `重连没成：「${server}」`
  }

  /** 项目规约的按需读数——见 `Assembly.readRules`。 */
  const readRules = async (targets: readonly string[] = []): Promise<RulesLoad> => (await (chain?.roleRules ?? projectRules).load(targets))

  /** 技能目录的按需读数——见 `Assembly.readSkills`。 */
  const readSkills = async (): Promise<SkillCatalog> => (await skills.discover())

  hub.bind({
    // 提交输入前也同步一次（裁决：「配置变更时**重取实际连接资料**」——用户改完配置
    // 直接发消息、不看 `/model` 的那条路也要用上新资料）
    onBackground: async command => {
      if (command.type === 'background.list') {
        if (chain) sink.emit(chain.stamper.stamp('background.state', chain.background?.view() ?? { commands: [], waiting: [] }))
      } else {
        const outcome = command.target.execution !== executionId ? { ok: false as const, reason: '执行实例已重启或切换' } : await chains.get(command.target.session)?.background?.stop(command.target.id) ?? { ok: false as const, reason: '目标会话不存在' }
        if (chain) sink.emit(chain.stamper.stamp('background.state', { ...(chain.background?.view() ?? { commands: [], waiting: [] }), result: { target: command.target, outcome } }))
      }
    },
    onInputManage: (command) => {
      if (command.action === 'edit' && command.input.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))) {
        void (async () => {
          const materialized = await materializeInputImages(command.input, recordsStore.blobs)
          if (!materialized.ok) {
            const activeSession = conversation.active()
            const inputs = activeSession === undefined ? [] : pendingViews(recordsStore.serviceFor(activeSession).inputs.list())
            sink.emit(stampOrEphemeral('input.pending', { inputs, note: `未修改输入：${materialized.reason}` }))
            return
          }
          conversation.manage({ ...command, input: materialized.input })
        })()
        return
      }
      conversation.manage(command)
    },
    onInput: (input) => {
      modelDomain.source.sync()
      if (input.local !== true && input.refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined))) {
        void (async () => {
          const materialized = await materializeInputImages(input, recordsStore.blobs)
          if (!materialized.ok) {
            const activeSession = conversation.active()
            sink.emit(
              activeSession !== undefined && chain !== undefined
                ? chain.stamper.stamp('input.settled', { ...(input.ref === undefined ? {} : { ref: input.ref }), ok: false, reason: materialized.reason })
                : { id: 0, session: activeSession ?? '', turn: null, at: now(), kind: 'input.settled', data: { ...(input.ref === undefined ? {} : { ref: input.ref }), ok: false, reason: materialized.reason } },
            )
            return
          }
          conversation.submit(materialized.input)
        })()
        return
      }
      conversation.submit(input)
    },
    onInterrupt: () => conversation.interrupt(),
    // 换模型（阶段 2）——**判别式处置**（技术方案 · 领域划分：「切不动就不动」）
    onModelSwitch: (request) => modelDomain.switchModel(request),
    onSession: (command) => conversation.handle(command),
    // goal——外部观测监工的目标设定（落活跃会话的持久面；目标不进执行者上下文）
    onGoal: (command) => { void conversation.goal(command) },
    // 读侧命令——**原样转手**给对话域（会话与条目归它）；答复走事件（`session.history`）
    onHistoryRead: (session) => conversation.readHistory(session),
    // 当前计划读侧（`plan.read`）——同一条姿势；答复走事件（`plan.changed`，带 `requestId`）
    onPlanRead: (session, requestId) => conversation.readPlanSnapshot(session, requestId),
    // 模型条目表（读侧）——**归装配**（注册表在它手上，同 `model.switched` 的产出路径）；
    // 答复走事件（`model.catalog`，不落库）
    onModelList: () => modelDomain.listModels(),
    onModelRefresh: (provider) => modelDomain.refreshModels(provider),
    onModelConfigure: (request) => modelDomain.saveModelSettings({ ...request, type: 'model.configure' }),
    onModelOverride: (request) => modelDomain.saveModelSettings(request),
    onPrefsSet: (request) => modelDomain.setPrefsCommand(request),
    onWebList: () => modelDomain.listWeb(),
    onWebConfigure: (provider) => modelDomain.configureWebCommand(provider),
    onProviderList: () => modelDomain.listProviders(),
    onProviderSave: (request) => modelDomain.saveModelSettings({ ...request, type: 'provider.save' }),
    onProviderRemove: (provider) => modelDomain.removeProviderCommand(provider),

    // 技能目录（读侧 · U33）——**归装配**（执行域的发现面是它组起来的，同 `model.list`
    // 之于注册表、`grants.list` 之于授权文件）；答复走事件（`skills.catalog`，不落库）
    onSkillList: () => listSkills(),
    // 路径候选（读侧 · U36）——**归装配**（它握着执行域的路径面，同技能目录那一处）；
    // 答复走事件（`paths.catalog`，不落库）。**异步**：它要真去看一眼目录。
    onPathList: (query) => listPaths(query),
    onPathIdentify: (path, external) => identifyPath(path, external),
    onImageExport: (blob, name, mime, session) => conversation.exportImage(blob, name, mime, session),
    // 外部服务器（读侧 ＋ 显式重连 · U39）——**归装配**（那一束连接是它编排的，同
    // `model.list` 之于注册表）；答复走事件（`mcp.catalog`，不落库）
    onMcpList: () => listMcp(),
    onMcpReconnect: async (server) => { const note = await reconnectMcp(server); await listMcp(note) },
    onGitRefresh: () => emitGitStateForConnection(true),
    onWorktreeList: async (requestId) => {
      const primaryRoot = workspace.defaultRoot()
      const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
      const sid = chain?.session
      // **无会话链（预热件）也答**（三期 · docker 化）：list 是只读的项目事实，不经
      // 会话仲裁（仲裁为变更协调设）——按连接的 workspace 直查本地 Port，无束广播只发不落库。
      const reply = sid === undefined
        ? { ok: true as const, list: await localWorktreePort.list({ session: '', primaryRoot, activeRoot }) }
        : await runWorktreeOp(sid, { action: 'list', session: sid, primaryRoot, activeRoot })
      if (!reply.ok || reply.list === undefined) {
        sink.emit(stampOrEphemeral('worktree.catalog', {
          ...(requestId === undefined ? {} : { requestId }),
          primaryRoot,
          activeRoot,
          projectName: basename(primaryRoot) || primaryRoot,
          multiRepo: false,
          repos: [],
          worktrees: [],
          error: reply.ok ? '读取 worktree 清单失败' : reply.reason,
        }))
        return
      }
      sink.emit(stampOrEphemeral('worktree.catalog', {
        ...(requestId === undefined ? {} : { requestId }),
        primaryRoot: reply.list.primaryRoot,
        activeRoot: reply.list.activeRoot,
        projectName: basename(reply.list.primaryRoot) || reply.list.primaryRoot,
        multiRepo: reply.list.multiRepo,
        repos: reply.list.repos,
        worktrees: reply.list.worktrees,
      }))
    },
    onWorktreeLeave: async (targetSession) => {
      const primaryRoot = workspace.defaultRoot()
      const sid = targetSession ?? chain?.session ?? ''
      if (sid === '') {
        sandbox.setActiveRoot?.(null)
        emitGitState(true)
        sink.emit(stampOrEphemeral('worktree.catalog', {
          primaryRoot,
          activeRoot: primaryRoot,
          projectName: basename(primaryRoot) || primaryRoot,
          multiRepo: false,
          repos: [],
          worktrees: [],
          note: `当前未在会话中，活跃目录位于主工作区：${primaryRoot}`,
        }))
        return
      }
      const prevRoot = sandbox.activeRoot?.() ?? primaryRoot
      const reply = await runWorktreeOp(sid, {
        action: 'leave',
        input: { session: sid, primaryRoot, workRoot: sid },
      })
      if (!reply.ok || reply.mutation === undefined || !reply.mutation.ok) {
        const err = !reply.ok ? reply.reason : (reply.mutation?.error ?? '离开 worktree 失败')
        sink.emit(stampOrEphemeral('worktree.catalog', {
          primaryRoot,
          activeRoot: prevRoot,
          projectName: basename(primaryRoot) || primaryRoot,
          multiRepo: false,
          repos: [],
          worktrees: [],
          error: err,
        }))
        return
      }
      sandbox.setActiveRoot?.(null)
      emitGitState(true)
      const bgs = prevRoot !== primaryRoot ? bgRunningInside(prevRoot) : []
      const note = bgs.length > 0
        ? `已退出 worktree 并回到主工作区：${primaryRoot}（提醒：旧树 ${prevRoot} 尚有后台命令 ${bgs.map(b => b.id).join('、')} 在运行）`
        : reply.mutation.warning
          ? `已退出 worktree 并回到主工作区：${primaryRoot}（${reply.mutation.warning}）`
          : `已退出 worktree，当前活跃目录已回到主工作区：${primaryRoot}`
      sink.emit(stampOrEphemeral('worktree.catalog', {
        primaryRoot,
        activeRoot: primaryRoot,
        projectName: basename(primaryRoot) || primaryRoot,
        multiRepo: false,
        repos: [],
        worktrees: [],
        note,
      }))
    },
  })

  const { kernel, shell } = createInProcessTransportPair()
  hub.attach(kernel)

  return {
    refreshSettings: () => modelDomain.refreshSettings(),
    reconnectMcp,
    compact: (session, request, signal, started) => {
      const target = chains.get(session)
      if (target === undefined) return Promise.resolve({ requestId: request.requestId, state: 'failed', reason: '目标会话未装配，未执行压缩' })
      return target.service.compact(request, signal, started)
    },
    tidyMemory: (session, request, signal) => {
      const target = chains.get(session)
      if (target === undefined) return Promise.resolve({ requestId: request.requestId, ...(request.focus === undefined ? {} : { focus: request.focus }), state: 'failed', reason: '目标会话未装配，未整理笔记' })
      return target.service.tidyMemory(request, signal)
    },
    setGoal: (session, request) => {
      const target = chains.get(session)
      if (target === undefined) return Promise.resolve()
      target.service.setGoal(request)
      return Promise.resolve()
    },
    hasPendingInput: () => [...chains.values()].some(one => one.service.busy()),
    hasPendingLedgerInput: () => [...chains.values()].some(one => one.records.inputs.list().some(row => row.state === 'pending')),
    wakeCollaboration: () => { if (chain === undefined) { pendingWake = true; return } chain.service.wake() },
    /** 消费信号（T2.1：engine 受理落账后发信号帧，正文以账本为准）——
     * 消费流（裁定 · 信号先于出队）：读账本 pending → 协作成员请求 run 级准入
     * （beginExecution 经帧）→ 请求 dequeue（engine 唯一写权，现读 revision，撤回竞态
     * SQL 原子判负）→ 回执里的行入队消费。失败/未出队的行留账本（对账兜底，不重复消费）。 */
    consumeLedgerInputs: async (shared = false) => {
      const active = chain
      if (active === undefined) { pendingWake = true; return }
      const pending = active.records.inputs.list().filter(row => row.state === 'pending' && row.entry === undefined)
      if (pending.length === 0) { active.service.wake(); return }
      const refs = pending.map(row => row.ref)

      // **run 级准入**（协作成员；普通会话无协作身份，跳过）——beginExecution 一次，
      // 不随每个工具调用重复（T2.2 降频）。准入失败＝这一轮没有开始执行（N14），留账待再试。
      const agent = recordsStore.collaboration.agentForSession(active.session)
      const work = recordsStore.collaboration.collaborationForSession(active.session)
      const acceptedDelegation = work === undefined || agent === undefined ? undefined
        : recordsStore.collaboration.listDelegations(work.collaborationId)
          .find(d => d.assigneeId === agent.agentId && d.state === 'accepted')
      // work 模式下**不带绑定**的非协调成员会被「active delegation binding required」拒绝
      // ——委派未到 accepted 的成员进不了这一闸，真正的准入由循环内既有的 admit 承担
      // （prepareModelContext / gateToolBatch 各自按 coordination / work 带绑定复核）。
      const canBind = work !== undefined && agent !== undefined
        && (acceptedDelegation !== undefined || agent.purpose === 'consultation' || agent.agentId === work.coordinatorId)
      if (work !== undefined && agent !== undefined && options.collaboration !== undefined && canBind) {
        try {
          const reply = await options.collaboration(active.session, {
            action: 'beginExecution', operationId: `run:${executionId}:${crypto.randomUUID()}`,
            at: now(), runId: executionId, kind: 'model',
            // 2026-11-24 准入口径：咨询执行者的执行就是协调形态（答询本身），
            // 其余成员带 accepted delegation 走 work；purpose 与跳过判据同源读出。
            mode: agent.purpose === 'consultation' ? 'coordination' : 'work',
            // 成员必须带委派绑定——否则 work 模式下会被误拒。
            ...(agent.purpose === 'consultation' || acceptedDelegation === undefined ? {}
              : { delegationId: acceptedDelegation.delegationId }),
          })
          // **准入回执必须核**（P0 修复）：宿主侧对拒绝返回 `{ ok:false }` 而不抛
          // ——只 try/catch 会把「未准入」当成「已准入」继续出队消费。
          if (!reply.ok) return
        } catch { return /* 准入帧失败＝未准入：行留 pending，用户可「立即再试」 */ }
      }

      // **「下一件」的收束自查**（边界方案 M2 · 外循环的推进决策归执行者）：purpose=next
      // 的行要等这项工作的委派/待答收束后才可出队——判据读同一账本（出队前的现场），
      // 引擎 dequeue 只剩账面事务（出队没成的行留账，对账器再敲门，本执行者再自查）。
      const nextHeld = work !== undefined
        && recordsStore.collaboration.listDelegations(work.collaborationId).some(d =>
          !['received', 'rejected', 'cancelled'].includes(d.state)
          || (d.deliveryMessageId !== undefined && d.receivedAt === undefined))
      const eligibleRefs = nextHeld
        ? refs.filter(ref => pending.find(row => row.ref === ref)?.purpose !== 'next')
        : refs

      // **出队收敛到消费点**（U114 撤回修复）：这里不再请求 dequeue——排队中的行保持
      // 账本 pending，因为 pending 是「撤回」与 UI「待带入」视图的事实依据。此前信号
      // 一到就把行 dequeue 成 executing，而撤回只允许撤 pending（N18）——排队行的可撤
      // 资格在受理后即刻关闭，UI 却仍显示待带入、撤回仍可点，用户看到的撤回全是假的。
      // 消费时的出队并入 consume 事务（prepareInput 的 consume 接 pending 直通）；撤回
      // 与消费的竞态由账本 SQL 原子判负——withdrawn 的行 dequeue/consume 都不命中，
      // drain 取件查账本即跳过（该检查现成）。
      for (const row of pending) {
        if (!eligibleRefs.includes(row.ref)) continue
        // **shared 位随信号走 ＋ 台账行持久位兜底**（边界方案 §四#1 · P0 修复）：shared
        // 信号消费的行按补充入队——除进入本会话自己的轮外，还要经协作边界把同一份条目
        // 发布给成员。信号帧会丢（对账补发 / ready 补发的 wake 不带 shared），故判定
        // 落在**行上的 shared 位**（engine 受理时写入），帧只作加速信号。
        if (shared || row.input.shared === true) await active.service.supplement(row.input, true)
        else conversation.submit(row.input)
      }
      active.service.wake()
    },
    supplementCollaboration: async (input, shared) => {
      // **会话链未开不再抛**（边界方案 T2.1：删 throw 路径）——抛会让执行者把自己收摊
      // （执行者侧 trackOperation 的失败路径发 done 并走 closeOut），而协作输入在 engine
      // 侧账本仍持有（受理前移：T1.1 起 engine 先 `inputs.accept` 再发帧），对账器会补发
      // wake 补消费。执行者活着、账本为真源，信号丢了不丢输入。
      if (chain === undefined) return
      await chain.service.supplement(input, shared)
    },
    shell,
    // **活跃**那条（切换之后跟着变）——**`undefined` ＝ 还没有会话**（空手打开，
    // 首条消息才开张）。不是开局那条（`Assembly.session` 的旧义）。
    get session(): SessionId | undefined {
      return conversation.active()
    },
    config: loaded,
    magic,
    get models() { return modelDomain.modelsOf() },
    modelInfo,
    switchModel: modelDomain.switchModel,
    applyModel: modelDomain.applyModel,
    records: recordsStore,
    paths: recordsStore.paths,
    readRules,
    readSkills,
    // **现读**（见 `Assembly.notices` 的注）：外部服务器连不上那一条要等 `ready()` 才落定，
    // 而这一位在放开输入之前（`boot`）与自检（`--check`）两处都会被读——快照会在前一处漏话。
    async notices(): Promise<readonly string[]> {
      return noticesOf(
        (await readRules()).problems,
        mcp.connections,
      )
    },
    mcpServers,
    ready: async () => {
      await modelInfo.warmup()
      const models = modelDomain.modelsOf()
      const selection = models?.current()
      if (models !== undefined && selection !== undefined) {
        const checked = selectModel({ providers: modelDomain.source.providers, modelInfoOf: modelDomain.source.knownModel }, selection)
        if (!checked.ok) throw new Error(`成员模型配置不可用：${checked.reason}`)
      }
      await mcp.ready()
    },
    // 释放自有子进程（见 `Assembly.shutdown`）——幂等，收尾路径可以走两遍
    shutdown: async () => {
      const startsClosed = ledger.close?.()
      lifetime.abort()
      const reap = async () => {
        const reclaim = async () => {
          const results = await Promise.all(ledger.list().map(owned => reapOwned(owned)))
          for (const result of results) if (result.kind !== 'gone' && result.kind !== 'reaped') throw new Error(result.note)
        }
        // 在等服务/工具退出之前开始回收；迟到登记在启动屏障关闭后再次接住。
        await reclaim()
        await startsClosed
        await reclaim()
      }
      const results = await Promise.allSettled([
        reap(), hub.shutdown(), ...Array.from(chains.values(), value => value.service.shutdown()), mcp.shutdown(),
        ...(backgroundRuns?.running().map(async run => {
          const stopped = await backgroundRuns.stop(run.id)
          if (!stopped.ok) throw new Error(stopped.reason)
        }) ?? []),
      ])
      if (options.network === undefined) await network.close()
      const failures = results.filter((one): one is PromiseRejectedResult => one.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(one => one.reason), '执行实例未完成收尾')
    },
    // 自有进程组那一本账（见 `Assembly.ledger`）——账自己摘掉已经没了的那些
    ledger,
    background: backgroundRuns,
    // **当下**那一条的窗（不是装配那一刻的快照）——理由同下面 `session` 那个取值器：
    // `--model` 是**开局就落地**的选中（`cli.ts` 在起外壳之前先跑 `applySwitch`），
    // 快照会把缺省条目的数报成选中条目的——**报错一个数比不报更坏**。
    get contextWindow(): number | null {
      return modelDomain.contextWindowOf(modelDomain.modelsOf())
    },
    workspaceRoots: workspace.roots(),
    boot: async () => {
      let fallbackNotice: string | undefined
      if (startup !== undefined && options.activeWorktreeRoot === undefined) {
        const primaryRoot = workspace.defaultRoot()
        const rec = await runWorktreeOp(startup, { action: 'reconcile', session: startup, primaryRoot })
        if (rec.ok && rec.reconcile !== undefined) {
          const next = rec.reconcile.activeRoot
          if (next !== primaryRoot) {
            try { sandbox.setActiveRoot?.(next) } catch { sandbox.setActiveRoot?.(null) }
          }
          fallbackNotice = rec.reconcile.fallbackReason
        }
      }
      if (startup !== undefined) await actions.recover(actionPorts())
      emitGitState(fallbackNotice !== undefined)
      if (fallbackNotice !== undefined && chain !== undefined) {
        sink.emit(chain.stamper.stamp('worktree.catalog', {
          primaryRoot: workspace.defaultRoot(),
          activeRoot: sandbox.activeRoot?.() ?? workspace.defaultRoot(),
          projectName: basename(workspace.defaultRoot()) || workspace.defaultRoot(),
          multiRepo: false,
          repos: [],
          worktrees: [],
          note: fallbackNotice,
        }))
      }
    },
    close: () => {
      modelDomain.suspend()
      chain = undefined
      recordsStore.close()
    },
  }
}

export * from './background-session.ts'
export * from './work-coordination-boundary.ts'
