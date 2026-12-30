import { createWorkEnvironment, type WorkEnvironment } from '../state/work-environment.ts'
import { diagnosticsOf, validDiagnosticsChange } from '@magic/protocol'
import { DiagnosticLog } from './diagnostic-log.ts'
import type { RecordsStore } from '../data/index.ts'
import type { ProcessLedger } from '@magic/agent-core'
import { createBtwStreamSender } from './btw.ts'

import type {
  CollaborationReply,
  EventKind,
  KernelEvent,
  MagicHome,
  ModelSwitchRequest,
  RunSnapshot,
  ScheduleExecutorReply,
} from '@magic/protocol'
import { normalizeCodingInjection, type CodingOrInjection } from '../coding-defaults.ts'
import { createSudoAuth } from './sudo-auth.ts'
import { readLoginEnvironment } from './login-environment.ts'
import { assemble, type Assembly } from '../assembly/index.ts'
import { loadConfig } from '../state/index.ts'
import {
  isProgress,
  progressOf,
  tailOf,
} from './facts.ts'
import { TRANSIENT_EVENT_KINDS } from '@magic/protocol'
import type {
  ExecutorToManager,
  Link,
  ManagerToExecutor,
} from './wire.ts'

/** 瞬时类不落库（契约 `TRANSIENT_EVENT_KINDS`）——持久事件计数按它排除。 */
const TRANSIENT: ReadonlySet<EventKind> = new Set(TRANSIENT_EVENT_KINDS)

/**
 * **执行者常驻**（三期 · docker 化）：进程的生命周期归**管理者**——连接在、运行中、
 * 或组级保活宽限未到，就活着；收尾由管理者的 `bye` / SIGKILL 兜底驱动（见
 * `manager.ts` 的保活规则与 `stopping.ts` 的升级链）。本进程不再「闲半秒自杀」。
 */

/**
 * **接回快照里那份流式正文带多大**（字符）——见 `liveOf` 的注。
 *
 * 十万字符≈五万 token：一条助手消息长到这个量级已经不是常态。留这么大是为了
 * **绝大多数接回都不必截断**——而真截断的时候要**说得出来**（`textTruncated`）。
 */
const SNAPSHOT_TEXT_LIMIT = 100_000

/** 快照里一条在飞工具的输出留多少行——取**末尾**（末尾才是「刚才在说什么」）。 */
const SNAPSHOT_OUTPUT_LINES = 20

/** 攒一条工具输出时留多少字符——**先按字符封顶**（长测试一行能吐几十万字符）。 */
const SNAPSHOT_OUTPUT_CHARS = 4_000

/** 在飞的一条工具调用——输出按末尾一截攒，快照时再切成行。 */
type LiveTool = {
  readonly call: number
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  readonly at: number
  output: string
}

export type ExecutorOptions = {
  /** 未提供时在采集登录环境后于执行者内部创建并在收尾时释放。 */
  readonly network?: WorkEnvironment | undefined
  readonly link: Link<ManagerToExecutor>
  readonly executionId: string
  readonly records: RecordsStore
  readonly ledger: ProcessLedger
  readonly environment: Readonly<Record<string, string>>
  readonly signal: AbortSignal
  /** **显式接续**那条会话（`magic resume` 同义物）；`null` ＝ 还没开张。 */
  readonly session: string | null
  /** **启动目录**——窗口在哪儿起的（配置没写 `workspaceRoots` 时它就是默认根）。 */
  readonly cwd: string
  /** 显式指定的目标工作区路径（`--workspace` / `/target <path>`），优先于 `config.workspaceRoots`。 */
  readonly explicitWorkspace?: string | undefined
  /**
   * **统一基础路径**——配置 / 授权 / 用户技能都从它派生。
   *
   * ⚠️ **由管理者给，不从环境解析**：`MAGIC_HOME` 只说得清「Magic 落在哪」，而
   * `home`（`~/…` 展开到哪）与 `base` 是两件——测试沙地指到临时目录时，执行者若照
   * 环境自己解析一遍，读到的是开发者**真那份**配置（`launch.ts` 头注同此）。
   */
  readonly magic: MagicHome
  /** **开局的换模型请求**（`--model`）——装配之后、开工之前落地。 */
  readonly switch?: ModelSwitchRequest | undefined
  /** 诊断——缺省不打印（这条线上不写业务日志）。 */
  readonly log?: ((line: string) => void) | undefined
  /** 启动期继承挂载的工作树路径（DAG 成员或委派任务从主会话继承）。 */
  readonly activeWorktreeRoot?: string | undefined
  /** 冷会话只读旁路唤醒：禁止恢复落库事件、模型落盘与待办消费。 */
  readonly readonlyWake?: true | undefined
  /** 可选编码域扩展（`@magic/coding` 的 `createCodingExtension()` 或细粒度覆盖）。 */
  readonly coding?: CodingOrInjection | undefined
}

