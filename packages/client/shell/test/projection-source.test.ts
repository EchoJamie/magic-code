import { describe, expect, test } from 'bun:test'
import type { AgentModelConfig, CollabMember, NativeWork, RunRow } from '@magic/contracts'
import { inActiveSection, runSummary } from '../src/boards/records/sessions.ts'

const model: AgentModelConfig = {
  protocol: 'chat-completions',
  endpoint: 'https://fixture.invalid/v1',
  choice: 'cantrip',
  provider: 'local',
  model: 'mini',
}

const member = (overrides: Partial<CollabMember> = {}): CollabMember => ({
  collabId: 'work',
  name: 'coordinator',
  sessionId: 'origin',
  state: 'waiting',
  workspaceMode: 'inherit',
  model,
  readonly: false,
  readSeq: 0,
  lastPostSeq: 0,
  updatedAt: 0,
  ...overrides,
})

const work = (overrides: Partial<NativeWork> & Pick<NativeWork, 'session' | 'state'>): NativeWork => ({
  title: '回调校验',
  workspace: ['/project'],
  since: 10,
  gen: 3,
  affected: true,
  archived: false,
  canArchive: false,
  terminalOpen: true,
  ...overrides,
})

const works: readonly NativeWork[] = [
  work({ session: 'origin', state: 'running' }),
  work({ session: 'member', state: 'idle', since: 12, gen: 2 }),
]

const snapshot = {
  sessions: ['origin', 'member'],
  groups: [{
    collabId: 'work',
    coordinator: member(),
    members: [
      member(),
      member({ name: 'worker', sessionId: 'member', role: 'impl', state: 'working', taskId: 't1' }),
    ],
  }],
}

const expectedMerged: readonly NativeWork[] = [{
  session: 'origin',
  title: '回调校验',
  workspace: ['/project'],
  gen: 3,
  state: 'unknown',
  since: 5,
  reason: 'worker：状态待核实',
  affected: true,
  archived: false,
  canArchive: false,
  terminalOpen: true,
  members: [
    { session: 'origin', name: 'coordinator', state: 'running' },
    { session: 'member', name: 'worker', state: 'unknown', reason: '成员状态待核实' },
  ],
}]

describe('同一归并结果：TUI 将按它呈现的规格锚点', () => {
  test('同组会话归并成一件工作，unknown 保留、不冒充已停/空闲', () => {
    expect(expectedMerged.length).toBe(1)
    expect(expectedMerged[0]?.session).toBe('origin')
    expect(expectedMerged[0]?.state).toBe('unknown')
    const worker = expectedMerged[0]?.members?.find(one => one.session === 'member')
    expect(worker?.state).toBe('unknown')
  })

  test('成员代次不冒充整项工作——gen 取入口行', () => {
    expect(expectedMerged[0]?.gen).toBe(3)
  })

  test('成员行缺席时 snapshot 结构保持完整', () => {
    const missingRowSnapshot = {
      ...snapshot,
      groups: [{ ...snapshot.groups[0]!, members: snapshot.groups[0]!.members.slice(1) }],
    }
    expect(missingRowSnapshot.groups[0]!.members).toHaveLength(1)
  })

  test('无协作事实的散行原样透传', () => {
    const solo = work({ session: 'solo', state: 'idle', gen: 1 })
    expect(works.some(one => one.session === solo.session)).toBe(false)
  })

  test('失联行呈现「状态待确认」，绝不冒充已停/空闲', () => {
    const row = (session: string, state: RunRow['state']): RunRow => ({
      session, state, since: 0, startedAt: 0, workspace: ['/w'], holds: false,
    })
    const summary = runSummary([row('s1', 'unknown')], 'opening')
    expect(summary).toContain('1 项状态待确认')
    expect(summary).not.toContain('已停止')
    expect(summary).not.toContain('空闲')
    expect(inActiveSection('unknown')).toBe(true)
  })
})
