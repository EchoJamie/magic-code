import { isTurnTimingEvent, type TurnTimingEvent } from '@magic/protocol'
import type {
  BlobRef,
  Entry,
  EntryRange,
  EventDataOf,
  GoalCommand,
  InputManage,
  InputRef,
  InputRefEntry,
  KernelEvent,
  PlanSnapshot,
  SessionCommand,
  SessionId,
  SessionSummary,
  SessionQuery,
  Timestamp,
} from '@magic/protocol'
import type {
  BlobStore,
  ConversationService,
  EventSink,
  EventStamper,
  RebuildHandoff,
} from '../ports.ts'
/**
 * **会话主面** —— `ConversationService` 的落地（技术方案 · 会话与多会话）。
 *
 * 设计原话（技术方案 · 领域划分 · 端口签名）：「`interface ConversationService { … }
 * // 多会话（阶段 2）的新建 / 切换 / 列表在此扩展」——故**端口实现在这里**，
 * 它持一个活跃会话（**单活跃**），`submit` / `interrupt` 转发过去；
 * 一条会话的实例在 `./service.ts`（名字取 `ConversationSession`，免得与端口撞脸）。
 *
 * ## 三件在管
 *
 * - **列表**——目录来自记录域（`listSessions`），标题两路：**改过的取存值**、
 *   没改过的**按首条用户消息现算**（技术方案 · 会话与多会话：标题＝首条消息摘要）。
 *   两路都没有（没有用户消息 / 读不出）就**缺席**——不拿空串占位（缺席可辨，空串不可辨）。
 *   派生物**不落库**：存两份迟早分叉（改过的那份才落 `sessions.title`）。
 * - **切换**——**只是装载**：换一条实例链（记录实例 / 铸造器 / 闸门 / 工具域随会话各一份，
 *   由装配的 `open` 工厂给）。**上下文不用搬**——它每轮由条目重建（`./context.ts`），
 *   所以「装载」这件事在实现上就是「换一条实例」。**与恢复是两条路径**：处置在途操作
 *   是**应用层**的活，本命令不捎带。
 * - **改名**——写面归记录域（`setTitle`）；用户给的原文在此**裁剪 / 归一**（首行 · 折叠空白 ·
 *   超长截断），空标题不认。
 *
 * ## 三条纪律
 *
 * ① **单活跃**——同一时刻一个活跃会话。**忙时切不动**：一轮在跑时新建 / 切换一律驳回
 *   （出声说明），不半途改——半途切会让一轮的事记到两条会话上（`records.appendEvent` 按
 *   实例校验信封的 `session`，那种情形当场抛，但**别让它走到那一步**）。列表照问（只读）。
 * ② **切换 ≠ 恢复**——见上。
 * ③ **结果走事件**（`session.state`）：命令面只发不收（既有姿势），故三支命令的答复
 *   都是这一条事件；外壳据 `active` 变化决定是否重开一屏。**不做的事**不报（切到当前
 *   会话＝无事，一个事件都不发——「没切」就没什么可说的）。
 */
import { noticeOf, rawTextOf } from './context.ts'
import type { ConversationSession, RebuildReport } from './service.ts'

/** 默认标题的字符上限——「首条消息摘要」的**实现级常量**（措辞可调，见回报备案）。 */
export const TITLE_LIMIT = 20

/**
 * 会话面用到的**记录域读面**（窄口）。
 *
 * 为什么不是整个 `RecordsService`：会话**懒建立**之后，装配手上可能还没有一条会话实例
 * （首条消息才开张），而目录 / 首条消息摘要 / 读面都要按 id 读条目——
 * **读没有实例约束**（写入才有：会话归属由实例承载，见记录域文件头注）。
 * 窄口另让「会话面只读记录、不写」这件事在类型上看得见。
 */
export type SessionRecordsFace = {
  listSessions(query?: SessionQuery): Promise<readonly SessionSummary[]>
  readEntries(session: SessionId, range?: EntryRange): AsyncIterable<Entry>
  readEntriesBack(session: SessionId, before: number | undefined, limit: number): readonly Entry[]
  readEvents(session: SessionId): AsyncIterable<KernelEvent>
  readonly blobs: BlobStore
}

/** 读面一次推多少条目——**块大小实现级**（技术方案 · 领域划分：「分块是因为长会话」）。 */
export const HISTORY_CHUNK = 50