/** 收场——`runExecutor` 的几种结局，交回给入口去定退出码。 */
export type ExecutorOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'failed'; readonly reason: string }

/**
 * 跑一个执行者——**连上管理者、装配、报 ready、架桥，然后一直服务到收摊**。
 *
 * 返回时**保证**收尾两跳已经走过（外部服务器释放 ＋ 关库）：调用方随即可以退进程。
 */
export async function runExecutor(options: ExecutorOptions): Promise<ExecutorOutcome> {
  const lifetime = new AbortController()
  const signal = AbortSignal.any([lifetime.signal, options.signal])
  const link = options.link
  // **用户环境采一次**：GUI 起的执行者只有 launchd 的最小 PATH，用户 `.zshrc` /
  // `.bash_profile` 里的 PATH 与工具链不在其中。采集失败就回落并标源（不抛、不拖住启动）。
  const login = readLoginEnvironment(options.environment)
  const environment = login.env
  const disconnected = new Promise<void>(resolve => link.onClose(() => resolve()))
  const requests = new Map<string, (reply: CollaborationReply) => void>()
  const worktreeRequests = new Map<string, (reply: import('@magic/protocol').WorktreeOperationReply) => void>()
  const scheduleRequests = new Map<string, (reply: ScheduleExecutorReply) => void>()
  const codingInjection = normalizeCodingInjection(options.coding)
  const sudo = createSudoAuth({
    link,
    cwd: options.cwd,
    env: environment,
    ...(codingInjection.sudoValidator === undefined ? {} : { validate: codingInjection.sudoValidator }),
  })
  link.onMessage(message => {
    if (message.t === 'collaboration.reply') {
      const done = requests.get(message.requestId)
      requests.delete(message.requestId)
      done?.(message.reply)
      return
    }
    if (message.t === 'worktree.reply') {
      const done = worktreeRequests.get(message.requestId)
      worktreeRequests.delete(message.requestId)
      done?.(message.reply)
      return
    }
    if (message.t === 'schedule.reply') {
      const done = scheduleRequests.get(message.requestId)
      scheduleRequests.delete(message.requestId)
      done?.(message.reply)
      return
    }
    if (message.t === 'question.answer') sudo.answer(message)
  })
  link.onClose(() => {
    for (const done of requests.values()) done({ ok: false, reason: '与后台服务的连接已断开；请求结果可按原 operationId 查询，不会自动重做' })
    requests.clear()
    for (const done of worktreeRequests.values()) done({ ok: false, reason: '与后台服务的连接已断开；请重试' })
    worktreeRequests.clear()
    for (const done of scheduleRequests.values()) done({ ok: false, reason: '与后台服务的连接已断开；定时任务变更未确认' })
    scheduleRequests.clear()
    sudo.cancelAll()
  })

  let diagnosticLog: DiagnosticLog | undefined
  let ownedNetwork: WorkEnvironment | undefined
  let assembly: Assembly
  try {
    const network = options.network ?? (ownedNetwork = createWorkEnvironment(environment))
    const magic = options.magic
    let config = loadConfig({ magic })
    diagnosticLog = new DiagnosticLog('executor', options.magic.base, diagnosticsOf(config.config).logLevel)
    diagnosticLog.write('info', 'executor.started', options.session === null ? {} : { session: options.session })
    let cwd = options.cwd
    let explicitWorkspace = options.explicitWorkspace
    if (options.session !== null) {
      const records = options.records
      {
        const session = (await records.listSessions()).find((one) => one.id === options.session)
        if (session === undefined) throw new Error('会话已不可达')
        if (records.isSessionArchived(options.session)) throw new Error('会话已归档，请先明确恢复')
        if (session.workspace !== undefined && session.workspace.length > 0) {
          cwd = session.workspace[0]!
          explicitWorkspace = undefined
          config = { ...config, config: { ...config.config, workspaceRoots: session.workspace } }
        }
      }
    }
    assembly = assemble({
      executionId: options.executionId,
      records: options.records, ledger: options.ledger, environment, network: { ...network, env: environment }, signal,
      prompt: { shell: login.shell },
      collaborationChanged: () => { link.send({ t: 'collaboration.changed' }) },
      collaboration: (_session, request) => new Promise(resolve => {
        const requestId = crypto.randomUUID()
        requests.set(requestId, resolve)
        if (!link.send({ t: 'collaboration.request', requestId, request })) {
          requests.delete(requestId)
          resolve({ ok: false, reason: '与后台服务的连接不可用' })
        }
      }),
      cwd,
      ...(explicitWorkspace === undefined ? {} : { explicitWorkspace }),
      config,
      magic,
      // **显式接续**：给了 id 就是那条会话；不给＝一个会话都不开
      ...(options.session === null ? {} : { session: options.session }),
      // sudo 专用认证——密码通道由这一代执行者自己的 UI 连接承载
      sudoAuth: sudo.auth,
      // AI 标题（docs/会话标题方案.md）——写面归装配（它自己的记录库），入口只给门
      aiTitle: true,
      worktreeArbitrator: (_session, request) => new Promise(resolve => {
        const requestId = crypto.randomUUID()
        worktreeRequests.set(requestId, resolve)
        if (!link.send({ t: 'worktree.request', requestId, request })) {
          worktreeRequests.delete(requestId)
          resolve({ ok: false, reason: '与后台服务的连接不可用' })
        }
      }),
      scheduleMutate: (request) => new Promise(resolve => {
        const requestId = crypto.randomUUID()
        scheduleRequests.set(requestId, resolve)
        if (!link.send({ t: 'schedule.request', requestId, request })) {
          scheduleRequests.delete(requestId)
          resolve({ ok: false, reason: '与后台服务的连接不可用' })
        }
      }),
      ...(options.activeWorktreeRoot === undefined ? {} : { activeWorktreeRoot: options.activeWorktreeRoot }),
      ...(options.readonlyWake === true ? { readonlyWake: true as const } : {}),
      ...(options.coding === undefined ? {} : { coding: options.coding }),
      onHookDiagnostic: (diagnostic) => {
        diagnosticLog?.write(diagnostic.level, diagnostic.code, {
          ...(options.session === null ? {} : { session: options.session }),
          kind: `${diagnostic.point}:${diagnostic.hookId}`.replace(/[^a-zA-Z0-9:._-]/g, '_').slice(0, 64),
          reason: `${diagnostic.tier} · ${diagnostic.reason.replace(/[\u0000-\u001f\u007f]/g, ' ')}`.slice(0, 120),
        })
      },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    // 失败也先用启动令牌登记，管理者才能把具体原因回传给所属终端。
    link.send({ t: 'assembled',
      session: options.session, workspace: [] })
    link.send({ t: 'done', why: `装配没成：${reason}` })
    link.close()
    diagnosticLog?.write('error', 'executor.failed')
    await ownedNetwork?.close().catch(() => undefined)
    await diagnosticLog?.close()
    return { kind: 'failed', reason }
  }

  /**
   * **开局的换模型请求**——落地在**登记之前、收命令之前**（「开局选中在放开输入之前
   * 落地：开局那几轮就该走它，而不是第一轮走缺省、第二轮才换」——`cli.ts` 那条先例）。
   *
   * 它落在**这一代自己的**注册表上（注册表是执行者件的、进程级的），故不去动别的
   * 执行者的选中——「模型选择按 Agent 独立装配，不共享可变选择」。
   */
  if (options.switch !== undefined) {
    const result = assembly.switchModel(options.switch)
    if (!result.ok) {
      link.send({ t: 'assembled', session: options.session, workspace: [] })
      link.send({ t: 'done', why: result.reason })
      await assembly.shutdown()
      assembly.close()
      await ownedNetwork?.close().catch(() => undefined)
      diagnosticLog?.write('error', 'executor.failed')
      await diagnosticLog?.close().catch(() => undefined)
      link.close()
      return { kind: 'failed', reason: result.reason }
    }
    options.log?.(`开局选中 → ${result.selection.choice}`)
  }

  // **登记**（`hello`）在装配之后发：工作区整组根是装配才算得出来的
  // （配置里的 `workspaceRoots` 或启动目录，判断归执行域）——登记里要它。
  const currentModel = assembly.models?.current()
  link.send({
    t: 'assembled',
    session: options.session,
    workspace: assembly.workspaceRoots,
    ...(currentModel === undefined ? {} : { model: currentModel }),
  })

  /**
   * **此刻这一轮长什么样**——**接回快照**的取材（设计 · 状态可信度、独占与重新连接 ③）。
   *
   * 为什么得由执行者攒：流式增量（`model.delta` / `tool.output.delta`）**不落库**
   * （记录域那条「不逐条落库」的规矩），故**记录里根本没有它们**——一个刚接回来的窗口
   * 若只读记录，看到的是一段**没有开头**（或者更坏：把上一轮半段当完整结果）的回复。
   * 那份「此刻」只有一直看着事件流的这一头有。
   *
   * 攒的规矩**与外壳那一侧同一套**（`view.ts` 的归约）——两处各写一套「哪条增量算哪一段」
   * 必然分叉，而分叉的症状是「接回来之后那一段与别人屏幕上不一样」。
   */
  const live = {
    /** 水位——这一头见过的**最后一条事件的 id**（快照就停在这儿）。 */
    lastId: 0,
    /** 持久事件计数——**非瞬时类**事件数（与记录域 `appendEvent` 同源同串：装配的 sink
     * 对同一串事件先落库再转发，本头照 `TRANSIENT_EVENT_KINDS` 数出的就是落库那一份）。 */
    settled: 0,
    /** 这一轮开着吗（`turn.start` 之后、`turn.end` 之前）。 */
    turnOpen: false,
    /** 在飞的助手正文 / 思考（按通道攒）。 */
    text: '',
    thinking: '',
    /** 攒到头了没有——攒到头就**只留末尾**，并如实标出来（不冒充完整）。 */
    textTrimmed: false,
    thinkingTrimmed: false,
    /** 在飞的工具调用（有 `tool.call`、还没有 `tool.result`）——输出按**末尾一截**攒。 */
    tools: new Map<number, LiveTool>(),
    /** 最近一次可确认进展与最近一次输出（与管理者那一侧同一份口径）。 */
    progress: undefined as { readonly at: number; readonly what: string } | undefined,
    output: undefined as { readonly at: number; readonly sample: string } | undefined,
    /** 在跑的模型与它的窗（`model.call.start` 自带）——状态行那两格。 */
    model: undefined as string | undefined,
    window: undefined as number | undefined,
  }

  /** 攒一段流式正文——**有界**：超了就只留末尾，并记下「截过」。 */
  function gather(which: 'text' | 'thinking', chunk: string): void {
    const merged = `${live[which]}${chunk}`
    if (merged.length <= SNAPSHOT_TEXT_LIMIT) {
      live[which] = merged
      return
    }
    live[which] = merged.slice(-SNAPSHOT_TEXT_LIMIT)
    if (which === 'text') live.textTrimmed = true
    else live.thinkingTrimmed = true
  }

  /** 一次新回复开始时把在飞那一段清空（`turn.start` / `model.call.start` / 助手落账三处）。 */
  function resetStream(): void {
    live.text = ''
    live.thinking = ''
    live.textTrimmed = false
    live.thinkingTrimmed = false
  }

  /** 这一轮的「此刻」——一份**现算**的快照（收到请求当场答，中间不 await，见 `wire.ts`）。 */
  function snapshotNow(): RunSnapshot {
    return {
      watermark: live.lastId,
      turnOpen: live.turnOpen,
      ...(live.text === '' ? {} : { text: live.text }),
      ...(live.thinking === '' ? {} : { thinking: live.thinking }),
      ...(live.textTrimmed ? { textTruncated: true } : {}),
      ...(live.thinkingTrimmed ? { thinkingTruncated: true } : {}),
      tools: [...live.tools.values()].map((tool) => ({
        call: tool.call,
        name: tool.name,
        args: tool.args,
        at: tool.at,
        output: tool.output.split('\n').slice(-SNAPSHOT_OUTPUT_LINES),
      })),
      ...(live.progress === undefined ? {} : { progress: live.progress }),
      ...(live.output === undefined ? {} : { output: live.output }),
      ...(live.model === undefined ? {} : { model: live.model }),
      ...(live.window === undefined ? {} : { window: live.window }),
    }
  }

  /**
   * 一条事件进来了——**两件事同一次过一遍**：① 收缩的判据（`busy` / 待答项）；
   * ② 快照的取材（`live`）。分两个 switch 写同一件事，迟早有一处只更新了一半。
   */
  function track(event: KernelEvent): void {
    diagnosticLog?.write(event.kind === 'error' ? 'error' : event.kind === 'turn.start' || event.kind === 'turn.end' ? 'info' : 'trace', `kernel.${event.kind}`, { ...(event.session ? { session: event.session } : {}) })
    // 水位跟着事件走——快照停在「这一条上」，水位之后的都还没发生
    live.lastId = event.id
    // 持久事件计数随走随加——与装配 sink 的落库同一串（见 `live.settled` 注）
    if (!TRANSIENT.has(event.kind)) live.settled += 1

    if (isProgress(event)) {
      const what = progressOf(event)
      if (what !== undefined) live.progress = { at: event.at, what }
    }

    switch (event.kind) {
      case 'agent.state':
        return

      // —— 这一轮那几件（快照的取材）——

      case 'turn.start':
        live.turnOpen = true
        resetStream()
        live.tools.clear()
        return

      case 'turn.end': {
        live.turnOpen = false
        resetStream()
        live.tools.clear()
        // 轮收束 ⇒ 还没答的 sudo 认证作废（命令不再启动）
        sudo.cancelAll()
        return
      }

      // 一次模型调用＝一段回复：新的一段从空开始（视图那一边的「同通道增量并进上一行」
      // 也是这么分的——两段之间隔着工具行）
      case 'model.call.start':
        resetStream()
        live.model = event.data.model
        live.window = event.data.inputBudget
        return

      case 'model.delta':
        if (event.data.channel === 'text') gather('text', event.data.text)
        if (event.data.channel === 'thinking') gather('thinking', event.data.text)
        return

      // 助手那条**已落账**（内容进了条目）⇒ 在飞的那一段到此为止
      case 'message.assistant':
        resetStream()
        return

      case 'tool.call':
        live.tools.set(event.id, {
          call: event.id,
          name: event.data.name,
          args: event.data.args,
          at: event.at,
          output: '',
        })
        return

      case 'tool.output.delta': {
        live.output = { at: event.at, sample: tailOf(live.output?.sample, event.data.text) }
        const tool = live.tools.get(event.data.call)
        // 末尾一截就够（快照里那几行说的是「刚才在说什么」）
        if (tool !== undefined) {
          tool.output = tailOf(tool.output, event.data.text, SNAPSHOT_OUTPUT_CHARS)
        }
        return
      }

      case 'tool.result':
        live.tools.delete(event.data.call)
        return

      default:
        return
    }
  }

  /** 收摊只走一遍——断开来一次、`bye` 来一次，两条路汇到这儿。 */
  const inFlight = new Set<Promise<void>>()
  /** 旁路快问在途集合：单次旁路异常绝不触发执行者整机退出，收尾时经 assembly.shutdown() 统一中止并等待落定。 */
  const btwInFlight = new Set<Promise<void>>()
  function trackOperation(operation: Promise<unknown>): void {
    const pending = operation.then(() => {}, error => {
      link.send({ t: 'done', why: `操作失败：${error instanceof Error ? error.message : String(error)}` })
      queueMicrotask(() => { void closeOut('本项操作失败') })
    }).finally(() => inFlight.delete(pending))
    inFlight.add(pending)
  }
  let closing = false
  let closingTask: Promise<void> | undefined
  let initialization = Promise.resolve()
  let off = () => {}
  const closeOut = (why: string): Promise<void> => closingTask ??= closeOnce(why)
  const closeOnce = async (why: string): Promise<void> => {
    closing = true
    lifetime.abort()
    options.log?.(`执行进程已退出（${why}）`)

    /**
     * **先说一声「我受理了、正在退资源」**——那一格就是**停止中**。
     *
     * 它必须**排在收尾两跳之前**：那两跳（等外部服务器释放、再关库）可能要几秒，而
     * 那几秒里这一代既不是「在跑」也不是「已经没了」——正是设计说的「**已受理停止，
     * 资源尚未全部退出**」。晚一步说（等收完了再说）就成了「先显示已停止」，而那一条
     * 判据明写着不许（「停止中不能提前显示已停止」）。
     */
    link.send({ t: 'stopping', why })

    try {
      const ledgerClosed = options.ledger.close?.()
      await Promise.all([assembly.shutdown(), ledgerClosed, initialization.catch(() => undefined), ...inFlight, ...btwInFlight])
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      diagnosticLog?.write('warn', 'executor.shutdown.error', { reason: reason.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120) })
      link.send({ t: 'stopping', why: `未完成收尾：${reason}` })
    } finally {
      off()
      try { assembly.close() } catch { /* 仍须继续释放诊断日志与控制连接 */ }
      await ownedNetwork?.close().catch(() => undefined)
      diagnosticLog?.write('info', 'executor.stopped')
      await diagnosticLog?.close().catch(() => undefined)
      link.close()
    }
  }

  const compactControllers = new Map<string, AbortController>()
  const tidyControllers = new Map<string, AbortController>()

  /**
   * **消费信号的串行链**——`consumeLedgerInputs` 是异步多步（准入 → 出队 →
   * 入队消费，一条可跨越整轮），并发跑两个会双读账本、重复出队。wake/input 帧接在同一条
   * 链上逐个跑，并经 `trackOperation` 记入在途责任（收尾会等它，失败有诊断可查）。
   */
  let consumption: Promise<void> = Promise.resolve()

  /**
   * **closing/archived 的拒收回执**——账本里还没消费的 pending 行逐条
   * 发 `input.rejected`：engine 据它 `rejectPending`（只认执行者自己会话），原稿留在账上
   * （rejected 行可 retry——用户恢复会话后重新提交即继续）。普通输入与协作补充的待办
   * 都在账本上，一并收尾——它们等不到这一代消费了。
   */
  function rejectPendingInputs(kind: 'closing' | 'archived'): void {
    const session = options.session
    if (session === null) return
    const inputs = options.records.serviceFor(session).inputs
    for (const row of inputs.list()) {
      if (row.state !== 'pending' || row.entry !== undefined) continue
      link.send({
        t: 'input.rejected', session, ref: row.ref, kind,
        reason: kind === 'archived' ? '会话已归档，请先明确恢复' : '会话正在停止',
      })
    }
  }

  link.onMessage((message: ManagerToExecutor) => {
    diagnosticLog?.write('trace', `control.${message.t}`)
    // **有动静就不收缩**：管理者的消息（哪怕只是送达一条输入）先重置收缩计时——
    // 否则恢复后的空闲收缩会与送达赛跑，输入落进收尾的 hold 里变成幽灵（真帧量到过）。
    try { switch (message.t) {
      case 'compact': {
        if (compactControllers.has(message.request.requestId)) return
        const session = assembly.session
        if (closing || session === undefined) { link.send({ t: 'compact.result', requestId: message.request.requestId, state: { requestId: message.request.requestId, state: 'failed', reason: '执行实例已关闭或没有会话' } }); return }
        const controller = new AbortController()
        compactControllers.set(message.request.requestId, controller)
        trackOperation(assembly.compact(session, message.request, controller.signal, () => link.send({ t: 'compact.started', requestId: message.request.requestId })).then(
          state => link.send({ t: 'compact.result', requestId: message.request.requestId, state }),
          error => link.send({ t: 'compact.result', requestId: message.request.requestId, state: { requestId: message.request.requestId, state: 'failed', reason: String(error) } }),
        ).finally(() => { compactControllers.delete(message.request.requestId) }))
        return
      }
      case 'compact.cancel': compactControllers.get(message.requestId)?.abort(); return
      case 'btw.ask': {
        const targetSession = message.session ?? assembly.session
        if (closing || targetSession === undefined) {
          link.send({
            t: 'btw.state',
            payload: {
              forkId: message.forkId,
              requestId: message.requestId,
              state: 'failed',
              beforeFirstToken: true,
              reason: '会话执行实例已关闭或尚未绑定会话',
            },
          })
          return
        }
        const snap = snapshotNow()
        const safeStreamTail = (() => {
          if (snap.text === undefined || snap.text === '') return undefined
          let start = Math.max(0, snap.text.length - 1_504)
          if (start > 0) {
            const first = snap.text.charCodeAt(start)
            if (first >= 0xdc00 && first <= 0xdfff) start += 1
          }
          return snap.text.slice(start)
        })()
        const sender = createBtwStreamSender({
          forkId: message.forkId,
          requestId: message.requestId,
          emit: (payload) => {
            link.send({ t: 'btw.state', payload })
          },
        })
        const flight = assembly
          .askBtw(targetSession, {
            forkId: message.forkId,
            requestId: message.requestId,
            text: message.text,
            ...(message.refs === undefined ? {} : { refs: message.refs }),
            liveSnapshot: {
              turnOpen: snap.turnOpen,
              ...(safeStreamTail === undefined ? {} : { streamingTextTail: safeStreamTail }),
              ...(snap.tools.length === 0
                ? {}
                : {
                    runningTools: snap.tools.map((tool) => ({
                      name: tool.name,
                      ...(tool.output.length === 0 ? {} : { tail: tool.output.slice(-3).join('\n') }),
                    })),
                  }),
            },
            onState: sender.onState,
          })
          .catch((error: unknown) => {
            sender.onState({
              forkId: message.forkId,
              requestId: message.requestId,
              state: 'failed',
              beforeFirstToken: true,
              reason: error instanceof Error ? error.message : String(error),
            })
          })
          .finally(() => {
            sender.flush()
            btwInFlight.delete(flight)
          })
        btwInFlight.add(flight)
        return
      }
      case 'btw.cancel': {
        const targetSession = message.session ?? assembly.session
        if (targetSession !== undefined) {
          assembly.cancelBtw(targetSession, message.forkId, message.requestId)
        }
        return
      }
      case 'btw.close': {
        const targetSession = message.session ?? assembly.session
        if (targetSession !== undefined) {
          assembly.closeBtw(targetSession, message.forkId)
        }
        return
      }
      case 'memory.tidy': {
        if (tidyControllers.has(message.request.requestId)) return
        const session = assembly.session
        if (closing || session === undefined) {
          link.send({ t: 'memory.tidy.result', requestId: message.request.requestId, state: { requestId: message.request.requestId, ...(message.request.focus === undefined ? {} : { focus: message.request.focus }), state: 'failed', reason: '执行实例已关闭或没有会话' } })
          return
        }
        const controller = new AbortController()
        tidyControllers.set(message.request.requestId, controller)
        trackOperation(assembly.tidyMemory(session, message.request, controller.signal).then(
          state => link.send({ t: 'memory.tidy.result', requestId: message.request.requestId, state }),
          error => link.send({ t: 'memory.tidy.result', requestId: message.request.requestId, state: { requestId: message.request.requestId, ...(message.request.focus === undefined ? {} : { focus: message.request.focus }), state: 'failed', reason: String(error) } }),
        ).finally(() => { tidyControllers.delete(message.request.requestId) }))
        return
      }

      case 'settings.inspect':
        link.send({ t: 'settings.synced', request: message.request, mcp: assembly.mcpServers() }); return
      case 'diagnostics.sync':
        if (!validDiagnosticsChange(message.value)) { link.send({ t: 'settings.synced', request: message.request, error: '诊断设置无效', mcp: assembly.mcpServers() }); return }
        diagnosticLog?.setLevel(message.value.logLevel)
        diagnosticLog?.write('info', 'diagnostics.applied', { request: message.request })
        if (diagnosticLog) trackOperation(diagnosticLog.flush().then(() => link.send({ t: 'settings.synced', request: message.request, ...(diagnosticLog?.problem ? { error: diagnosticLog.problem } : {}), mcp: assembly.mcpServers() })))
        return
      case 'settings.sync':
        if (closing) return
        trackOperation(
          assembly.refreshSettings()
            .then(() => {
              if (!closing) link.send({ t: 'settings.synced', request: message.request, mcp: assembly.mcpServers() })
            })
            .catch(() => {
              if (!closing) link.send({ t: 'settings.synced', request: message.request, error: '无法受理当前设置，请重新读取', mcp: assembly.mcpServers() })
            }),
        )
        return
      case 'settings.reconnect':
        if (closing) return
        trackOperation(assembly.reconnectMcp(message.server).then(note => link.send({ t: 'settings.synced', request: message.request, note, mcp: assembly.mcpServers() }))
          .catch(() => link.send({ t: 'settings.synced', request: message.request, error: '重连失败', mcp: assembly.mcpServers() })))
        return
      case 'collaboration.configure':
        if (closing) return
        link.send({ t: 'collaboration.configured', requestId: message.requestId, result: assembly.applyModel(message.model) })
        return
      /**
       * **消费信号**——engine 受理即落账（`inputs.accept`），帧退化为信号
       * （不再携带正文；`collaboration.wake` 与 `collaboration.input` 语义合并）。
       * 响应＝把账本里 pending 的输入捞出来消费（正文从账本读，`consumeLedgerInputs`），
       * 并唤起协作收件箱。
       *
       * **closing/archived 显式回执**——受理之后才发生的状态变化由这条兜住：
       * 账本里 pending 的输入逐条回执（engine `rejectPending` 转 rejected，原稿留账可 retry）。
       * 受理时就已可见的拒收不经这里（engine 受理时直接落 rejected）。
       */
      case 'collaboration.input':
      case 'collaboration.wake': {
        const archived = options.session !== null && options.records.isSessionArchived(options.session)
        if (closing || archived) {
          rejectPendingInputs(archived ? 'archived' : 'closing')
          return
        }
        // **不 void 掉**：串行排队 ＋ 生命周期跟踪——失败落诊断（看板消费由
        // 边界原子完成），收尾路径等它落定，不再留下没人认领的在途消费。
        consumption = consumption
          .then(() => assembly.consumeLedgerInputs())
          .catch(error => { diagnosticLog?.write('warn', 'consume.ledger-inputs.failed', { reason: String(error) }) })
        trackOperation(consumption)
        return
      }
      case 'cmd':
        if (closing) return
        assembly.shell.send(message.cmd)
        return
      /**
       * **接回快照**——**当场答，中间一步都不 await**。
       *
       * 那条纪律是这一整条链成立的前提：水位（`live.lastId`）与快照里的内容必须是
       * **同一刻**的。中间只要让出一次事件循环，就可能有一条事件既进了水位、又没进快照
       * （或者反过来）——而另一头正是按「水位之后的都还没发生」来放行的。
       */
      case 'snapshot':
        link.send({ t: 'snapshot', seq: message.seq, snapshot: snapshotNow() })
        return
      case 'bye':
        void closeOut(message.why)
        return
      default:
        return
    } } catch (error) { trackOperation(Promise.reject(error)) }
  })

  link.onClose(() => {
    // **管理者那一头断了**——专用生命连接那一条（见文件头注）。
    // 注意这里是**同步**回调：收尾是异步的，故起一条 promise 走，不阻塞断开这一跳。
    void closeOut('管理者不在了')
  })

  const cancel = () => { void closeOut('停止当前工作') }
  options.signal.addEventListener('abort', cancel, { once: true })
  if (options.signal.aborted) cancel()

  if (!closing) {
    initialization = (async () => {
      await assembly.ready()
      if (closing) return
      off = assembly.shell.subscribe((event: KernelEvent) => {
        track(event)
        link.send({ t: 'ev', event })
      })
      await assembly.boot()
      if (closing) return
      if (options.readonlyWake !== true) {
        assembly.shell.send({ type: 'background.list' })
        if (options.session !== null) assembly.shell.send({ type: 'git.refresh' })
      }
      const initialMcp = assembly.mcpServers()
      if (initialMcp.length > 0) {
        link.send({
          t: 'ev',
          event: {
            id: 0,
            session: options.session ?? '',
            turn: null,
            at: Date.now(),
            kind: 'mcp.catalog',
            data: { servers: initialMcp },
          },
        })
      }
      link.send({ t: 'ready' } satisfies ExecutorToManager)
    })()
    try { await initialization }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      diagnosticLog?.write('error', 'executor.initialization.failed')
      link.send({ t: 'done', why: reason })
      await closeOut(reason)
    }
  }
  await disconnected
  options.signal.removeEventListener('abort', cancel)
  await closingTask
  return { kind: 'ok' }
}
