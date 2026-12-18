import { expect, test } from 'bun:test'
import { createRecordsStore } from '@magic/engine'
import { captureCollaborationNative, createManagedCollaboration, mergeCollaborationNative, projectWorks } from '@magic/engine'
import { removeDir, tempDir } from './tmp.ts'

for (const hadAssistant of [false, true]) {
  test(`宿主恢复（${hadAssistant ? '已有半成品输出' : '尚未产出生效正文'}）：中断成员落 stopped＋lastError 且严格保持看板纯洁`, async () => {
    const dir = tempDir('magic-worker-recovery-')
    const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
    const r = store.collaboration
    const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'arcane' as const, provider: 'controlled', model: 'test', reasoning: { mode: 'default' as const } }
    store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '原工作' }, at: 1 })
    const root = r.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 1 })
    const scout = r.registerWorker({ collabId: root.collabId, name: 'scout', sessionId: 'scout-sess', readonly: true, model, at: 1 })
    r.postMessage({ collabId: root.collabId, sender: 'coordinator', content: '@scout 请查证问题', at: 1 })

    const rec = store.serviceFor(scout.sessionId)
    if (hadAssistant) {
      const entry = rec.appendEntry({ kind: 'assistant', content: { text: '半截内容' }, at: 2 })
      rec.appendEvent({ kind: 'message.assistant', data: { entry }, id: rec.nextId(), session: scout.sessionId, turn: 1, at: 2 })
    }

    let starts = 0
    let wakes = 0
    const notices: { session: string; kind: string; detail?: string }[] = []
    const host = createManagedCollaboration({
      store,
      loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
      newSession: async () => 'unused',
      resolveModel: async () => model,
      primaryRootOf: () => dir,
      memberRun: () => undefined,
      accepting: () => true,
      now: Date.now,
      start: () => { starts++ },
      wake: () => { wakes++ },
      input: () => undefined,
      configureExecutor: async (_s, next) => next,
      stopExecutor: async () => undefined,
      notify: (session, kind, _group, detail) => { notices.push({ session, kind, detail }) },
      changed: () => undefined,
    })

    try {
      await host.recover()
      // 恢复不自动重启中断成员，也不重发模型请求
      expect(starts).toBe(0)
      expect(wakes).toBe(0)
      const memberAfter = r.getMember(root.collabId, 'scout')!
      expect(memberAfter.state).toBe('stopped')
      expect(memberAfter.lastError).toBeDefined()
      // 看板纯洁性：board_messages 绝不注入系统报错（仍只有最初协调者那 1 条派工帖）
      expect(r.readMessages(root.collabId)).toHaveLength(1)
      // 幂等再恢复一次，状态一致且不产生脏消息
      await host.recover()
      expect(r.readMessages(root.collabId)).toHaveLength(1)

      const snapshot = captureCollaborationNative(r, ['origin', scout.sessionId])
      const merged = mergeCollaborationNative(await projectWorks(store, [], () => null), snapshot)
      expect(merged).toHaveLength(1)
      expect(merged[0]?.members?.find(m => m.name === 'scout')?.lastError).toBe(memberAfter.lastError)
    } finally {
      host.shutdown('测试结束')
      store.close()
      removeDir(dir)
    }
  })
}