/**
 * 一条会话的**实例束**——装配的 `open` 工厂给。
 *
 * 三件同源：**铸造器按会话实例构造**（契约 · 信封的归属：上下文 `session` 由铸造器持），
 * 故它随实例一起来，不由主面另取。
 */
export type SessionInstance = {
  readonly session: SessionId
  readonly service: ConversationSession
  readonly stamper: EventStamper
}

/** 会话主面的构造入参——一切「谁来实现」的选择由装配根给出。 */
export type SessionHostDeps = {
  readonly readPlan?: (session: SessionId) => Promise<PlanSnapshot>
  /**
   * **开局会话**——**不给＝还没有会话**（技术方案 · 会话与多会话：「会话在首条消息
   * 按下回车时才建立」；空手打开不占存储、不浪费 id、不把列表塞满空壳）。
   *
   * 给的两种场合：显式接续（启动参数给的 id）与测试。**装配的默认启动不给**
   * （启动＝新会话，不接续）。
   */
  readonly session?: SessionId | undefined
  /**
   * **开一条会话的实例链**——装配给（只有它知道怎么造记录实例 / 铸造器 / 闸门 / 工具域）。
   *
   * 每次切换都会调一次：单活跃，所以旧实例就此搁下（**不缓存**——「一个活跃会话」是结构，
   * 不是计数；代价如实记：**在途询问**随旧实例搁下，切回来不复原）。
   *
   * ⚠️ **授权不在此列**：`a` 记下的东西落在**工作区级**账本里（装配持着、跨会话共用），
   * 与「哪一束实例」无关——故「切回来」不影响它（技术方案 · 权限「授权的落点」）。
   */
  readonly open: (session: SessionId) => SessionInstance
  /** 记录域**读面**——目录 · 按会话读条目 · blob 取回（见 `SessionRecordsFace`）。 */
  readonly records: SessionRecordsFace
  /**
   * **标题写面**——记录域的**结构超集**（`RecordsService` 端口是只读面）。
   * 装配接 `(s, t, at) => store.setSessionTitle(s, t, at)`。
   */
  readonly setTitle: (session: SessionId, title: string, at: Timestamp) => void
  readonly sink: EventSink
  /** 时钟——条目时间戳与「当前会话」的落点（记录域不取时钟）。 */
  readonly now: () => Timestamp
  /** 默认标题的字符上限——缺省 `TITLE_LIMIT`。 */
  readonly titleLimit?: number
}

/**
 * 会话主面 ＝ 端口 ＋ 三件域外看不见的（控制面的入口、启动流转、活跃位读数）。
 *
 * `rebuild()` 的返回是**具体的报告**（域内形态）而不是端口上的 `unknown`——
 * 返回值协变，结构上仍满足 `ConversationService`。
 */
export type SessionHost = Omit<ConversationService, 'rebuild'> & {
  manage(command:InputManage):void
  rebuild(session: SessionId, handoff: RebuildHandoff): Promise<RebuildReport>
  /**
   * 控制面的会话命令入口（`CommandRoutes.onSession` 的落点）。
   *
   * 返回那趟活的 promise——**命令面照旧不等**（`onSession` 的签名是 `void`，返回它即弃），
   * 而测试与调用方拿得到「跑完了」这个把手。不给的话，用例只能靠轮询猜，那是测试的噪声。
   */
  handle(command: SessionCommand): Promise<void>
  /** /goal 命令——落到活跃会话（goal 持久面在会话那侧的记录域）。 */
  goal(command: GoalCommand): void
  /** 当前活跃会话（单活跃）——**`undefined` ＝ 还没有会话**（首条消息才开张）。 */
  active(): SessionId | undefined
  /**
   * 读侧命令（`history.read` 的落点）——经 `RecordsService.readEntries` 读、分块推
   * `session.history`（**不落库**）。`session` 不给＝当下这条。
   */
  readHistory(session?: SessionId): Promise<void>
  /**
   * **标题写入后的目录广播**——AI 标题在实例旁路写库、全程不产生事件（`session-title.ts`
   * 护栏 2），装配在**写入成功后**经这一口把目录推出去：发一条 `session.state`
   * （目录 ＋ 活跃位，无 note）。外壳状态行 ② 与终端页签的名字都从这条事件拿——
   * 没有它，标题落库后运行中的界面永远停在「首条交代摘要」兜底（2026-11-28 排查）。
   */
  announceTitleWritten(): Promise<void>
  /**
   * **当前计划**（`plan.read` 的落点）——全文推 `plan.changed`（**不落库**），
   * 零裁剪。`session` 不给＝当下这条。
   */
  readPlanSnapshot(session?: SessionId, requestId?: string): Promise<void>
  /**
   * **导出原图**（`image.export` 的落点）——校验目标/当前会话条目确实引用了该 `blob`，
   * 再从记录 blob 库读取原始字节并通过 `image.exported` 回传 base64 给客户端写盘（**不落库**）。
   */
  exportImage(blob: BlobRef, name: string, mime: string, session?: SessionId): Promise<void>
}

