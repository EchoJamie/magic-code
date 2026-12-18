import { expect, test } from 'bun:test'
import type { BoardMessage, BoardTask, CollabMember } from '@magic/protocol'
import {
  createCollaborationBoundary,
  defineTool,
  parseBoardMentions,
  type CollaborationRecords,
  type ToolAccessPolicy,
  type ToolDefinition,
} from '@magic/agent-core'

function makeTool(name: string, access?: ToolAccessPolicy): ToolDefinition {
  return defineTool({
    spec: { name, summary: name, parameters: { type: 'object', properties: {}, additionalProperties: false }, danger: { level: 'light' } },
    ...(access === undefined ? {} : { access }),
    prepare: args => args,
    run: async () => ({ ok: true, output: '' }),
  })
}

function makeMemoryCollab(): CollaborationRecords {
  const members: CollabMember[] = []
  const tasks: BoardTask[] = []
  const messages: BoardMessage[] = []
  let seq = 0

  return {
    collabForSession: sessionId => {
      const self = members.find(m => m.sessionId === sessionId)
      return self ? { collabId: self.collabId, self } : undefined
    },
    ensureCoordinator: input => {
      const existing = members.find(m => m.sessionId === input.sessionId)
      if (existing) return existing
      const created: CollabMember = {
        collabId: input.collabId,
        name: 'coordinator',
        sessionId: input.sessionId,
        state: 'working',
        workspaceMode: 'inherit',
        readonly: false,
        readSeq: 0,
        lastPostSeq: 0,
        updatedAt: input.at,
      }
      members.push(created)
      return created
    },
    registerWorker: input => {
      const created: CollabMember = {
        collabId: input.collabId,
        name: input.name,
        sessionId: input.sessionId,
        ...(input.role ? { role: input.role } : {}),
        state: 'working',
        workspaceMode: input.workspaceMode ?? 'inherit',
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        readonly: input.readonly ?? false,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        readSeq: 0,
        lastPostSeq: 0,
        updatedAt: input.at,
      }
      members.push(created)
      return created
    },
    getMember: (collabId, name) => members.find(m => m.collabId === collabId && m.name === name),
    getMemberBySession: sessionId => members.find(m => m.sessionId === sessionId),
    listMembers: collabId => members.filter(m => m.collabId === collabId),
    updateMemberState: (sessionId, patch) => {
      const idx = members.findIndex(m => m.sessionId === sessionId)
      if (idx < 0) return undefined
      const updated: CollabMember = {
        ...members[idx]!,
        state: patch.state,
        updatedAt: patch.at,
        ...(patch.lastError === null ? {} : patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      }
      members[idx] = updated
      return updated
    },
    updateMemberModel: (collabId, name, model, at) => {
      const idx = members.findIndex(m => m.collabId === collabId && m.name === name)
      const updated: CollabMember = { ...members[idx]!, model, updatedAt: at }
      members[idx] = updated
      return updated
    },
    updateMemberWorktree: (collabId, name, worktreePath, at) => {
      const idx = members.findIndex(m => m.collabId === collabId && m.name === name)
      if (idx < 0) return undefined
      const { worktreePath: _, ...rest } = members[idx]!
      const updated: CollabMember = { ...rest, ...(worktreePath ? { worktreePath } : {}), updatedAt: at }
      members[idx] = updated
      return updated
    },
    bindMemberTask: (collabId, name, taskId, at) => {
      const idx = members.findIndex(m => m.collabId === collabId && m.name === name)
      if (idx < 0) return undefined
      const { taskId: _, ...rest } = members[idx]!
      const updated: CollabMember = { ...rest, ...(taskId ? { taskId } : {}), updatedAt: at }
      members[idx] = updated
      return updated
    },
    markRead: (sessionId, nextSeq) => {
      const idx = members.findIndex(m => m.sessionId === sessionId)
      if (idx < 0) return undefined
      const updated: CollabMember = { ...members[idx]!, readSeq: nextSeq }
      members[idx] = updated
      return updated
    },
    postMessage: input => {
      seq += 1
      const mentions = parseBoardMentions(input.content)
      const msg: BoardMessage = {
        collabId: input.collabId,
        seq,
        sender: input.sender,
        content: input.content,
        mentions,
        createdAt: input.at,
      }
      messages.push(msg)
      return msg
    },
    getMessage: (collabId, msgSeq) => messages.find(m => m.collabId === collabId && m.seq === msgSeq),
    readMessages: (collabId, opts) => {
      const since = opts?.since ?? 0
      const limit = opts?.limit ?? 100
      return messages.filter(m => m.collabId === collabId && m.seq > since).slice(0, limit)
    },
    unreadMessages: sessionId => {
      const member = members.find(m => m.sessionId === sessionId)
      if (!member) return { messages: [], hasMention: false }
      const unread = messages.filter(m => m.collabId === member.collabId && m.seq > member.readSeq)
      const hasMention = unread.some(m => m.mentions.includes(member.name) || m.mentions.includes('all'))
      return { messages: unread, hasMention }
    },
    consumeBoard: (sessionId, opts) => {
      const idx = members.findIndex(m => m.sessionId === sessionId)
      if (idx < 0) return { messages: [], entryIds: [], hasMention: false }
      const member = members[idx]!
      const unread = messages.filter(m => m.collabId === member.collabId && m.seq > member.readSeq)
      const hasMention = unread.some(m => m.mentions.includes(member.name) || m.mentions.includes('all'))
      if (!opts.includeUnmentioned && !hasMention) return { messages: [], entryIds: [], hasMention: false }
      const maxSeq = Math.max(...unread.map(m => m.seq))
      members[idx] = { ...member, readSeq: maxSeq, updatedAt: opts.at }
      return { messages: unread, entryIds: unread.map((_, i) => i + 1), hasMention }
    },
    listTasks: collabId => tasks.filter(t => t.collabId === collabId),
    mutateTasks: (collabId, op, at) => {
      if (op.op === 'create') {
        for (const t of op.tasks) {
          tasks.push({ collabId, id: t.id, title: t.title, dependsOn: t.dependsOn ?? [], status: 'pending', updatedAt: at })
        }
      }
      return tasks.filter(t => t.collabId === collabId)
    },
  }
}

test('collaborationBoundary · 协调者态势与 worker 协议、@mention 消费及基于 access 的准入闸门', async () => {
  const collab = makeMemoryCollab()
  collab.ensureCoordinator({ collabId: 'coord', sessionId: 'coord', at: 1 })
  collab.mutateTasks('coord', { op: 'create', tasks: [{ id: 't1', title: '核验认证边界' }] }, 2)
  collab.registerWorker({
    collabId: 'coord',
    name: 'verifier',
    sessionId: 'w-ver',
    role: 'reviewer',
    workspaceMode: 'worktree',
    worktreePath: '/tmp/wt-ver',
    readonly: true,
    taskId: 't1',
    at: 3,
  })

  const tools: readonly ToolDefinition[] = [
    makeTool('agent', { coordinatorOnly: true }),
    makeTool('background', { coordinatorOnly: true }),
    makeTool('write', { readonlyWorker: false }),
    makeTool('board', { readonlyWorker: true }),
    makeTool('read', { readonlyWorker: true }),
    makeTool('worktree', {
      readonlyWorker: true,
      admitWorker: call => call.args['action'] === 'list' ? undefined : 'worker 仅允许 worktree(action: "list")',
    }),
  ]

  let changes = 0
  const coordB = createCollaborationBoundary({
    records: collab,
    session: 'coord',
    tools,
    changed: () => { changes++ },
    now: () => 10,
  }).boundary

  const workerB = createCollaborationBoundary({
    records: collab,
    session: 'w-ver',
    tools,
    ownNoteCall: call => call.name === 'write' && call.args['path'] === '/notes/self.md',
    changed: () => { changes++ },
    now: () => 11,
  }).boundary

  const coordCtx = await coordB.context()
  expect(coordCtx).toContain('协作运行时态势')
  expect(coordCtx).toContain('@verifier[working/readonly/worktree/task:t1]')
  expect(coordCtx).not.toContain('收到结果要核验')

  const workerCtx = await workerB.context()
  expect(workerCtx).toContain('协作 Board 协议（worker: @verifier）')
  expect(workerCtx).toContain('只读模式')
  expect(workerCtx).toContain('隔离工作树：/tmp/wt-ver')
  expect(workerCtx).toContain('绑定任务：t1')

  expect(workerB.admit({ id: '1', name: 'agent', args: {} })).toContain('worker 不允许')
  expect(workerB.admit({ id: '1b', name: 'background', args: { action: 'wait', ids: ['bg-1'] } })).toContain('worker 不允许')
  expect(workerB.admit({ id: '2', name: 'write', args: { path: '/repo/a.ts' } })).toContain('只读 worker 禁止')
  expect(workerB.admit({ id: '2n', name: 'write', args: { path: '/notes/self.md' } })).toBeUndefined()
  expect(workerB.admit({ id: '3', name: 'board', args: {} })).toBeUndefined()
  expect(workerB.admit({ id: '4', name: 'read', args: {} })).toBeUndefined()
  expect(workerB.admit({ id: '5', name: 'worktree', args: { action: 'list' } })).toBeUndefined()
  for (const blockedAction of ['create', 'switch', 'leave', 'remove']) {
    expect(workerB.admit({ id: `5-${blockedAction}`, name: 'worktree', args: { action: blockedAction } })).toContain('仅允许 worktree(action: "list")')
  }
  expect(workerB.admit({ id: '5-missing', name: 'worktree', args: {} })).toContain('仅允许 worktree(action: "list")')

  collab.postMessage({ collabId: 'coord', sender: 'coordinator', content: '记录一次状态', at: 12 })
  expect(await workerB.consume()).toBe(false)
  collab.postMessage({ collabId: 'coord', sender: 'coordinator', content: '@verifier 检查 t1', at: 13 })
  expect(await workerB.consume()).toBe(true)
  expect(changes).toBe(1)

  collab.updateMemberState('w-ver', { state: 'stopped', at: 14, lastError: 'stopped' })
  expect(workerB.admit()).toContain('已停止')
})
