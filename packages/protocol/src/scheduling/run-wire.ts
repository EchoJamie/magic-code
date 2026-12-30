import type { ClusterAction, ClusterNodeId, ClusterProjection, WorkOrigin, WorkspaceCandidate } from '../shared/cluster.ts'
import type { ModelChoice } from '../shared/model.ts'
import type { Diagnostics, DiagnosticsChange } from '../shared/diagnostics.ts'
import type { AgentModelConfig } from '../conversation/work-coordination.ts'
import type { CollaborationReply, CollaborationRequest } from '../conversation/work-coordination-control.ts'
import type { NativeRequest, NativeResponse, ServiceIdentity } from '../conversation/native.ts'
import type { QuestionAnswer, QuestionRequest, SecretAuthAnswer, SecretAuthQuestion } from '../conversation/question.ts'
import type { ScheduleExecutorReply, ScheduleExecutorRequest } from '../conversation/schedule.ts'
import type { RecordId, SessionId } from '../shared/ids.ts'
import type {
  Command,
  KernelEvent,
  McpConnectionState,
  ModelSwitchRequest,
  RunNotice,
  RunRow,
  RunSnapshot,
  StopPhase,
  StopScope,
} from '../index.ts'

/**
 * 一台外部服务器的只读状态摘要。
 *
 * Engine 主进程统一托管全部已配置连接并维护当下状态，此摘要仅携带展示与排障所需字段，
 * 不包含工具参数模式、凭据或传输实例。
 */
export type McpProbeRow = {
  readonly server: string
  readonly state: McpConnectionState
  /** 发现时拒收的件数（服务器自报的名字不合规 / 与同台重名）。 */
  readonly rejected: number
}

/** 客户端当前锁定目标机器的只读工作上下文快照。 */
export type WorkContextSnapshot = {
  readonly origin: WorkOrigin
  readonly workspace: readonly string[]
  readonly projectRules: readonly { readonly path: string; readonly label: string }[]
  readonly brokenProjectRules?: number
  readonly noModelAdvice?: string
  readonly model?: {
    readonly choice: ModelChoice
    readonly provider?: string
    readonly model?: string
    readonly contextWindow?: number | null
  }
}