/** 一次动作的收场——`undefined` ＝**无事可说**（不发事件）。 */
type Attempt = {
  readonly session: SessionId
  /** 有事要说时给（忙时切不动 / 标题空）——不给＝顺顺当当。 */
  readonly note?: string
}

const BUSY_NOTE = '正在跑一轮——先 Ctrl+C 中断，再切会话（同一时刻只有一个活跃会话）'
const EMPTY_TITLE_NOTE = '标题为空——会话名不能是空的（原来那个不动）'

/** 造会话主面——`ConversationService` 的落地。 */
export function createConversationService(deps: SessionHostDeps): SessionHost {
  const limit = deps.titleLimit ?? TITLE_LIMIT
  /**
   * 当下这条——**`undefined` ＝ 还没有会话**（空手打开的状态）。
   *
   * 开张的时机是**首条消息**（`submit`）或**用户显式点了会话面**（`session.list` /
   * `session.new`——那些要盖章，见 `current()`）。启动那一刻**什么都不开**。
   */
  let active: SessionInstance | undefined =
    deps.session === undefined ? undefined : deps.open(deps.session)

  /** 当下这条；没有就**开一张空壳**（首条消息 / 需要盖章的会话命令走这里）。 */
  function current(): SessionInstance {
    active ??= deps.open(crypto.randomUUID())
    return active
  }

  // —— 目录（列表 ＋ 标题）——

  /**
   * 会话目录——最近在前，**只列落过账的**。
   *
   * 第 19 轮改：先前把「还没落账的当前会话」前置进目录（那时为了让 `/resume` 那张列表刚建完
   * 看得见自己）；裁决「空壳不该把列表塞满」，故撤掉——**没写过条目的会话不在列**，
   * 它只在状态行的「当前」位上示人（`session.state.active`）。
   */
  async function catalog(): Promise<readonly SessionSummary[]> {
    return readSessionCatalog(deps.records, limit)
  }

  // —— 三个动作（失败以 `note` 如实报，不静默）——

  /** 新建一条并切过去。 */
  function fresh(): Attempt {
    if (active !== undefined && active.service.busy()) {
      return { session: active.session, note: BUSY_NOTE }
    }

    active = deps.open(crypto.randomUUID())
    return { session: active.session }
  }

  /** 切到某条会话——**只是装载**；已经在的那条＝无事。 */
  function switchTo(session: SessionId): Attempt | undefined {
    if (session === active?.session) return undefined
    if (active !== undefined && active.service.busy()) {
      return { session: active.session, note: BUSY_NOTE }
    }

    active = deps.open(session)
    return { session: active.session }
  }

  /** 改名——先裁后存；空标题不认（原来的不动）。 */
  function renameTo(session: SessionId, title: string): Attempt {
    const normalized = summarize(title, limit)
    if (normalized === undefined) return { session, note: EMPTY_TITLE_NOTE }

    deps.setTitle(session, normalized, deps.now())
    return { session }
  }

  // —— 事件（命令面的答复）——

  /** 报当前会话状态——目录 ＋ 活跃位（无活跃会话时以空会话瞬时信封回报，不隐式开壳）。 */
  async function announce(attempt?: Attempt): Promise<void> {
    const sessions = await catalog()
    const data = {
      active: active?.session ?? '',
      sessions,
      ...(attempt?.note === undefined ? {} : { note: attempt.note }),
    }
    if (active === undefined) {
      deps.sink.emit({ id: 0, session: '', turn: null, at: deps.now(), kind: 'session.state', data })
      return
    }
    deps.sink.emit(active.stamper.stamp('session.state', data))
  }

  /**
   * **标题写入后的目录广播**（接口注见 `SessionHost.announceTitleWritten`）——
   * 装配在 AI 标题写入成功后调（写入闭包：`recordsStore.setSessionTitle` → 这里）。
   * 与 `announce` 同款，只是没有 note 可带。
   *
   * 两个不硬来的分支：
   * - **没有活跃会话＝没有可报的活跃位与信封**——不发。切走之后才写完的那一份，
   *   随下一次会话命令的目录一并到达，目录本身不缺它；
   * - **目录读不出来**——广播缺席，不炸也不硬造：下一次会话命令（/resume 等）
   *   的目录自然纠正。旁路收尾的失败不值得一条 error 事件。
   */
  async function announceTitleWritten(): Promise<void> {
    if (active === undefined) return
    try {
      await announce({ session: active.session })
    } catch {
      // 目录读不出来——广播缺席（见上）
    }
  }

  async function run(command: SessionCommand): Promise<void> {
    if (command.type === 'session.list') {
      await announce()
      return
    }
    if (command.type === 'session.new') {
      await announce(fresh())
      return
    }
    if (command.type === 'session.open') {
      const attempt = switchTo(command.session)
      // 切到当前会话＝无事——「没切」就没什么可报的（外壳也不必重开一屏）
      if (attempt === undefined) return
      await announce(attempt)
      return
    }

    if (command.type === 'session.rename') await announce(renameTo(command.session, command.title))
  }

  /**
   * 读侧命令——**分块**推条目（技术方案 · 领域划分：「读面走控制面，不靠装配偷接」）。
   *
   * 外壳够不着记录域（域不认知外壳），控制面是唯一一直通的路（第二站跨进程也只有它）——
   * 故重建展示的条目经这里读出来、推给外壳。
   *
   * **只读当下这条**：`session` 给了但不是当下那条 ⇒ 不推（外壳切换本就该先
   * `session.open`，切换之后它才是当下那条）。别的会话**铸不出信封**——铸造器按会话
   * 实例构造（契约 · 信封的归属），没有实例就没得盖。
   */
  async function readHistory(session?: SessionId): Promise<void> {
    const target = session ?? active?.session
    if (target === undefined || target !== active?.session) return

    const stamper = current().stamper

    /**
     * 本地输入**并入条目流**（2026-11-24 收权）：它们本来就是转录里的用户行——
     * 与其它条目同一条流、同一条规矩，不再作为 meta 单独裁剪。事件与条目共用
     * 同一个 id 序列（`nextId`），按 id 归并即得历史原序。
     */
    const localInputs: Extract<KernelEvent, { kind: 'input.local' }>[] = []
    const timing: TurnTimingEvent[] = []
    // **最后那一次调用的读数**（见 `session.history.usage`）——与在场时状态行 ④ 同一条规矩
    let lastUsage: { inputTokens?: number; contextWindow?: number } | undefined
    let lastBudget: number | undefined
    let started = false
    for await (const event of deps.records.readEvents(target)) {
      if(event.kind==='input.local') localInputs.push(event)
      if(isTurnTimingEvent(event)) timing.push(event)
      if(event.kind==='model.call.start'){ started = true; lastBudget = event.data.inputBudget }
      if(event.kind==='model.usage') lastUsage = { inputTokens: event.data.inputTokens, contextWindow: event.data.contextWindow }
    }
    const usage = lastUsage === undefined ? undefined : {
      ...(lastUsage.inputTokens === undefined ? {} : { inputTokens: lastUsage.inputTokens }),
      ...(started ? (lastBudget === undefined ? {} : { contextWindow: lastBudget })
        : (lastUsage.contextWindow === undefined ? {} : { contextWindow: lastUsage.contextWindow })),
    }
    const woven = localInputs.map(event => ({
      id: event.id, kind: 'user' as const, at: event.at,
      content: { text: event.data.text }, payload: { local: true as const, inputRefs: event.data.refs },
    })).sort((a, b) => a.id - b.id)
    const wove = woven[Symbol.iterator]()

    let batch: Entry[] = []
    let nextInput = wove.next()

    const push = (entry: Entry): void => {
      batch.push(entry)
      if (batch.length >= HISTORY_CHUNK) {
        deps.sink.emit(stamper.stamp('session.history', { session: target, entries: batch, done: false }))
        batch = []
      }
    }

    for await (const entry of readSessionDisplayHistory(deps.records,target)) {
      while (nextInput.done === false && nextInput.value.id < entry.id) { push(nextInput.value); nextInput = wove.next() }
      push(entry)
    }
    while (nextInput.done === false) { push(nextInput.value); nextInput = wove.next() }

    // 末块：`done: true`（一条都没有时也发——「这条会话是空的」是要说清楚的事实，
    // 否则外壳等不到收尾，屏上永远停在「正在重建」）
    deps.sink.emit(stamper.stamp('session.history', { session: target, entries: batch, done: true, timing, ...(usage === undefined ? {} : { usage }) }))
  }

  /**
   * **当前计划笔记**（`plan.read` 的答复面）——全文下发，零裁剪。
   *
   * 计划是面板的主数据，2026-11-24 起不搭历史帧的车：命令进、事件出
   * （`plan.changed` 带 `requestId`）。
   */
  async function readPlanSnapshot(session?: SessionId, requestId?: string): Promise<void> {
    const target = session ?? active?.session
    if (target === undefined || target !== active?.session) return

    const stamper = current().stamper
    const snapshot = deps.readPlan === undefined
      ? { entry: null, plan: null }
      : await deps.readPlan(target)
    deps.sink.emit(stamper.stamp('plan.changed', {
      ...(requestId === undefined ? {} : { requestId }), entry: snapshot.entry, plan: snapshot.plan,
    }))
  }

  /**
   * **导出原图**（「查看原图」）——校验会话归属后从记录 blob 库读取字节，
   * 以 base64 回传给客户端（客户端本地落盘）。绝不信任未归属当前/目标会话的跨会话 blob 读取。
   */
  async function exportImage(blob: BlobRef, name: string, mime: string, session?: SessionId): Promise<void> {
    const activeSession = active?.session
    const payload = await readSessionImageExport({
      records: deps.records,
      session,
      activeSession,
      blob,
      name,
      mime,
    })

    const envelope = active !== undefined
      ? active.stamper.stamp('image.exported', payload)
      : { id: 0, session: session ?? '', turn: null, at: deps.now(), kind: 'image.exported' as const, data: payload }
    deps.sink.emit(envelope)
  }

  /**
   * 重建面（恢复 ⑤）——**装载 ＋ 认下水位与开工位 ＋ 让外壳知道自己在哪条会话上**。
   *
   * 三件事各有着落：
   * - **装载**——`switchTo`：目标不是当下这条就换过去（已经是它＝无事）。单活跃，
   *   所以「装载」在实现上就是「换一条实例」。
   * - **认下水位于开工位**——`ConversationSession.rebuild`（记账，不发事件）。
   * - **界面重建展示**——`announce` 发一条 `session.state`。**这一条不能省**：
   *   接续一条旧会话时外壳得**知道**自己落在哪条上（否则状态行写着「新会话」，
   *   而屏上正重建着别人家的记录）；外壳据 `active` 重开一屏。
   *   它**不落库**（瞬时类快照），干净会话也照发——「你在这儿」不是「恢复的痕迹」。
   *
   * 忙时切不动：与 `session.open` 同一道闸（半途切＝一轮的事记到两条会话上），
   * 端口面「失败＝抛」（同 `openSession`）。
   */
  async function rebuild(session: SessionId, handoff: RebuildHandoff): Promise<RebuildReport> {
    const attempt = switchTo(session)
    if (attempt?.note !== undefined) throw new Error(attempt.note)

    const instance = active ?? current()
    const report = instance.service.rebuild(handoff)

    await announce({ session: instance.session })
    return report
  }

  return {
    // **首条消息在这里开张**（懒建立）：装配不在启动时铸 id
    manage: command => active?.service.manage(command),
    submit: (input) => { if(input.local===true){active?.service.submit(input);return} current().service.submit(input) },
    // 没有会话＝没有在跑的一轮，没什么可中断
    interrupt: () => active?.service.interrupt(),
    rebuild,
    readHistory,
    readPlanSnapshot,
    exportImage,

    listSessions: () => catalog(),

    announceTitleWritten,

    async newSession(): Promise<SessionId> {
      const attempt = fresh()
      // 端口面「失败＝抛」（同沙箱「调用不成立用抛」的分寸）——命令面那条路把缘由说成 note
      if (attempt.note !== undefined) throw new Error(attempt.note)

      return attempt.session
    },

    async openSession(session: SessionId): Promise<void> {
      const attempt = switchTo(session)
      if (attempt?.note !== undefined) throw new Error(attempt.note)
    },

    async renameSession(session: SessionId, title: string): Promise<void> {
      const attempt = renameTo(session, title)
      if (attempt.note !== undefined) throw new Error(attempt.note)
    },

    handle(command: SessionCommand): Promise<void> {
      // 兜底——异常不吞：无活跃会话时发空会话瞬时错误信封，绝不为报错隐式新建会话。
      return run(command).catch((error: unknown) => {
        const message = `会话面异常：${messageOf(error)}`
        deps.sink.emit(
          active !== undefined
            ? active.stamper.stamp('error', { message })
            : { id: 0, session: '', turn: null, at: deps.now(), kind: 'error', data: { message } },
        )
      })
    },

    goal(command: GoalCommand): void {
      // 目标落活跃会话的持久面（goal.set / goal.pause / goal.resume / goal.stop）。
      if (active === undefined) return
      if (command.type === 'goal.set') {
        active.service.setGoal({ action: 'set', text: command.text })
        if (!active.service.busy()) active.service.submit({ text: command.text })
        return
      }
      if (command.type === 'goal.pause') {
        active.service.setGoal({ action: 'pause' })
        return
      }
      if (command.type === 'goal.resume') {
        const before = active.service.busy()
        active.service.setGoal({ action: 'resume' })
        if (!before && !active.service.busy()) {
          active.service.submit({ text: '（/goal 恢复执行：请继续推进当前目标）', notice: true, origin: 'goal' as const })
        }
        return
      }
      active.service.setGoal({ action: 'stop' })
    },

    // **可缺**：空手打开时还没有会话（首条消息才开张）
    active: () => active?.session,
  }
}

