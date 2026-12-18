import type {
  AgentModelConfig,
  CollabMember,
  SessionId,
  Timestamp,
  ToolCall,
} from '@magic/protocol'
import type { CollaborationBoundary } from '../conversation/work-coordination.ts'
import type { CollaborationRecords } from '../ports.ts'
import type { ToolAccessPolicy, ToolDefinition } from '../tools/registry.ts'

export type CollaborationBoundaryHandle = {
  readonly boundary: CollaborationBoundary
  readonly begin: (call?: ToolCall) => () => void
}

function workerStartupProtocol(member: CollabMember, records: CollaborationRecords): string {
  const lines = [
    `## 协作 Board 协议（worker: @${member.name}）`,
    '- 仅 coordinator 可管理 worker 或向用户提问；你不可派生子代理，也不直接向用户发问或要求确认。',
    '- 关键进展用 `board`（`action: "post"`）发布 `[checkpoint]`，完成或受阻时发 `@coordinator [done]` 或 `@coordinator [blocked]` 并用 `#seq` 引用相关帖子。',
    '- `@mention` 仅用于真正需要唤醒某成员/coordinator，不作无意义抄送；系统异常由运行时独立上报，勿向 Board 发系统报错。',
  ]
  if (member.role) lines.push(`- 角色：${member.role}`)
  if (member.workspaceMode === 'worktree') {
    lines.push(`- 隔离工作树：${member.worktreePath ?? '待挂载'}（改动留在此分支，勿擅自删除工作树）。`)
  }
  if (member.readonly) {
    lines.push('- 只读模式：仅允许只读查询与 `board` 沟通，禁止写入仓库或执行变更命令。')
  }
  if (member.taskId !== undefined) {
    const task = records.listTasks(member.collabId).find((t) => t.id === member.taskId)
    if (task !== undefined) {
      const deps = task.dependsOn.length === 0 ? '无' : task.dependsOn.join(', ')
      lines.push(`- 绑定任务：${task.id} · ${task.title}（状态=${task.status} · 依赖=${deps}）`)
    }
  }
  return lines.join('\n')
}

function coordinatorRuntimeContext(collabId: string, records: CollaborationRecords): string {
  const members = records.listMembers(collabId)
  const workers = members.filter((m) => m.name !== 'coordinator')
  const tasks = records.listTasks(collabId)
  const lines: string[] = ['## 协作运行时态势']
  if (workers.length === 0) {
    lines.push('- 成员：暂无 worker')
  } else {
    lines.push(
      `- 成员（${workers.length}）：` +
        workers
          .map((w) => {
            const flags = [
              w.state,
              ...(w.readonly ? ['readonly'] : []),
              ...(w.workspaceMode === 'worktree' ? ['worktree'] : []),
              ...(w.taskId ? [`task:${w.taskId}`] : []),
              ...(w.lastError ? [`err:${w.lastError}`] : []),
            ]
            return `@${w.name}[${flags.join('/')}]`
          })
          .join('，'),
    )
  }
  if (tasks.length > 0) {
    const done = tasks.filter((t) => t.status === 'done').length
    const active = tasks.filter((t) => t.status === 'in_progress').length
    const pending = tasks.filter((t) => t.status === 'pending').length
    lines.push(`- 看板任务：共 ${tasks.length}（pending=${pending}, in_progress=${active}, done=${done}）`)
  }
  return lines.join('\n')
}

export function createCollaborationBoundary(input: {
  readonly records: CollaborationRecords
  readonly session: SessionId
  readonly tools?: readonly ToolDefinition[] | (() => readonly ToolDefinition[]) | undefined
  readonly accessOf?: ((name: string) => ToolAccessPolicy | undefined) | undefined
  readonly ownNoteCall?: (call: ToolCall) => boolean
  readonly toolExtension?: ((call: ToolCall, member: CollabMember) => string | undefined) | undefined
  readonly model?: () => AgentModelConfig | undefined
  readonly changed: () => void
  readonly now: () => Timestamp
}): CollaborationBoundaryHandle {
  const { records, session, now, changed, ownNoteCall, toolExtension } = input

  const lookupAccess = (name: string): ToolAccessPolicy | undefined => {
    const direct = input.accessOf?.(name)
    if (direct !== undefined) return direct
    const defs = typeof input.tools === 'function' ? input.tools() : input.tools
    return defs?.find((def) => def.spec.name === name)?.access
  }

  const admit = (call?: ToolCall): string | undefined => {
    const ctx = records.collabForSession(session)
    if (ctx === undefined) return undefined
    const self = ctx.self
    if (self.state === 'stopped') {
      return `成员 @${self.name} 已停止，不再继续执行；需恢复或接续请由协调者重新发起。`
    }
    if (call !== undefined && self.name !== 'coordinator') {
      const access = lookupAccess(call.name)
      if (access?.coordinatorOnly === true) {
        return `扁平两层协作约束：worker 不允许调用「${call.name}」`
      }
      if (access?.admitWorker !== undefined) {
        const customRefusal = access.admitWorker(call)
        if (customRefusal !== undefined) return customRefusal
      }
      if (toolExtension !== undefined) {
        const extRefusal = toolExtension(call, self)
        if (extRefusal !== undefined) return extRefusal
      }
      if (self.readonly && call.external === undefined && ownNoteCall?.(call) !== true && access?.readonlyWorker !== true) {
        return `只读 worker 禁止调用非只读工具「${call.name}」`
      }
    }
    return undefined
  }

  const boundary: CollaborationBoundary = {
    async consume() {
      const ctx = records.collabForSession(session)
      if (ctx === undefined || ctx.self.state === 'stopped') return false
      const res = records.consumeBoard(session, { at: now() })
      if (res.entryIds.length > 0) changed()
      return res.hasMention
    },
    async context() {
      const ctx = records.collabForSession(session)
      if (ctx === undefined) return undefined
      if (ctx.self.name !== 'coordinator') {
        return workerStartupProtocol(ctx.self, records)
      }
      return coordinatorRuntimeContext(ctx.collabId, records)
    },
    admit,
    requested() {
      // consumeBoard 已原子推进 read_seq；保留回调满足接口语义。
    },
  }

  return {
    boundary,
    begin(call) {
      const refusal = admit(call)
      if (refusal !== undefined) throw new Error(refusal)
      return () => {}
    },
  }
}
