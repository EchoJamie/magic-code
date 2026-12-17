import type { BoardMessage, BoardTask, CollaborationView, Entry } from '@magic/contracts'

const MODEL = {
  protocol: 'chat-completions' as const,
  endpoint: 'https://fixture.invalid/v1',
  choice: 'cantrip' as const,
  provider: 'local',
  model: 'mini',
}

const collaborationEntries: readonly Entry[] = [
  { id: 30, kind: 'user', at: 1, content: { text: '保持公共接口兼容，检查回调校验。' } },
  { id: 32, kind: 'tool-call', at: 2, content: { text: '' }, payload: { id: 'call-fixture-1', name: 'exec', args: { command: 'bun test callback.test.ts' } } },
  { id: 33, kind: 'tool-result', at: 3, content: { text: '3 pass · 回调兼容测试通过' }, payload: { ok: true, output: { text: '3 pass · 回调兼容测试通过' } } },
  { id: 31, kind: 'assistant', at: 2, content: { text: Array.from({ length: 24 }, (_, i) => `第 ${i + 1} 项检查：保留原接口与失败响应。`).join('\n') } },
]

export const memberMessages: readonly BoardMessage[] = [
  {
    collabId: 'work',
    seq: 1,
    sender: 'worker',
    content: '@coordinator 失败响应应保留原状态码吗？',
    mentions: ['coordinator'],
    createdAt: 0,
  },
  {
    collabId: 'work',
    seq: 2,
    sender: 'coordinator',
    content: '@worker 保留原状态码；未解决的兼容性疑点继续记录。',
    mentions: ['worker'],
    createdAt: 1,
  },
]

export const fixtureTasks: readonly BoardTask[] = [
  {
    id: 't1',
    collabId: 'work',
    title: '回调校验',
    dependsOn: [],
    owner: 'worker',
    status: 'in_progress',
    updatedAt: 0,
  },
  {
    id: 't2',
    collabId: 'work',
    title: '补充复核',
    dependsOn: ['t1'],
    status: 'pending',
    updatedAt: 0,
  },
]

export const collaborationFixture: CollaborationView = {
  originSession: 'origin',
  collabId: 'work',
  members: [
    {
      member: {
        collabId: 'work',
        name: 'coordinator',
        sessionId: 'origin',
        state: 'waiting',
        workspaceMode: 'inherit',
        model: MODEL,
        readonly: false,
        readSeq: 2,
        lastPostSeq: 2,
        updatedAt: 0,
      },
      runtime: { session: 'origin', state: 'idle', since: 0, startedAt: 0, workspace: ['/project'], holds: true },
      merged: { state: 'idle' },
    },
    {
      member: {
        collabId: 'work',
        name: 'worker',
        sessionId: 'member',
        role: 'impl',
        state: 'working',
        workspaceMode: 'worktree',
        worktreePath: '/tmp/wt-worker',
        model: MODEL,
        readonly: false,
        taskId: 't1',
        readSeq: 1,
        lastPostSeq: 1,
        updatedAt: 0,
      },
      runtime: { session: 'member', state: 'running', action: '检查回调兼容', since: 0, startedAt: 0, workspace: ['/project'], holds: true },
      merged: { state: 'running', action: '检查回调兼容' },
    },
  ],
  messages: memberMessages,
  tasks: fixtureTasks,
}

/** 入口会话自己的历史（与子会话正文互不混入）。 */
export const originEntries: readonly Entry[] = [
  { id: 10, kind: 'user', at: 1, content: { text: '入口历史一句。' } },
  { id: 11, kind: 'assistant', at: 2, content: { text: '入口已分出检查。' } },
]

/** 子会话自己的历史：看板消息在正文里内联保存于 `agent-message` 条目。 */
export const memberEntries: readonly Entry[] = [
  { id: 60, kind: 'user', at: 4, content: { text: '按入口要求核对回调。' } },
  {
    id: 61,
    kind: 'agent-message',
    at: 5,
    content: { text: memberMessages[1]!.content },
    source: 'origin',
    payload: { collabId: 'work', seq: memberMessages[1]!.seq, sender: memberMessages[1]!.sender },
  },
  { id: 62, kind: 'assistant', at: 6, content: { text: '保留原状态码，继续核对兼容性。' } },
]

export const memberSessionView: CollaborationView = { ...collaborationFixture, messages: memberMessages }

export function collaborationDetail(member?: string): CollaborationView {
  if (member === undefined) return collaborationFixture
  return {
    ...collaborationFixture,
    selectedMember: member,
    entries: collaborationEntries,
  }
}
