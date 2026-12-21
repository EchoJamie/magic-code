import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentModelConfig, SessionId } from '@magic/protocol'
import { createRecordsStore } from '../../src/data/index.ts'
import { createCollaborationActions } from '../../src/actions/work-coordination.ts'
import { createManagedCollaboration } from '../../src/host/work-coordination.ts'

const MODEL: AgentModelConfig = {
  protocol: 'chat-completions',
  endpoint: 'https://models.example/v1',
  choice: 'cantrip',
  provider: 'controlled',
  model: 'entry-model',
}

function withStore(run: (ctx: {
  readonly dir: string
  readonly store: ReturnType<typeof createRecordsStore>
}) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'magic-collab-stop-unit-'))
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  return Promise.resolve(run({ dir, store })).finally(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
}

describe('actions/work-coordination & work-coordination stop semantics', () => {
  test('agent(stop) 先持久化 stopped 状态并通知 changed()，再调用 stopMember（单成员与全停均适用）', async () => {
    await withStore(async ({ dir, store }) => {
      const records = store.collaboration
      const root: SessionId = 'origin-stop-order'
      store.setSessionTitle(root, 'root', 1)
      records.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 1 })
      records.registerWorker({ collabId: root, name: 'alice', sessionId: 'sess-alice', model: MODEL, at: 2 })
      records.registerWorker({ collabId: root, name: 'bob', sessionId: 'sess-bob', model: MODEL, at: 3 })
      records.updateMemberState('sess-bob', { state: 'waiting', at: 4, lastError: 'old error' })

      const observedDuringStop: { name: string; state: string; lastError: string | undefined; changedCalls: number }[] = []
      let changedCount = 0
      const actions = createCollaborationActions({
        records,
        now: () => 100,
        loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
        newSession: async () => 'unused',
        resolveModel: async () => MODEL,
        start: () => {},
        wake: () => {},
        configure: async (_m, model) => model,
        stopMember: async (_collabId, member) => {
          const fresh = records.getMember(root, member.name)!
          observedDuringStop.push({
            name: fresh.name,
            state: fresh.state,
            lastError: fresh.lastError,
            changedCalls: changedCount,
          })
        },
        changed: () => { changedCount += 1 },
      })

      // 单成员 stop
      await actions.handle(root, { domain: 'agent', action: 'stop', name: 'alice' })
      expect(observedDuringStop).toEqual([
        { name: 'alice', state: 'stopped', lastError: undefined, changedCalls: 1 },
      ])

      // 恢复 alice，然后全停（同时覆盖 working 与 waiting，且清除旧 lastError）
      records.updateMemberState('sess-alice', { state: 'working', at: 101, lastError: null })
      observedDuringStop.length = 0
      const changedBeforeAll = changedCount
      await actions.handle(root, { domain: 'agent', action: 'stop' })
      expect(observedDuringStop.map(o => o.name).sort()).toEqual(['alice', 'bob'])
      for (const obs of observedDuringStop) {
        expect(obs.state).toBe('stopped')
        expect(obs.lastError).toBeUndefined()
        expect(obs.changedCalls).toBe(changedBeforeAll + 1)
      }
    })
  })

  test('agent(stop) 全停遇到某成员 stopMember 抛错时仍继续停止同组其他成员，不留半停漏停', async () => {
    await withStore(async ({ dir, store }) => {
      const records = store.collaboration
      const root: SessionId = 'origin-stop-err'
      store.setSessionTitle(root, 'root', 1)
      records.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 1 })
      records.registerWorker({ collabId: root, name: 'w1', sessionId: 'sess-w1', model: MODEL, at: 2 })
      records.registerWorker({ collabId: root, name: 'w2', sessionId: 'sess-w2', model: MODEL, at: 3 })

      const stopCalls: string[] = []
      let changedCount = 0
      const actions = createCollaborationActions({
        records,
        now: () => 200,
        loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
        newSession: async () => 'unused',
        resolveModel: async () => MODEL,
        start: () => {},
        wake: () => {},
        configure: async (_m, model) => model,
        stopMember: async (_collabId, member) => {
          stopCalls.push(member.name)
          if (member.name === 'w1') throw new Error('成员资源退出尚未核实')
        },
        changed: () => { changedCount += 1 },
      })

      await expect(actions.handle(root, { domain: 'agent', action: 'stop' })).rejects.toThrow('成员资源退出尚未核实')
      expect(stopCalls).toEqual(['w1', 'w2'])
      expect(records.getMember(root, 'w1')?.state).toBe('stopped')
      expect(records.getMember(root, 'w2')?.state).toBe('stopped')
      expect(changedCount).toBeGreaterThanOrEqual(2)
    })
  })

  test('executorExited 根据 endedKind 判定是否异常，缺省回退亦排除保活与被协调者停止', async () => {
    await withStore(async ({ dir, store }) => {
      const root: SessionId = 'origin-exited-unit'
      store.setSessionTitle(root, 'root', 1)
      store.collaboration.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 1 })
      store.collaboration.registerWorker({ collabId: root, name: 'w-normal', sessionId: 'sess-normal', model: MODEL, at: 2 })
      store.collaboration.registerWorker({ collabId: root, name: 'w-aborted', sessionId: 'sess-aborted', model: MODEL, at: 3 })
      store.collaboration.registerWorker({ collabId: root, name: 'w-fallback', sessionId: 'sess-fallback', model: MODEL, at: 4 })
      store.collaboration.registerWorker({ collabId: root, name: 'w-crashed', sessionId: 'sess-crashed', model: MODEL, at: 5 })

      const notices: { session: string; kind: string; detail?: string }[] = []
      const collab = createManagedCollaboration({
        store,
        now: () => 500,
        loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
        newSession: async () => 'unused',
        resolveModel: async () => MODEL,
        primaryRootOf: () => dir,
        memberRun: () => undefined,
        start: () => {},
        wake: () => {},
        input: () => {},
        configureExecutor: async (_s, m) => m,
        stopExecutor: async () => {},
        notify: (session, kind, _group, detail) => { notices.push({ session, kind, detail }) },
        changed: () => {},
        accepting: () => true,
      })

      // 1) endedKind: 'normal' + '子进程退出（0）' -> 非异常
      await collab.executorExited('sess-normal', 'exec-1', '子进程退出（0）', 'normal')
      expect(store.collaboration.getMember(root, 'w-normal')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'w-normal')?.lastError).toBeUndefined()

      // 2) endedKind: 'aborted' + '子进程退出（0）' -> 非异常
      await collab.executorExited('sess-aborted', 'exec-2', '子进程退出（0）', 'aborted')
      expect(store.collaboration.getMember(root, 'w-aborted')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'w-aborted')?.lastError).toBeUndefined()

      // 3) 省略 endedKind 的直调回退：保活宽限到期 / 被协调者停止 -> 非异常
      await collab.executorExited('sess-fallback', 'exec-3', '保活宽限到期：无连接、无在途工作')
      expect(store.collaboration.getMember(root, 'w-fallback')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'w-fallback')?.lastError).toBeUndefined()

      store.collaboration.updateMemberState('sess-fallback', { state: 'waiting', at: 501, lastError: null })
      await collab.executorExited('sess-fallback', 'exec-4', '被协调者停止')
      expect(store.collaboration.getMember(root, 'w-fallback')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'w-fallback')?.lastError).toBeUndefined()

      expect(notices).toEqual([])

      // 4) endedKind: 'crashed' -> 记录 lastError 并产生 failed 通知
      await collab.executorExited('sess-crashed', 'exec-5', '子进程退出（1）', 'crashed')
      expect(store.collaboration.getMember(root, 'w-crashed')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'w-crashed')?.lastError).toBe('子进程退出（1）')
      expect(notices).toEqual([{ session: 'sess-crashed', kind: 'failed', detail: '执行进程已退出：子进程退出（1）' }])
    })
  })

  test('归档守卫按协作根会话判定，成员会话发起 request/command 均被拒而读视图仍可用', async () => {
    await withStore(async ({ dir, store }) => {
      const root: SessionId = 'origin-archived-guard'
      store.setSessionTitle(root, 'root', 1)
      store.setSessionTitle('sess-worker-arch', 'worker', 2)
      store.collaboration.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 1 })
      store.collaboration.registerWorker({ collabId: root, name: 'alice', sessionId: 'sess-worker-arch', model: MODEL, at: 2 })
      store.setSessionArchived(root, true)

      const collab = createManagedCollaboration({
        store,
        now: () => 600,
        loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
        newSession: async () => 'unused',
        resolveModel: async () => MODEL,
        primaryRootOf: () => dir,
        memberRun: () => undefined,
        start: () => {},
        wake: () => {},
        input: () => {},
        configureExecutor: async (_s, m) => m,
        stopExecutor: async () => {},
        notify: () => {},
        changed: () => {},
        accepting: () => true,
      })

      const reply = await collab.request('sess-worker-arch', {
        domain: 'board',
        action: 'post',
        content: 'archived should reject',
      })
      expect(reply).toEqual({ ok: false, reason: '会话已归档' })

      await expect(
        collab.command('sess-worker-arch', { type: 'collaboration.stop' }),
      ).rejects.toThrow('已归档')

      const view = await collab.command('sess-worker-arch', { type: 'collaboration.read' })
      expect(view.collabId).toBe(root)
    })
  })

  test('failed 与 recover 区分活执行者与 lastRuns 历史行，避免误判为 waiting 或跳过重启恢复', async () => {
    await withStore(async ({ dir, store }) => {
      const root: SessionId = 'origin-live-check'
      store.setSessionTitle(root, 'root', 1)
      store.setSessionTitle('sess-dead-worker', 'dead', 2)
      store.setSessionTitle('sess-live-worker', 'live', 3)
      store.collaboration.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 1 })
      store.collaboration.registerWorker({ collabId: root, name: 'dead-w', sessionId: 'sess-dead-worker', model: MODEL, at: 2 })
      store.collaboration.registerWorker({ collabId: root, name: 'live-w', sessionId: 'sess-live-worker', model: MODEL, at: 3 })
      store.collaboration.updateMemberState(root, { state: 'working', at: 4 })
      store.collaboration.updateMemberState('sess-dead-worker', { state: 'working', at: 4 })
      store.collaboration.updateMemberState('sess-live-worker', { state: 'working', at: 4 })

      const endedRow = { session: 'sess-dead-worker', state: 'stopped' as const, since: 1, startedAt: 1, workspace: [dir], holds: false }
      const liveRow = { session: 'sess-live-worker', state: 'running' as const, since: 1, startedAt: 1, workspace: [dir], holds: true }
      const collab = createManagedCollaboration({
        store,
        now: () => 700,
        loadConfig: async () => ({ dataDir: dir, workspaceRoots: [dir], providers: {} }),
        newSession: async () => 'unused',
        resolveModel: async () => MODEL,
        primaryRootOf: () => dir,
        // 即使 memberRun 返回了已结束的 lastRuns 行，hasLiveRun 仍决定是否存活
        memberRun: session => session === 'sess-dead-worker' ? endedRow : session === 'sess-live-worker' ? liveRow : undefined,
        hasLiveRun: session => session === 'sess-live-worker',
        start: () => {},
        wake: () => {},
        input: () => {},
        configureExecutor: async (_s, m) => m,
        stopExecutor: async () => {},
        notify: () => {},
        changed: () => {},
        accepting: () => true,
      })

      const affected = await collab.recover()
      expect(affected).toEqual([root])
      expect(store.collaboration.getMember(root, 'coordinator')?.state).toBe('waiting')
      expect(store.collaboration.getMember(root, 'dead-w')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'live-w')?.state).toBe('working')

      await collab.failed('sess-dead-worker', '已退出失败')
      await collab.failed('sess-live-worker', '活执行者错误')
      expect(store.collaboration.getMember(root, 'dead-w')?.state).toBe('stopped')
      expect(store.collaboration.getMember(root, 'live-w')?.state).toBe('waiting')
    })
  })

  test('consumeBoard 重试判定识别 tool-call / tool-result / summary / assistant 真实 EntryKind', async () => {
    await withStore(async ({ store }) => {
      const root: SessionId = 'origin-consume-kinds'
      store.setSessionTitle(root, 'root', 1)
      store.collaboration.ensureCoordinator({ collabId: root, sessionId: root, model: MODEL, at: 1 })
      store.collaboration.registerWorker({ collabId: root, name: 'alice', sessionId: 'sess-alice-ck', model: MODEL, at: 2 })
      store.collaboration.postMessage({ collabId: root, sender: 'alice', content: '@coordinator 请处理', at: 5 })

      const first = store.collaboration.consumeBoard(root, { includeUnmentioned: false, at: 6 })
      expect(first.hasMention).toBe(true)
      expect(first.entryIds).toHaveLength(1)

      // 尚无后继处理条目：再唤起仍应返回 hasMention=true
      expect(store.collaboration.consumeBoard(root, { includeUnmentioned: false, at: 7 }).hasMention).toBe(true)

      for (const [idx, kind] of (['tool-call', 'tool-result', 'summary', 'assistant'] as const).entries()) {
        const sid = `origin-consume-${kind}`
        store.setSessionTitle(sid, kind, 10 + idx)
        store.collaboration.ensureCoordinator({ collabId: sid, sessionId: sid, model: MODEL, at: 10 + idx })
        store.collaboration.registerWorker({ collabId: sid, name: 'w', sessionId: `sess-w-${kind}`, model: MODEL, at: 10 + idx })
        store.collaboration.postMessage({ collabId: sid, sender: 'w', content: '@coordinator 处理一次', at: 11 + idx })
        expect(store.collaboration.consumeBoard(sid, { includeUnmentioned: false, at: 12 + idx }).hasMention).toBe(true)
        if (kind === 'tool-call') {
          store.serviceFor(sid).appendEntry({ kind: 'tool-call', content: { text: '' }, payload: { id: 'c1', name: 'x', args: {} }, at: 13 + idx })
        } else if (kind === 'tool-result') {
          store.serviceFor(sid).appendEntry({ kind: 'tool-result', content: { text: '' }, payload: { ok: true, output: { text: 'ok' }, call: 'c1' }, at: 13 + idx })
        } else {
          store.serviceFor(sid).appendEntry({ kind, content: { text: 'handled' }, at: 13 + idx })
        }
        expect(store.collaboration.consumeBoard(sid, { includeUnmentioned: false, at: 14 + idx }).hasMention).toBe(false)
      }
    })
  })
})