/** 客户端 → 管理者。 */
export type ClientToManager =
  | {
      readonly t: 'hello'
      readonly role: 'client'
      readonly protocol: number
      readonly version: string
      readonly source: string
      readonly diagnostics?: DiagnosticsChange
      readonly label?: string
      /**
       * **显式接续**那条会话（`magic resume <id>` 的恢复入口）。
       *
       * 由窗口在这一跳说，而不是等它后来发 `session.open`：接续是**开局就定下**的目标
       * ——界面一起来就该落在那条会话上（开屏、读历史、恢复都在它上面）。晚一步说，
       * 那几件都得先问一句「我到哪条会话上」，多一次往返还多一个中间态。
       */
      readonly reattach?: boolean
      readonly session?: string
      /** 连接环境：执行者预热件在 hello 那一刻就发车，环境必须此时就位。 */
      readonly environment?: Readonly<Record<string, string>>
      /**
       * **开局的换模型请求**（`--model`）。
       *
       * 为什么由窗口在这一跳说、而不是随后发一条 `model.switch`：选中要**落在第一轮之前**
       * ——「开局就落地」那条（`cli.ts` 的注）说的正是这件事。晚一步发，第一轮已经带着
       * 缺省模型跑出去了。它随窗口走到**管理者发车那一刻**，由执行者在装配之后、
       * 收第一条命令之前落地（见 `executor.ts`）。
       */
      readonly switch?: ModelSwitchRequest
      /** 显式指定目标节点（`--node`，缺省为本机）。 */
      readonly nodeId?: ClusterNodeId
      /** 显式指定目标节点上的工作区路径（`--workspace`）。 */
      readonly workspace?: string
      /**
       * **启动目录**——窗口在哪儿起的。执行者按它算工作区默认根
       * （配置没写 `workspaceRoots` 时「启动目录＝默认根」，`??`）。
       * 它是**窗口的属性**，而窗口是客户端：不给的话执行者只能拿管理者自己那一份，
       * 于是「在 A 目录敲 magic」会落到管理者当初被唤起时的目录上。
       */
      readonly cwd: string
    }
  /** `gen` ＝ 这个窗口认的执行者代次（`null` ＝ 还没认过任何一代）。 */
  | { readonly t: 'cmd'; readonly gen: number | null; readonly cmd: Command; readonly environment?: Readonly<Record<string, string>> }
  /**
   * **停止某一条运行**——**止于管理者**，不转给执行者（它不是内核命令）。
   *
   * 为什么走这一条而不是 `cmd`：停止是**运行管理**的事——「按明确选择的整体或局部范围
   * 编排」要的正是应用层那一眼（谁在跑、哪一代、手上握着哪几组进程）。内核一个字的运行
   * 管理都不背（设计明文），`Command` 是内核与外壳之间的语言，故不往它里面塞。
   *
   * ⚠️ **不带代次**：窗口认的代次是「我在看哪一代」，而停止说的是「**这一条**别跑了」
   * ——用户按会话/工作操作（设计：「PID 和创建时间仅作诊断」），故按会话点名。
   */
  | { readonly t: 'stop'; readonly session: SessionId; readonly scope: StopScope }
  /**
   * **强制确认已停**：停止走到 `unconfirmed`（执行器是否真停**未证实**）
   * 之后的退出命令。语义＝**停止追踪**：engine 把这条运行核销为已停、不再重试回收；
   * ⚠️ **不保证执行器已停**——它原命令的副作用可能仍在发生。确认框必须把这句
   * 风险说给用户，engine 据确认落账与诊断，不再另问。
   */
  | { readonly t: 'stop.confirm'; readonly session: SessionId }
  | { readonly t: 'bye'; readonly why: string }
  | { readonly t: 'read'; readonly ids: readonly string[] }
  /**
   * **统一 question 交互答复**（并入原 sudo 瞬时通道）。
   *
   * ⚠️ `secret-auth` 的 `secret` **不进入会话、事件流、日志或模型上下文**。
   */
  | { readonly t: 'question.answer'; readonly answer: QuestionAnswer }
  | { readonly t: 'cluster.read' }
  | { readonly t: 'cluster.action'; readonly requestId: string; readonly action: ClusterAction }
  | {
      readonly t: 'target.switch'
      readonly requestId: string
      readonly nodeId?: ClusterNodeId
      readonly workspace?: string
      readonly session?: SessionId
      readonly mode?: 'new' | 'resume'
      /** 仅在切回本机节点（`nodeId === undefined`）时附带调用方本机环境，绝不转发到远端节点。 */
      readonly environment?: Readonly<Record<string, string>>
    }
  | { readonly t: 'workspace.list'; readonly requestId: string; readonly nodeId?: ClusterNodeId }
  | { readonly t: 'workspace.validate'; readonly requestId: string; readonly nodeId?: ClusterNodeId; readonly path: string }

export type ResumeCandidate = {
  readonly id: SessionId
  readonly at: number
  readonly archived: boolean
  readonly title?: string
  readonly origin?: WorkOrigin
}

export type ResumeResolution =
  | { readonly status: 'matched'; readonly query: string; readonly session: SessionId; readonly title?: string; readonly archived: boolean; readonly origin?: WorkOrigin }
  | { readonly status: 'ambiguous'; readonly query: string; readonly candidates: readonly ResumeCandidate[] }
  | { readonly status: 'missing'; readonly query: string }
  | { readonly status: 'archived'; readonly query: string; readonly session: SessionId; readonly title?: string; readonly origin?: WorkOrigin }

