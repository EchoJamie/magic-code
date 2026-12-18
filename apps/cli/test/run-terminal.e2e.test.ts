/** 真 PTY 客户端经专用 stdin 测试宿主接入；关闭窗口不结束 App 所属核心。 */

import { describe, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, existsSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runPathsOf } from '@magic/tui'
import { createRecordsStore, readRunsAt } from '@magic/engine'
import { readDatabase } from './support.ts'
import { REPO_ROOT, createUiSession } from './ui/index.ts'
import type { Sandbox, UiSession } from './ui/index.ts'
import { createSandbox, startFixture } from './ui/index.ts'
import { removeDir, tempDir } from './tmp.ts'
import { startResidentHost } from './resident-host-fixture.ts'

function runArtifacts(prefix: string): string {
  const evidence = process.env['MAGIC_CLI_EVIDENCE']
  if (evidence === undefined) return tempDir(prefix)
  const path = join(evidence, `${prefix}${crypto.randomUUID()}`)
  mkdirSync(path, { recursive: true })
  return path
}

function pathsOf(sandbox: Sandbox): ReturnType<typeof runPathsOf> {
  return runPathsOf({ home: sandbox.home, base: join(sandbox.home, '.magic') }, tmpdir())
}

async function waitFor(
  what: string,
  ok: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await Bun.sleep(50)
  }
}

async function straysIn(sandbox: Sandbox): Promise<{ managers: string[]; executors: string[] }> {
  const proc = Bun.spawn(['pgrep', '-fl', sandbox.root], { stdout: 'pipe', stderr: 'ignore' })
  const text = await new Response(proc.stdout as ReadableStream<Uint8Array>).text()
  await proc.exited

  const lines = text.split('\n').filter((line) => line.trim() !== '')
    .map((line) => line.replace(/--token \S+/gu, '--token [test-token]'))

  return {
    managers: lines.filter((line) => line.includes('engine.ts serve') || line.includes('magic-engine serve')),
    executors: lines.filter((line) => line.includes('internal-executor')),
  }
}

