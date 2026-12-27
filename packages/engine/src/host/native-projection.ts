import type {
  GitContext,
  NativeGitContext,
  NativeGoalSummary,
  NativePendingQuestion,
  NativePlanSummary,
  NativeWork,
  RunRow,
} from '@magic/protocol'
import { CONTROL_PREVIEW_TEXT_BYTES } from '@magic/protocol'
import { readSessionCatalog } from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { existsSync } from 'node:fs'
import { boardDiagram } from './rich-diagram.ts'
import { clipTextBytes } from './wire-view.ts'

export type ProjectionOptions = {
  readonly candidates: readonly string[]
  readonly terminalOpen: (session: string) => boolean
  readonly canArchive: (session: string) => boolean
  readonly readGit?: (dir: string) => GitContext | null
  readonly live?: (session: string) => { git?: NativeGitContext | null } | undefined
}

export type EnrichNativeWorkOptions = {
  readonly pendingQuestion?: NativePendingQuestion
}

export function sessionGit(
  store: RecordsStore, session: string, workspace: readonly string[],
  readGit: (dir: string) => GitContext | null, live?: { git?: NativeGitContext | null },
): NativeGitContext | undefined {
  const id = store.worktrees.getSessionActiveWorktree(session)
  const wt = id === null ? undefined : store.worktrees.getWorktree(id)
  const dir = live?.git?.path ?? (wt?.state === 'active' && existsSync(wt.path) ? wt.path : workspace[0])
  if (dir === undefined) return undefined
  const git = readGit(dir)
  const context = git && { branch: git.branch, shortSha: git.shortSha, repoName: git.repoName, isWorktree: git.isWorktree, path: dir }
  if (live) live.git = context
  return context ?? undefined
}

/** 富化单条工作投影：挂载成员耗时、/goal、PlanNote、挂起 question 与排队数。 */
export async function enrichNativeWork(
  store: RecordsStore,
  work: NativeWork,
  options?: EnrichNativeWorkOptions,
): Promise<NativeWork> {
  const session = work.session
  let members = work.members
  if (members) {
    const timings = store.readMemberTimings(session)
    members = members.map(member => {
      const timing = timings.get(member.session)
      if (!timing) return member
      return {
        ...member,
        elapsedMs: timing.elapsedMs,
        ...(member.state === 'running' && timing.activeSince !== null ? { activeSince: timing.activeSince } : {}),
      }
    })
  }

  let goalSummary: NativeGoalSummary | undefined = work.goal
  const rawGoal = store.goal.getGoal(session)
  if (rawGoal !== null) {
    goalSummary = {
      text: rawGoal.text,
      setAt: rawGoal.setAt,
      status: rawGoal.status,
      elapsedMs: rawGoal.elapsedMs,
      activeSince: rawGoal.activeSince,
      verdicts: store.goal.verdictsSince(session, rawGoal.setAt),
    }
  }

  let planSummary: NativePlanSummary | undefined = work.plan
  const planSnapshot = store.readPlan(session)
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
    ...(work.board && { board: { ...work.board, diagram: boardDiagram(work.board.tasks) } }),
    ...(members === undefined ? {} : { members }),
    ...(goalSummary === undefined ? {} : { goal: goalSummary }),
    ...(planSummary === undefined ? {} : { plan: planSummary }),
    ...(options?.pendingQuestion === undefined ? {} : { pendingQuestion: options.pendingQuestion }),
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
  const facts = new Map(candidates.map(session => [session, {
    gen: generation(session),
    terminalOpen: options?.terminalOpen(session) ?? false,
    canArchive: options?.canArchive(session) ?? false,
  }]))
  const notices = new Map(store.attention.list({ sessions: candidates }).map(notice => [notice.session, notice]))
  const sessions = await readSessionCatalog(store, undefined, { ids: candidates, archived: false })
  return sessions.map((session): NativeWork => {
    const run = bySession.get(session.id)
    const state = facts.get(session.id)!
    const notice = notices.get(session.id)
    const workspace = session.workspace ?? run?.workspace ?? []
    const git = options?.readGit && sessionGit(store, session.id, workspace, options.readGit, options.live?.(session.id))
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
