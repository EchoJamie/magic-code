import { expect, test } from 'bun:test'
import { createCollaborationActions } from '@magic/engine'
import type { WorkCoordinationRequest } from '@magic/protocol'
import { createRecordsStore } from '@magic/engine'
import { removeDir, tempDir } from './tmp.ts'

test('首次派生模型预检失败不登记 worker；修正后 spawn 只登记和启动一次', async () => {
  const dir = tempDir('magic-collaboration-actions-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  const sessionId = 'origin'
  store.serviceFor(sessionId).appendEntry({ kind: 'user', content: { text: '检查同一份工作' }, at: 1 })
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'test', model: 'entry' }
  let available = false
  const starts: string[] = []
  let seq = 0
  const actions = createCollaborationActions({
    records,
    now: Date.now,
    loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
    newSession: async () => `worker-session-${++seq}`,
    primaryRootOf: () => dir,
    resolveModel: async () => { if (!available) throw new Error('所选模型不可用'); return model },
    start: async member => { starts.push(member.sessionId) },
    wake: () => undefined,
    configure: async (_member, next) => next,
    stopMember: async () => undefined,
    changed: () => undefined,
  })
  const request: WorkCoordinationRequest = {
    domain: 'agent',
    action: 'spawn',
    name: 'checker',
    brief: '独立检查已交代的工作并 @coordinator 回报',
  }
  try {
    await expect(actions.handle(sessionId, request)).rejects.toThrow('所选模型不可用')
    expect(records.getMember(sessionId, 'checker')).toBeUndefined()
    expect(starts).toEqual([])

    available = true
    const first = await actions.handle(sessionId, request)
    expect(first).toBeDefined()
    await expect(actions.handle(sessionId, request)).rejects.toThrow('已存在')
    const collaboration = records.collabForSession(sessionId)!
    expect(records.listMembers(collaboration.collabId)).toHaveLength(2)
    expect(records.readMessages(collaboration.collabId)).toHaveLength(1)
    expect(records.readMessages(collaboration.collabId)[0]?.mentions).toContain('checker')
    expect(starts).toHaveLength(1)

    const slug32 = 'a'.repeat(32)
    await expect(actions.handle(sessionId, { domain: 'agent', action: 'spawn', name: slug32, brief: '边界 32 位代号测试' })).resolves.toBeDefined()
    await expect(actions.handle(sessionId, { domain: 'agent', action: 'spawn', name: 'a'.repeat(33), brief: '超长 33 位代号测试' })).rejects.toThrow('1-32')
  } finally { store.close(); removeDir(dir) }
})
