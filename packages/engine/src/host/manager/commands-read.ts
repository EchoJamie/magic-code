/**
 * 读面命令——不碰执行器、不落写账的查询分发与目录/历史/工作区读面。
 */
import type { Command, TurnTimingEvent } from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import type {
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerNoticesCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
} from './context.ts'

export type CommandsReadContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'now' | 'store'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections' | 'sessions'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'worktree'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'scheduler'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'nativeSessions' | 'terminalClients'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'reconcileNotice'>>
  & Pick<ManagerCommandsCapabilities, 'pushGitState'>
import {
  CONTROL_DIRECTORY_LIMIT,
  CONTROL_FRAME_BUDGET_BYTES,
  CONTROL_PREVIEW_TEXT_BYTES,
  isTurnTimingEvent,
  pendingViews,
  type Entry,
  type KernelEvent,
} from '@magic/protocol'
import { clipEntryForWire, clipTextBytes, wireBytesOf } from '../wire-view.ts'
import { loadConfig } from '../../state/index.ts'
import { resolveGitObserver } from '../../coding-defaults.ts'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import { createPlanReader, readSessionDisplayHistory, readSessionImageExport } from '@magic/agent-core'
import {
  memoryWorkspace,
  readMemory,
  readMemorySource,
  readReferenceSessions,
} from '../memory.ts'
import { workspaceOf } from '../../state/observation.ts'

/** 单条历史记录装得下的预算——超过就裁正文（保留开头并注明），别让一条旧记录撑破连接。 */
const HISTORY_ENTRY_BYTES = CONTROL_FRAME_BUDGET_BYTES / 2

/** 历史分批的字节预算——`CONTROL_FRAME_BUDGET_BYTES` 减末包余量（原 commands.ts 的常量随之）。 */
const HISTORY_BATCH_BYTES = CONTROL_FRAME_BUDGET_BYTES - 256 * 1024

/** 末包随附的元数据条数上限——timing 最近 1000 条、messages 最近 50 条、compactions 最近 20 条。 */
const HISTORY_META_TIMING = 1_000
const HISTORY_META_MESSAGES = 50
const HISTORY_META_COMPACTIONS = 20

/** welcome 里最多带多少条未读提醒——其余由后续读取补，不能压住握手帧。 */
const WELCOME_NOTICE_LIMIT = 20

/** **目录视图**：active 在首位，超出上限的会话由后续分页/搜索补。 */
function directoryView<T extends { readonly id: string }>(sessions: readonly T[], active: string): readonly T[] {
  const head = sessions.find(one => one.id === active)
  return [
    ...(head === undefined ? [] : [head]),
    ...sessions.filter(one => one.id !== active),
  ].slice(0, CONTROL_DIRECTORY_LIMIT)
}

/** 提醒视图：条数有上限、正文按预算截断（welcome 帧**按构造**装得下，不能等 wire 兜底）。 */
export function welcomeNotices<T extends { readonly detail?: string }>(notices: readonly T[]): readonly T[] {
  return notices.slice(0, WELCOME_NOTICE_LIMIT).map(one => {
    if (one.detail === undefined) return one
    return { ...one, detail: clipTextBytes(one.detail, CONTROL_PREVIEW_TEXT_BYTES) }
  })
}

/** 纯读命令集——只读观察连接放行这些，其余一律拒。 */
export const READONLY_COMMANDS = new Set([
  'session.list', 'session.open', 'session.new', 'session.references', 'history.read', 'plan.read',
  'model.list', 'models.search', 'provider.list', 'web.list', 'skills.list',
  'paths.list', 'paths.identify', 'image.export', 'mcp.list',
  'memory.read', 'memory.source', 'collaboration.read', 'compact.query', 'git.refresh', 'worktree.list',
  'schedule.list', 'schedule.runs',
  'btw.ask', 'btw.cancel', 'btw.close',
])