/** 管理者 → 客户端。 */
export type ManagerToClient =
  | {
      readonly t: 'welcome'
      readonly identity: ServiceIdentity
      /** 这条连接的编号（诊断用——线上不长住任何用户可见的东西）。 */
      readonly conn: number
      /** 数据目录的规范形（管理者就是按它认的自己这一摊）。 */
      readonly base: string
      /** Engine 托管的外部工具只读状态摘要（与是否有活跃会话或执行者无关）。 */
      readonly mcp: readonly McpProbeRow[]
      /** **这一摊的投影修订**（单调递增可跳号）——runs 推送与之同源，TUI 按它判新旧。 */
      readonly revision: number
      /** 证据目录路径列表（仅路径不含正文）——设置页/取证直接读。 */
      readonly evidencePaths?: readonly string[]
      /** `hello.session` 的权威解析结果（精确匹配 / 前缀唯一命中 / 歧义 / 不存在 / 已归档）。 */
      readonly resume?: ResumeResolution
      /**
       * **这条窗口服务不了**（`magic resume` 打错一个字母是唯一一条）。
       *
       * 为什么由管理者在这一跳回绝：它手上才有库（那条会话在不在**只有库说了算**），
       * 而窗口那一侧按设计**不开库**。回绝之后连接当场关——窗口拿不到一个可用的
       * 连接，就只能如实报错退场，而这正是「打错一个字母报错退场，不静默开一条空的」
       * 那条要的形态。
       */
      readonly refuse?: string
      /**
       * **这一摊的运行事实**——此刻有哪几条会话在跑、各自什么状态。
       *
       * 为什么随 `welcome` 一起下来：它是**服务状态**的一部分（同 `mcp` 那一格），
       * 与「这个窗口眼下在看哪条会话」无关——开屏那张摘要说的是**这一摊**有几项在跑。
       */
      readonly runs: readonly RunRow[]
      /** 持久未读事项的只读汇总；握手和订阅均不确认已读。 */
      readonly notices: readonly RunNotice[]
      /** 当前窗口锁定目标的上下文快照（工作区、规则、模型摘要）。 */
      readonly workContext?: WorkContextSnapshot
    }
  /** 当前工作事项的来源与内容；终端关联实际呈现后确认已读，不追加同义回执。 */
  | { readonly t: 'notice'; readonly notice: RunNotice }
  /**
   * **运行事实变了**——管理者按需推（有了就推，不带请求）。
   *
   * 为什么是**推**而不是等窗口问：那张表的用处一半在「我不用问就知道它在等我」。
   * 让窗口轮询等于把「多久问一次」变成用户等待的下界；而事实是管理者手上现成的。
   * 合并推送（见 `manager.ts` 的 `pushRuns`）：状态变即刻推，输出那类变化按小窗合并。
   */
  | { readonly t: 'runs'; readonly revision: number; readonly rows: readonly RunRow[] }
  /**
   * **接回的那一份快照**——同一代次的「此刻」＋ 事件水位。
   *
   * ⚠️ **它必须先于水位之后的事件到达**：管理者是先订阅并缓冲、拿到快照才放行的
   * （见 `manager.ts` 的 `bind`）。窗口收到它就照它把在飞的那几件画回去。
   */
  | { readonly t: 'resumed'; readonly gen: number; readonly snapshot: RunSnapshot }
  /**
   * **客户端换到了另一个执行者**——`gen` 是**当下**那一代的号，`session` 是它认的会话
   * （`null` ＝ 那条执行者还没开张）。
   *
   * 为什么要有这一条：代次是**窗口认的**（它发命令时得带上），而换目标是管理者做的
   * ——不告诉它换成了哪一代，它下一步发的命令就会被当成过期的那一代。
   * 它也是外壳「我现在在看哪条会话」那条读数的**权威来处**。
   */
  | { readonly t: 'target'; readonly gen: number | null; readonly session: string | null }
  /**
   * **窗口与它那一代脱开了**——那一代收了（自退 / 被杀 / 管理者收摊），而这个窗口还在。
   *
   * ⚠️ **窗口不是跟着死**：它下一次发命令时管理者会按需要起新的一代（见 `onCommand`）。
   * 但**它手上那个代次必须先作废**——不作废的话，它带着旧号发的下一条命令会被当成
   * 「过期连接误操作」挡下来（判据），而它其实只是想接着干。
   * 「什么时候该忘掉旧号」这件事只有管理者说了算，故由这一条说。
   */
  | { readonly t: 'detached'; readonly why: string }
  /**
   * **停止走到了哪一拍**——回执**回给发起的那个窗口**（其余窗口看运行事实）。
   *
   * 为什么按会话 ＋ 范围报、不报一句现成的话：**说给用户的那句话要带上那条会话的标题**，
   * 而标题只有窗口手上有（目录在它那儿，管理者只读得到「这条会话在不在」）。故管理者报
   * 「哪一条、哪一档、到了哪一拍」，话由外壳按它自己的目录拼（`shell.ts` 的收据那一跳）。
   */
  | {
      readonly t: 'stopped'
      readonly session: SessionId
      readonly scope: StopScope
      readonly phase: StopPhase
      /** 为什么没停成（`unconfirmed` 时给）——说人话，外壳接在回执后面。 */
      readonly note?: string
    }
  /** `gen` ＝ 这条事件出自哪一代执行者（没有代次可言时给 `null`）。 */
  | { readonly t: 'ev'; readonly gen: number | null; readonly event: KernelEvent }
  /** 一句**给人看**的话（代次过期、管理者要退了……）——客户端把它落成一行回执。 */
  | { readonly t: 'line'; readonly text: string }
  /** 统一 question 交互请求（`secret-auth` 机制转移型 / `choice-input` 选项卡+自由输入型）。 */
  | { readonly t: 'question.request'; readonly question: QuestionRequest }
  /** 这一件 question 已落定（已答复 / 已取消 / 轮转撤回）——其余窗口撤掉组件。 */
  | { readonly t: 'question.settled'; readonly requestId: string }
  | { readonly t: 'cluster.state'; readonly cluster: ClusterProjection }
  | { readonly t: 'cluster.result'; readonly requestId: string; readonly ok: boolean; readonly projection: ClusterProjection; readonly encodedInvite?: string; readonly nodeId?: string; readonly error?: string }
  | { readonly t: 'target.context'; readonly context: WorkContextSnapshot }
  | { readonly t: 'target.status'; readonly nodeId: ClusterNodeId; readonly nodeName: string; readonly state: 'online' | 'reconnecting' | 'offline'; readonly message?: string }
  | {
      readonly t: 'target.switched'
      readonly requestId: string
      readonly ok: boolean
      readonly context?: WorkContextSnapshot
      /** 切换落定那一拍同步绑定的执行代次与会话（避免跨进程 UDS 读包拆分导致 `switchTarget()` 在尾随 `target` 帧到达前以 `gen=null` 解析）。 */
      readonly target?: { readonly gen: number | null; readonly session: string | null }
      readonly error?: string
    }
  | { readonly t: 'workspace.list.result'; readonly requestId: string; readonly nodeId?: ClusterNodeId; readonly ok: boolean; readonly workspaces?: readonly WorkspaceCandidate[]; readonly error?: string }
  | { readonly t: 'workspace.validate.result'; readonly requestId: string; readonly nodeId?: ClusterNodeId; readonly ok: boolean; readonly resolvedPath?: string; readonly gitRepo?: string; readonly error?: string }

