import type {
  NativeGitContext, NativeGoalSummary, NativePendingQuestion,
  NativePlanSummary, NativeWork, RunRow,
} from '@magic/contracts'
import { CONTROL_DIRECTORY_LIMIT, CONTROL_PREVIEW_TEXT_BYTES } from '@magic/contracts'
import { createPlanReader, readSessionCatalog } from '@magic/conversation'
import type { RecordsStore } from '@magic/data'
import { readGitContext } from '@magic/resources'
import { existsSync } from 'node:fs'
import { clipTextBytes } from './wire-view.ts'
import {
  buildWorkGraphNative, captureCollaborationNative,
  collectPendingDeliveries, collectWorkNodeUsage,
} from './work-coordination-native.ts'

export type ProjectionOptions = {
  readonly candidates: readonly string[]
  readonly terminalOpen: (session: string) => boolean
  readonly canArchive: (session: string) => boolean
  readonly git?: (session: string, workspace: readonly string[]) => NativeGitContext | null | undefined
}

export type EnrichNativeWorkOptions = {
  readonly pendingQuestion?: NativePendingQuestion
}

function toNativeGit(dir: string): NativeGitContext | undefined {
  const ctx = readGitContext(dir)
  if (ctx === null) return undefined
  return {
    branch: ctx.branch,
    ...(ctx.shortSha === undefined ? {} : { shortSha: ctx.shortSha }),
    repoName: ctx.repoName,
    isWorktree: ctx.isWorktree,
    path: dir,
  }
}

/** 富化单条工作投影：挂载工作图、待认收交付、/goal、PlanNote、挂起 question 与排队数。 */
export async function enrichNativeWork(
  store: RecordsStore,
  work: NativeWork,
  options?: EnrichNativeWorkOptions,
): Promise<NativeWork> {
  const session = work.session
  const group = captureCollaborationNative(store.collaboration, [session]).groups[0]

  let workGraph = work.workGraph
  let pendingDeliveries = work.pendingDeliveries
  let members = work.members
  if (group !== undefined) {
    const nodes = store.workGraph.listNodes(group.collaboration.collaborationId)
    const usage = nodes.length === 0 ? undefined : await collectWorkNodeUsage(store, group, nodes)
    workGraph = buildWorkGraphNative(store, group, nodes, usage)
    const deliveries = collectPendingDeliveries(store, group, nodes)
    if (deliveries.length > 0) pendingDeliveries = deliveries
    if (members !== undefined && nodes.length > 0) {
      const passedSessions = new Set(
        nodes.filter(n => n.state === 'pass' && n.assignee !== undefined).map(n => n.assignee!.agentSession),
      )
      members = members.map(m => passedSessions.has(m.session) && m.state === 'idle' ? { ...m, retired: true } : m)
    }
  }

  let goalSummary: NativeGoalSummary | undefined = work.goal
  const rawGoal = store.goal.getGoal(session)
  if (rawGoal !== null) {
    goalSummary = {
      text: rawGoal.text,
      setAt: rawGoal.setAt,
      verdicts: store.goal.verdictsSince(session, rawGoal.setAt),
    }
  }

  let planSummary: NativePlanSummary | undefined = work.plan
  const planSnapshot = await createPlanReader({ records: store.serviceFor(session), session }).readPlan().catch(() => ({ entry: null, plan: null }))
  if (planSnapshot.plan !== null) {
    planSummary = {
      ...(planSnapshot.plan.goal === undefined ? {} : { goal: planSnapshot.plan.goal }),
      steps: planSnapshot.plan.steps,
      notes: planSnapshot.plan.notes,
    }
  }

  const queuedInputs = store.serviceFor(session).inputs.list().filter(r => r.state === 'pending').length

  return {
    ...work,
    ...(members === undefined ? {} : { members }),
    ...(workGraph === undefined ? {} : { workGraph }),
    ...(goalSummary === undefined ? {} : { goal: goalSummary }),
    ...(planSummary === undefined ? {} : { plan: planSummary }),
    ...(options?.pendingQuestion === undefined ? {} : { pendingQuestion: options.pendingQuestion }),
    ...(pendingDeliveries === undefined || pendingDeliveries.length === 0 ? {} : { pendingDeliveries }),
    ...(queuedInputs > 0 ? { queuedInputs } : {}),
  }
}

/** 先按 Engine 候选筛元数据，再读摘要；目录预览不会制造交互入口。 */
export async function projectWorks(
  store: RecordsStore,
  runs: readonly RunRow[],
  generation: (session: string) => number | null,
  options?: ProjectionOptions,
): Promise<readonly NativeWork[]> {
  const candidates = options?.candidates ?? runs.map(run => run.session)
  const bySession = new Map(runs.map(run => [run.session, run]))
  // 与运行事实同拍取得身份和资格，不能在异步读摘要后给旧运行换上新代次。
  const facts = new Map(candidates.map(session => [session, {
    gen: generation(session),
    terminalOpen: options?.terminalOpen(session) ?? false,
    canArchive: options?.canArchive(session) ?? false,
  }]))
  const notices = new Map(store.attention.list({ sessions: candidates }).map(notice => [notice.session, notice]))
  const sessions = (await readSessionCatalog(store, undefined, { ids: candidates, archived: false })).slice(0, CONTROL_DIRECTORY_LIMIT)
  return sessions.map((session): NativeWork => {
    const run = bySession.get(session.id)
    const state = facts.get(session.id)!
    const notice = notices.get(session.id)
    const workspace = session.workspace ?? run?.workspace ?? []
    const provided = options?.git?.(session.id, workspace)
    let fallbackDir = workspace[0]
    if (provided === undefined) {
      const wtId = store.worktrees.getSessionActiveWorktree(session.id)
      const wt = wtId === null ? undefined : store.worktrees.getWorktree(wtId)
      if (wt !== undefined && wt.state === 'active' && existsSync(wt.path)) fallbackDir = wt.path
    }
    const git = provided !== undefined ? (provided ?? undefined) : (fallbackDir === undefined ? undefined : toNativeGit(fallbackDir))
    return {
      session: session.id,
      background: run?.backgroundUnknown ? undefined : run?.background ?? 0,
      title: session.title || '未命名工作',
      workspace,
      state: run?.state ?? 'idle',
      since: run?.since ?? session.at,
      ...state,
      archived: session.archived,
      affected: run !== undefined && (['running', 'waiting', 'stopping', 'unknown'].includes(run.state) || (run.background ?? 0) > 0),
      ...(run?.backgroundWaiting ? { action: '等待后台结果' } : run?.action === undefined ? {} : { action: run.action }),
      ...(run?.reason === undefined ? {} : { reason: run.reason }),
      ...(notice === undefined ? {} : {
        currentNotice: notice.detail === undefined ? notice : {
          ...notice, detail: clipTextBytes(notice.detail, CONTROL_PREVIEW_TEXT_BYTES),
        },
      }),
      ...(git === undefined ? {} : { git }),
    }
  })
}
