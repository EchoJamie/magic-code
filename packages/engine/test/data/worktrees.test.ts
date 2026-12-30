import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createRecordsStore, prepareRecordsDir } from '../../src/data/index.ts'
import { SCHEMA_VERSION } from '../../src/data/schema.ts'
import { databasePathOf, removeDataDir, tempDataDir } from './tmp.ts'

const T0 = 1_700_000_000_000
const ROOTS = ['/work/alpha']

function seedV5Database(dir: string): void {
  const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
  store.serviceFor('s-old').appendEntry({ kind: 'user', content: { text: '旧数据不能丢' }, at: T0 })
  store.setSessionTitle('s-old', '历史会话', T0)
  store.close()

  const db = new Database(databasePathOf(dir))
  try {
    db.exec(`
      DROP TABLE worktrees;
      DROP TABLE projects;
      ALTER TABLE sessions DROP COLUMN active_worktree;
      ALTER TABLE sessions DROP COLUMN model_choice;
      ALTER TABLE sessions DROP COLUMN kind;
      ALTER TABLE inputs DROP COLUMN failed_at;
      ALTER TABLE schedules DROP COLUMN model_json;
      ALTER TABLE schedule_runs DROP COLUMN final_entry_id;
      ALTER TABLE schedule_runs DROP COLUMN model_choice;
      ALTER TABLE schedule_runs DROP COLUMN model_provider;
      ALTER TABLE schedule_runs DROP COLUMN model_name;
      UPDATE records_meta SET value = '5' WHERE key = 'schema_version';
    `)
  } finally {
    db.close()
  }
}

