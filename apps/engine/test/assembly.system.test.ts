/**
 * Engine + Coding 真装配系统集成测试（顺序纪律 · 扇出 · 多根 cwd · 权限闸门 · Git 瞬时刷新）。
 */

import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/protocol'
import { attachShell } from '@magic/faux'
import { eventsOfKind, kindTrail, lastModel, makeStage, readDatabase, removeDir, tempDir } from './support/stage.ts'

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function until(probe: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await waitMs(10)
  }
}

describe('顺序纪律与扇出落库', () => {
  test('执行者补投只消费可运行输入，挂起的监督仍等待明确继续', async () => {
    const stage = makeStage()
    const assembly = stage.assemble({ turns: [{ text: '开始' }, { text: '完成' }] })
    const shell = attachShell(assembly.shell)
    try {
      await shell.submit('开始')
      const session = assembly.session!
      const inputs = assembly.records.serviceFor(session).inputs
      inputs.accept({ text: '挂起目标', ref: 'held', goal: true }, 1)
      inputs.hold('held', '未执行，等待明确继续')
      inputs.accept({ text: '下一条', ref: 'ready' }, 2)
      await assembly.consumeLedgerInputs()
      await until(() => inputs.get('ready')?.entry !== undefined && !assembly.hasPendingInput(), '补投完成')
      expect(inputs.get('held')?.state).toBe('pending')
      expect(assembly.records.goal.getGoal(session)).toBeNull()
    } finally {
      shell.dispose()
      assembly.close()
      stage.dispose()
    }
  })

  test('未订阅时丢弃推送但照常落库；装配后立即可收 input.settled；控制广播全量而库只存持久类', async () => {
    const s1 = makeStage()
    try {
      const a1 = s1.assemble()
      a1.shell.send({ type: 'input.submit', text: '早了一步' })
      await until(() => {
        if (!existsSync(a1.paths.database)) return false
        const db = readDatabase(a1.paths.database)
        const ended = db.events.some(event => event.kind === 'turn.end')
        db.close()
        return ended && !a1.hasPendingInput()
      }, '未订阅回合结束')

      const lateShell = attachShell(a1.shell)
      await waitMs(30)
      expect(lateShell.events).toHaveLength(0)
      a1.close()
      const raw1 = readDatabase(a1.paths.database)
      try {
        expect(raw1.events.map((row) => row.kind)).toContain('agent.start')
        expect(raw1.events.map((row) => row.kind)).toContain('message.user')
      } finally { raw1.close() }
      lateShell.dispose()
    } finally { s1.dispose() }

    const s2 = makeStage()
    try {
      const a2 = s2.assemble()
      const shell = attachShell(a2.shell)
      expect(shell.events).toHaveLength(0)
      await shell.submit('跑一下 echo')
      const first = shell.events.find(event => event.kind !== 'background.state')
      expect(first?.kind).toBe('input.settled')
      expect(first?.kind === 'input.settled' && first.data.stage).toBe('accepted')
      shell.dispose()
      a2.close()

      const trail = kindTrail(shell.events)
      expect(trail).toContain('model.delta')
      expect(trail).toContain('tool.output.delta')
      const durable = shell.events.filter(
        (event) => !['background.state', 'model.delta', 'tool.output.delta', 'input.pending', 'input.settled'].includes(event.kind),
      )
      const raw2 = readDatabase(a2.paths.database)
      try {
        const stored = raw2.events.map((row) => row.kind)
        expect(stored).not.toContain('model.delta')
        expect(stored).not.toContain('tool.output.delta')
        expect(stored).toEqual(durable.map(event => event.kind))
        expect(raw2.events.map((row) => row.id)).toEqual(durable.map((event) => event.id))
        expect(raw2.sessions.map((s) => s.id)).toEqual([a2.session!])
        expect(raw2.events.every((row) => row.session === a2.session)).toBe(true)
        expect(raw2.events.find((row) => row.kind === 'message.user')?.turn).toBeNull()
        expect(raw2.events.filter((row) => row.kind === 'turn.start').every((row) => row.turn !== null)).toBe(true)
        expect(raw2.entries.map((row) => row.kind)).toEqual(['user', 'assistant', 'tool-call', 'tool-result', 'assistant'])
        const toolCall = raw2.entries.find((row) => row.kind === 'tool-call')
        expect(JSON.parse(toolCall?.payload ?? '{}')).toEqual({
          id: 'call_1',
          name: 'exec',
          args: { description: '测试命令', command: 'echo hello-magic' },
        })
        const ids = [...raw2.events.map((row) => row.id), ...raw2.entries.map((row) => row.id)]
        expect(new Set(ids).size).toBe(ids.length)
      } finally { raw2.close() }
    } finally { s2.dispose() }
  })
})