/** 执行者 → 管理者。 */
export type ExecutorToManager =
  | { readonly t: 'compact.started'; readonly requestId: string }
  | { readonly t: 'compact.result'; readonly requestId: string; readonly state: import('../conversation/control.ts').CompactState }
  | { readonly t: 'memory.tidy.result'; readonly requestId: string; readonly state: import('../conversation/events.ts').EventDataOf['memory.tidy.state'] }
  | { readonly t: 'settings.synced'; readonly request: string; readonly note?: string; readonly error?: string }
  | { readonly t: 'collaboration.request'; readonly requestId: string; readonly request: CollaborationRequest }
  | { readonly t: 'collaboration.changed' }
  | { readonly t: 'collaboration.configured'; readonly requestId: string; readonly result: { readonly ok: true } | { readonly ok: false; readonly reason: string } }
  | {
      readonly t: 'assembled'
      /** **开工那条会话**（显式接续时就有）；`null` ＝ 还没开张（首条消息按下回车才建立）。 */
      readonly session: string | null
      /** 工作区整组根（规范形 · 声明序）——登记里要它。 */
      readonly workspace: readonly string[]
      /** 执行者装配完成后当前生效的模型选择（主会话派生 Worker 与定时任务默认继承据此读真值）。 */
      readonly model?: AgentModelConfig
    }
  /**
   * **这一代开工了**——发现那一跳跑完、恢复跑完、可以收命令了。
   *
   * 管理者据它把攒下的命令放行：起进程到能干活那一段（装载 ＋ 发现 ＋ 恢复）是秒级，
   * 而窗口那边已经在等着了——**先攒着、到点了再送**，比「命令发出去无声落空」好。
   */
  | { readonly t: 'ready' }
  | { readonly t: 'ev'; readonly event: KernelEvent }
  /** **跑起来之后才开张**（首次输入建立会话）——补一条登记，管理者据以把它挂到会话名下。 */
  | { readonly t: 'bound'; readonly session: string }
  /**
   * **自己开始收摊了**（收缩那条路）——管理者据以把它记成「停止中」，**不再等它**。
   *
   * ⚠️ **它与 `stopping` 是一对，和 `done` 也是**：这一条说的是「我受理了这件事，正在
   * 把资源退出去」，而不是「我已经没了」。**核销在进程真退的那一刻**（管理者那头的
   * `onExit`）——「停止中不能提前显示已停止」这条判据靠的正是这个分界。
   */
  | { readonly t: 'done'; readonly why: string }
  /**
   * **已受理停止、正在退出资源**——`bye` 那条路（管理者收摊 / 到点没退）与
   * 信号那条路都经它说一声。
   *
   * 与 `done` 分开：`done` 是**自己决定**收的（手上已无执行责任），这一条是**别人叫它
   * 收的**。对管理者来说两件事的后果一样（记成停止中），但缘由不同——诊断时看得清是谁
   * 让谁退的。
   */
  | { readonly t: 'stopping'; readonly why: string }
  /**
   * **接回快照**——回答管理者那一条 `snapshot`（按 `seq` 配对）。
   *
   * 它**在同一个事件循环里现算**（收到就答，中间不 await）：这样「水位之后的事件」与
   * 「快照里已含的内容」之间不可能夹进一条——事件 id 单调，凡 id 大于水位的都还没发生。
   */
  | { readonly t: 'snapshot'; readonly seq: number; readonly snapshot: RunSnapshot }
  /** 发起机制转移型 question（如 sudo 密码认证）——不含密钥正文。 */
  | { readonly t: 'question.request'; readonly question: SecretAuthQuestion }
  /** 这一件 question 不用再等了（取消 / 轮收束 / 连接走了）。 */
  | { readonly t: 'question.cancel'; readonly requestId: string; readonly reason: string }
  /**
   * **执行者子进程连回管理者的报到**——按发车令牌（executionId）配对。
   *
   * 进程内执行者不经这条（它的通道在发车那一刻就地建好）；只有独立子进程会发：
   * 连上管理者 socket 后第一句话就是它，配不上号的连接当场关掉。
   */
  | { readonly t: 'executor.hello'; readonly executionId: string }
  /**
   * **子进程账本的自报**——它自己那摊里又起了哪些进程。
   *
   * 进程内执行者的账本管理者看得见（同一进程）；子进程的账本管理者够不着，
   * 故变动时由子进程自报，管理者照登记收（崩溃后的收回依据就是这份）。
   */
  | { readonly t: 'ledger.owned'; readonly owned: readonly import('../shared/process.ts').OwnedProcess[] }
  /**
   * **心跳**——executor 每 5s 发一次；engine 维护
   * `lastSeen`（判活租约）。判据是「心跳缺失 3 周期」不是「无事件」，长思考不触发。
   *
   * 水位与已落定条数随心跳同帧带出（上报兜底 5s 与心跳同周期，可合并帧）——
   * `watermark` ＝ 最后一条事件 id；`settled` ＝ appendEvent 持久事件计数。
   * 两个都可缺省：纯判活心跳不带（缺省＝没有这一件，不拿 0 冒充）。
   */
  | { readonly t: 'heartbeat'; readonly watermark?: RecordId; readonly settled?: number }
  /**
   * **拒收显式回执**——执行者在 closing/archived 分支对拒收输入回话：
   * engine 据它把已受理的 pending 行转 rejected（`rejectPending`）。
   * 受理**时**就已可见的 archived/closing 拒收不经这条（engine 直接落 rejected）；
   * 这条兜住受理之后才发生的状态变化。
   */
  | { readonly t: 'input.rejected'; readonly session: SessionId; readonly ref: string; readonly reason: string; readonly kind: 'closing' | 'archived' }
  /** Worktree 事务写/对账仲裁请求（由 Manager 唯一写者执行）。 */
  | { readonly t: 'worktree.request'; readonly requestId: string; readonly request: import('../worktree/types.ts').WorktreeOperation }
  /** 受控 `schedule` 工具写请求（交由 Manager 弹确认卡并单写者落库）。 */
  | { readonly t: 'schedule.request'; readonly requestId: string; readonly request: ScheduleExecutorRequest }
  /** 旁路只读快问状态与流式增量（Manager 按 forkId 定向回传给发起连接）。 */
  | { readonly t: 'btw.state'; readonly payload: import('../conversation/events.ts').EventDataOf['btw.state'] }
  /** 代理调用 Engine 主进程托管的 MCP 工具。 */
  | {
      readonly t: 'mcp.call'
      readonly requestId: string
      readonly server: string
      /** 代理调用发起时的服务器配置代次，供 Manager 拦截热替换窗口内的旧闭包调用。 */
      readonly generation?: number
      readonly tool: string
      readonly args: Readonly<Record<string, unknown>>
      readonly timeoutMs?: number
    }
  /** 取消在途 MCP 代理调用。 */
  | { readonly t: 'mcp.cancel'; readonly requestId: string }
  /** 请求 Engine 主进程回发最新 MCP 快照并按需触发非阻塞保鲜。 */
  | { readonly t: 'mcp.refresh' }