export function installReadCommands(ctx: CommandsReadContext): {
  readonly catalog: (conn: ClientConn, archived?: boolean) => Promise<void>
  readonly pushGitState: (conn: ClientConn, session?: string | null) => Promise<void>
  readonly readHistory: (conn: ClientConn, session: string) => Promise<void>
  /** 处理纯读命令；返回 `false` ＝ 不归读面（继续走写面路由）。 */
  readonly handleReadCommand: (conn: ClientConn, command: Command) => Promise<boolean>
} {
  const { options, now, store, connections, sessions } = ctx
  const { workRoot, isArchived } = sessions

  async function pushGitState(conn: ClientConn, sessionOverride?: string | null): Promise<void> {
    try {
      const session = sessionOverride === undefined ? conn.selectedSession : sessionOverride
      let primaryRoot = conn.cwd
      try {
        primaryRoot = workspaceOf(loadConfig({ magic: options.magic }), conn.cwd, conn.explicitWorkspace, options.coding).roots()[0] ?? conn.cwd
      } catch {
        // 配置损坏等故障由装配/执行路径显式报错；控制面读面退回连接目录，不因推 git.state 抛出未捕获异常。
      }
      let activeRoot = primaryRoot
      if (session !== null && session !== undefined) {
        const [row] = await store.listSessions({ ids: [session] })
        if (row?.workspace !== undefined && row.workspace.length > 0) primaryRoot = row.workspace[0]!
        activeRoot = primaryRoot
        const wtId = store.worktrees.getSessionActiveWorktree(session)
        const wt = wtId === null ? undefined : store.worktrees.getWorktree(wtId)
        if (wt !== undefined && wt.state === 'active' && existsSync(wt.path)) activeRoot = wt.path
      }
      const gitObserver = resolveGitObserver(options.coding)
      const git = gitObserver.readContext(activeRoot)
      const primaryIsGit = activeRoot === primaryRoot ? git !== null : gitObserver.readContext(primaryRoot) !== null
      if (!conn.link.closed && conn.selectedSession === (session ?? null)) {
        conn.link.send({
          t: 'ev', gen: null, event: {
            id: 0, turn: null, at: now(), session: session ?? '', kind: 'git.state',
            data: { primaryRoot, activeRoot, git, primaryIsGit },
          },
        })
      }
    } catch {
      // 管理器收尾或目录不可读时静默放弃本次附带推送
    }
  }
  ctx.pushGitState = pushGitState

  async function catalog(conn: ClientConn, archived = false): Promise<void> {
    try {
      const all = await ctx.nativeSessions({ archived })
      if (conn.link.closed) return
      const active = conn.selectedSession ?? ''
      const listed = directoryView(all, active)
      conn.link.send({
        t: 'ev', gen: null, event: {
          id: 0, turn: null, at: now(), session: active, kind: 'session.state',
          data: {
            active, sessions: listed,
            ...(all.length > listed.length ? { total: all.length, truncated: true as const } : {}),
          },
        }
      })
      if (conn.selectedSession !== null) { const session = conn.selectedSession; conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session, kind: 'session.changed', data: { session: workRoot(session), archived: isArchived(session), canArchive: ctx.sessions.canArchive(session), terminalOpen: ctx.terminalClients(session).length > 0 } } }) }
      if (conn.selectedSession !== null) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: conn.selectedSession, kind: 'input.pending', data: { inputs: pendingViews(store.serviceFor(conn.selectedSession).inputs.list()) } } })
    } catch { if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, at: now(), turn: null, session: conn.selectedSession ?? '', kind: 'session.state', data: { active: conn.selectedSession ?? '', sessions: [], note: '无法读取会话目录' } } }) }
  }

  async function readHistory(conn: ClientConn, session: string): Promise<void> {
    if (!store.hasSession(session)) { conn.link.send({ t: 'ev', gen: null, event: { id: 0, at: now(), turn: null, session, kind: 'session.history', data: { session, entries: [], done: true, error: '会话已不可达' } } }); return }
    const revision = connections.beginHistory(conn, session)
    if (revision === undefined) return
    try {
      let entries: Entry[] = []
      let batchBytes = 0
      const timing: TurnTimingEvent[] = []
      const compactEvents: Extract<KernelEvent, { kind: 'compact.state' }>[] = []
      const localInputs: Extract<KernelEvent, { kind: 'input.local' }>[] = []
      // **最后那一次调用的读数**（见 `session.history.usage`）——与在场时状态行 ④ 同一条规矩：
      // 分子取 `model.usage` 的输入消耗，分母取 `model.call.start` 的预算（那一次没带预算就退回
      // 用量事件自带的窗长）。两个都只在**末次**有效：往前那些是更早的账。
      let lastUsage: { inputTokens?: number; contextWindow?: number } | undefined
      let lastBudget: number | undefined
      let started = false
      for await (const event of store.serviceFor(session).readEvents(session)) {
        if (event.kind === 'input.local') localInputs.push(event)
        if (isTurnTimingEvent(event)) timing.push(event)
        if (event.kind === 'compact.state') compactEvents.push(event)
        if (event.kind === 'model.call.start') { started = true; lastBudget = event.data.inputBudget }
        if (event.kind === 'model.usage') lastUsage = { inputTokens: event.data.inputTokens, contextWindow: event.data.contextWindow }
      }
      const usage = lastUsage === undefined ? undefined : {
        ...(lastUsage.inputTokens === undefined ? {} : { inputTokens: lastUsage.inputTokens }),
        ...(started ? (lastBudget === undefined ? {} : { contextWindow: lastBudget })
          : (lastUsage.contextWindow === undefined ? {} : { contextWindow: lastUsage.contextWindow })),
      }
      // 子会话正文里的 `agent-message` 条目内联保存消息；共享看板消息一并下发以便外壳展示。
      const work = store.collaboration.collabForSession(session)
      const messages = work === undefined || session === work.collabId
        ? [] : store.collaboration.readMessages(work.collabId)
      /**
       * 历史分块的**必达发送**——连接层在欠账超限时拒发（backpressure，「产生侧下次
       * 重试或降级」）；历史是重建的**必达面**：丢一帧＝外壳重建永远挂起（接回只见
       * 「已切到」不见记录）。故这里退避重试，等对端把欠账读走；连接已关才放弃。
       */
      const send = async (done: boolean): Promise<void> => {
        for (let attempt = 0; ; attempt += 1) {
          if (conn.link.closed) return
          const delivered = conn.link.send({
            t: 'ev', gen: null, event: {
              id: 0, turn: null, at: now(), session, kind: 'session.history',
              data: { session, entries, done, ...(done ? {
                timing: timing.slice(-HISTORY_META_TIMING),
                compactions: compactEvents.slice(-HISTORY_META_COMPACTIONS),
                ...(usage === undefined ? {} : { usage }),
                ...(messages.length === 0 ? {} : { messages: messages.slice(-HISTORY_META_MESSAGES) }),
                ...(timing.length > HISTORY_META_TIMING
                  || compactEvents.length > HISTORY_META_COMPACTIONS
                  || messages.length > HISTORY_META_MESSAGES
                  ? { truncated: true as const }
                  : {}),
              } : {}) },
            }
          })
          if (delivered) break
          if (attempt >= 100) return // ~3s 仍积压：放弃（连接保持，别陪葬）
          await Bun.sleep(30)
        }
        entries = []
        batchBytes = 0
      }
      /** 一条（已裁好的）条目装进当前批——装不下就先发一批。 */
      const admit = async (entry: Entry, bytes: number): Promise<void> => {
        if (entries.length > 0 && batchBytes + bytes > HISTORY_BATCH_BYTES) await send(false)
        entries.push(entry)
        batchBytes += bytes
        if (entries.length === 50) await send(false)
      }
      /** 单条过预算管线：先裁全部字段，仍装不下一批再降档，别让门面来砍。 */
      const fit = (raw: Entry): { readonly entry: Entry; readonly bytes: number } => {
        // 编辑补丁只供原生 Diff 展示，不能占用终端工具输出的预算。
        if (raw.kind === 'tool-result' && raw.payload.editPatch !== undefined) {
          const { editPatch: _, ...payload } = raw.payload
          raw = { ...raw, payload }
        }
        let entry = clipEntryForWire(raw, HISTORY_ENTRY_BYTES)
        let bytes = wireBytesOf(entry)
        while (bytes > HISTORY_BATCH_BYTES) {
          const tighter = clipEntryForWire(entry, Math.max(1, Math.floor(bytes / 2)))
          const next = wireBytesOf(tighter)
          if (next >= bytes) break
          entry = tighter
          bytes = next
        }
        return { entry, bytes }
      }
      /**
       * 本地输入**并入条目流**（2026-11-24 收权）：它们本来就是转录里的用户行——
       * 事件与条目共用同一个 id 序列，按 id 归并即得原序。
       */
      const woven = localInputs.map(event => ({
        id: event.id, kind: 'user' as const, at: event.at,
        content: { text: event.data.text }, payload: { local: true as const, inputRefs: event.data.refs },
      })).sort((a, b) => a.id - b.id)
      const wove = woven[Symbol.iterator]()
      let nextInput = wove.next()
      const admitFitted = async (raw: Entry): Promise<void> => {
        const fitted = fit(raw)
        await admit(fitted.entry, fitted.bytes)
      }
      for await (const raw of readSessionDisplayHistory(store, session)) {
        if (!connections.historyCurrent(conn, revision)) return
        while (nextInput.done === false && nextInput.value.id < raw.id) { await admitFitted(nextInput.value); nextInput = wove.next() }
        await admitFitted(raw)
      }
      while (nextInput.done === false) { await admitFitted(nextInput.value); nextInput = wove.next() }
      if (connections.historyCurrent(conn, revision)) {
        // 条目与 meta 分开：先发最后一批 entries，再发空条目的 done 帧——
        // 末包再大也不会把「读完了」这件事挤掉。
        if (entries.length > 0) await send(false)
        await send(true)
        // Hydrate /goal after session.history done so switched/resumed/reconnected views get the
        // persisted goal without emitting lastVerdict (which would duplicate chat receipt lines).
        if (connections.historyCurrent(conn, revision) && conn.selectedSession === session && !conn.link.closed) {
          const goal = store.goal.getGoal(session)
          conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session, kind: 'goal.changed', data: { goal } } })
        }
        const scheduleRun = store.schedules.getRunBySession(session)
        const isUnpromotedSchedule = scheduleRun !== undefined && scheduleRun.inboxStatus !== 'promoted'
        if (!isUnpromotedSchedule) {
          const notice = ctx.reconcileNotice(workRoot(session))
          if (conn.selectedSession === session && notice?.unread) conn.link.send({ t: 'notice', notice })
        }
      }
    } catch { if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, at: now(), turn: null, session, kind: 'session.history', data: { session, entries: [], done: true, error: '无法读取会话记录' } } }) }
    finally { connections.finishHistory(conn, revision) }
  }

  async function handleReadCommand(conn: ClientConn, command: Command): Promise<boolean> {
    if (command.type === 'session.references') {
      const data = await readReferenceSessions(store, command).catch((error: unknown) => ({ requestId: command.requestId, query: command.query, offset: command.offset ?? 0, rows: [], error: String(error) }))
      if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: conn.selectedSession ?? '', kind: 'session.references', data } })
      return true
    }
    if (command.type === 'memory.read') {
      const data = await (async () => readMemory(store, command.session, await memoryWorkspace(store, command.session, command.session === undefined ? workspaceOf(loadConfig({ magic: options.magic }), conn.cwd, conn.explicitWorkspace, options.coding).roots() : []), command))().catch(error => ({ ...(command.session === undefined ? {} : { session: command.session }), workspace: [], error: String(error) }))
      if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: command.session ?? '', kind: 'memory.state', data: { requestId: command.requestId, ...data } } })
      return true
    }
    if (command.type === 'memory.source') {
      const result = await (async () => {
        const workspace = await memoryWorkspace(store, command.session, command.session === undefined ? workspaceOf(loadConfig({ magic: options.magic }), conn.cwd, conn.explicitWorkspace, options.coding).roots() : [])
        return readMemorySource(store.forWorkspace(workspace), command)
      })().then(page => ({ page }), error => ({ error: String(error) }))
      if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session: command.session ?? '', kind: 'memory.source', data: { requestId: command.requestId, ...(command.session === undefined ? {} : { session: command.session }), ...result } } })
      return true
    }
    if (command.type === 'history.read') {
      const session = command.session ?? conn.selectedSession
      if (session !== null && session !== undefined) void readHistory(conn, session)
      return true
    }
    if (command.type === 'plan.read') {
      // 计划的读侧答复——**全文、零裁剪**（2026-11-24 起计划不搭历史帧的车）。
      const session = command.session ?? conn.selectedSession
      if (session === null || session === undefined) return true
      const data = await (async () => createPlanReader({ records: store.serviceFor(session), session }).readPlan())()
        .catch(() => ({ entry: null, plan: null }))
      if (!conn.link.closed) conn.link.send({ t: 'ev', gen: null, event: { id: 0, turn: null, at: now(), session, kind: 'plan.changed', data: { requestId: command.requestId, entry: data.entry, plan: data.plan } } })
      return true
    }
    if (command.type === 'session.list') { void catalog(conn, command.archived ?? false); return true }
    if (command.type === 'schedule.list') {
      if (ctx.scheduler !== undefined) {
        try {
          ctx.scheduler.broadcastCatalog(conn, command.requestId, undefined, command.workspace)
        } catch (error) {
          if (!conn.link.closed) {
            conn.link.send({
              t: 'ev', gen: null, event: {
                id: 0, turn: null, at: now(), session: '', kind: 'schedule.catalog',
                data: {
                  ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
                  schedules: [],
                  unreadCount: store.schedules.countUnread(),
                  note: error instanceof Error ? error.message : String(error),
                },
              },
            })
          }
        }
      }
      return true
    }
    if (command.type === 'schedule.runs') {
      if (ctx.scheduler !== undefined) {
        ctx.scheduler.broadcastRuns(conn, {
          ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
          ...(command.scheduleId === undefined ? {} : { scheduleId: command.scheduleId }),
          ...(command.inboxStatus === undefined ? {} : { inboxStatus: command.inboxStatus }),
          ...(command.limit === undefined ? {} : { limit: command.limit }),
        })
      }
      return true
    }
    if (command.type === 'image.export' && (conn.target === undefined || conn.target.run.session === null || conn.readonlyObserver === true)) {
      const data = conn.selectedSession === null
        ? { blob: command.blob, problem: '当前没有活动会话，无法校验并导出原图' }
        : await readSessionImageExport({
            records: store,
            session: command.session,
            activeSession: conn.selectedSession,
            blob: command.blob,
            name: command.name,
            mime: command.mime,
          })
      if (!conn.link.closed) {
        conn.link.send({
          t: 'ev', gen: null, event: {
            id: 0, turn: null, at: now(), session: conn.selectedSession ?? '', kind: 'image.exported', data,
          },
        })
      }
      return true
    }
    if (command.type === 'git.refresh' && (conn.target === undefined || conn.target.run.session === null)) {
      await pushGitState(conn)
      return true
    }
    if (command.type === 'worktree.list' && (conn.target === undefined || conn.target.run.session === null)) {
      let primaryRoot = workspaceOf(loadConfig({ magic: options.magic }), conn.cwd, conn.explicitWorkspace).roots()[0] ?? conn.cwd
      let activeRoot = primaryRoot
      if (conn.selectedSession !== null) {
        const [row] = await store.listSessions({ ids: [conn.selectedSession] })
        if (row?.workspace !== undefined && row.workspace.length > 0) primaryRoot = row.workspace[0]!
        activeRoot = primaryRoot
        const wtId = store.worktrees.getSessionActiveWorktree(conn.selectedSession)
        const wt = wtId === null ? undefined : store.worktrees.getWorktree(wtId)
        if (wt !== undefined && wt.state === 'active' && existsSync(wt.path)) activeRoot = wt.path
      }
      try {
        const data = await ctx.worktree.list({ session: conn.selectedSession ?? '', primaryRoot, activeRoot })
        if (!conn.link.closed) {
          conn.link.send({
            t: 'ev', gen: null, event: {
              id: 0, turn: null, at: now(), session: conn.selectedSession ?? '', kind: 'worktree.catalog',
              data: {
                ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
                primaryRoot: data.primaryRoot,
                activeRoot: data.activeRoot,
                projectName: basename(data.primaryRoot) || data.primaryRoot,
                multiRepo: data.multiRepo,
                repos: data.repos,
                worktrees: data.worktrees,
              },
            },
          })
        }
      } catch (error) {
        if (!conn.link.closed) {
          conn.link.send({
            t: 'ev', gen: null, event: {
              id: 0, turn: null, at: now(), session: conn.selectedSession ?? '', kind: 'worktree.catalog',
              data: {
                ...(command.requestId === undefined ? {} : { requestId: command.requestId }),
                primaryRoot, activeRoot,
                projectName: basename(primaryRoot) || primaryRoot,
                multiRepo: false, repos: [], worktrees: [],
                error: error instanceof Error ? error.message : String(error),
              },
            },
          })
        }
      }
      return true
    }
    return false
  }

  return { catalog, pushGitState, readHistory, handleReadCommand }
}