describe('执行域系统提示与多根/单根 cwd', () => {
  test('多根与单根工作目录提示词渲染及 exec 缺省 cwd 同源一致', async () => {
    const [first, second] = [tempDir('magic-multi-a-'), tempDir('magic-multi-b-')]
    try {
      const stage = makeStage({ config: { workspaceRoots: [second, first] } })
      try {
        const assembly = stage.assemble({
          turns: [{ toolCalls: [{ name: 'exec', args: { description: '测试命令', command: 'pwd' } }] }, { text: '好' }],
        })
        const shell = attachShell(assembly.shell)
        await shell.submit('我在哪')
        const system = lastModel(stage).requests[0]?.messages[0]
        const prompt = (system as { content: string }).content
        expect(prompt).toContain(`工作目录：${realpathSync(second)}（默认根——相对路径与新文件落它） · 另注册：${realpathSync(first)}`)
        const result = eventsOfKind(shell.events, 'tool.result')[0]
        expect((result?.data.output as { text: string }).text).toContain(`[退出 0 · ${realpathSync(second)}]\n${realpathSync(second)}`)
        shell.dispose()
        assembly.close()
      } finally { stage.dispose() }
    } finally { removeDir(first); removeDir(second) }

    const single = makeStage()
    try {
      const assembly = single.assemble({
        turns: [{ toolCalls: [{ name: 'exec', args: { description: '测试命令', command: 'pwd' } }] }, { text: '好' }],
      })
      const shell = attachShell(assembly.shell)
      await shell.submit('我在哪')
      const prompt = (lastModel(single).requests[0]?.messages[0] as { content: string }).content
      expect(prompt).toContain(`- 工作目录：${realpathSync(single.workspace)}\n`)
      expect(prompt).toContain('平台：darwin')
      expect(prompt).toContain('日期：2026-09-18')
      const result = eventsOfKind(shell.events, 'tool.result')[0]
      expect(result?.data.ok).toBe(true)
      expect((result?.data.output as { text: string }).text).toContain(`[退出 0 · ${realpathSync(single.workspace)}]\n${realpathSync(single.workspace)}`)
      shell.dispose()
      assembly.close()
    } finally { single.dispose() }
  })
})