/** 管理者 → 执行者。 */
export type ManagerToExecutor =
  | { readonly t: 'btw.ask'; readonly session: SessionId; readonly forkId: string; readonly requestId: string; readonly text: string; readonly refs?: readonly import('../conversation/control.ts').InputRef[] }
  | { readonly t: 'btw.cancel'; readonly session?: SessionId; readonly forkId: string; readonly requestId?: string }
  | { readonly t: 'btw.close'; readonly session?: SessionId; readonly forkId: string }
  | { readonly t: 'compact'; readonly request: { readonly requestId: string; readonly focus?: string } }
  | { readonly t: 'compact.cancel'; readonly requestId: string }
  | { readonly t: 'memory.tidy'; readonly request: { readonly requestId: string; readonly focus?: string } }
  | { readonly t: 'goal.set'; readonly request: { readonly text: string } }
  | { readonly t: 'goal.pause'; readonly request: Record<string, never> }
  | { readonly t: 'goal.resume'; readonly request: Record<string, never> }
  | { readonly t: 'goal.stop'; readonly request: Record<string, never> }
  | { readonly t: 'diagnostics.sync'; readonly request: string; readonly value: Diagnostics }
  | { readonly t: 'settings.sync'; readonly request: string }
  | { readonly t: 'collaboration.reply'; readonly requestId: string; readonly reply: CollaborationReply }
  | { readonly t: 'worktree.reply'; readonly requestId: string; readonly reply: import('../worktree/types.ts').WorktreeOperationReply }
  | { readonly t: 'schedule.reply'; readonly requestId: string; readonly reply: ScheduleExecutorReply }
  /** Engine 主进程推送的 MCP 服务器完整快照（绕过 ready 门直接送达）。 */
  | { readonly t: 'mcp.sync'; readonly servers: readonly import('../shared/mcp.ts').McpServerSnapshot[]; readonly ready: boolean }
  /** Engine 主进程回传的 MCP 代理调用结果（绕过 ready 门直接送达）。 */
  | { readonly t: 'mcp.result'; readonly requestId: string; readonly outcome: import('../shared/mcp.ts').McpCallOutcome }
  | { readonly t: 'collaboration.wake' }
  | { readonly t: 'collaboration.configure'; readonly requestId: string; readonly model: AgentModelConfig }
  /** 引擎已受理 inputs 队列的消费唤醒信号（正文留在账本）。 */
  | { readonly t: 'collaboration.input' }
  | { readonly t: 'cmd'; readonly cmd: Command }
  /** **要一份接回快照**——管理者在把某个窗口挂到这一代上时发（见 `ManagerToClient` 的 `resumed`）。 */
  | { readonly t: 'snapshot'; readonly seq: number }
  /** 机制转移型 question 答复（密钥仅经内存/本机 socket 交给执行者）。 */
  | { readonly t: 'question.answer'; readonly answer: SecretAuthAnswer }
  | { readonly t: 'bye'; readonly why: string }

/** 仅沿集群观察流转发本节点新产生的提醒，来源由接收端按连接标记。 */
export type ClusterPush = { readonly t: 'cluster.push'; readonly kind: 'session' | 'report' | 'failed' | 'faulted' | 'schedule'; readonly id: string }

/** 线上消息的总表——判别收窄用得到它。 */
export type Wire = ClientToManager | ManagerToClient | ExecutorToManager | ManagerToExecutor | NativeRequest | NativeResponse
  | ClusterPush
