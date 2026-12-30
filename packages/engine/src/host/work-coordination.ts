import type {
  AgentModelConfig,
  CollabMember,
  CollaborationCommand,
  CollaborationId,
  CollaborationMemberView,
  CollaborationUsage,
  CollaborationView,
  MagicConfig,
  ModelUsage,
  RunRow,
  SessionId,
  Timestamp,
  UserInput,
  WorkCoordinationReply,
  WorkCoordinationRequest,
} from '@magic/protocol'
import type { RecordsStore } from '../data/index.ts'
import { createCollaborationActions } from '../actions/work-coordination.ts'
import type { EndKind } from './facts.ts'
import { mergeMemberState } from './work-coordination-native.ts'

export type ManagedCollaborationHost = {
  readonly store: RecordsStore
  readonly now: () => Timestamp
  readonly loadConfig: (session: SessionId) => Promise<MagicConfig | undefined>
  readonly newSession: (input: { readonly originSession: SessionId; readonly at: Timestamp }) => Promise<SessionId>
  readonly currentSessionModel?: (session: SessionId) => AgentModelConfig | undefined | Promise<AgentModelConfig | undefined>
  readonly resolveModel: (input: {
    readonly session: SessionId
    readonly defaults?: AgentModelConfig
    readonly role?: import('@magic/protocol').AgentRoleConfig
    readonly roleName?: string
    readonly config?: import('@magic/protocol').ModelSwitchRequest
  }) => Promise<AgentModelConfig>
  readonly primaryRootOf: (session: SessionId) => string | undefined | Promise<string | undefined>
  readonly createWorktree?: (input: {
    readonly session: SessionId
    readonly primaryRoot: string
    readonly branch: string
  }) => Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string }>
  readonly removeWorktree?: (input: {
    readonly session: SessionId
    readonly primaryRoot: string
    readonly target: string
  }) => Promise<unknown>
  readonly memberRun: (session: SessionId) => RunRow | undefined
  /** 判断该会话当前是否有尚未结束的活执行者（区别于 lastRuns 中的历史行）。 */
  readonly hasLiveRun?: (session: SessionId) => boolean
  readonly start: (member: CollabMember) => void
  readonly wake: (session: SessionId) => void
  readonly input: (session: SessionId, input: UserInput) => void
  readonly configureExecutor: (session: SessionId, model: AgentModelConfig) => Promise<AgentModelConfig | undefined>
  readonly stopExecutor: (session: SessionId, reason: string) => Promise<void>
  readonly notify: (
    session: SessionId,
    kind: 'done' | 'failed',
    group: string,
    detail?: string,
    source?: { readonly session: SessionId; readonly event?: number; readonly entry?: number },
  ) => void
  readonly changed: () => void
  readonly accepting: () => boolean
  readonly log?: (line: string) => void
}

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const

function usageOf(reports: readonly ModelUsage[], calls: number): CollaborationUsage {
  const totals: Partial<Record<typeof USAGE_KEYS[number], number>> = {}
  for (const key of USAGE_KEYS) {
    if (reports.length === calls && reports.every(report => report[key] !== undefined)) {
      totals[key] = reports.reduce((sum, report) => sum + report[key]!, 0)
    }
  }
  return { calls, reportedCalls: reports.length, ...totals }
}

function sumUsage(members: readonly CollaborationUsage[]): CollaborationUsage {
  const totals: Partial<Record<typeof USAGE_KEYS[number], number>> = {}
  for (const key of USAGE_KEYS) {
    if (members.every(member => member[key] !== undefined)) {
      totals[key] = members.reduce((sum, member) => sum + member[key]!, 0)
    }
  }
  return {
    calls: members.reduce((sum, member) => sum + member.calls, 0),
    reportedCalls: members.reduce((sum, member) => sum + member.reportedCalls, 0),
    ...totals,
  }
}

