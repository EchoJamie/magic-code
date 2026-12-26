import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { alive } from '@magic/engine'
import { startResidentHost } from './resident-host-fixture.ts'
import { readDatabase } from './support.ts'
import { removeDir, tempDir } from './tmp.ts'
import { createSandbox, createUiSession, startFixture, type UiSession } from './ui/index.ts'

const CTRL_R = '\x12'
const PLAN = { steps: [{ text: 'CONNECT_PLAN_KEEP', status: 'in_progress' }], notes: 'CONNECT_PLAN_NOTES' }

async function waitFor(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await Bun.sleep(40)
  }
}

async function pidsOf(mark: string): Promise<readonly number[]> {
  const proc = Bun.spawn(['pgrep', '-f', mark], { stdout: 'pipe', stderr: 'ignore' })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return text
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0)
}

test('RunWire 启动契约（hello.diagnostics、welcome.refuse、brokenProjectRules）、本机 preferences.json 与断连重连恢复', async () => {
  const runs = tempDir('magic-runwire-e2e-')
  const fixture = startFixture({
    turns: [
      { kind: 'tool', name: 'plan', args: PLAN },
      { kind: 'text', text: 'CONNECT_HISTORY_COMPLETE' },
    ],
  })
  const sandbox = createSandbox({
    baseURL: fixture.baseURL,
    preferences: { experimental: { voice: true }, motion: { style: 'off' } },
  })
  // 只配 cantrip，保留未配的 arcane 触发真实 Engine welcome.refuse
  const rawCfg = JSON.parse(readFileSync(sandbox.configPath, 'utf8')) as {
    providers: Record<string, unknown>
    models?: Record<string, unknown>
  }
  writeFileSync(
    sandbox.configPath,
    JSON.stringify({
      ...rawCfg,
      models: { cantrip: { provider: 'local', model: 'MiniMax-M3' } },
      defaultTier: 'cantrip',
    }),
  )
  // 写入一条损坏项目规约，验证 Engine 上报 workContext.brokenProjectRules
  mkdirSync(join(sandbox.workspace, '.magic/rules'), { recursive: true })
  writeFileSync(
    join(sandbox.workspace, '.magic/rules/broken.md'),
    '---\npaths:\n  - "src/{a,}/**"\n---\nbroken rule\n',
    'utf8',
  )

  const hosts: Awaited<ReturnType<typeof startResidentHost>>[] = []
  let ui: UiSession | undefined

  try {
    let host = await startResidentHost(sandbox, join(runs, 'host-0'))
    hosts.push(host)

    // 1. 非法/未配 --model 经真 PTY 启动触发 Engine welcome.refuse
    const refusedUi = await createUiSession({
      label: 'refuse-model',
      artifacts: runs,
      sandbox,
      fixture,
      argv: ['--model', 'arcane'],
      skipReady: true,
    })
    await waitFor('welcome.refuse 错误输出到达 PTY', () => refusedUi.rawText().includes('换模型不成功'), 10_000)
    const refusedClosed = await refusedUi.close({ graceMs: 5_000 })
    expect(refusedClosed.exit.by).toBe('app')
    expect(refusedClosed.exit.code).toBe(1)

    // 2. 启动 PTY 携带 --debug --log-level trace（hello.diagnostics），读取本机 preferences.json & brokenProjectRules
    ui = await createUiSession({
      label: 'runwire-startup',
      artifacts: runs,
      sandbox,
      fixture,
      argv: ['--debug', '--log-level', 'trace'],
      columns: 200,
      rows: 40,
    })

    const savedCfg = JSON.parse(readFileSync(sandbox.configPath, 'utf8')) as {
      debugMode?: boolean
      logLevel?: string
    }
    expect(savedCfg.debugMode).toBe(true)
    expect(savedCfg.logLevel).toBe('trace')
    expect(ui.rawText()).toContain('项目规约里有 1 条没能加载')
    // 本机 preferences.json 中的 experimental.voice 启用焦点上报且无行规程回显
    expect(ui.rawText()).toContain('\u001b[?1004h')
    expect(ui.rawText()).not.toContain('^[[I')

    // 3. 跑一轮带 plan 的对话 -> 保留草稿 -> Engine 停机断连 -> 新 Engine + Ctrl+R 重连恢复
    await ui.send('开始记录计划', { until: { text: '开始记录计划' } })
    await ui.key('enter')
    await ui.wait({ text: 'CONNECT_HISTORY_COMPLETE' }, { timeoutMs: 25_000 })
    await ui.wait({ text: '● Ready' }, { timeoutMs: 25_000 })
    await ui.wait({ text: 'CONNECT_PLAN_KEEP' })

    const dbBefore = readDatabase(join(sandbox.dataDir, 'records.db'))
    try {
      expect(dbBefore.sessions).toHaveLength(1)
    } finally {
      dbBefore.close()
    }

    await ui.send('CONNECT_DRAFT_KEEP', { until: { text: 'CONNECT_DRAFT_KEEP' } })
    await host.close('shutdown')
    await ui.wait({ text: '/connect  ^C' }, { timeoutMs: 20_000 })

    host = await startResidentHost(sandbox, join(runs, 'host-1'))
    hosts.push(host)
    await ui.send(CTRL_R)
    await ui.wait({ text: '● Ready' }, { timeoutMs: 15_000 })
    await ui.wait({ text: 'CONNECT_HISTORY_COMPLETE' })
    const restored = await ui.capture({ label: 'ctrl-r-restored' })
    expect(restored.text).toContain('CONNECT_PLAN_KEEP')
    expect(restored.text).toContain('CONNECT_DRAFT_KEEP')
    expect(fixture.requests()).toHaveLength(2)

    await ui.key('ctrl+c')
    await Bun.sleep(120)
    await ui.key('ctrl+c')
    await ui.close({ graceMs: 8_000 })
    expect(ui.rawText()).toContain('\u001b[?1004l')
    ui = undefined
  } finally {
    await ui?.close().catch(() => {})
    for (const host of hosts) await host.close().catch(() => {})
    await fixture.stop()
    await sandbox.dispose()
    removeDir(runs)
  }
}, 120_000)

