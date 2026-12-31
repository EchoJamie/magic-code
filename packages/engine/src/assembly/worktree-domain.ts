/** Worktree 隔离、活跃目录追踪、仲裁转发与目录命令 —— 装配的工作树域。 */
import type {
  BackgroundView,
  EventDataOf,
  EventKind,
  KernelEvent,
  MagicHome,
  SessionId,
  Timestamp,
  WorktreeOperation,
  WorktreeOperationReply,
} from '@magic/protocol'
import type {
  EventSink,
  WorkspaceIsolation,
  WorkspaceResolver,
} from '@magic/agent-core'
import { existsSync } from 'node:fs'
import { basename, sep } from 'node:path'
import { FALLBACK_WORKSPACE_ISOLATION, type CodingInjection } from '../coding-defaults.ts'
import type { RecordsStore } from '../data/index.ts'
import type { AgentSession } from './agent-assembly/session.ts'
import type { WorktreeArbitrator } from './types.ts'

type WorktreeRunner = (session: SessionId, request: WorktreeOperation) => Promise<WorktreeOperationReply>

type WorktreeContext = {
  readonly workspace: WorkspaceResolver
  readonly baseIsolation: WorkspaceIsolation
  readonly runWorktreeOp: WorktreeRunner
  readonly activeRoots: ActiveRootTracker
  readonly backgroundViews: ReadonlyMap<SessionId, BackgroundView>
  readonly sink: EventSink
  readonly getChain: () => AgentSession | undefined
  readonly getSessionChain: (session: SessionId) => AgentSession | undefined
  readonly stampOrEphemeral: <K extends EventKind>(kind: K, data: EventDataOf[K]) => KernelEvent
  readonly emitGitState: (force?: boolean) => void
}

export type ActiveRootTracker = {
  readonly current: (sid?: SessionId) => string | undefined
  readonly set: (sid: SessionId, root: string | null) => void
}

export function createActiveRootTracker(deps: {
  readonly startup: SessionId | undefined
  readonly savedWorktreePath: string | undefined
  readonly explicitActiveRoot: string | undefined
  readonly getActiveSessionId: () => SessionId | undefined
}): ActiveRootTracker {
  const activeRoots = new Map<SessionId, string | null>()
  return {
    current: (sid: SessionId | undefined = deps.getActiveSessionId()): string | undefined => {
      if (sid !== undefined) {
        const tracked = activeRoots.get(sid)
        if (tracked !== undefined) return tracked ?? undefined
      }
      const candidate =
        deps.explicitActiveRoot ??
        (sid === undefined || sid === deps.startup ? deps.savedWorktreePath : undefined)
      return candidate !== undefined && existsSync(candidate) ? candidate : undefined
    },
    set: (sid, root) => {
      activeRoots.set(sid, root)
    },
  }
}

export type WorktreeDomainDeps = {
  readonly magic: MagicHome
  readonly now: () => Timestamp
  readonly codingInjection: CodingInjection
  readonly workspace: WorkspaceResolver
  readonly worktreeStore: RecordsStore['worktrees']
  readonly arbitrator: WorktreeArbitrator | undefined
  readonly activeRoots: ActiveRootTracker
  readonly sink: EventSink
  readonly getChain: () => AgentSession | undefined
  readonly getSessionChain: (session: SessionId) => AgentSession | undefined
  readonly stampOrEphemeral: <K extends EventKind>(kind: K, data: EventDataOf[K]) => KernelEvent
  readonly emitGitState: (force?: boolean) => void
}

export type WorktreeDomain = {
  readonly currentActiveRoot: (sid?: SessionId) => string | undefined
  readonly recordBackgroundView: (session: SessionId, view: BackgroundView) => void
  readonly createSessionIsolation: (session: SessionId) => WorkspaceIsolation
  readonly listWorktrees: (requestId?: string) => Promise<void>
  readonly leaveWorktree: (targetSession?: SessionId) => Promise<void>
  readonly reconcileStartupWorktree: (startup: SessionId) => Promise<string | undefined>
  readonly emitFallbackCatalog: (fallbackNotice: string) => void
}

