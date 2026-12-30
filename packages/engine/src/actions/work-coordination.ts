import type {
  AgentModelConfig,
  AgentRequest,
  AgentRoleConfig,
  BoardMessage,
  BoardRequest,
  BoardTask,
  BoardTasksMutation,
  CollabMember,
  CollabWorkspaceMode,
  CollaborationId,
  MagicConfig,
  ModelSwitchRequest,
  SessionId,
  Timestamp,
  WorkCoordinationRequest,
} from '@magic/protocol'
import type {
  CollaborationRecords,
} from '@magic/agent-core'
import { isValidMemberSlug } from '@magic/agent-core'

export type CollaborationActionsDeps = {
  readonly now: () => Timestamp
  readonly records: CollaborationRecords
  readonly loadConfig: (sessionId: SessionId) => Promise<MagicConfig | undefined>
  readonly newSession: (input: { readonly originSession: SessionId; readonly at: Timestamp }) => Promise<SessionId>
  /** 读取目标会话当前实际生效的模型（活执行者 / 会话摘要），确保协调者与派生默认始终与主会话同步。 */
  readonly currentSessionModel?: (sessionId: SessionId) => AgentModelConfig | undefined | Promise<AgentModelConfig | undefined>
  readonly resolveModel: (input: {
    readonly session: SessionId
    readonly defaults?: AgentModelConfig
    readonly role?: AgentRoleConfig
    readonly roleName?: string
    readonly config?: ModelSwitchRequest
  }) => Promise<AgentModelConfig>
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
  readonly primaryRootOf?: (sessionId: SessionId) => string | undefined | Promise<string | undefined>
  readonly start: (member: CollabMember) => void
  readonly wake: (session: SessionId) => void
  readonly configure: (member: CollabMember, model: AgentModelConfig, at: Timestamp) => Promise<AgentModelConfig>
  readonly stopMember: (collabId: CollaborationId, member: CollabMember) => Promise<void>
  readonly changed?: () => void
  readonly isCollabStopping?: (collabId: CollaborationId) => boolean
  readonly log?: (line: string) => void
}

export type CollaborationActions = {
  readonly handle: (actorSession: SessionId, request: WorkCoordinationRequest) => Promise<unknown>
}

function toTasksMutation(req: Extract<BoardRequest, { readonly action: 'tasks' }>): BoardTasksMutation {
  switch (req.op) {
    case 'create':
      return { op: 'create', tasks: req.tasks }
    case 'update':
      return { op: 'update', task: req.task }
    case 'clear':
      return { op: 'clear' }
  }
}

function formatSpawnBrief(name: string, brief: string): string {
  const trimmed = brief.trim()
  const prefix = `@${name}`
  if (trimmed === prefix || trimmed.startsWith(`${prefix} `) || trimmed.startsWith(`${prefix}\n`) || trimmed.startsWith(`${prefix}\t`)) {
    return trimmed
  }
  return `${prefix} ${trimmed}`
}