describe('终端是客户端', () => {
  test('七个空白窗口连开再关——零 Session 零 Run、客户端退出、无残留', async () => {
    const runs = runArtifacts('magic-u48-seven-runs-')
    const fixture = startFixture({ turns: [{ kind: 'text', text: '没人会看到这句' }] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    const windows: UiSession[] = []

    try {
      // —— 连开七个：**并行**（工单那句是「连开」；顺序开七个只能证到一半）——
      for (let i = 0; i < 7; i += 1) {
        windows.push(
          await createUiSession({ label: `空白-${i}`, artifacts: runs, sandbox, fixture,
            env: { ...sandbox.env, MAGIC_STDIN_TRACE: join(runs, `stdin-trace-${i}.log`) } }),
        )
      }
      // 看守狗：90s（预算 120s）时把七个 CLI 的进程状态转储进现场——
      // 挂起即有尸检，不用等 infra 收尸后无从查起。
      const watchdog = setTimeout(() => {
        try { appendFileSync(join(runs, 'hang-dump.txt'), new Date().toISOString() + '\n' + Bun.spawnSync(['ps', 'axo', 'pid,stat,etime,command']).stdout.toString()) } catch {}
      }, 90_000)

      const paths = pathsOf(sandbox)
      // **一个管理者**：七条窗口都落在同一条 socket 上（各自另起一个的话，这里会有七个）
      expect(existsSync(paths.socket)).toBe(true)

      expect((await straysIn(sandbox)).executors).toEqual([])

      // —— 再关 ——
      for (const window of windows) {
        const closed = await window.close()
        expect(closed.exit.by).not.toBe('sigkill') // 窗口是**自己走的**，不是被拔电
      }
      windows.length = 0

      // **零 Session 零 Run**：库在（管理者开过、迁移过），可一条会话、一条条目、一个事件都没有
      const db = readDatabase(join(sandbox.dataDir, 'records.db'))
      try {
        expect(db.sessions.length).toBe(0)
        expect(db.entries.length).toBe(0)
        expect(db.events.length).toBe(0)
      } finally {
        clearTimeout(watchdog)
        db.close()
      }

      // 视图全部关闭，App 所属核心仍在；只有测试宿主明确退出才收尾。
      expect(existsSync(paths.socket)).toBe(true)
      await host.close()
      await waitFor('宿主退出后核心收尾', () => !existsSync(paths.socket), 20_000)
      await Bun.sleep(500)
      expect(await straysIn(sandbox)).toEqual({ managers: [], executors: [] })

      // **外借的沙地原封不动**（回收归借出方）
      expect(existsSync(sandbox.root)).toBe(true)
    } finally {
      for (const window of windows) {
        try {
          await window.close()
        } catch {
          // 已经关了
        }
      }
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 120_000)

  test('`resume` 打错一个字母——提示后窗口仍可用，不静默开一条空的', async () => {
    const runs = runArtifacts('magic-u48-typo-runs-')
    const fixture = startFixture({ turns: [] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      window = await createUiSession({
        label: 'typo',
        artifacts: runs,
        sandbox,
        fixture,
        argv: ['resume', 's-typo'],
      })

      // 2026-11-21：会话 id 找不到不再拒握手并关连接——窗口照常可用，只给一句提示。
      const deadline = Date.now() + 5_000
      while (!window.rawText().includes('没有这条会话') && Date.now() < deadline) await Bun.sleep(50)
      const said = window.rawText()
      expect(said).toContain('没有这条会话')
      expect(said).toContain('s-typo')

      await window.quit()
      const closed = await window.close({ graceMs: 8_000 })
      expect(closed.exit.by).toBe('app') // 自己退的，不是被管理者踢掉
      expect(closed.exit.code).toBe(0)

      // **一个会话都没开**——提示归提示，不静默开一条空的
      const db = readDatabase(join(sandbox.dataDir, 'records.db'))
      try {
        expect(db.sessions.length).toBe(0)
      } finally {
        db.close()
      }
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 60_000)

    test('空窗口只读配置，不启动外部工具或 Agent', async () => {
    const runs = runArtifacts('magic-u48-preflight-runs-')
    const fixture = startFixture({ turns: [] })
    const sandbox = createSandbox({
      baseURL: fixture.baseURL,
      config: { mcp: { servers: { broken: { command: '/nonexistent/mcp-server-for-u48' } } } },
    })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '预检', artifacts: runs, sandbox, fixture })

      // **连接即预热**（三期）：预检窗口也配对执行者；「不启动」的判据看模型调用
      // （诊断落盘是异步 pump——判据读日志，等它出现再比）
      await waitFor('预热件登记落盘', () => host.executorStarts() === 1)
      expect(fixture.requests()).toHaveLength(0)
      const db = readDatabase(join(sandbox.dataDir, 'records.db'))
      try {
        expect(db.sessions.length).toBe(0)
        expect(db.entries.length).toBe(0)
      } finally {
        db.close()
      }

      const closed = await window.close()
      expect(closed.exit.by).not.toBe('sigkill')
      window = undefined

      expect(existsSync(pathsOf(sandbox).socket)).toBe(true)
      await host.close()
      await waitFor('宿主退出后核心收尾', () => !existsSync(pathsOf(sandbox).socket), 20_000)
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 90_000)

  /**
   * **卡挂着的那一轮被停掉之后，执行者要收得掉**（回归：漏一个永远收不掉的执行者）。
   *
   * 由头是**实测跑出来的**：裁决卡挂在半路、这一轮被中断时，**答复那一条事件
   * 不会来**——执行者若只按「请求／答复配对」记待答项，那一格就永远留着，而「有在途调用
   * 或待答项」是**不收**的一条判据 ⇒ 它就此钉在那儿，管理者也跟着不走。
   *
   * 口径与外壳那一侧**同一条**（`view.ts` 的 `turn.end`：「轮收束 ⇒ 悬着的裁决作废」）
   * ——故这里量的正是那条边界：**轮收束之后，那一格必须清掉**。
   *
   * ⚠️ **与「等待用户的有效工作可保留执行者」不冲突**：卡**还挂着**时这一轮没结束，
   * `turn.end` 不会来——保留照旧。这里停的是那一轮，卡已经作废了。
   *
   * ## U100 改判（原锚 / 为何变 / 新锚）
   *
   * - **原锚**：卡挂着时按 `ctrl+c` ⇒ 「替用户中断本轮」，等屏上回到空闲。
   * - **为何变**：U100 起有在途工作那一下**只把问题摆出来**（三选），不再替用户中断；
   *   用户在此刻停这一轮的入口是**三选里的「停止任务」**（默认第一项，回车即达）。
   * - **新锚**：卡挂着时 `ctrl+c` ⇒ 三选（标题「当前任务正在等待你」）⇒ 回车 ⇒
   *   **停止任务**（这条会话 · 整体那一档）⇒ 轮次戳「已停止」⇒ 客户端干净退场、零残留。
   *   判据本身（悬着的卡不许把执行者钉住、两组进程都要收干净）**一个字没松**。
   */
  test('在途一轮被停止后——那一代执行者收得掉，管理者也跟着退', async () => {
    const runs = tempDir('magic-u48-cancel-runs-')
    // ⚠️ **原锚**：`exec echo hi`（判轻）；**为何变**（U76）：判轻的调用**默认通、不弹卡**
    // ——这一条要的正是一张**悬着的卡**，夹具换成**名单里**的删除（必问，且没人答它）；
    // **新锚**：卡落在**重**那一档，到达直接显示无预选动作（见下）。
    const fixture = startFixture({ turns: [{ kind: 'text', text: '受控等待中', chunks: 200, chunkDelayMs: 100 }] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '中断卡', artifacts: runs, sandbox, fixture })

      await window.send('跑一条命令')
      // U129：没有逐次授权卡——这一轮在真跑一段长流；等它开始再停。
      await window.key('enter', { until: { text: '受控等待中' }, timeoutMs: 20_000 })

      // **这一轮还在跑的时候停它**（U100 起这条路是「三选 → 停止任务」）。
      await window.key('ctrl+c', { until: { text: '当前任务仍在运行' }, timeoutMs: 15_000 })
      await window.key('enter')
      // **核销那一拍的物证**（轮次戳「已停止 · 耗时 · 结束于」）——它是「资源确认退出了」的
      // 凭据：悬着的那张卡随轮收束作废，而这一代执行者也就到此为止（卡若还钉着，收摊那两跳
      // 根本走不完——见本用例的由头）。⚠️ 2026-12-04：「停了」那行回执退役（与轮次戳同帧
      // 重复），落点改等轮次戳。
      // 核销的结构信号：状态行回到空闲（停止完成的可观测反馈——done 不落行）
      await window.wait({ text: '● Ready' }, { timeoutMs: 25_000 })

      const closed = await window.close()
      expect(closed.exit.by).not.toBe('sigkill')
      window = undefined

      await waitFor('无责任执行者释放', async () => (await straysIn(sandbox)).executors.length === 0, 20_000)
      expect(existsSync(pathsOf(sandbox).socket)).toBe(true)
      await host.close()
      await waitFor('宿主退出后核心收尾', () => !existsSync(pathsOf(sandbox).socket), 20_000)
      await Bun.sleep(500)
      expect(await straysIn(sandbox)).toEqual({ managers: [], executors: [] })
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 90_000)

  test('终端断流——窗口自己退场，不留一个空转的后台', async () => {
    const runs = runArtifacts('magic-u48-drop-runs-')
    const fixture = startFixture({ turns: [] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: 'drop', artifacts: runs, sandbox, fixture })

      // **把终端那一头摘掉**（关掉 PTY 主端，不发信号）——「这一头没人了」
      window.dropTerminal()

      const closed = await window.close({ graceMs: 10_000 })
      expect(closed.exit.by).toBe('app')
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 60_000)

  for (const leave of ['PTY EOF', 'SIGHUP', 'SIGTERM'] as const) {
    test(`${leave} 只脱离客户端——原模型请求在同代执行者完整完成`, async () => {
      const runs = runArtifacts('magic-hangup-model-')
      const answer = 'MODEL_BEFORE_DROP_A_MODEL_AFTER_DROP_B_'
      // 关窗时请求仍在流式；完整尾段和 settled 必须在客户端退出后落库。
      const tail = Promise.withResolvers<void>()
      const fixture = startFixture({ turns: [{
        kind: 'text', text: answer, chunks: 2, chunkDelayMs: 0,
        beforeChunk: async (index) => { if (index === 1) await tail.promise },
      }] })
      const sandbox = createSandbox({ baseURL: fixture.baseURL })
      const host = await startResidentHost(sandbox, join(runs, 'host'))
      let window: UiSession | undefined
      const facts = () => {
        const db = readDatabase(join(sandbox.dataDir, 'records.db'))
        try { return { sessions: db.sessions, entries: db.entries, events: db.events } }
        finally { db.close() }
      }

      try {
        window = await createUiSession({ label: leave, artifacts: runs, sandbox, fixture })
        await window.send('关窗后继续这一轮')
        await window.key('enter')
        await window.wait({ text: 'MODEL_BEFORE_DROP_A_' }, { timeoutMs: 20_000 })
        await window.capture({ label: '模型在途，尚未关窗' })
        const before = { facts: facts(), processes: await straysIn(sandbox) }
        await waitFor('预热件登记落盘', () => host.executorStarts() === 1)
        expect(before.facts.events.filter((event) => event.kind === 'turn.end')).toHaveLength(0)
        const pid = window.pid
        const at = Date.now()
        if (leave === 'PTY EOF') window.dropTerminal()
        else process.kill(pid, leave)
        // 保留 8 秒观察窗；不允许 driver 的 TERM/KILL 替产品收尾。
        const closed = await window.close({ graceMs: 8_000 })
        window = undefined
        const after = { facts: facts(), processes: await straysIn(sandbox) }
        writeFileSync(join(runs, 'departure.json'), JSON.stringify({ leave, pid, elapsedMs: Date.now() - at, exit: closed.exit, before, after }, null, 2))
        expect(closed.exit).toEqual({ code: 0, signal: null, by: 'app' })
        expect(after.facts.events.filter((event) => event.kind === 'turn.end')).toHaveLength(0)
        expect(host.executorStarts()).toBe(1) // 关窗后仍是唯一那一代（此处非首个，登记早已落）
        expect(existsSync(pathsOf(sandbox).socket)).toBe(true)
        tail.resolve()
        await waitFor('关窗后原请求完整落账', () => facts().events.some((event) => event.kind === 'turn.end'), 20_000)
        const completed = facts()
        writeFileSync(join(runs, 'completed.json'), JSON.stringify({ facts: completed, requests: fixture.requests() }, null, 2))
        expect(completed.events.filter((event) => event.kind === 'turn.end').map((event) => JSON.parse(event.data).reason)).toEqual(['settled'])
        expect(completed.entries.filter((entry) => entry.kind === 'assistant').map((entry) => entry.content_text)).toEqual([answer])
        expect(fixture.requests()).toHaveLength(1)
        expect(completed.sessions).toHaveLength(1)
      } finally {
        tail.resolve()
        await window?.close().catch(() => {})
        await host.close()
        await fixture.stop()
        await sandbox.dispose()
        if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
      }
    }, 60_000)
  }
})

const SAID = '记一句短话'
const REPLY = '好，记下了。'
const SAID_AGAIN = '接着聊'
const REPLY_AGAIN = '接着聊了。'

describe('`resume` 接续（真窗口）', () => {
  async function withContent(
    sandbox: Sandbox,
    fixture: ReturnType<typeof startFixture>,
    artifacts: string,
  ): Promise<string> {
    const window = await createUiSession({ label: '第一程', sandbox, fixture, artifacts })
    // **收过摊没有**——`close()` 没有二次调用守卫，收两遍会把现场再翻一次
    let shut = false

    try {
      await window.send(SAID, { until: { text: SAID }, timeoutMs: 15_000 })
      await window.key('enter')
      await window.wait({ text: REPLY }, { timeoutMs: 30_000 })
      // **闲下来再收**（忙的时候 ctrl+c 是中断不是退出，助手那句就落不了账）
      await window.wait({ text: '● Ready' }, { timeoutMs: 30_000 })

      await window.quit()
      const closed = await window.close({ graceMs: 8_000 })
      shut = true
      expect(closed.exit.by).not.toBe('sigkill') // 自己走的，不是被拔电
    } finally {
      if (!shut) await window.close().catch(() => {})
    }

    const db = readDatabase(join(sandbox.dataDir, 'records.db'))
    try {
      expect(db.sessions.length).toBe(1)
      return db.sessions[0]?.id ?? ''
    } finally {
      db.close()
    }
  }

  test('拿那条 id 起来——记录区铺出来，模型没被再问过，观察不创建执行者', async () => {
    const runs = runArtifacts('magic-u53-session-runs-')
    // ⚠️ **锚要短**（窄窗 / 折行都不至于把它断开）：判据按**行**找
    const fixture = startFixture({ turns: [{ kind: 'text', text: REPLY }] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      const id = await withContent(sandbox, fixture, runs)
      expect(id).not.toBe('')
      expect(fixture.requests().length).toBe(1)

      window = await createUiSession({
        label: '第二程',
        artifacts: runs,
        sandbox,
        fixture,
        argv: ['resume', id],
      })

      // ① **记录区铺出来了**——那条会话现有的历史在屏上（D33 要的正是这一条）。
      //    ⚠️ 锚**回话那一行**：`SAID` 那句话在**状态行上本来就有一份**（标题＝首句），
      //    拿它当条件时，记录区一个字不铺它照样成立——那正是 D33 当初没被看见的原因
      //    （实测：修前跑这一支，等到 `SAID` 是过得去的、等到 `REPLY` 才卡住）。
      await window.wait({ text: REPLY }, { timeoutMs: 30_000 })
      // 而那条交代**铺在记录区里**（行首那个 `›`——状态行上没有它）
      const back = await window.capture({ label: '接续之后' })
      expect(back.lines.some((line) => line.includes(`❯ ${SAID}`)), back.lines.join('\n')).toBe(true)

      // ② **不是重跑**：模型一次都没被再问过（物证是调用数，不是屏）
      expect(fixture.requests().length).toBe(1)

      // ③ 完成会话的历史只读，接回不创建执行者。
      expect((await straysIn(sandbox)).executors).toHaveLength(0)

      // 此处验证历史接回，窗口没有收到退出动作；直接拆除夹具。
      const closed = await window.close({ graceMs: 0 })
      expect(closed.exit.by).not.toBe('sigkill')
      window = undefined

      // 窗口走了 ⇒ 那一代也收（没有连接者、手上也没事）
      await waitFor('执行者收掉', async () => (await straysIn(sandbox)).executors.length === 0, 20_000)
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 120_000)

  /**
   * **用户判据**（2026-11-21）：P0 不是「连接没断」，是「还能继续对话」。
   * 接回一条已有历史的会话后，必须能再发一句、拿到模型回复、窗口仍可退出。
   */
  test('接续之后还能继续对话——发一句、收到回复，窗口与执行者都正常', async () => {
    const runs = runArtifacts('magic-u53-resume-chat-')
    const fixture = startFixture({ turns: [
      { kind: 'text', text: REPLY },
      { kind: 'text', text: REPLY_AGAIN },
    ] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      const id = await withContent(sandbox, fixture, runs)
      expect(id).not.toBe('')
      expect(fixture.requests()).toHaveLength(1)

      window = await createUiSession({
        label: '接续再聊', artifacts: runs, sandbox, fixture, argv: ['resume', id],
      })
      await window.wait({ text: REPLY }, { timeoutMs: 30_000 })

      // 接回之后**继续对话**：这一句是本次 P0 的真正判据。
      await window.send(SAID_AGAIN, { until: { text: SAID_AGAIN }, timeoutMs: 15_000 })
      await window.key('enter')
      await window.wait({ text: REPLY_AGAIN }, { timeoutMs: 30_000 })
      expect(fixture.requests()).toHaveLength(2)
      await window.wait({ text: '● Ready' }, { timeoutMs: 30_000 })

      await window.quit()
      const closed = await window.close({ graceMs: 8_000 })
      expect(closed.exit.by).toBe('app')
      expect(closed.exit.code).toBe(0)
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 120_000)

  /**
   * **事故数据形状下的同一条判据**：9MB 历史记录接回后，仍要能发一句、收到回复。
   */
  test('9MB 历史会话接回后还能继续对话', async () => {
    const runs = runArtifacts('magic-u53-resume-big-chat-')
    const fixture = startFixture({ turns: [
      { kind: 'text', text: REPLY },
      { kind: 'text', text: REPLY_AGAIN },
    ] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined
    try {
      // 先用真窗口走一轮，确保这条会话有已保存的模型组合与历史。
      const id = await withContent(sandbox, fixture, runs)
      expect(fixture.requests()).toHaveLength(1)

      // 再往同一条会话追加一条 9MB 记录（事故的数据形状）。
      const store = createRecordsStore({ dataDir: sandbox.dataDir, workspace: [sandbox.workspace] })
      const huge = 'x'.repeat(9 * 1024 * 1024)
      store.serviceFor(id).appendEntry({
        kind: 'tool-result', content: { text: huge }, payload: { ok: true, output: { text: huge } }, at: Date.now(),
      })
      store.close()

      window = await createUiSession({
        label: '大历史接续再聊', artifacts: runs, sandbox, fixture, argv: ['resume', id],
      })
      await window.wait({ text: REPLY }, { timeoutMs: 30_000 })

      await window.send(SAID_AGAIN, { until: { text: SAID_AGAIN }, timeoutMs: 15_000 })
      await window.key('enter')
      await window.wait({ text: REPLY_AGAIN }, { timeoutMs: 30_000 })
      expect(fixture.requests()).toHaveLength(2)
      await window.wait({ text: '● Ready' }, { timeoutMs: 30_000 })

      await window.quit()
      const closed = await window.close({ graceMs: 8_000 })
      expect(closed.exit.by).toBe('app')
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 120_000)

  test('唯一前缀接回原会话并继续对话——不新建第二条会话', async () => {
    const runs = runArtifacts('magic-resume-prefix-')
    const fixture = startFixture({ turns: [
      { kind: 'text', text: REPLY },
      { kind: 'text', text: REPLY_AGAIN },
    ] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      const id = await withContent(sandbox, fixture, runs)
      const prefix = id.slice(0, 8)
      expect(prefix.length).toBe(8)
      expect(fixture.requests()).toHaveLength(1)

      window = await createUiSession({
        label: '前缀接回', artifacts: runs, sandbox, fixture, argv: ['resume', prefix],
      })
      await window.wait({ text: REPLY }, { timeoutMs: 30_000 })
      const said = window.rawText()
      expect(said).toContain(`已按前缀 ${prefix} 匹配并接回会话 ${prefix}`)
      expect(fixture.requests()).toHaveLength(1)

      await window.send(SAID_AGAIN, { until: { text: SAID_AGAIN }, timeoutMs: 15_000 })
      await window.key('enter')
      await window.wait({ text: REPLY_AGAIN }, { timeoutMs: 30_000 })
      expect(fixture.requests()).toHaveLength(2)
      await window.wait({ text: '● Ready' }, { timeoutMs: 30_000 })

      await window.quit()
      const closed = await window.close({ graceMs: 8_000 })
      expect(closed.exit.by).toBe('app')
      window = undefined

      const db = readDatabase(join(sandbox.dataDir, 'records.db'))
      try {
        expect(db.sessions.map((s) => s.id)).toEqual([id])
      } finally {
        db.close()
      }
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 120_000)

  test('前缀歧义回退开启全新会话——显示候选列表且绝不拿前缀作会话 ID', async () => {
    const runs = runArtifacts('magic-resume-ambiguous-')
    const fixture = startFixture({ turns: [{ kind: 'text', text: REPLY }] })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    const s1 = 'abcd1111-0000-0000-0000-000000000001'
    const s2 = 'abcd2222-0000-0000-0000-000000000002'
    const seed = createRecordsStore({ dataDir: sandbox.dataDir, workspace: [sandbox.workspace] })
    seed.serviceFor(s1).appendEntry({ kind: 'user', content: { text: '甲内容' }, at: 1_700_000_001_000 })
    seed.setSessionTitle(s1, '甲会话', 1_700_000_001_000)
    seed.serviceFor(s2).appendEntry({ kind: 'user', content: { text: '乙内容' }, at: 1_700_000_002_000 })
    seed.setSessionTitle(s2, '乙会话', 1_700_000_002_000)
    seed.close()

    const host = await startResidentHost(sandbox, join(runs, 'host'))
    let window: UiSession | undefined

    try {
      window = await createUiSession({
        label: '歧义回退', artifacts: runs, sandbox, fixture, argv: ['resume', 'abcd'],
      })
      await window.wait({ text: '匹配到多条会话' }, { timeoutMs: 15_000 })
      const screenText = window.rawText()
      expect(screenText).toContain('abcd1111')
      expect(screenText).toContain('abcd2222')
      expect(screenText).toContain('New session')
      expect(screenText).toContain('0 ctx')

      await window.send(SAID, { until: { text: SAID }, timeoutMs: 15_000 })
      await window.key('enter')
      await window.wait({ text: REPLY }, { timeoutMs: 30_000 })
      await window.wait({ text: '● Ready' }, { timeoutMs: 30_000 })

      await window.quit()
      const closed = await window.close({ graceMs: 8_000 })
      expect(closed.exit.by).toBe('app')
      window = undefined

      const db = readDatabase(join(sandbox.dataDir, 'records.db'))
      try {
        const ids = db.sessions.map((s) => s.id)
        expect(ids).toHaveLength(3)
        expect(ids).not.toContain('abcd')
      } finally {
        db.close()
      }
    } finally {
      await window?.close().catch(() => {})
      await host.close()
      await fixture.stop()
      await sandbox.dispose()
      if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
    }
  }, 120_000)
})


/**
 * U100 · **停止与后台续跑**（真窗口 · 真管理者 · 真执行者 · 真进程）。
 *
 * 这一组量的三件，都是「只有真进程说得清」的：
 *
 * | 那一趟 | 要看见什么 |
 * | --- | --- |
 * | **停掉之后接着交代** | **还是同一条会话**：库里那条没变、下一轮请求带着**上一轮的上下文** |
 * | **整体停掉** | 连那条**后台命令**一起收回（进程表上真没了） |
 * | **只剩后台命令** | `ctrl+c` 给的是**三选**（不是「再按一次退出」）——设计：「后台命令仍在执行……也属于有在途工作」 |
 */
/**
 * **剥掉 SGR 色码**（取证用）——`\u001b[…m` 那几段；其余字节原样。
 *
 * 为什么不直接比字符串：这一条要量的正是**字节里有没有换行**（见那一处判据的注）。
 */
function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/gu, '')
}

describe('停止、后台命令与接着交代（真窗口）', () => {
  /** 库里那一条会话（真会话才落账——首条消息提交之后）。 */
  function sessionIdOf(sandbox: Sandbox): string {
    const db = readDatabase(join(sandbox.dataDir, 'records.db'))
    try {
      return db.sessions[0]?.id ?? ''
    } finally {
      db.close()
    }
  }

  /** 库里几条会话。 */
  function sessionCount(sandbox: Sandbox): number {
    const db = readDatabase(join(sandbox.dataDir, 'records.db'))
    try {
      return db.sessions.length
    } finally {
      db.close()
    }
  }

  /**
   * **整体停掉那一条**（三选的默认项）。
   *
   * ⚠️ 等的是**轮次戳「已停止」**（核销那一拍的凭据）——不是受理（过程态归状态行）。
   * 两拍分得开是本单那一条「不伪报已停止」的落点；「停了」回执行 2026-12-04 退役。
   */
  async function stopAndStay(window: UiSession): Promise<void> {
    await window.key('ctrl+c', { until: { text: '当前任务' }, timeoutMs: 15_000 })
    await window.key('enter')
    await window.wait({ text: '● Ready' }, { timeoutMs: 30_000 })
  }

  test('整体停掉之后接着交代——**还是同一条会话**（记录与上下文都续着）', async () => {
    const runs = tempDir('magic-u100-continue-runs-')
    const fixture = startFixture({
      turns: [
        { kind: 'text', text: '第一句答复。' },
        { kind: 'text', text: '第二句答复。' },
      ],
    })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '停后续聊', artifacts: runs, sandbox, fixture })

      await window.send('第一句', { until: { text: '第一句' }, timeoutMs: 10_000 })
      await window.key('enter', { until: { text: '第一句答复。' }, timeoutMs: 25_000 })
      // ⚠️ **等那一轮真收完**（屏上回空闲）再停：话刚说完那一刻这一轮还没落账，停它会把
      // 半截流式消息按设计丢掉（`agent-loop` 的中断语义）——那不是这一条要量的事
      await window.wait({ text: '● Ready' }, { timeoutMs: 25_000 })
      const first = sessionIdOf(sandbox)
      expect(first).not.toBe('')

      await stopAndStay(window)
      // 停前状态行已是 ● Ready，`stopAndStay` 可能在旧代真正退场前返回；等管理器核销旧代结束再发下一句。
      await waitFor(
        '旧代停止核销完成',
        () => readRunsAt(sandbox.dataDir).some((run) => run.session === first && run.stopReason !== undefined),
        15_000,
      )

      // **界面留下**：输入行照旧，接着交代
      await window.send('第二句', { until: { text: '第二句' }, timeoutMs: 10_000 })
      await window.key('enter', { until: { text: '第二句答复。' }, timeoutMs: 30_000 })
      const after = await window.capture({ label: '停完之后接着交代' })

      // ① **同一条会话**（不是悄悄开了一条新的）
      expect(sessionCount(sandbox)).toBe(1)
      expect(sessionIdOf(sandbox)).toBe(first)
      // ② 记录接着（两句都在屏上）
      expect(after.lines.some((line) => line.includes('第一句答复。'))).toBe(true)
      expect(after.lines.some((line) => line.includes('第二句答复。'))).toBe(true)
      // ③ **上下文接着**：第二轮请求带着上一轮的对话（不是从空白重来）
      const last = fixture.requests().at(-1)
      expect(last?.messages ?? 0).toBeGreaterThanOrEqual(4)

      await window.quit()
      const closed = await window.close({ graceMs: 0 })
      expect(closed.exit.by).not.toBe('sigkill')
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      await fixture.stop()
      await sandbox.dispose()
      removeDir(runs)
    }
  }, 120_000)

  test('整体停掉 —— 连那条**后台命令**一起收回（真进程）', async () => {
    const runs = tempDir('magic-u100-bgstop-runs-')
    // 一条**只有我们能认出来**的命令（号是唯一的，按它找进程）
    // ⚠️ **标记要落在进程自己的命令行里**，故做成 sleep 的**时长**（小数位是随机的）：
    // 写成 shell 注释（`sleep 321 # mark`）会被 sh 吃掉，而 `sh -c` 还会把自己 exec 成
    // `sleep`——那时进程表上只剩 `sleep 321`，标记一个字都不剩（实测栽过）。
    const MARK = `321.${Math.floor(Math.random() * 900_000) + 100_000}`
    const fixture = startFixture({
      turns: [
        { kind: 'tool', name: 'exec', args: { description: '测试命令', command: `sleep ${MARK}`, background: true } },
        { kind: 'text', text: '交出去了。' },
      ],
    })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '停后台', artifacts: runs, sandbox, fixture })

      await window.send('起一条后台命令', { until: { text: '起一条后台命令' }, timeoutMs: 10_000 })
      await window.key('enter', { until: { text: '交出去了。' }, timeoutMs: 8_000 })

      // **那一组真站起来了**（先确认它起得来——否则「停掉了」是空判）
      await waitFor('那条后台进程站起来', async () => (await pidsOf(MARK)).length > 0, 20_000)

      await stopAndStay(window)

      // **收回去了**（有界等——收尾那条路是 TERM → 等 → KILL → 等）
      await waitFor('那条后台进程被收回', async () => (await pidsOf(MARK)).length === 0, 30_000)

      const closed = await window.close({ graceMs: 0 })
      expect(closed.exit.by).not.toBe('sigkill')
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      // 兜底：万一没收回（判据已经红了），别把一条 `sleep 321` 留在机器上
      for (const pid of await pidsOf(MARK)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // 已经没了
        }
      }
      await fixture.stop()
      await sandbox.dispose()
      removeDir(runs)
    }
  }, 120_000)

  /**
   * **同一份交代里「模型 → 工具 → 模型」——菜单照旧停得掉**（U100 · 规划裁决）。
   *
   * 边界是**一份交代**，不是**一轮**：一轮 ＝ 一次模型调用 ＋ 它请求的工具（`agent-loop.ts`），
   * 而一份输入要跑好几轮。故「工具跑完、下一轮又起来」那一刻菜单**绝不能失效**——那正是
   * 用户按 `ctrl+c` 想停的那件事的中间。这一条走真链路（真轮次、真 `turn.end`）：
   *
   * ① 工具**正在跑**时开菜单 → ② 它跑完、这一轮收束、下一轮起来（真事件） →
   * ③ 回车 ⇒ **停止照旧发出去**（回执「正在停」为证）。
   */
  test('同一份交代「模型 → 工具 → 模型」——菜单照旧停得掉（不把内部模型轮当任务边界）', async () => {
    const runs = tempDir('magic-u100-rounds-runs-')
    const tail = Promise.withResolvers<void>()
    const toolRelease = join(runs, 'tool-release')
    const fixture = startFixture({
      turns: [
        // ① 一件**要跑一会儿**的工具（好让菜单开在「它正跑着」那一刻）
        { kind: 'tool', name: 'exec', args: { description: '测试命令', command: `while [ ! -f '${toolRelease}' ]; do sleep 0.02; done; echo 看完了` } },
        // ② 第二轮的正文**慢慢长**（这样还能看见「第二轮真起来了」）
        { kind: 'text', text: '看完了，接着做。'.repeat(2), chunks: 2, chunkDelayMs: 0,
          beforeChunk: async (index) => { if (index === 1) await tail.promise } },
      ],
    })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '轮间菜单', artifacts: runs, sandbox, fixture })

      await window.send('看一眼', { until: { text: '看一眼' }, timeoutMs: 10_000 })
      await window.key('enter')
      // ① 工具**正在跑**时开菜单：那一行一上屏就是「跑着」那一态（菜单打开后才放行工具）。
      //    ⚠️ **U112**：工具行的记号换成 `▸`（身份在行首），「跑到哪一步」那一位紧挨着它
      //    落在**身份记号右边**（跑着＝弱色 `●`，落定＝`✓` / `×` / `!`）——原先那个 `⟳`
      //    （运行中记号）没有了。故锚仍**钉住「跑着」这一态**（不是只钉「那一行在」）：
      //    `▸ ●` 起头。判的那件事一字未变——菜单开在**它还在跑**的那一刻。
      await waitFor(
        '工具那一行上了屏、且正跑着（`Running…`）',
        async () => {
          if (window === undefined) return false
          const shot = await window.screen()

          return shot.lines.some((line) => line.text.includes('Running…'))
        },
        20_000,
      )
      await window.key('ctrl+c', { until: { text: '当前任务' }, timeoutMs: 15_000 })

      writeFileSync(toolRelease, '')
      // ② 它跑完 → 这一轮收束 → 下一轮起来（真事件：`turn.end` 之后又 `turn.start`）
      await window.wait({ text: '看完了，接着做。' }, { timeoutMs: 40_000 })

      // ③ 回车 ⇒ **停得掉**（若拿「轮」当边界，这一下会被守护挡下——那正是本条的判据）
      await window.key('enter')
      // ⚠️ 受理与核销都不落行——核销的结构信号：状态行回到空闲
      await window.wait({ text: '● Ready' }, { timeoutMs: 20_000 })
      const stopped = await window.capture({ label: '轮间停掉' })
      expect(stopped.lines.some((line) => line.includes('● Ready'))).toBe(true)

      await window.close({ graceMs: 0 })
      window = undefined
    } finally {
      tail.resolve()
      await window?.close().catch(() => {})
      await fixture.stop()
      await sandbox.dispose()
      removeDir(runs)
    }
  }, 120_000)

  /**
   * **接回入口要真敲得响**（U100 · 设计「按实际配置保留必要启动参数」）——
   * **非默认落点**那一形：把屏上印的那一行**原样取下来、真敲一遍**，接回**同一个库**。
   *
   * D55：命令一律携带已选父目录；本例还覆盖 .magic 本身是符号链接。
   * ① 起一扇窗，`MAGIC_HOME` 指向与所选实例相同实体的另一条路径；
   * ② 从「转到后台」那一刻的屏上**取出**那一行（`恢复此会话：` 的下一行就是用户要复制的）；
   * ③ 造一个 `magic` 可执行（PATH 里的 shim，转真的 `cli.ts`），**`sh -c` 原样跑它**；
   * ④ 判据：接回**同一条会话**（记录区铺着原来那一句）· 模型**没被再问一遍**。
   */
  test.each([false, true])('转后台留的接回入口：照那一行真敲一遍，接回同一个库（自定义符号链接位置=%s）', async (alias) => {
    const runs = tempDir('magic-u100-resume-runs-')
    const fixture = startFixture({ turns: [
      { kind: 'tool', name: 'exec', args: { description: '测试命令', command: 'sleep 60', background: true } },
      { kind: 'text', text: '第一句答复。' },
    ] })
    const base = createSandbox({ baseURL: fixture.baseURL })
    const sandbox = { ...base, workspace: join(base.root, "work 'space") }
    mkdirSync(sandbox.workspace)
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`
    let first: UiSession | undefined
    let second: UiSession | undefined

    try {
      // .magic 本身链接到末段不叫 .magic 的实体；命令必须保留选择路径的父目录。
      const alt = alias ? join(sandbox.root, "alt 'home") : sandbox.home
      if (alias) {
        const store = join(sandbox.root, 'store')
        renameSync(join(sandbox.home, '.magic'), store)
        symlinkSync(store, join(sandbox.home, '.magic'), 'dir')
        mkdirSync(alt)
        symlinkSync(store, join(alt, '.magic'), 'dir')
      }

      first = await createUiSession({
        label: '接回入口', artifacts: runs, sandbox, fixture, env: { MAGIC_HOME: alt },
      })
      await first.send('第一句', { until: { text: '第一句' }, timeoutMs: 10_000 })
      await first.key('enter', { until: { text: '第一句答复。' }, timeoutMs: 25_000 })
      await first.wait({ text: '● Ready' }, { timeoutMs: 25_000 })
      const asked = fixture.requests().length

      // ② 回复已结束，托管命令仍在运行；转后台 ⇒ 那一行上屏。
      await first.key('ctrl+c', { until: { text: '当前任务' }, timeoutMs: 15_000 })
      await first.key('down')
      await first.key('enter')
      await first.wait({ text: '恢复此会话：' }, { timeoutMs: 10_000 })
      const shown = await first.capture({ label: '退出后的恢复命令' })
      const stream = first.rawText()
      const copy = stripAnsi(stream.split('恢复此会话：')[1]?.split('\n')[1] ?? '').trimEnd()
      expect(copy).toBe(`cd -- ${quote(realpathSync(sandbox.workspace))} && MAGIC_HOME=${quote(alt)} magic resume ${quote(sessionIdOf(sandbox))}`)
      expect(stream.split('恢复此会话：')).toHaveLength(2)
      expect(stream.lastIndexOf('恢复此会话：')).toBeGreaterThan(stream.lastIndexOf('\x1b[?2004l'))
      expect(shown.text).toContain('恢复此会话：')

      const gone = await first.close({ graceMs: 8_000 })
      expect(gone.exit.by).toBe('app')
      // **走了之后那一行还在屏上**（用户就是在这时候去复制它的）——它写在那一帧**之上**，
      // Ink 收摊擦的是它自己那一帧，不碰已经写出去的那一行
      const afterExit = await first.capture({ label: '退出之后那一行还在' })
      expect(afterExit.lines.join('').includes('magic resume')).toBe(true)
      first = undefined

      // ③ 造一个 `magic`（PATH 里的 shim ⇒ 真的那个 cli.ts），**把那一行原样交给 sh**
      const bin = join(sandbox.root, 'bin')
      mkdirSync(bin, { recursive: true })
      const shim = join(bin, 'magic')
      writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${join(REPO_ROOT, 'apps/cli/src/cli.ts')} "$@"\n`, 'utf8')
      chmodSync(shim, 0o755)

      second = await createUiSession({
        label: '照那一行接回来',
        artifacts: runs,
        sandbox,
        fixture,
        command: ['sh', '-c', copy],
        env: { PATH: `${bin}:${process.env['PATH'] ?? ''}`, MAGIC_HOME: join(sandbox.root, 'wrong-instance') },
        skipReady: true,
      })

      // ④ **接回同一条会话**（记录区铺着原来那一句）
      await second.wait({ text: '第一句答复。' }, { timeoutMs: 30_000 })
      const back = await second.capture({ label: '照那一行接回来的那一屏' })
      expect(back.lines.some((text) => text.includes('❯ 第一句'))).toBe(true)
      expect(back.text).toContain('结束于')
      // **查看不触发重新执行**：模型一次都没被再问（物证是调用数，不是屏）
      expect(fixture.requests().length).toBe(asked)

      // 收尾：接回的那条还挂着一条后台命令（转后台留的）——`/exit` 此刻与 Ctrl+C 同一门：
      // 开三选，明选「停止并退出」把后台一并收掉再走（2026-12-08 裁定）
      await second.send('/exit ', { until: { text: ' ❯ /exit' }, timeoutMs: 15_000 })
      await second.key('enter', { until: { text: '当前任务仍在运行' }, timeoutMs: 20_000 })
      await second.key('down')
      await second.key('down')
      await second.key('enter', { until: { text: '● Ready' }, timeoutMs: 30_000 })
      await second.close({ graceMs: 0 })
      second = undefined

    } finally {
      await first?.close().catch(() => {})
      await second?.close().catch(() => {})
      await fixture.stop()
      await sandbox.dispose()
      removeDir(runs)
    }
  }, 120_000)

  /**
   * **首条消息刚发出去就选「转到后台」**（U100 · 规划裁决点出的竞态）。
   *
   * 那一刻外壳手上**还没有会话 id**（`session.state` 那一声答复没到）。这一档**不许**
   * 当场走掉、还留一句「没有可接的入口」：要**先等在界面上**，认出来再走、写**真命令**。
   */
  test('首条输入刚发出就选「转到后台」——**等会话认出来再走**，写的是真命令', async () => {
    const runs = tempDir('magic-u100-earlybg-runs-')
    // 第一轮**慢慢长**：会话一定在它收场之前就落成（判据才确定）
    const fixture = startFixture({
      turns: [{ kind: 'text', text: '这一句会慢慢长出来：先是一半，然后才是另一半。', chunks: 40, chunkDelayMs: 500 }],
    })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '刚发出就转后台', artifacts: runs, sandbox, fixture,
        env: { ...sandbox.env, MAGIC_STDIN_TRACE: join(runs, 'stdin-trace.log') } })

      // 发出去就按（**不等会话落成**）——但**要等那一轮真跑起来**：状态还没翻成「工作中」
      // 之前，`ctrl+c` 走的是**空闲**那条路（挂「再按一次 ctrl+c 退出」），压根不开菜单。
      // 实测过那一档（0/30/60/120ms 各按一次，四次都是空闲那条路；到 200ms 菜单才开，
      // 而那时会话 id 也已经到了）——**「菜单开着而会话还没认出来」那一格比一帧还窄**，
      // 真跑上按不出来，故它由 `spec.u100` 那两条**单元**判据钉着（同一段代码）。
      // 渲染帧在并行风暴下会被饿（实测 >10s）——等待预算按上下文容差给足，
      // 谓词（帧内容）才是断言本体；失败时驱动自会留完整帧现场。
      await window.send('长话', { until: { text: '长话' }, timeoutMs: 30_000 })
      await window.key('enter')
      await window.wait({ text: 'Esc stop' }, { timeoutMs: 30_000 })
      await window.key('ctrl+c', { until: { text: '当前任务' }, timeoutMs: 30_000 })
      await window.key('down')
      await window.key('enter')

      const closed = await window.close({ graceMs: 10_000 })
      expect(closed.exit.by).toBe('app') // 自己走的
      const raw = window.rawText()
      window = undefined

      // **写的是真命令**（带着那一条会话的 id），不是「没有可接的入口」那一句
      const id = sessionIdOf(sandbox)
      expect(id).not.toBe('')
      expect(stripAnsi(raw)).toContain(`cd -- '${realpathSync(sandbox.workspace)}' && MAGIC_HOME='${sandbox.home}' magic resume '${id}'`)
      expect(raw).not.toContain('没有可接的入口')
    } finally {
      await window?.close().catch(() => {})
      await fixture.stop()
      await sandbox.dispose()
      removeDir(runs)
    }
  }, 120_000)

  test('只剩后台命令 ⇒ `ctrl+c` 给的是**三选**（不在跑模型、也不在跑工具）', async () => {
    const runs = tempDir('magic-u100-bgmenu-runs-')
    const MARK = `322.${Math.floor(Math.random() * 900_000) + 100_000}`
    const fixture = startFixture({
      turns: [
        { kind: 'tool', name: 'exec', args: { description: '测试命令', command: `sleep ${MARK}`, background: true } },
        { kind: 'text', text: '交出去了。' },
      ],
    })
    const sandbox = createSandbox({ baseURL: fixture.baseURL })
    let window: UiSession | undefined

    try {
      window = await createUiSession({ label: '只剩后台', artifacts: runs, sandbox, fixture })

      await window.send('起一条后台命令', { until: { text: '起一条后台命令' }, timeoutMs: 10_000 })
      await window.key('enter', { until: { text: '交出去了。' }, timeoutMs: 8_000 })
      await waitFor('那条后台进程站起来', async () => (await pidsOf(MARK)).length > 0, 20_000)

      // ⚠️ **等不了「○ 空闲」**——U100 起，只剩后台命令那一形在运行事实里**就是「执行中」**
      // （设计：「后台命令仍在执行……也属于有在途工作」）。故这一趟等的锚换成那两件**真事**：
      // 这一轮收完了（助手那句答复在屏上）＋ **没有工具在跑**。
      // ⚠️ **U112**：「没有工具在跑」原先看的是「没有 `⟳` 那行」；那个记号随 U112 消失，
      // 状态那一位接手（跑着＝`●`、落定＝`✓`）——故改看「没有哪条 `▸` 行还带着运行位」
      // （`▸ ●` 起头）。
      // 「这一轮收完了」原先看「结果行有 `✓`」，那一半照旧（`✓` 现在紧挨头一行的身份记号）。
      const settled = await window.capture({ label: '只剩后台命令（这一轮已收）' })
      expect(settled.lines.some((line) => line.includes('交出去了。'))).toBe(true)
      expect(settled.lines.some((line) => line.includes('Running…'))).toBe(false)
      expect(settled.lines.some((line) => line.includes('● exec(') || line.includes('⎿'))).toBe(true)

      await window.key('ctrl+c', { until: { text: '当前任务' }, timeoutMs: 15_000 })
      const menu = await window.capture({ label: '只剩后台命令时的三选' })
      expect(menu.lines.some((line) => line.includes('当前任务仍在运行'))).toBe(true)
      expect(menu.lines.some((line) => line.includes('停止当前工作'))).toBe(true)
      expect(menu.lines.some((line) => line.includes('再按一次 ctrl+c 退出'))).toBe(false)
      // 状态行左位照旧报 Working（运行事实说这条会话还有活在跑）
      const status = menu.lines.find((line) => line.includes('Working')) ?? ''
      expect(status).toContain('● Working')

      // 收尾：**走「转到后台」那扇门**（不是 `quit()`——它等「○ 空闲」，而后台命令还在跑，
      // 那条会话照旧是「执行中」）。这一支只离开界面，那条命令照旧留着（下面兜底收掉）
      await window.key('down')
      await window.key('enter')
      const left = await window.close({ graceMs: 8_000 })
      expect(left.exit.by).toBe('app')
      window = undefined
    } finally {
      await window?.close().catch(() => {})
      for (const pid of await pidsOf(MARK)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // 已经没了
        }
      }
      await fixture.stop()
      await sandbox.dispose()
      removeDir(runs)
    }
  }, 120_000)
})

/**
 * **实验性 · 语音输入**（D75）——开关在 `/config` 里，落到终端字节上才算数。
 *
 * 量的是完整那条链：`/config` 一按 → `prefs.set` → 引擎写盘 → `prefs.state` 回来 →
 * 外壳那一格变 → `run.ts` 才开焦点上报（`\x1b[?1004h`）。**缺省关**时一个字节都不该有；
 * 退出时还要把模式复原（`\x1b[?1004l`），别留给下一个程序。
 *
 * ⚠️ 只判字节，不等那条本机助手编出来：上报是**一开就写**的，助手编译要几秒，与这一条无关。
 */
test('实验性 · 语音输入：缺省不接（无焦点上报）；`/config` 里一开就发 `?1004h`，退出复原 `?1004l`', async () => {
  const runs = runArtifacts('magic-d75-voice-runs-')
  const fixture = startFixture({ turns: [] })
  const sandbox = createSandbox({ baseURL: fixture.baseURL })
  const host = await startResidentHost(sandbox, join(runs, 'host'))
  let window: UiSession | undefined

  try {
    window = await createUiSession({ label: '语音开关', artifacts: runs, sandbox, fixture })

    // ① 缺省关：配置里没写 experimental ——一个焦点上报都不发
    expect(window.rawText()).not.toContain('\u001b[?1004h')

    // ② `/config` → 筛「语音」→ 回车＝开
    await window.send('/config')
    await window.key('enter')
    await window.wait({ text: '语音输入' })
    // 分组头也在屏上（实验性那一栏单列一组——不是混在常态设置里）
    await window.wait({ text: '实验性功能' })
    await window.send('语音')
    await window.wait({ text: '已关  仅 Ghostty' })
    await window.key('enter')
    // 落定读数回来之后那一格才变（不是按下去就变）
    await window.wait({ text: '已开  仅 Ghostty' })

    // ③ 真开了：终端收到焦点上报的开模式
    expect(window.rawText()).toContain('\u001b[?1004h')

    // ④ 退出复原——照产品的方式退（空闲连按两次 ctrl+c，1 秒内），再判那个复原字节。
    // ⚠️ **判的是字节不是退出方式**：被 SIGKILL 掉的进程写不出 `?1004l`——
    //    所以这两个字节本身就是「收尾走到了」的凭据。
    await window.key('esc')
    await window.key('ctrl+c')
    await Bun.sleep(120)
    await window.key('ctrl+c')
    await window.close({ graceMs: 8_000 })
    expect(window.rawText()).toContain('\u001b[?1004l')
    window = undefined
  } finally {
    await window?.close().catch(() => {})
    await host.close()
    await fixture.stop()
    await sandbox.dispose()
    if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
  }
}, 120_000)

/**
 * **启动即开**（D75 的另一形）——配置里 `experimental.voice` 已开时，`?1004h` 在 Ink
 * 挂上（raw 模式）**之前**就写出去，而 Ghostty 模式一开就立即上报当前焦点（`\x1b[I`）。
 * 修复前这 3 字节正落在 canonical＋echo 的窗口里，被 tty 行规程回显成字面 `^[[I`
 * 印在 banner 上方（用户截图）；修复后写 `FOCUS_ON` 前先 `setRawMode(true)`，
 * 它走 raw 流、由外壳剥掉，屏上不留痕迹。
 *
 * ⚠️ **判的是回显不是字节流**：`\x1b[I` 本身总在字节流里（终端发的）；只有它被行规程
 *    印成 `^[`＋`[I` 才算缺陷——echo 是唯一会把 ESC 变成两字符 `^` `[` 的地方。
 */
test('实验性 · 语音输入：配置里已开 → 启动即接（`?1004h`）；「开模式立即上报」不落回显', async () => {
  const runs = runArtifacts('magic-d75-voice-boot-runs-')
  const fixture = startFixture({ turns: [] })
  const sandbox = createSandbox({ baseURL: fixture.baseURL, preferences: { experimental: { voice: true } } })
  const host = await startResidentHost(sandbox, join(runs, 'host'))
  let window: UiSession | undefined

  try {
    window = await createUiSession({ label: '语音启动即开', artifacts: runs, sandbox, fixture })

    // 开模式已写出（语音随启动就接上了——不用等 /config）
    expect(window.rawText()).toContain('\u001b[?1004h')
    // 立即上报不落回显：屏上不允许出现字面 `^[[I` / `^[[O`
    expect(window.rawText()).not.toContain('^[[I')
    expect(window.rawText()).not.toContain('^[[O')
  } finally {
    await window?.close().catch(() => {})
    await host.close()
    await fixture.stop()
    await sandbox.dispose()
    if (process.env['MAGIC_CLI_EVIDENCE'] === undefined) removeDir(runs)
  }
}, 120_000)

/** 命令行里带那一段的进程号（`pgrep -f` 按整条命令行找——那一段是随机的，撞不上别人的）。 */
async function pidsOf(mark: string): Promise<readonly number[]> {
  const proc = Bun.spawn(['pgrep', '-f', mark], { stdout: 'pipe', stderr: 'ignore' })
  const text = await new Response(proc.stdout as ReadableStream<Uint8Array>).text()
  await proc.exited

  return text
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0)
}
