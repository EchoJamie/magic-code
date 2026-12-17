import { expect, test } from 'bun:test'
import type { CollabMember, NativeWork, RunRow } from '@magic/contracts'
import { mergeCollaborationNative, mergeMemberState } from '../src/work-coordination-native.ts'

const MODEL = { protocol: 'chat-completions' as const, endpoint: 'https://x/v1', choice: 'cantrip' as const, provider: 'p', model: 'm' }

function memberOf(overrides: Partial<CollabMember> = {}): CollabMember {
  return {
    collabId: 'origin',
    name: 'worker-a',
    sessionId: 'sess-w1',
    state: 'working',
    workspaceMode: 'inherit',
    model: MODEL,
    readonly: false,
    readSeq: 0,
    lastPostSeq: 0,
    updatedAt: 1_000,
    ...overrides,
  }
}

function workOf(session: string, state: import('@magic/contracts').RunState, since: number): NativeWork {
  return { session, title: session, workspace: [], state, since, gen: null, affected: state === 'running', archived: false, canArchive: false, terminalOpen: false }
}

test('mergeMemberState：运行中 runtime 优先；stopped 带 lastError 保留失败原因', () => {
  const liveRow: RunRow = { session: 'sess-w1', workspace: [], state: 'running', startedAt: 100, since: 100, holds: true, action: '运行单测' }
  expect(mergeMemberState(memberOf({ state: 'waiting' }), liveRow)).toEqual({ state: 'running', action: '运行单测' })

  expect(mergeMemberState(memberOf({ state: 'waiting', lastError: 'quota exceeded' }))).toEqual({
    state: 'waiting',
    reason: 'quota exceeded',
  })

  expect(mergeMemberState(memberOf({ state: 'stopped', lastError: '进程崩溃' }))).toEqual({
    state: 'stopped',
    reason: '进程崩溃',
  })
})

test('mergeCollaborationNative：按 collab 组聚合运行态并映射成员字段', () => {
  const coord = memberOf({ name: 'coordinator', sessionId: 'origin', state: 'waiting' })
  const worker = memberOf({ name: 'alice', sessionId: 'sess-alice', role: 'coder', workspaceMode: 'worktree', worktreePath: '/tmp/wt', taskId: 't1', state: 'working' })
  const merged = mergeCollaborationNative(
    [workOf('origin', 'idle', 1_000), workOf('sess-alice', 'running', 1_100)],
    {
      sessions: ['origin', 'sess-alice'],
      groups: [{ collabId: 'origin', coordinator: coord, members: [coord, worker] }],
    },
  )

  expect(merged).toHaveLength(1)
  expect(merged[0]?.state).toBe('running')
  expect(merged[0]?.affected).toBe(true)
  expect(merged[0]?.members?.find(m => m.name === 'alice')?.model).toBe('cantrip: p/m')
  expect(merged[0]?.members?.find(m => m.name === 'alice')?.worktreePath).toBe('/tmp/wt')
})