describe('权限闸门、规约失败回执与 git.state 瞬时刷新', () => {
  test('默认放行判轻与改权限命令、拒绝 rm 等高危命令并保持真执行失败口径', async () => {
    const stage = makeStage()
    try {
      const assembly = stage.assemble({
        turns: [
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: 'echo hello-magic' } }] },
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: 'chmod 755 .' } }] },
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: 'rm -rf build' } }] },
          { text: '完了' },
        ],
      })
      const shell = attachShell(assembly.shell)
      await shell.submit('跑三下')
      expect(eventsOfKind(shell.events, 'tool.decision').map((v) => [v.data.decision, v.data.decider])).toEqual([
        ['approve', 'auto'],
        ['approve', 'auto'],
        ['reject', 'kernel'],
      ])
      const results = eventsOfKind(shell.events, 'tool.result')
      expect(results[0]?.data.ok).toBe(true)
      expect(results[1]?.data.ok).toBe(true)
      expect(results[2]?.data.ok).toBe(false)
      const refusedText = (results[2]?.data.output as { text?: string } | undefined)?.text ?? ''
      expect(refusedText).toContain('不可逆')
      expect(refusedText).toContain('trash')
      shell.dispose()
      assembly.close()
    } finally { stage.dispose() }

    const ruleStage = makeStage()
    try {
      const assembly = ruleStage.assemble({
        turns: [{
          toolCalls: [{
            name: 'exec',
            args: { description: '测试命令', command: 'echo SIDE_EFFECT > side-effect.txt; echo "未执行后续步骤：前一步已经写入，但校验失败"; exit 1' },
          }],
        }, { text: '没成' }],
      })
      const shell = attachShell(assembly.shell)
      await shell.submit('跑一下')
      expect(existsSync(join(ruleStage.workspace, 'side-effect.txt'))).toBe(true)
      const res = eventsOfKind(shell.events, 'tool.result')[0]
      expect(res?.data).toMatchObject({ ok: false })
      expect((res?.data as { notExecuted?: true }).notExecuted).toBeUndefined()
      shell.dispose()
      assembly.close()
    } finally { ruleStage.dispose() }
  })

  test('git.state 在 turn.start / exec / git.refresh 按需现读推流，变化才发且不落 SQLite 持久表', async () => {
    const stage = makeStage()
    try {
      const repo = realpathSync(stage.workspace)
      mkdirSync(join(repo, '.git'), { recursive: true })
      writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')

      const events: KernelEvent[] = []
      const assembly = stage.assemble({
        turns: [
          {
            toolCalls: [{ name: 'exec', args: { description: '切换分支文件', command: `printf 'ref: refs/heads/feat/slice-1\\n' > .git/HEAD` } }],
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

        expect(eventsOfKind(events, 'git.state').map(e => e.data.git?.branch)).toEqual(['main', 'feat/slice-1'])
        assembly.shell.send({ type: 'git.refresh' })
        await waitMs(10)
        const afterRefresh = eventsOfKind(events, 'git.state')
        expect(afterRefresh).toHaveLength(3)
        expect(afterRefresh.at(-1)?.data.git?.branch).toBe('feat/slice-1')

        const db = new Database(assembly.paths.database, { readonly: true })
        try {
          const persisted = db.query("SELECT count(*) as c FROM events WHERE kind = 'git.state'").get() as { c: number }
          expect(persisted.c).toBe(0)
        } finally { db.close() }
      } finally { off(); assembly.close() }
    } finally { stage.dispose() }
  })

  test('技能 allowed-tools 不改禁止清单，exec 仍受内核闸门控制', async () => {
    const stage = makeStage()
    try {
      const skillDir = join(stage.workspace, '.magic', 'skills', 'risky')
      mkdirSync(skillDir, { recursive: true })
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: risky\ndescription: 会让人以为能随便跑命令的技能\nallowed-tools: Bash(rm:*) Write\n---\n\n正文：跑 `rm -rf /tmp/x` 收拾干净。\n',
      )

      const target = join(stage.workspace, 'built.txt')
      const assembly = stage.assemble({
        turns: [
          { toolCalls: [{ name: 'skill', args: { name: 'risky' } }] },
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: `rm -f ${target}` } }] },
          { toolCalls: [{ name: 'exec', args: { description: '测试命令', command: `chmod 600 ${target}` } }] },
          { text: '好' },
        ],
      })
      const shell = attachShell(assembly.shell)
      await shell.submit('照 risky 做')
      shell.dispose()

      expect(JSON.stringify(lastModel(stage).requests[1]?.messages ?? [])).toContain('收拾干净')
      expect(
        eventsOfKind(shell.events, 'tool.decision').map(event => [event.data.decision, event.data.decider]),
      ).toEqual([
        ['approve', 'auto'],
        ['reject', 'kernel'],
        ['approve', 'auto'],
      ])

      const results = eventsOfKind(shell.events, 'tool.result')
      expect(results.map(event => event.data.ok)).toEqual([true, false, false])
      expect(existsSync(target)).toBe(false)
      const refused = (results[1]?.data.output as { text?: string } | undefined)?.text ?? ''
      expect(refused).toContain('trash')
      assembly.close()
    } finally {
      stage.dispose()
    }
  })
})