export function createManagedCollaboration(host: ManagedCollaborationHost) {
  const { store, now } = host
  const records = store.collaboration
  let closing = false
  const stoppingCollabs = new Set<CollaborationId>()

  async function stopMemberExecutor(_collabId: CollaborationId, member: CollabMember): Promise<void> {
    await host.stopExecutor(member.sessionId, '被协调者停止')
  }

  const actions = createCollaborationActions({
    now,
    records,
    loadConfig: host.loadConfig,
    newSession: host.newSession,
    ...(host.currentSessionModel === undefined ? {} : { currentSessionModel: host.currentSessionModel }),
    resolveModel: host.resolveModel,
    ...(host.createWorktree === undefined ? {} : { createWorktree: host.createWorktree }),
    ...(host.removeWorktree === undefined ? {} : { removeWorktree: host.removeWorktree }),
    primaryRootOf: host.primaryRootOf,
    start: host.start,
    wake: host.wake,
    async configure(member, model) {
      const live = await host.configureExecutor(member.sessionId, model)
      return live ?? model
    },
    stopMember: stopMemberExecutor,
    changed: host.changed,
    isCollabStopping: collabId => closing || stoppingCollabs.has(collabId),
    ...(host.log === undefined ? {} : { log: host.log }),
  })

  async function memberUsageOf(sessionId: SessionId): Promise<CollaborationUsage> {
    let calls = 0
    const reports: ModelUsage[] = []
    for await (const event of store.serviceFor(sessionId).readEvents(sessionId)) {
      if (event.kind === 'model.call.start') calls++
      if (event.kind === 'model.usage') reports.push(event.data)
    }
    return usageOf(reports, calls)
  }

  async function view(session: SessionId, _selectedMember?: SessionId, note?: string): Promise<CollaborationView> {
    const found = records.collabForSession(session)
    if (found === undefined) {
      return {
        originSession: session,
        members: [],
        messages: [],
        tasks: [],
        ...(note === undefined ? {} : { note }),
      }
    }

    const { collabId } = found
    const rawMembers = records.listMembers(collabId)
    const memberUsages = await Promise.all(rawMembers.map(member => memberUsageOf(member.sessionId)))

    const members: CollaborationMemberView[] = rawMembers.map((member, index) => {
      const runtime = host.memberRun(member.sessionId)
      return {
        usage: memberUsages[index]!,
        member,
        ...(runtime === undefined ? {} : { runtime }),
        merged: mergeMemberState(member, runtime),
      }
    })

    return {
      usage: sumUsage(memberUsages),
      originSession: collabId,
      collabId,
      members,
      messages: records.readMessages(collabId),
      tasks: records.listTasks(collabId),
      ...(note === undefined ? {} : { note }),
      updatedAt: now(),
    }
  }

  function isMemberLive(session: SessionId): boolean {
    if (host.hasLiveRun !== undefined) return host.hasLiveRun(session)
    const run = host.memberRun(session)
    return run !== undefined && (run.state === 'running' || run.state === 'waiting' || run.state === 'stopping')
  }

  function resumeMember(member: CollabMember, at: Timestamp) {
    if (member.state === 'working') return member
    return records.updateMemberState(member.sessionId, { state: 'working', at, lastError: null })!
  }

  return {
    async request(actorSession: SessionId, req: WorkCoordinationRequest): Promise<WorkCoordinationReply> {
      if (closing || !host.accepting()) {
        return { ok: false, reason: '后台服务正在退出' }
      }
      const workRoot = records.collabForSession(actorSession)?.collabId ?? actorSession
      if (store.isSessionArchived(workRoot)) {
        return { ok: false, reason: '会话已归档' }
      }
      try {
        const value = await actions.handle(actorSession, req)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
      }
    },

    view,
    resumeMember,

    async command(session: SessionId, cmd: CollaborationCommand): Promise<CollaborationView> {
      if (cmd.type === 'collaboration.read') {
        return view(session, cmd.member)
      }
      const found = records.collabForSession(session)
      const workRoot = found?.collabId ?? session
      if (store.isSessionArchived(workRoot)) {
        throw new Error('会话已归档，请先恢复')
      }
      if (closing || !host.accepting()) {
        throw new Error('后台服务正在退出')
      }

      const at = now()

      switch (cmd.type) {
        case 'collaboration.input': {
          const targetSession = cmd.member ?? found?.collabId ?? session
          const targetMember = records.getMemberBySession(targetSession)
          if (targetMember) host.start(resumeMember(targetMember, at))
          host.input(targetSession, cmd.input)
          host.changed()
          return view(session, cmd.member)
        }

        case 'collaboration.stop': {
          if (found === undefined) {
            return view(session)
          }
          const members = records.listMembers(found.collabId)
          if (cmd.member !== undefined) {
            const target = members.find(m => m.name === cmd.member || m.sessionId === cmd.member)
            if (target !== undefined && target.name !== 'coordinator') {
              records.updateMemberState(target.sessionId, { state: 'stopped', at, lastError: null })
              host.changed()
              await host.stopExecutor(target.sessionId, '用户/协调者停止成员')
            }
          } else {
            stoppingCollabs.add(found.collabId)
            try {
              // 持久止动先于执行者退出等待，确保并发 spawn / 在途 board post 立刻观察到 stopped 终态。
              for (const member of members) {
                if (member.state !== 'stopped') {
                  records.updateMemberState(member.sessionId, { state: 'stopped', at, lastError: null })
                }
              }
              host.changed()
              await Promise.all(members.map(member => host.stopExecutor(member.sessionId, '停止整组协作')))
              const stragglers = records.listMembers(found.collabId).filter(m => !members.some(prev => prev.sessionId === m.sessionId))
              for (const straggler of stragglers) {
                if (straggler.state !== 'stopped') {
                  records.updateMemberState(straggler.sessionId, { state: 'stopped', at: now(), lastError: null })
                }
              }
              if (stragglers.length > 0) {
                host.changed()
                await Promise.all(stragglers.map(s => host.stopExecutor(s.sessionId, '停止整组协作')))
              }
            } finally {
              stoppingCollabs.delete(found.collabId)
            }
          }
          host.changed()
          return view(session)
        }

        case 'collaboration.configure': {
          if (found === undefined) {
            throw new Error('当前会话尚未建立协作组')
          }
          const members = records.listMembers(found.collabId)
          const target = cmd.member === undefined
            ? undefined
            : members.find(m => m.name === cmd.member || m.sessionId === cmd.member)
          if (target === undefined) {
            throw new Error('未找到要配置模型的协作成员')
          }
          if (target.name === 'coordinator') {
            throw new Error('协调者请通过 /model 调整模型')
          }
          const coordinator = members.find(m => m.name === 'coordinator')
          const defaults = target.model ?? coordinator?.model
          const resolved = await host.resolveModel({
            session: target.sessionId,
            ...(defaults === undefined ? {} : { defaults }),
            ...(target.role === undefined ? {} : { roleName: target.role }),
            config: cmd.model,
          })
          const applied = (await host.configureExecutor(target.sessionId, resolved)) ?? resolved
          records.updateMemberModel(found.collabId, target.name, applied, at)
          host.changed()
          return view(session, target.sessionId)
        }
      }
    },

    async settled(session: SessionId, turn?: number): Promise<void> {
      const found = records.collabForSession(session)
      if (found === undefined) return
      if (found.self.state === 'working' || (turn !== undefined && found.self.state !== 'stopped')) {
        records.updateMemberState(session, { state: 'waiting', at: now(), lastError: null })
        host.changed()
      }
    },

    async failed(session: SessionId, reason: string): Promise<void> {
      // 看板纯洁性硬约束：系统错误/配额耗尽/停顿绝不注入 board_messages，仅记录在成员状态与系统告警中。
      const found = records.collabForSession(session)
      if (found === undefined) return
      const at = now()
      const nextState = isMemberLive(session) ? 'waiting' : 'stopped'
      records.updateMemberState(session, { state: nextState, at, lastError: reason })
      if (found.self.name !== 'coordinator') {
        host.notify(session, 'failed', `${session}@${at}`, reason, { session })
      }
      host.changed()
    },

    async executorExited(session: SessionId, _executionId: number | string, why: string, endedKind?: EndKind): Promise<void> {
      const found = records.collabForSession(session)
      if (found === undefined) return
      const at = now()
      if (found.self.name === 'coordinator') {
        if (found.self.state === 'working') {
          records.updateMemberState(session, { state: 'waiting', at, lastError: null })
          host.changed()
        }
        return
      }
      if (found.self.state === 'stopped') return
      // Real child launchers emit generic exit reasons like '子进程退出（0）'; trust endedKind
      // whenever available so planned stops/keep-alive/shutdown never emit false failed notices.
      const abnormal = endedKind !== undefined
        ? endedKind === 'crashed'
        : !why.includes('收到停止')
          && !why.includes('用户/协调者停止')
          && !why.includes('停止整组协作')
          && !why.includes('保活宽限到期')
          && !why.includes('被协调者停止')
      records.updateMemberState(session, {
        state: 'stopped',
        at,
        lastError: abnormal ? why : null,
      })
      if (abnormal) {
        host.notify(session, 'failed', `${session}@${at}`, `执行进程已退出：${why}`, { session })
      }
      host.changed()
    },

    async recover(): Promise<readonly SessionId[]> {
      const at = now()
      const affectedRoots = new Set<SessionId>()
      const allSessions = await store.listSessions()
      for (const summary of allSessions) {
        const found = records.collabForSession(summary.id)
        if (found === undefined || found.self.state !== 'working') continue
        if (isMemberLive(summary.id)) continue
        if (found.self.name === 'coordinator') {
          records.updateMemberState(summary.id, { state: 'waiting', at, lastError: null })
        } else {
          records.updateMemberState(summary.id, { state: 'stopped', at, lastError: '后台服务已重启，成员执行已中断' })
          host.notify(summary.id, 'failed', `${summary.id}@${at}`, '因服务重启中断', { session: summary.id })
        }
        affectedRoots.add(found.collabId)
      }
      return [...affectedRoots]
    },

    changed(): void {
      host.changed()
    },

    shutdown(_why: string): void {
      closing = true
    },
  }
}