test('magic resume 前缀接回/歧义回退、多终端隔离、后台任务保活与停止回收', async () => {
  const runs = tempDir('magic-resume-bg-e2e-')
  const MARK = `321.${Math.floor(Math.random() * 900_000) + 100_000}`
  const fixture = startFixture({
    turns: [
      { kind: 'tool', name: 'exec', args: { description: '后台探测命令', command: `sleep ${MARK}`, background: true } },
      { kind: 'text', text: '后台已交出，请保持运行。' },
      { kind: 'text', text: '接回后继续完成第二轮。' },
    ],
  })
  const sandbox = createSandbox({ baseURL: fixture.baseURL })
  const magicHomeSandbox = { ...sandbox, env: { ...sandbox.env, MAGIC_HOME: sandbox.home, WORK_MARK: 'WIN_A' } }
  const host = await startResidentHost(magicHomeSandbox, join(runs, 'host'))
  let winA: UiSession | undefined
  let winB: UiSession | undefined
  let winC: UiSession | undefined

  try {
    // 1. 窗口 A 发起后台命令后断开终端：后台进程与 Engine 保持存活
    winA = await createUiSession({ label: 'win-a', artifacts: runs, sandbox: magicHomeSandbox, fixture })
    await winA.send('起一条后台任务', { until: { text: '起一条后台任务' } })
    await winA.key('enter')
    await winA.wait({ text: '后台已交出，请保持运行。' }, { timeoutMs: 25_000 })
    await winA.wait({ text: '1 background' }, { timeoutMs: 15_000 })
    await waitFor('后台进程真实启动', async () => (await pidsOf(MARK)).length > 0, 15_000)
    winA.dropTerminal()
    await winA.close({ graceMs: 8_000 })
    winA = undefined

    const dbAfterA = readDatabase(join(sandbox.dataDir, 'records.db'))
    const sessionId = dbAfterA.sessions[0]!.id
    dbAfterA.close()
    const prefix = sessionId.slice(0, 8)
    expect((await pidsOf(MARK)).length).toBeGreaterThan(0)

    // 2. 窗口 B 通过 MAGIC_HOME + `magic resume <前8位>` 接回原会话并继续对话，后台依然保活
    winB = await createUiSession({
      label: 'win-b-resume',
      artifacts: runs,
      sandbox: magicHomeSandbox,
      fixture,
      env: { MAGIC_HOME: sandbox.home, WORK_MARK: 'WIN_B' },
      anchors: { ...sandbox.anchors, ready: () => ({ text: `已按前缀 ${prefix}` }) },
      argv: ['resume', prefix],
    })
    await winB.wait({ text: '后台已交出，请保持运行。' }, { timeoutMs: 25_000 })
    await winB.wait({ text: '1 background' }, { timeoutMs: 15_000 })
    expect(winB.rawText()).toContain(`已按前缀 ${prefix} 匹配并接回会话 ${prefix}`)
    expect(fixture.requests()).toHaveLength(2)

    await winB.send('继续下一轮', { until: { text: '继续下一轮' } })
    await winB.key('enter')
    await winB.wait({ text: '接回后继续完成第二轮。' }, { timeoutMs: 25_000 })
    winB.dropTerminal()
    await winB.close({ graceMs: 8_000 })
    winB = undefined

    // 3. 窗口 C 用不存在的 `resume missing-session`：回 fallback 新会话且不创建 missing-session ID
    winC = await createUiSession({
      label: 'win-c-missing',
      artifacts: runs,
      sandbox: magicHomeSandbox,
      fixture,
      argv: ['resume', 'missing-session'],
    })
    await winC.wait({ text: '没有这条会话：missing-session' }, { timeoutMs: 15_000 })
    await winC.quit()
    await winC.close({ graceMs: 8_000 })
    winC = undefined

    const dbFinal = readDatabase(join(sandbox.dataDir, 'records.db'))
    try {
      expect(dbFinal.sessions.map((s) => s.id)).toEqual([sessionId])
    } finally {
      dbFinal.close()
    }

    // 4. 停止 Engine：连同存活的后台子进程与 discovery socket 一并收回
    const hostPid = host.pid
    await host.close('shutdown')
    await waitFor('后台进程随 Engine 停止被回收', async () => (await pidsOf(MARK)).length === 0, 20_000)
    expect(alive(hostPid)).toBe(false)
    expect(existsSync(host.discovery.socket)).toBe(false)
  } finally {
    await winA?.close().catch(() => {})
    await winB?.close().catch(() => {})
    await winC?.close().catch(() => {})
    for (const pid of await pidsOf(MARK)) {
      try { process.kill(pid, 'SIGKILL') } catch {}
    }
    await host.close().catch(() => {})
    await fixture.stop()
    await sandbox.dispose()
    removeDir(runs)
  }
}, 120_000)
