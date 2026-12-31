import { captureCollaborationNative, mergeCollaborationNative } from '../work-coordination-native.ts'
import { enrichNativeWork, projectWorks, sessionGit } from '../native-projection.ts'
import { runRowOf, storedRunOf } from '../facts.ts'
import { STORED_RUNS_LIMIT } from '../facts.ts'
import { readSessionCatalog } from '@magic/agent-core'
import { resolveGitObserver } from '../../coding-defaults.ts'
import { CONTROL_DIRECTORY_LIMIT, CONTROL_PREVIEW_TEXT_BYTES } from '@magic/protocol'
import { clipTextBytes } from '../wire-view.ts'
import type { StoredRun } from '../facts.ts'
import type { QuestionRequest, RunRow } from '@magic/protocol'
import type { NativeSession, NativeWork } from '@magic/protocol'
import type { ClientConn } from '../connections.ts'
import type { NativeRemoteRouter } from '../native-server.ts'
import { writeRuns } from '../run-store.ts'
import { localWorkOriginOf } from '../work-context.ts'
import {
  RUNS_PUSH_MS,
  RUNS_SAVE_MS,
  type ManagerClusterSlice,
  type ManagerCollaborationSlice,
  type ManagerConnectionsSlice,
  type ManagerExecutorsSlice,
  type ManagerLifecycleCapabilities,
  type ManagerNativeConfigSlice,
  type ManagerNoticesCapabilities,
  type ManagerPlacementCapabilities,
  type ManagerProjectionCapabilities,
  type ManagerRuntimeDepsSlice,
  type ManagerTimersSlice,
  type NativeSessionsQuery,
} from './context.ts'

export type ProjectionContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'paths' | 'now' | 'store' | 'diagnosticLog' | 'identity' | 'nodeName'>>
  & Readonly<Pick<ManagerConnectionsSlice, 'connections' | 'sessions'>>
  & Readonly<Pick<ManagerExecutorsSlice, 'executors' | 'lastRuns' | 'stopped' | 'storeClosed'>>
  & Readonly<Pick<ManagerCollaborationSlice, 'questionRequests'>>
  & Readonly<Pick<ManagerClusterSlice, 'cluster' | 'gateway' | 'remoteWorks'>>
  & Readonly<Pick<ManagerNativeConfigSlice, 'native'>>
  & Readonly<Pick<ManagerNoticesCapabilities, 'publishBackground' | 'reconcileNotice'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'liveOf'>>
  & Readonly<Pick<ManagerLifecycleCapabilities, 'workStopGeneration'>>
  & Pick<ManagerTimersSlice, 'pushTimer' | 'saveTimer'>
  & ManagerProjectionCapabilities

export type NativeSessionPageContext =
  & Readonly<Pick<ManagerRuntimeDepsSlice, 'options' | 'store'>>
  & Readonly<Pick<ManagerProjectionCapabilities, 'nativeSessions'>>
  & Readonly<Pick<ManagerPlacementCapabilities, 'liveOf'>>

/**
 * 推给窗口的运行行上限——展示用，不裁减落盘记录。
 *
 * `lastRuns` 随本进程跑过的会话增长且无淘汰；全量推送会让 welcome 与合并窗
 * `runs` 帧持续膨胀。超出上限的历史行仍可通过目录/历史查询获取，不压住控制通道。
 */
const RUNS_VIEW_LIMIT = 200

