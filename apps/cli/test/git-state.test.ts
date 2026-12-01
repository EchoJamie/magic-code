import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/contracts'
import { makeStage } from './support.ts'

describe('assembly · git.state 按需现读与边界刷新', () => {
  test('turn.start / exec / turn.end / git.refresh 按需现读，变化才发且不落 SQLite 持久账', async () => {
    const stage = makeStage()
    try {
      const repo = realpathSync(stage.workspace)
      mkdirSync(join(repo, '.git'), { recursive: true })
      writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')

      const events: KernelEvent[] = []
      const assembly = stage.assemble({
        turns: [
          {
            toolCalls: [{
              name: 'exec',
              args: {
                description: '切换分支文件',
                command: `printf 'ref: refs/heads/feat/slice-1\\n' > .git/HEAD`,
              },
            }],
            usage: { inputTokens: 10, outputTokens: 5 },
          },
          { text: '分支已切换', usage: { inputTokens: 15, outputTokens: 6 } },
        ],
      })
      const off = assembly.shell.subscribe(ev => events.push(ev))
      try {
        await assembly.boot()

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('等待 turn.end 超时')), 10_000)
          const stopWatch = assembly.shell.subscribe(ev => {
            if (ev.kind === 'turn.end' && !ev.data.continues) {
              clearTimeout(timer)
              stopWatch()
              resolve()
            }
          })
          assembly.shell.send({ type: 'input.submit', text: '切分支' })
        })

        const gitEvents = events.filter((e): e is Extract<KernelEvent, { kind: 'git.state' }> => e.kind === 'git.state')
        // 1) turn.start 首次观测为 main；2) exec 结束后观测到切换为 feat/slice-1；turn.end 读数未变不重复发送
        expect(gitEvents.map(e => e.data.git?.branch)).toEqual(['main', 'feat/slice-1'])

        // 显式 git.refresh 强制现读推一次（即使未变更）
        assembly.shell.send({ type: 'git.refresh' })
        await Bun.sleep(10)
        const afterRefresh = events.filter((e): e is Extract<KernelEvent, { kind: 'git.state' }> => e.kind === 'git.state')
        expect(afterRefresh).toHaveLength(3)
        expect(afterRefresh.at(-1)?.data.git?.branch).toBe('feat/slice-1')

        // 瞬时事件不落 SQLite 持久事件表
        const db = new Database(assembly.paths.database, { readonly: true })
        try {
          const persisted = db.query("SELECT count(*) as c FROM events WHERE kind = 'git.state'").get() as { c: number }
          expect(persisted.c).toBe(0)
        } finally {
          db.close()
        }
      } finally {
        off()
        assembly.close()
      }
    } finally {
      stage.dispose()
    }
  })
})
