import type {
  GitContext,
  NativeGitContext,
  NativeGoalSummary,
  NativePendingQuestion,
  NativePlanSummary,
  NativeWork,
  RunRow,
} from '@magic/protocol'
import { CONTROL_DIRECTORY_LIMIT, CONTROL_PREVIEW_TEXT_BYTES } from '@magic/protocol'
import { readSessionCatalog } from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { existsSync } from 'node:fs'
import { clipTextBytes } from './wire-view.ts'
import {
  buildBoardNative,
  captureCollaborationNative,
} from './work-coordination-native.ts'

export type ProjectionOptions = {
  readonly candidates: readonly string[]
  readonly terminalOpen: (session: string) => boolean
  readonly canArchive: (session: string) => boolean
  readonly git?: (session: string, workspace: readonly string[]) => NativeGitContext | null | undefined
  readonly readGit?: (dir: string) => GitContext | null
}

export type EnrichNativeWorkOptions = {
  readonly pendingQuestion?: NativePendingQuestion
}

function toNativeGit(dir: string, readGit: ((dir: string) => GitContext | null) | undefined): NativeGitContext | undefined {
  const ctx = readGit?.(dir) ?? null
  if (ctx === null) return undefined
  return {
    branch: ctx.branch,
    ...(ctx.shortSha === undefined ? {} : { shortSha: ctx.shortSha }),
    repoName: ctx.repoName,
    isWorktree: ctx.isWorktree,
    path: dir,
  }
}

/** 富化单条工作投影：挂载共享看板、/goal、PlanNote、挂起 question 与排队数。 */
export async function enrichNativeWork(
  store: RecordsStore,
  work: NativeWork,
  options?: EnrichNativeWorkOptions,
): Promise<NativeWork> {
  const session = work.session
  const group = captureCollaborationNative(store.collaboration, [session]).groups[0]
  const board = group === undefined ? work.board : buildBoardNative(store, group)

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
    ...(board === undefined ? {} : { board }),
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
    const git = provided !== undefined ? (provided ?? undefined) : (fallbackDir === undefined ? undefined : toNativeGit(fallbackDir, options?.readGit))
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