describe('Schema v5 → 当前 迁移与 WorktreeStore', () => {
  test('v5 库经 prepareRecordsDir + createRecordsStore 原地无损升级到当前版本', async () => {
    const dir = tempDataDir()
    try {
      seedV5Database(dir)
      prepareRecordsDir(dir)
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        expect(SCHEMA_VERSION).toBe('15')
        expect(await store.listSessions()).toEqual([
          { id: 's-old', at: T0, title: '历史会话', workspace: ROOTS, archived: false },
        ])
        expect(store.worktrees.getSessionActiveWorktree('s-old')).toBeNull()
        const entries: string[] = []
        for await (const e of store.readEntries('s-old')) {
          if ('text' in e.content) entries.push(e.content.text)
        }
        expect(entries).toEqual(['旧数据不能丢'])
      } finally {
        store.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })

  test('projects / worktrees / sessions.active_worktree 事务读写与占用仲裁', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        store.createSession('s1', T0)
        store.anchorSessionWorkspace('s1', ROOTS)

        const project = store.worktrees.ensureProject({
          id: 'alpha-12345678',
          primaryRoot: '/work/alpha',
          name: 'alpha',
          now: T0,
        })
        expect(store.worktrees.ensureProject({
          id: 'alpha-other',
          primaryRoot: '/work/alpha',
          name: 'alpha-2',
          now: T0 + 10,
        })).toEqual(project)

        const wt = store.worktrees.upsertWorktree({
          id: 'wt-1',
          projectId: project.id,
          repoCommonDir: '/work/alpha/.git',
          repoName: 'alpha',
          alias: 'feat-x',
          path: '/magic/worktrees/alpha-12345678/feat-x',
          branch: 'feat/x',
          managed: true,
          ownerWorkRoot: 's1',
          state: 'active',
          createdAt: T0,
          updatedAt: T0,
        })
        expect(wt.managed).toBe(true)
        expect(store.worktrees.getWorktreeByAlias(project.id, 'feat-x')).toEqual(wt)
        expect(store.worktrees.getWorktreeByPath('/magic/worktrees/alpha-12345678/feat-x')).toEqual(wt)

        store.worktrees.setSessionActiveWorktree('s1', wt.id)
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBe('wt-1')
        expect(store.worktrees.listSessionsUsingWorktree('wt-1')).toEqual(['s1'])

        store.worktrees.updateWorktreeBranch('wt-1', 'feat/x2', T0 + 20)
        expect(store.worktrees.getWorktree('wt-1')?.branch).toBe('feat/x2')

        store.worktrees.setWorktreeOwner('wt-1', null, T0 + 30)
        expect(store.worktrees.getWorktree('wt-1')?.ownerWorkRoot).toBeNull()

        store.worktrees.transaction(() => {
          store.worktrees.markWorktreeRemoved('wt-1', T0 + 40)
          store.worktrees.setSessionActiveWorktree('s1', null)
        })
        expect(store.worktrees.listWorktrees(project.id)).toEqual([])
        expect(store.worktrees.listWorktrees(project.id, { includeRemoved: true })).toHaveLength(1)
        expect(store.worktrees.getSessionActiveWorktree('s1')).toBeNull()
      } finally {
        store.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })

  test('create(alias: "foo") → remove → create(alias: "foo") 清理 removed tombstone，不撞 UNIQUE 冲突', () => {
    const dir = tempDataDir()
    try {
      const store = createRecordsStore({ dataDir: dir, workspace: ROOTS })
      try {
        const project = store.worktrees.ensureProject({
          id: 'alpha-reuse',
          primaryRoot: '/work/alpha',
          name: 'alpha',
          now: T0,
        })

        const first = store.worktrees.upsertWorktree({
          id: 'wt-old',
          projectId: project.id,
          repoCommonDir: '/work/alpha/.git',
          repoName: 'alpha',
          alias: 'foo',
          path: '/magic/worktrees/alpha-reuse/foo',
          branch: 'feat/foo-1',
          managed: true,
          ownerWorkRoot: 's1',
          state: 'active',
          createdAt: T0,
          updatedAt: T0,
        })
        store.worktrees.markWorktreeRemoved(first.id, T0 + 10)
        expect(store.worktrees.getWorktree('wt-old')?.state).toBe('removed')

        const second = store.worktrees.upsertWorktree({
          id: 'wt-new',
          projectId: project.id,
          repoCommonDir: '/work/alpha/.git',
          repoName: 'alpha',
          alias: 'foo',
          path: '/magic/worktrees/alpha-reuse/foo',
          branch: 'feat/foo-2',
          managed: true,
          ownerWorkRoot: 's2',
          state: 'active',
          createdAt: T0 + 20,
          updatedAt: T0 + 20,
        })
        expect(second.state).toBe('active')
        expect(second.id).toBe('wt-new')
        expect(store.worktrees.getWorktree('wt-old')).toBeUndefined()
        expect(store.worktrees.listWorktrees(project.id)).toEqual([second])

        // 分别按同 alias 不同 path、同 path 不同 alias 复用也会清掉旧 tombstone
        store.worktrees.markWorktreeRemoved('wt-new', T0 + 30)
        const sameAliasDiffPath = store.worktrees.upsertWorktree({
          ...second,
          id: 'wt-new-2',
          path: '/magic/worktrees/alpha-reuse/foo-alt',
          updatedAt: T0 + 40,
        })
        expect(store.worktrees.getWorktree('wt-new')).toBeUndefined()
        expect(sameAliasDiffPath.id).toBe('wt-new-2')

        store.worktrees.markWorktreeRemoved('wt-new-2', T0 + 50)
        const samePathDiffAlias = store.worktrees.upsertWorktree({
          ...sameAliasDiffPath,
          id: 'wt-new-3',
          alias: 'foo-renamed',
          updatedAt: T0 + 60,
        })
        expect(store.worktrees.getWorktree('wt-new-2')).toBeUndefined()
        expect(samePathDiffAlias.id).toBe('wt-new-3')

        // 与 active 行冲突仍须报错，且不误删无关 removed tombstone
        const tombstone = store.worktrees.upsertWorktree({
          ...samePathDiffAlias,
          id: 'wt-tombstone',
          alias: 'bar',
          path: '/magic/worktrees/alpha-reuse/bar',
          state: 'removed',
          ownerWorkRoot: null,
          updatedAt: T0 + 70,
        })
        expect(() => store.worktrees.upsertWorktree({
          ...samePathDiffAlias,
          id: 'wt-conflict',
          alias: tombstone.alias,
          path: samePathDiffAlias.path,
          state: 'active',
        })).toThrow()
        expect(store.worktrees.getWorktree('wt-tombstone')?.state).toBe('removed')
      } finally {
        store.close()
      }
    } finally {
      removeDataDir(dir)
    }
  })
})