/**
 * 标题的裁法（默认标题与改名**共用一套**——两处各裁一遍＝两处迟早不一样）：
 * 首行起、折叠连续空白、超长截断加省略号；**空（裁完什么都没剩）＝`undefined`**。
 */
export function summarize(text: string, limit: number = TITLE_LIMIT): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat === '') return undefined

  const segments = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(flat)].map(part => part.segment)
  return segments.length <= limit ? flat : `${segments.slice(0, limit).join('')}…`
}

/**
 * 目录里「最近交代 / 最近进展」的预览上限——字素。
 *
 * 这两个字段只给列表的一行用（`/resume` 的详情行与开屏摘要）；原先它们带的是条目的
 * **全文**。于是一条 5.7MB 的工具结果随目录一起下发，`session.state` 整条超过连接层的
 * 单条上限，带会话的连接（`magic resume` / App 恢复）当场被断开（2026-11-21 事故）。
 *
 * 预览只取一行：折叠空白、按完整字素截断——与标题同一把尺子，只是上限不同。
 */
export const PREVIEW_LIMIT = 200

/**
 * 预览取材的码元上限——够 `PREVIEW_LIMIT` 个字素（含 emoji / 组合字符）即可，不再多留。
 *
 * 截的是**读进来之后**的字符串：记录域没有按字节读取的口子，这一层至少不让一条
 * 5MB 的正文继续参与后续折叠与序列化。
 */