function createWorktreeRunner(
  baseIsolation: WorkspaceIsolation,
  arbitrator: WorktreeArbitrator | undefined,
): WorktreeRunner {
  return async (session, request) => {
    if (arbitrator !== undefined) return arbitrator(session, request)
    try {
      switch (request.action) {
        case 'list':
          return { ok: true, list: await baseIsolation.list(request) }
        case 'create':
          return baseIsolation.create
            ? { ok: true, mutation: await baseIsolation.create(request.input) }
            : { ok: false, reason: '当前运行环境不支持新建 worktree' }
        case 'switch':
          return baseIsolation.switchTo
            ? { ok: true, mutation: await baseIsolation.switchTo(request.input) }
            : { ok: false, reason: '当前运行环境不支持切换 worktree' }
        case 'leave':
          return baseIsolation.leave
            ? { ok: true, mutation: await baseIsolation.leave(request.input) }
            : { ok: false, reason: '当前运行环境不支持离开 worktree' }
        case 'remove':
          return baseIsolation.remove
            ? { ok: true, mutation: await baseIsolation.remove(request.input) }
            : { ok: false, reason: '当前运行环境不支持移除 worktree' }
        case 'reconcile':
          return { ok: true, reconcile: await baseIsolation.reconcileSession(request) }
      }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }
}

function backgroundCommandsInside(backgroundViews: ReadonlyMap<SessionId, BackgroundView>, dir: string) {
  const prefix = dir.endsWith(sep) ? dir : dir + sep
  return [...backgroundViews.values()].flatMap(view =>
    view.commands.filter(r => r.cwd !== undefined && (r.cwd === dir || r.cwd.startsWith(prefix))),
  )
}

function emptyWorktreeCatalog(
  primaryRoot: string,
  activeRoot: string,
  extra: { readonly requestId?: string; readonly note?: string; readonly error?: string },
): EventDataOf['worktree.catalog'] {
  return {
    ...(extra.requestId === undefined ? {} : { requestId: extra.requestId }),
    primaryRoot,
    activeRoot,
    projectName: basename(primaryRoot) || primaryRoot,
    multiRepo: false,
    repos: [],
    worktrees: [],
    ...(extra.note === undefined ? {} : { note: extra.note }),
    ...(extra.error === undefined ? {} : { error: extra.error }),
  }
}

function buildSessionIsolation(ctx: WorktreeContext, session: SessionId): WorkspaceIsolation {
  const { baseIsolation, runWorktreeOp, activeRoots, backgroundViews, emitGitState } = ctx

  return {
    promptInfo: (info) => baseIsolation.promptInfo(info),
    async reconcileSession(req) {
      const reply = await runWorktreeOp(session, { action: 'reconcile', ...req })
      if (!reply.ok || reply.reconcile === undefined) {
        return { activeRoot: req.primaryRoot, worktreeId: null, git: null }
      }
      activeRoots.set(session, reply.reconcile.activeRoot === req.primaryRoot ? null : reply.reconcile.activeRoot)
      return reply.reconcile
    },
    async list(req) {
      const reply = await runWorktreeOp(session, { action: 'list', ...req })
      if (!reply.ok || reply.list === undefined) throw new Error(reply.ok ? 'worktree.list 应答缺数据' : reply.reason)
      return reply.list
    },
    async create(req) {
      const reply = await runWorktreeOp(session, { action: 'create', input: req })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        const next = reply.mutation.activeRoot ?? req.primaryRoot
        activeRoots.set(session, next === req.primaryRoot ? null : next)
        emitGitState(true)
      }
      return reply.mutation
    },
    async switchTo(req) {
      const prevRoot = activeRoots.current() ?? req.primaryRoot
      const reply = await runWorktreeOp(session, { action: 'switch', input: req })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        const next = reply.mutation.activeRoot ?? req.primaryRoot
        activeRoots.set(session, next === req.primaryRoot ? null : next)
        emitGitState(true)
        if (prevRoot !== req.primaryRoot && next !== prevRoot && !reply.mutation.warning) {
          const bgs = backgroundCommandsInside(backgroundViews, prevRoot)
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
    async leave(req) {
      const prevRoot = activeRoots.current() ?? req.primaryRoot
      const reply = await runWorktreeOp(session, { action: 'leave', input: req })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        activeRoots.set(session, null)
        emitGitState(true)
        if (prevRoot !== req.primaryRoot && !reply.mutation.warning) {
          const bgs = backgroundCommandsInside(backgroundViews, prevRoot)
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
    async remove(req) {
      const primaryRoot = req.primaryRoot
      const activeRoot = activeRoots.current() ?? primaryRoot
      const target = req.target ?? activeRoot
      const runningBackgrounds = [...backgroundViews.values()].flatMap(view =>
        view.commands
          .filter((r): r is typeof r & { readonly cwd: string } => r.cwd !== undefined)
          .map(r => ({ id: r.id, command: r.command, cwd: r.cwd })),
      )
      const reply = await runWorktreeOp(session, {
        action: 'remove',
        input: {
          ...req,
          target,
          ...(runningBackgrounds.length > 0 ? { runningBackgrounds } : {}),
        },
      })
      if (!reply.ok || reply.mutation === undefined) return { ok: false, error: reply.ok ? '操作失败' : reply.reason }
      if (reply.mutation.ok) {
        const next = reply.mutation.activeRoot ?? primaryRoot
        activeRoots.set(session, next === primaryRoot ? null : next)
        emitGitState(true)
      }
      return reply.mutation
    },
  }
}

async function listWorktrees(ctx: WorktreeContext, requestId?: string): Promise<void> {
  const primaryRoot = ctx.workspace.defaultRoot()
  const activeRoot = ctx.activeRoots.current() ?? primaryRoot
  const sid = ctx.getChain()?.session
  const reply = sid === undefined
    ? { ok: true as const, list: await ctx.baseIsolation.list({ session: '', primaryRoot, activeRoot }) }
    : await ctx.runWorktreeOp(sid, { action: 'list', session: sid, primaryRoot, activeRoot })
  if (!reply.ok || reply.list === undefined) {
    ctx.sink.emit(ctx.stampOrEphemeral('worktree.catalog', emptyWorktreeCatalog(primaryRoot, activeRoot, {
      ...(requestId === undefined ? {} : { requestId }),
      error: reply.ok ? '读取 worktree 清单失败' : reply.reason,
    })))
    return
  }
  ctx.sink.emit(ctx.stampOrEphemeral('worktree.catalog', {
    ...(requestId === undefined ? {} : { requestId }),
    primaryRoot: reply.list.primaryRoot,
    activeRoot: reply.list.activeRoot,
    projectName: basename(reply.list.primaryRoot) || reply.list.primaryRoot,
    multiRepo: reply.list.multiRepo,
    repos: reply.list.repos,
    worktrees: reply.list.worktrees,
  }))
}

async function leaveWorktree(ctx: WorktreeContext, targetSession?: SessionId): Promise<void> {
  const primaryRoot = ctx.workspace.defaultRoot()
  const sid = targetSession ?? ctx.getChain()?.session ?? ''
  if (sid === '') {
    ctx.getChain()?.setActiveRoot(null)
    ctx.emitGitState(true)
    ctx.sink.emit(ctx.stampOrEphemeral('worktree.catalog', emptyWorktreeCatalog(primaryRoot, primaryRoot, {
      note: `当前未在会话中，活跃目录位于主工作区：${primaryRoot}`,
    })))
    return
  }
  const prevRoot = ctx.activeRoots.current() ?? primaryRoot
  const reply = await ctx.runWorktreeOp(sid, {
    action: 'leave',
    input: { session: sid, primaryRoot, workRoot: sid },
  })
  if (!reply.ok || reply.mutation === undefined || !reply.mutation.ok) {
    const error = !reply.ok ? reply.reason : (reply.mutation?.error ?? '离开 worktree 失败')
    ctx.sink.emit(ctx.stampOrEphemeral('worktree.catalog', emptyWorktreeCatalog(primaryRoot, prevRoot, { error })))
    return
  }
  ctx.activeRoots.set(sid, null)
  ctx.getSessionChain(sid)?.setActiveRoot(null)
  ctx.emitGitState(true)
  const bgs = prevRoot !== primaryRoot ? backgroundCommandsInside(ctx.backgroundViews, prevRoot) : []
  const note = bgs.length > 0
    ? `已退出 worktree 并回到主工作区：${primaryRoot}（提醒：旧树 ${prevRoot} 尚有后台命令 ${bgs.map(b => b.id).join('、')} 在运行）`
    : reply.mutation.warning
      ? `已退出 worktree 并回到主工作区：${primaryRoot}（${reply.mutation.warning}）`
      : `已退出 worktree，当前活跃目录已回到主工作区：${primaryRoot}`
  ctx.sink.emit(ctx.stampOrEphemeral('worktree.catalog', emptyWorktreeCatalog(primaryRoot, primaryRoot, { note })))
}

async function reconcileStartupWorktree(ctx: WorktreeContext, startup: SessionId): Promise<string | undefined> {
  const primaryRoot = ctx.workspace.defaultRoot()
  const rec = await ctx.runWorktreeOp(startup, { action: 'reconcile', session: startup, primaryRoot })
  if (!rec.ok || rec.reconcile === undefined) return undefined
  const next = rec.reconcile.activeRoot
  if (next !== primaryRoot) {
    ctx.activeRoots.set(startup, next)
    const target = ctx.getSessionChain(startup)
    if (target !== undefined) {
      try {
        target.setActiveRoot(next)
      } catch {
        target.setActiveRoot(null)
        ctx.activeRoots.set(startup, null)
      }
    }
  }
  return rec.reconcile.fallbackReason
}

function emitFallbackCatalog(ctx: WorktreeContext, fallbackNotice: string): void {
  const current = ctx.getChain()
  if (current === undefined) return
  const primaryRoot = ctx.workspace.defaultRoot()
  const activeRoot = ctx.activeRoots.current() ?? primaryRoot
  ctx.sink.emit(current.stamper.stamp('worktree.catalog', emptyWorktreeCatalog(primaryRoot, activeRoot, {
    note: fallbackNotice,
  })))
}

export function createWorktreeDomain(deps: WorktreeDomainDeps): WorktreeDomain {
  const baseIsolation: WorkspaceIsolation =
    deps.codingInjection.workspaceIsolation ??
    deps.codingInjection.createWorkspaceIsolation?.({
      magicBase: deps.magic.base,
      store: deps.worktreeStore,
      now: deps.now,
    }) ??
    FALLBACK_WORKSPACE_ISOLATION

  const backgroundViews = new Map<SessionId, BackgroundView>()
  const ctx: WorktreeContext = {
    workspace: deps.workspace,
    baseIsolation,
    runWorktreeOp: createWorktreeRunner(baseIsolation, deps.arbitrator),
    activeRoots: deps.activeRoots,
    backgroundViews,
    sink: deps.sink,
    getChain: deps.getChain,
    getSessionChain: deps.getSessionChain,
    stampOrEphemeral: deps.stampOrEphemeral,
    emitGitState: deps.emitGitState,
  }

  return {
    currentActiveRoot: deps.activeRoots.current,
    recordBackgroundView: (session, view) => { backgroundViews.set(session, view) },
    createSessionIsolation: (session) => buildSessionIsolation(ctx, session),
    listWorktrees: (requestId) => listWorktrees(ctx, requestId),
    leaveWorktree: (targetSession) => leaveWorktree(ctx, targetSession),
    reconcileStartupWorktree: (startup) => reconcileStartupWorktree(ctx, startup),
    emitFallbackCatalog: (fallbackNotice) => emitFallbackCatalog(ctx, fallbackNotice),
  }
}