/** 运行事实与会话目录——同一份数据既推给窗口也落盘。 */
export function installProjection(ctx: ProjectionContext): () => void {
  const { options, paths, now, store, executors, lastRuns, connections, sessions, diagnosticLog, identity } = ctx
  const { clients } = connections
  const { workRoot, isArchived, canArchive } = sessions

  function rows(): readonly RunRow[] {
    const out: RunRow[] = []
    const live = new Set<string>()

    const known = (session: string): boolean =>
      ctx.storeClosed ? true : store.hasSession(session)

    for (const executor of executors) {
      if (executor.readonlyWake) continue
      const session = executor.run.session
      if (session === null || !known(session)) continue
      live.add(session)
      out.push(runRowOf(executor.run))
    }

    for (const [session, run] of lastRuns) {
      if (live.has(session) || !known(session)) continue
      out.push(runRowOf(run))
    }

    return out
  }

  /** 线上视图：有界、自由文本裁短——`rows()` 本身保持完整，内部判定不受展示上限影响。 */
  function runsView(): readonly RunRow[] {
    return rows().slice(0, RUNS_VIEW_LIMIT).map(trimRunRow)
  }

  /** 运行行的自由文本也可能很长（供应商错误、进度描述）——展示只留一段。 */
  function trimRunRow(row: RunRow): RunRow {
    return {
      ...row,
      ...(row.action === undefined ? {} : { action: clipTextBytes(row.action, CONTROL_PREVIEW_TEXT_BYTES) }),
      ...(row.progress === undefined ? {} : { progress: { ...row.progress, what: clipTextBytes(row.progress.what, CONTROL_PREVIEW_TEXT_BYTES) } }),
      ...(row.output === undefined ? {} : { output: { ...row.output, sample: clipTextBytes(row.output.sample, CONTROL_PREVIEW_TEXT_BYTES) } }),
      ...(row.reason === undefined ? {} : { reason: clipTextBytes(row.reason, CONTROL_PREVIEW_TEXT_BYTES) }),
    }
  }

  let projectionRevision = 0
  function nextRevision(): number { return ++projectionRevision }

  function pushRuns(immediate = false): void {
    if (ctx.pushTimer !== undefined) {
      if (!immediate) return
      clearTimeout(ctx.pushTimer)
      ctx.pushTimer = undefined
    }
    if (ctx.stopped) return

    if (!immediate) {
      ctx.pushTimer = setTimeout(() => {
        ctx.pushTimer = undefined
        pushRuns(true)
      }, RUNS_PUSH_MS)
      ctx.pushTimer.unref?.()
      return
    }

    ctx.native.changed()
    publishTerminalRuns()
  }

  function publishTerminalRuns(): void {
    const terminals = [...clients.values()].filter(conn => !ctx.gateway?.isRemoteTargeted(conn.id))
    if (!terminals.length) return
    for (const conn of terminals) ctx.publishBackground(conn)
    const payload = runsView()
    const revision = nextRevision()
    for (const conn of terminals) conn.link.send({ t: 'runs', revision, rows: payload })
  }

  function saveRuns(immediate = false): void {
    if (ctx.saveTimer !== undefined) {
      if (!immediate) return
      clearTimeout(ctx.saveTimer)
      ctx.saveTimer = undefined
    }

    if (!immediate) {
      ctx.saveTimer = setTimeout(() => {
        ctx.saveTimer = undefined
        try { saveRuns(true) } catch (error) { options.log?.(`运行状态保存失败：${String(error)}`); diagnosticLog.write('error', 'runs.save.failed', identity) }
      }, RUNS_SAVE_MS)
      ctx.saveTimer.unref?.()
      return
    }

    // 最近历史有界；尚未核销的责任与活执行者必须全部保留。
    const history: StoredRun[] = []
    const outstanding: StoredRun[] = []
    for (const run of lastRuns.values()) {
      const one = storedRunOf(run)
      if (one !== undefined) (run.ended === undefined || run.reclaimPending || run.reclaimNote !== undefined ? outstanding : history).push(one)
    }
    for (const executor of executors) {
      if (executor.readonlyWake) continue
      const one = storedRunOf(executor.run)
      if (one !== undefined) outstanding.push(one)
    }
    writeRuns(paths, [...history.slice(-STORED_RUNS_LIMIT), ...outstanding], now(), store)
  }

  /** 连接真源仍是 clients；执行者结束不影响正在查看该会话的终端。 */
  function terminalClients(session: string): ClientConn[] {
    const origin = store.collaboration.collabForSession(session)?.collabId ?? session
    return [...clients.values()].filter(conn => !conn.link.closed &&
      (conn.selectedSession !== null && workRoot(conn.selectedSession) === origin))
  }

  function pendingQuestionsByRoot(): Map<string, { readonly action: string; readonly question: QuestionRequest }> {
    const map = new Map<string, { readonly action: string; readonly question: QuestionRequest }>()
    for (const q of ctx.questionRequests.values()) {
      const rawSession = q.executor.run.session
      if (rawSession == null) continue
      map.set(workRoot(rawSession), {
        action: q.kind === 'secret-auth'
          ? '等待 sudo 认证'
          : q.question.title.startsWith('确认定时任务：')
            ? '等待确认定时任务'
            : '等待确认开工',
        question: q.question,
      })
    }
    return map
  }

  const currentLocalOrigin = () => localWorkOriginOf({
    identity: { ...identity, nodeId: identity.nodeId ?? ctx.cluster?.getSelfNodeId() },
    nodeName: ctx.nodeName ?? 'magic-node',
    base: options.magic.base,
    isRemote: false,
  })

  async function localNativeWorks(): Promise<readonly NativeWork[]> {
    const metadata = await store.listSessions({ archived: false, kinds: ['user', 'worker'] })
    const hiddenScheduleSessions = new Set(store.schedules.unpromotedScheduleSessionIds())
    const scheduled = new Map(store.schedules.running().filter(run => hiddenScheduleSessions.has(run.sessionId)).map(run => [run.sessionId, run]))
    for (const id of scheduled.keys()) hiddenScheduleSessions.delete(id)
    const allGroups = captureCollaborationNative(store.collaboration, metadata.map(session => session.id))
    for (const notice of store.attention.list()) ctx.reconcileNotice(notice.session)
    const runs = rows()
    const pendingQuestions = pendingQuestionsByRoot()
    const candidates = [...new Set([
      ...runs.filter(run => run.holds).map(run => run.session),
      ...mergeCollaborationNative([], allGroups).filter(work => work.affected).map(work => work.session),
      // 目录上限只裁普通未读提醒，运行、审批和停机影响必须完整。
      ...store.attention.list({ unread: true }).slice(0, CONTROL_DIRECTORY_LIMIT).map(notice => notice.session),
      ...pendingQuestions.keys(),
      ...scheduled.keys(),
      ...[...clients.values()].flatMap(conn => conn.link.closed || conn.selectedSession === null ? [] : [conn.selectedSession]),
    ])].filter(session => !hiddenScheduleSessions.has(session))
    const snapshot = captureCollaborationNative(store.collaboration, candidates)
    const generations = new Map(snapshot.sessions.map(session => [session, ctx.workStopGeneration(workRoot(session))]))
    const works = await projectWorks(store, runs, session => generations.get(session) ?? null, {
      candidates: snapshot.sessions,
      terminalOpen: session => terminalClients(session).length > 0,
      canArchive,
      readGit: resolveGitObserver(options.coding).readContext,
      live: session => ctx.liveOf(session)?.run,
    })
    const affected = await (options.lifecycle?.affected() ?? Promise.resolve([]))
    const merged = mergeCollaborationNative(works, snapshot).map(work => {
      const q = pendingQuestions.get(work.session)
      const schedule = scheduled.get(work.session)
      return {
        ...work,
        thinking: ctx.liveOf(work.session)?.run.thinking,
        archived: isArchived(work.session),
        canArchive: !q && !schedule && canArchive(work.session),
        terminalOpen: terminalClients(work.session).length > 0,
        gen: generations.get(work.session) ?? null,
        ...(schedule ? { currentNotice: undefined, state: 'running' as const, since: schedule.startedAt, affected: true } : {}),
        ...(q === undefined ? {} : { state: 'waiting' as const, action: q.action, affected: true }),
      }
    }).filter(work => !work.archived && (work.affected || work.terminalOpen || work.currentNotice?.unread))
    const enriched = await Promise.all(
      merged.map(work => enrichNativeWork(store, work, {
        ...(pendingQuestions.get(work.session)?.question === undefined ? {} : { pendingQuestion: pendingQuestions.get(work.session)!.question }),
      })),
    )
    const origin = currentLocalOrigin()
    return [...enriched, ...affected]
      .filter(work => !hiddenScheduleSessions.has(work.session))
      .map((work) => ({ ...work, origin: work.origin ?? origin }))
  }

  async function nativeWorks(): Promise<readonly NativeWork[]> {
    const [local, remote] = [await localNativeWorks(), ctx.remoteWorks?.getRemoteWorks() ?? []]
    return [...local, ...remote]
  }

  async function sessionStates(query: NativeSessionsQuery) {
    // 默认目录仅列出用户主会话（排除 worker 与未晋升定时任务）；按显式 ids 精确查询时保持直达。
    const metadata = await store.listSessions({
      archived: query.archived ?? false,
      ...(query.ids === undefined ? { kinds: ['user'] as const } : { ids: query.ids }),
      ...(query.workspace === undefined ? {} : { workspace: query.workspace }),
    })
    const roots = metadata
      .filter(session => workRoot(session.id) === session.id)
      .map(session => session.id)
    const catalog = await readSessionCatalog(store, undefined, { ids: roots })
    const runs = rows()
    const pendingQuestions = pendingQuestionsByRoot()
    const snapshot = captureCollaborationNative(store.collaboration, catalog.map(s => s.id))
    const summaries = new Map(catalog.map(session => [session.id, session]))
    const raw: NativeWork[] = snapshot.sessions.map(session => {
      const s = summaries.get(session)
      const run = runs.find(r => r.session === session)
      return {
        session, title: s?.title ?? '未命名工作', workspace: s?.workspace ?? run?.workspace ?? [], archived: isArchived(session),
        canArchive: canArchive(session), terminalOpen: terminalClients(session).length > 0,
        background: run?.backgroundUnknown ? undefined : run?.background ?? 0,
        state: run?.state ?? 'idle', since: run?.since ?? s?.at ?? 0, gen: null, affected: run?.holds ?? false,
        ...(run?.reason === undefined ? {} : { reason: run.reason }),
      }
    })
    const states = new Map(mergeCollaborationNative(raw, snapshot).map(w => [w.session, w]))
    return { catalog, states, pendingQuestions }
  }

  ctx.inspectWork = async session => {
    const root = workRoot(session)
    const { states, pendingQuestions } = await sessionStates({ ids: [root], archived: isArchived(root) })
    const work = states.get(root)
    if (!work) return undefined
    const pending = pendingQuestions.get(root)
    return enrichNativeWork(store, {
      ...work,
      gen: ctx.workStopGeneration(root),
      origin: currentLocalOrigin(),
      git: sessionGit(store, root, work.workspace, resolveGitObserver(options.coding).readContext, ctx.liveOf(root)?.run),
      currentNotice: ctx.reconcileNotice(root),
      affected: !!pending || (!work.archived && !work.canArchive),
      ...(pending && { action: pending.action, state: 'waiting', canArchive: false }),
    }, { pendingQuestion: pending?.question })
  }

  async function nativeSessions(query: NativeSessionsQuery): Promise<readonly NativeSession[]> {
    const { catalog, states, pendingQuestions } = await sessionStates(query)
    const attention = new Set(query.archived ? [] : catalog.filter(session => pendingQuestions.has(session.id) || states.get(session.id)?.affected || terminalClients(session.id).length > 0 || ctx.reconcileNotice(session.id)?.unread).map(session => session.id))
    const origin = currentLocalOrigin()
    const needle = query.search?.toLocaleLowerCase()
    return catalog.filter(s => workRoot(s.id) === s.id && (!needle ||
      s.title?.toLocaleLowerCase().includes(needle) || s.workspace?.some(path => path.toLocaleLowerCase().includes(needle))
    )).map(s => {
      const work = states.get(s.id)!
      const q = pendingQuestions.get(s.id)
      return {
        ...s,
        origin,
        background: work.background,
        state: q !== undefined ? ('waiting' as const) : work.state,
        canArchive: !q && work.canArchive,
        terminalOpen: work.terminalOpen,
        ...(work.reason === undefined ? {} : { reason: work.reason }),
      }
    }).sort((left, right) => {
      const priority = Number(attention.has(right.id)) - Number(attention.has(left.id))
      return priority || right.at - left.at || left.id.localeCompare(right.id)
    })
  }

  ctx.rows = rows
  ctx.runsView = runsView
  ctx.currentRevision = () => projectionRevision
  ctx.pushRuns = pushRuns
  ctx.saveRuns = saveRuns
  ctx.terminalClients = terminalClients
  ctx.localNativeWorks = localNativeWorks
  ctx.nativeWorks = nativeWorks
  ctx.nativeSessions = nativeSessions
  return publishTerminalRuns
}