const PREVIEW_SOURCE_CHARS = 4 * 1024

/** 取文本开头一截，且不切坏代理对（末位落在半个码点上就退一位）。 */
function clipChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const last = text.charCodeAt(maxChars - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sessionHasImageBlob(entry: Entry, blob: BlobRef): boolean {
  const payload = entry.payload as { readonly refs?: readonly InputRefEntry[]; readonly inputRefs?: readonly InputRef[] } | undefined
  if (payload === undefined) return false
  if (Array.isArray(payload.refs) && payload.refs.some(ref => ref.kind === 'image' && ref.blob === blob)) return true
  if (Array.isArray(payload.inputRefs) && payload.inputRefs.some(ref => ref.kind === 'image' && ref.blob === blob)) return true
  return false
}

/**
 * 校验目标/当前会话条目确实引用了该 `blob`，并读取字节编码为 base64；
 * 拒绝跨会话越权读取或未匹配到引用的任意 blob 读取。
 */
export async function readSessionImageExport(options: {
  readonly records: Pick<SessionRecordsFace, 'readEntries' | 'blobs'>
  readonly session: SessionId | undefined
  readonly activeSession?: SessionId | undefined
  readonly blob: BlobRef
  readonly name: string
  readonly mime: string
}): Promise<EventDataOf['image.exported']> {
  if (options.activeSession !== undefined && options.session !== undefined && options.session !== options.activeSession) {
    return { blob: options.blob, problem: '目标会话与当前会话不一致，拒绝跨会话导出原图' }
  }
  const target = options.session ?? options.activeSession
  if (target === undefined) {
    return { blob: options.blob, problem: '当前没有活动会话，无法校验并导出原图' }
  }

  let found = false
  try {
    for await (const entry of options.records.readEntries(target)) {
      if (sessionHasImageBlob(entry, options.blob)) {
        found = true
        break
      }
    }
  } catch (error) {
    return { blob: options.blob, problem: `校验会话图片归属失败（${messageOf(error)}）` }
  }

  if (!found) {
    return { blob: options.blob, problem: '当前会话记录里找不到这张原图（可能属于其他会话或记录已不可达），拒绝导出' }
  }

  let bytes: Uint8Array
  try {
    bytes = await options.records.blobs.get(options.blob)
  } catch (error) {
    return { blob: options.blob, problem: `这份字节取不回来了（${messageOf(error)}）——记录里那一份可能坏了` }
  }

  return {
    blob: options.blob,
    name: options.name,
    mime: options.mime,
    data: Buffer.from(bytes).toString('base64'),
  }
}

/** 同一份只读目录供执行内核与常驻管理者使用，标题规则不在展示适配器重造。 */
export async function readSessionCatalog(records: SessionRecordsFace, limit = TITLE_LIMIT, query: SessionQuery = { archived: false }): Promise<readonly SessionSummary[]> {
  const rows = await records.listSessions(query)
  const userEntry = (entry: Entry) => entry.kind === 'user' && !noticeOf(entry.payload) && (entry.payload as { local?: true } | undefined)?.local !== true
  const textOf = async (entry: Entry, maxChars = PREVIEW_SOURCE_CHARS) => clipChars(
    'text' in entry.content ? entry.content.text : new TextDecoder().decode(await records.blobs.get(entry.content.blob)),
    maxChars,
  )
  // 标题与两格预览都只要开头一截（见 `PREVIEW_LIMIT` 的注）——别让一条超长条目
  // 既撑大目录，又在折叠空白时先复制一遍全文。
  const previewOf = (text: string): string | undefined => summarize(text, PREVIEW_LIMIT)
  return Promise.all(rows.map(async row => {
    let title = row.title, recentInput: string | undefined, recentProgress: string | undefined
    // 默认标题只取首条真实用户交代，已命名会话不再正序读历史。
    if (title === undefined) for await (const entry of records.readEntries(row.id)) {
      if (!userEntry(entry)) continue
      title = summarize(await textOf(entry), limit)
      if (title !== undefined) break
    }
    let before: number | undefined
    while (recentInput === undefined || recentProgress === undefined) {
      const entries = await records.readEntriesBack(row.id, before, HISTORY_CHUNK)
      if (entries.length === 0) break
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index]!
        if (recentInput === undefined && userEntry(entry)) recentInput = previewOf(await textOf(entry))
        else if (recentProgress === undefined && (entry.kind === 'assistant' || entry.kind === 'tool-result')) {
          const text = await textOf(entry)
          if (text.trim() !== '') recentProgress = previewOf(text)
        }
        if (recentInput !== undefined && recentProgress !== undefined) break
      }
      if (entries.length < HISTORY_CHUNK) break
      before = entries[0]!.id
    }
    return { ...row, ...(title === undefined ? {} : { title }), ...(recentInput === undefined ? {} : { recentInput }), ...(recentProgress === undefined ? {} : { recentProgress }) }
  }))
}

/** 显式历史阅读展开记录正文和完整工具输出，不改变模型装配的有界读取。 */
export async function expandDisplayEntry(records: Pick<SessionRecordsFace, 'blobs'>, entry: Entry): Promise<Entry> {
  if ('blob' in entry.content) entry = { ...entry, content: { text: await rawTextOf(entry.content, records) } }
  if (entry.kind === 'tool-result' && 'blob' in entry.payload.output) {
    const output = { text: await rawTextOf(entry.payload.output, records) }
    return { ...entry, payload: { ...entry.payload, output } }
  }
  return entry
}

export async function* readSessionDisplayHistory(
  records: Pick<SessionRecordsFace, 'readEntries' | 'blobs'>,
  session: SessionId,
  range?: EntryRange,
): AsyncIterable<Entry> {
  for await (const entry of records.readEntries(session, range)) yield expandDisplayEntry(records, entry)
}