export function createCollaborationActions(deps: CollaborationActionsDeps): CollaborationActions {
  const { records, now } = deps

  async function ensureActor(actorSession: SessionId, at: Timestamp): Promise<{ readonly collabId: CollaborationId; readonly self: CollabMember }> {
    const existing = records.collabForSession(actorSession)
    if (existing !== undefined) {
      if (existing.self.name === 'coordinator' && deps.currentSessionModel !== undefined) {
        const fresh = await Promise.resolve(deps.currentSessionModel(actorSession)).catch(() => undefined)
        if (fresh !== undefined && JSON.stringify(fresh) !== JSON.stringify(existing.self.model)) {
          const updated = records.updateMemberModel(existing.collabId, 'coordinator', fresh, at)
          return { collabId: existing.collabId, self: updated ?? { ...existing.self, model: fresh } }
        }
      }
      return existing
    }
    const liveModel = deps.currentSessionModel === undefined
      ? undefined
      : await Promise.resolve(deps.currentSessionModel(actorSession)).catch(() => undefined)
    const defaultModel = liveModel ?? (await deps.resolveModel({ session: actorSession }).catch(() => undefined))
    const coord = records.ensureCoordinator({
      collabId: actorSession,
      sessionId: actorSession,
      ...(defaultModel === undefined ? {} : { model: defaultModel }),
      at,
    })
    return { collabId: coord.collabId, self: coord }
  }

  async function handleAgent(
    collabId: CollaborationId,
    self: CollabMember,
    request: AgentRequest,
    at: Timestamp,
  ): Promise<unknown> {
    if (self.name !== 'coordinator') {
      throw new Error('只有协调者（coordinator）可以调用 agent 工具')
    }

    switch (request.action) {
      case 'spawn': {
        const name = request.name.trim()
        if (!isValidMemberSlug(name)) {
          throw new Error(`成员代号 "${request.name}" 不合法：不能使用 all / coordinator，且须为 1-32 位小写字母、数字、连字符或下划线`)
        }
        if (records.getMember(collabId, name) !== undefined) {
          throw new Error(`成员 @${name} 已存在；若该成员处于 waiting 状态，可通过 board(post) 发送 @${name} 唤醒复用`)
        }
        const brief = request.brief.trim()
        if (brief === '') {
          throw new Error('agent(spawn) 必须提供非空 brief')
        }
        const assertNotStopped = () => {
          const coord = records.getMember(collabId, 'coordinator')
          if (deps.isCollabStopping?.(collabId) || coord?.state === 'stopped') {
            throw new Error('协作已停止，取消派生')
          }
        }
        assertNotStopped()

        const config = request.role === undefined ? undefined : await deps.loadConfig(self.sessionId)
        const roleConfig = request.role === undefined ? undefined : config?.agentRoles?.[request.role]
        if (request.role !== undefined && roleConfig === undefined) {
          throw new Error(`未找到角色配置 "${request.role}"`)
        }

        if (request.taskId !== undefined) {
          const boundTask = records.listTasks(collabId).find(t => t.id === request.taskId)
          if (boundTask === undefined) {
            throw new Error(`任务看板中不存在任务 "${request.taskId}"，无法绑定`)
          }
        }

        const workspaceMode: CollabWorkspaceMode = request.workspace ?? 'inherit'
        const readonly = request.readonly === true
        const model = await deps.resolveModel({
          session: self.sessionId,
          ...(self.model === undefined ? {} : { defaults: self.model }),
          ...(request.role === undefined ? {} : { roleName: request.role }),
          ...(roleConfig === undefined ? {} : { role: roleConfig }),
          ...(request.model === undefined ? {} : { config: request.model }),
        })
        assertNotStopped()

        const workerSession = await deps.newSession({ originSession: collabId, at })
        assertNotStopped()
        let worktreePath: string | undefined
        let createdWorktree: { readonly primaryRoot: string; readonly path: string } | undefined
        if (workspaceMode === 'worktree') {
          if (deps.createWorktree === undefined) {
            throw new Error('当前宿主环境不支持为成员创建独立 worktree')
          }
          const primaryRoot = await deps.primaryRootOf?.(collabId)
          if (primaryRoot === undefined) {
            throw new Error('当前会话缺少主工作区，无法创建独立 worktree')
          }
          const branch = `swarm/${name}-${workerSession.slice(0, 8)}`
          const wt = await deps.createWorktree({ session: workerSession, primaryRoot, branch })
          if (!wt.ok) {
            throw new Error(`为成员 @${name} 创建 worktree 失败：${wt.reason}`)
          }
          worktreePath = wt.path
          createdWorktree = { primaryRoot, path: wt.path }
        }
        let worker: CollabMember
        try {
          assertNotStopped()
          worker = records.registerWorker({
            collabId,
            name,
            sessionId: workerSession,
            ...(request.role === undefined ? {} : { role: request.role }),
            workspaceMode,
            ...(worktreePath === undefined ? {} : { worktreePath }),
            model,
            readonly,
            ...(request.taskId === undefined ? {} : { taskId: request.taskId }),
            at,
          })
        } catch (error) {
          if (createdWorktree !== undefined && deps.removeWorktree !== undefined) {
            await deps.removeWorktree({
              session: workerSession,
              primaryRoot: createdWorktree.primaryRoot,
              target: createdWorktree.path,
            }).catch((rollbackError) => {
              deps.log?.(`回滚成员 @${name} worktree 失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
            })
          }
          throw error
        }

        if (request.taskId !== undefined) {
          records.mutateTasks(collabId, {
            op: 'update',
            task: { id: request.taskId, owner: name, status: 'in_progress' },
          }, at)
        }

        const message: BoardMessage = records.postMessage({
          collabId,
          sender: 'coordinator',
          content: formatSpawnBrief(name, brief),
          at,
        })

        deps.start(worker)
        deps.wake(worker.sessionId)
        deps.changed?.()

        return { member: worker, message }
      }

      case 'status': {
        return {
          collabId,
          members: records.listMembers(collabId),
          tasks: records.listTasks(collabId),
        }
      }

      case 'model': {
        const target = records.getMember(collabId, request.name)
        if (target === undefined) {
          throw new Error(`未找到成员 @${request.name}`)
        }
        if (target.name === 'coordinator') {
          throw new Error('协调者请通过 /model 调整模型')
        }
        if (target.state !== 'waiting') {
          throw new Error(`成员 @${target.name} 当前状态为 ${target.state}，仅 waiting 状态可原位切换模型`)
        }
        const config = target.role === undefined ? undefined : await deps.loadConfig(self.sessionId)
        const roleConfig = target.role === undefined ? undefined : config?.agentRoles?.[target.role]
        const resolved = await deps.resolveModel({
          session: target.sessionId,
          defaults: target.model ?? self.model,
          ...(target.role === undefined ? {} : { roleName: target.role }),
          ...(roleConfig === undefined ? {} : { role: roleConfig }),
          config: request.model,
        })
        const applied = await deps.configure(target, resolved, at)
        const updated = records.updateMemberModel(collabId, target.name, applied, at)
        deps.changed?.()
        return { member: updated, model: applied }
      }

      case 'stop': {
        const stopTargets = async (targets: readonly CollabMember[]): Promise<CollabMember[]> => {
          if (targets.length === 0) return []
          // Persist stopped state before stopping executors so concurrent board posts and exit
          // settlement immediately observe the planned stop without false failure notices.
          for (const target of targets) {
            records.updateMemberState(target.sessionId, { state: 'stopped', at, lastError: null })
          }
          deps.changed?.()
          const results = await Promise.allSettled(
            targets.map(async (target) => deps.stopMember(collabId, target)),
          )
          const failures = results.flatMap((result, index) =>
            result.status === 'rejected'
              ? [{ target: targets[index]!, reason: result.reason }]
              : [],
          )
          if (failures.length > 0) {
            deps.changed?.()
            if (failures.length === 1) {
              const err = failures[0]!.reason
              throw err instanceof Error ? err : new Error(String(err))
            }
            throw new Error(
              failures
                .map(f => `@${f.target.name}: ${f.reason instanceof Error ? f.reason.message : String(f.reason)}`)
                .join('；'),
            )
          }
          return targets.map(target => records.getMember(collabId, target.name) ?? target)
        }

        if (request.name !== undefined) {
          if (request.name === 'coordinator') {
            throw new Error('不能通过 agent(stop) 停止协调者自身')
          }
          const target = records.getMember(collabId, request.name)
          if (target === undefined) {
            throw new Error(`未找到成员 @${request.name}`)
          }
          return { stopped: await stopTargets([target]) }
        }

        const targets = records.listMembers(collabId).filter(m => m.name !== 'coordinator' && m.state !== 'stopped')
        return { stopped: await stopTargets(targets) }
      }
    }
  }

  async function handleBoard(
    collabId: CollaborationId,
    self: CollabMember,
    request: BoardRequest,
    at: Timestamp,
  ): Promise<unknown> {
    switch (request.action) {
      case 'post': {
        const content = request.content.trim()
        if (content === '') {
          throw new Error('board(post) 内容不能为空')
        }
        const message = records.postMessage({
          collabId,
          sender: self.name,
          content,
          at,
        })

        const members = records.listMembers(collabId)
        const broadcast = message.mentions.includes('all')
        const targets = members.filter(member => {
          if (member.name === self.name) return false
          return broadcast || message.mentions.includes(member.name)
        })

        const woken: string[] = []
        const ignoredStopped: string[] = []
        for (const target of targets) {
          if (target.state === 'stopped' || deps.isCollabStopping?.(collabId)) {
            ignoredStopped.push(target.name)
            continue
          }
          if (target.state === 'waiting') {
            records.updateMemberState(target.sessionId, { state: 'working', at, lastError: null })
          }
          deps.start(records.getMember(collabId, target.name) ?? target)
          deps.wake(target.sessionId)
          woken.push(target.name)
        }

        deps.changed?.()
        return { message, woken, ignoredStopped }
      }

      case 'read': {
        const messages = records.readMessages(collabId, {
          ...(request.since === undefined ? {} : { since: request.since }),
        })
        const tasks: readonly BoardTask[] = records.listTasks(collabId)
        let readSeq = self.readSeq
        const lastSeq = messages.at(-1)?.seq
        if (lastSeq !== undefined && lastSeq > readSeq) {
          records.markRead(self.sessionId, lastSeq)
          readSeq = lastSeq
        }
        return { collabId, messages, tasks, readSeq }
      }

      case 'tasks': {
        if (self.name !== 'coordinator') {
          throw new Error('只有协调者（coordinator）可以修改任务看板（board.tasks）')
        }
        const mutation = toTasksMutation(request)
        const tasks = records.mutateTasks(collabId, mutation, at)
        if (mutation.op === 'clear') {
          for (const member of records.listMembers(collabId)) {
            if (member.taskId !== undefined) {
              records.bindMemberTask(collabId, member.name, null, at)
            }
          }
        } else if (mutation.op === 'update' && mutation.task.owner !== undefined) {
          const ownerMember = mutation.task.owner === null ? undefined : records.getMember(collabId, mutation.task.owner)
          if (ownerMember !== undefined) {
            records.bindMemberTask(collabId, ownerMember.name, mutation.task.status === 'done' ? null : mutation.task.id, at)
          }
        }
        deps.changed?.()
        return { collabId, tasks }
      }
    }
  }

  return {
    async handle(actorSession, request) {
      const at = now()
      const { collabId, self } = await ensureActor(actorSession, at)
      if (request.domain === 'agent') {
        return handleAgent(collabId, self, request, at)
      }
      return handleBoard(collabId, self, request, at)
    },
  }
}