/** 终端目录不需要分支名。聚合分页后只读取本机返回行，远端已在所属节点读取。 */
export async function nativeSessionPage(ctx: NativeSessionPageContext, query: NativeSessionsQuery, peers: readonly ReturnType<NativeRemoteRouter['sessions']>[] = []) {
  const [local, pages] = await Promise.all([ctx.nativeSessions(query), Promise.allSettled(peers)])
  const available = pages.flatMap(page => page.status === 'fulfilled' ? [page.value] : [])
  const remote = available.flatMap(page => page.sessions ?? [])
  const total = available.reduce((sum, page) => sum + (page.total ?? page.sessions?.length ?? 0), local.length)
  const partial = query.search && pages.some(page => page.status === 'rejected' || page.value.error)
  const priority = (s: NativeSession) => query.archived ? 0 : Number(s.terminalOpen || !s.canArchive || s.state !== 'idle')
  const rows = remote.length
    ? [...local, ...remote].sort((a, b) => priority(b) - priority(a) || b.at - a.at || a.id.localeCompare(b.id))
    : local
  const readGit = resolveGitObserver(ctx.options.coding).readContext
  const sessions = rows.slice(0, CONTROL_DIRECTORY_LIMIT).map(row => row.origin?.isRemote ? row : {
    ...row, git: sessionGit(ctx.store, row.id, row.workspace ?? [], readGit, ctx.liveOf(row.id)?.run),
  })
  return {
    sessions,
    ...(partial ? { error: '部分节点未能完成搜索' } : {}),
    ...(total > sessions.length ? { total, truncated: true as const } : {}),
  }
}
