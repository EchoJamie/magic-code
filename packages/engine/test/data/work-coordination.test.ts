import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createRecordsStore } from '../../src/data/index.ts'
import { databasePathOf, removeDataDir, tempDataDir } from './tmp.ts'

describe('MAGIC-19 · 3 张瘦表协作与 Board 持久化', () => {
  const model = {
    protocol: 'chat-completions' as const,
    endpoint: 'http://test/v1',
    choice: 'spell' as const,
    provider: 'test',
    model: 'model-a',
  }

  test('名册创建与唯一 slug 约束、model/worktree/state/last_error 与 task 绑定', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/w'] })
    try {
      const coord = store.collaboration.ensureCoordinator({
        collabId: 'root',
        sessionId: 'root',
        model,
        at: 10,
      })
      expect(coord.name).toBe('coordinator')
      expect(coord.state).toBe('working')

      store.collaboration.mutateTasks('root', {
        op: 'create',
        tasks: [
          { id: 't1', title: '解析词法' },
          { id: 't2', title: '单测回归', dependsOn: ['t1'] },
        ],
      }, 11)

      const worker = store.collaboration.registerWorker({
        collabId: 'root',
        name: 'parser',
        sessionId: 'sess-parser',
        role: 'engineer',
        workspaceMode: 'worktree',
        worktreePath: '/tmp/wt-parser',
        model,
        readonly: false,
        taskId: 't1',
        at: 12,
      })
      expect(worker.role).toBe('engineer')
      expect(worker.workspaceMode).toBe('worktree')
      expect(worker.worktreePath).toBe('/tmp/wt-parser')
      expect(worker.taskId).toBe('t1')

      // 任务负责人联动，且由 pending 自动推为 in_progress（无审批锁）。
      const tasks = store.collaboration.listTasks('root')
      expect(tasks.find(t => t.id === 't1')).toMatchObject({ owner: 'parser', status: 'in_progress' })

      // 拒绝非法 slug 与重名。
      expect(() => store.collaboration.registerWorker({
        collabId: 'root',
        name: 'all',
        sessionId: 's-x',
        workspaceMode: 'inherit',
        readonly: false,
        at: 13,
      })).toThrow(/不能为 all 或 coordinator/)
      expect(() => store.collaboration.registerWorker({
        collabId: 'root',
        name: 'parser',
        sessionId: 's-y',
        workspaceMode: 'inherit',
        readonly: false,
        at: 14,
      })).toThrow(/已存在/)

      // 成员状态与系统错误仅落 collab_members.last_error，不进 board_messages。
      store.collaboration.updateMemberState('sess-parser', {
        state: 'stopped',
        at: 15,
        lastError: 'HTTP 429 rate limit',
      })
      expect(store.collaboration.getMember('root', 'parser')).toMatchObject({
        state: 'stopped',
        lastError: 'HTTP 429 rate limit',
      })
      expect(store.collaboration.readMessages('root')).toEqual([])

      // 模型在位切换。
      const upgraded = { ...model, choice: 'arcane' as const, model: 'model-pro' }
      const updated = store.collaboration.updateMemberModel('root', 'parser', upgraded, 16)
      expect(updated.model).toEqual(upgraded)
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('board_messages 顺序 #seq、@mention 解析、游标消费去重与事务回滚', async () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/w'] })
    try {
      store.collaboration.ensureCoordinator({ collabId: 'root', sessionId: 'root', at: 1 })
      store.collaboration.registerWorker({
        collabId: 'root',
        name: 'parser',
        sessionId: 'sess-parser',
        workspaceMode: 'inherit',
        readonly: false,
        at: 2,
      })
      store.collaboration.registerWorker({
        collabId: 'root',
        name: 'tester',
        sessionId: 'sess-tester',
        workspaceMode: 'inherit',
        readonly: true,
        at: 3,
      })

      const m1 = store.collaboration.postMessage({
        collabId: 'root',
        sender: 'coordinator',
        content: '@parser 检查 lexer.ts',
        at: 10,
      })
      expect(m1.seq).toBe(1)
      expect(m1.mentions).toEqual(['parser'])

      // 普通进度帖不 @tester，不会惊动/打断 tester。
      const m2 = store.collaboration.postMessage({
        collabId: 'root',
        sender: 'parser',
        content: '[checkpoint] #1 已读完 lexer.ts',
        at: 11,
      })
      expect(m2.seq).toBe(2)
      expect(m2.mentions).toEqual([])

      expect(store.collaboration.unreadMessages('sess-tester').hasMention).toBe(false)
      expect(store.collaboration.consumeBoard('sess-tester', { at: 12 })).toEqual({
        messages: [],
        entryIds: [],
        hasMention: false,
      })

      // parser 消费 @parser 后写入引用条目并推进游标，重复消费不重记。
      const p1 = store.collaboration.consumeBoard('sess-parser', { at: 13 })
      expect(p1.hasMention).toBe(true)
      expect(p1.messages.map(m => m.seq)).toEqual([1])
      expect(p1.entryIds).toHaveLength(1)
      expect(store.collaboration.getMember('root', 'parser')?.readSeq).toBe(1)
      expect(store.collaboration.getMember('root', 'parser')?.lastPostSeq).toBe(2)
      expect(store.collaboration.consumeBoard('sess-parser', { at: 14 }).messages).toEqual([])

      const parserEntries = await Array.fromAsync(store.readEntries('sess-parser'))
      expect(parserEntries).toHaveLength(1)
      expect(parserEntries[0]?.kind).toBe('agent-message')
      expect(parserEntries[0]?.payload).toEqual({ collabId: 'root', seq: 1, sender: 'coordinator' })

      // 不能绕过 collaboration.consumeBoard 直接写 agent-message。
      expect(() =>
        store.serviceFor('root').appendEntry({
          kind: 'agent-message',
          content: { text: '' },
          payload: { collabId: 'root', seq: 1, sender: 'coordinator' },
          source: 'root',
          at: 15,
        }),
      ).toThrow('send/consume')

      // 测试 @all 唤醒 tester 并验证条目写入失败时游标回滚。
      store.collaboration.postMessage({
        collabId: 'root',
        sender: 'coordinator',
        content: '@all 同步一下当前进度',
        at: 16,
      })
      const db = new Database(databasePathOf(dir))
      try {
        db.exec("CREATE TRIGGER fail_board_entry BEFORE INSERT ON entries WHEN NEW.kind='agent-message' AND NEW.session='sess-tester' BEGIN SELECT RAISE(ABORT, 'disk full'); END")
        expect(() => store.collaboration.consumeBoard('sess-tester', { at: 17 })).toThrow('disk full')
        expect(store.collaboration.getMember('root', 'tester')?.readSeq).toBe(0)
        db.exec('DROP TRIGGER fail_board_entry')
      } finally {
        db.close()
      }
      const okConsume = store.collaboration.consumeBoard('sess-tester', { at: 18 })
      expect(okConsume.hasMention).toBe(true)
      expect(okConsume.messages.map(m => m.seq)).toEqual([1, 2, 3])
      expect(store.collaboration.getMember('root', 'tester')?.readSeq).toBe(3)
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })

  test('board_tasks 轻量 DAG（create / update / clear）无环与唯一性校验、无审批锁', () => {
    const dir = tempDataDir()
    const store = createRecordsStore({ dataDir: dir, workspace: ['/w'] })
    try {
      store.collaboration.ensureCoordinator({ collabId: 'root', sessionId: 'root', at: 1 })
      const created = store.collaboration.mutateTasks('root', {
        op: 'create',
        tasks: [
          { id: 'a', title: '任务 A' },
          { id: 'b', title: '任务 B', dependsOn: ['a'] },
        ],
      }, 2)
      expect(created).toHaveLength(2)

      // 禁止构环
      expect(() =>
        store.collaboration.mutateTasks('root', { op: 'update', task: { id: 'a', dependsOn: ['b'] } }, 3),
      ).toThrow(/环/)

      // 自由推进与清空（无任何审批锁）
      const done = store.collaboration.mutateTasks('root', { op: 'update', task: { id: 'a', status: 'done', note: '已验收' } }, 4)
      expect(done.find(t => t.id === 'a')).toMatchObject({ status: 'done', note: '已验收' })

      store.collaboration.mutateTasks('root', { op: 'clear' }, 5)
      expect(store.collaboration.listTasks('root')).toEqual([])
    } finally {
      store.close()
      removeDataDir(dir)
    }
  })
})
