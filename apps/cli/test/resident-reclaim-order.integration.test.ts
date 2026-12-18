import { expect, test } from 'bun:test'
import { readRuns } from '@magic/engine'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveMagicHome } from '@magic/protocol'
import { createRecordsStore } from '@magic/engine'
import { spawnOwned } from '@magic/agent-core'
import { startManager, type ExecutorSpawn } from '@magic/engine'
import type { ExecutorToManager, ManagerToExecutor } from '@magic/protocol'
import type { Link } from '@magic/tui'
import { localLinks } from './executor-test-channel.ts'
import { connectManager } from '@magic/tui'
import { runPathsOf } from '@magic/tui'

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(check: () => boolean) {
  const deadline = Date.now() + 6000
  while (!check() && Date.now() < deadline) await Bun.sleep(5)
  expect(check()).toBe(true)
}

test('Agent 取消等待真实完成，工具核销后才回 done，旧代回调不影响后继', async () => {
  const root = mkdtempSync(join(tmpdir(), 'resident-reclaim-order-'))
  const magic = resolveMagicHome({}, root), paths = runPathsOf(magic, tmpdir())
  const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
  store.setSessionTitle('ordered', '退出次序', 1)
  let request: { readonly input: ExecutorSpawn; readonly link: Link<ManagerToExecutor> } | undefined
  let cancelled = false, exited = false, done = false
  const callbacks: ((reason: string) => void)[] = []
  const started = await startManager({ paths, magic, stopGraceMs: 30, stopKillMs: 30,
    launch: { spawn(input) {
      const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      request = { input, link: agentLink }; cancelled = false; exited = false
      return { link: managerLink, onExit(callback) { callbacks.push(callback) }, cancel() { cancelled = true } }
    } },
  })
  if (started.role !== 'manager') throw new Error('启动失败')
  const manager = started.manager
  const client = (await connectManager(paths.socket, { session: 'ordered' }))!
  let tool: Awaited<ReturnType<typeof spawnOwned<'pipe', 'ignore'>>> | undefined
  client.onStopped(report => { if (report.phase === 'done') {
    expect(exited).toBe(true); expect(tool === undefined || !alive(tool.process.pid)).toBe(true); done = true
  } })
  const attach = () => { request!.link.send({ t: 'assembled', session: 'ordered', workspace: [root] }); request!.link.send({ t: 'ready' }) }
  try {
    client.send({ type: 'input.submit', text: '本轮输入' })
    await until(() => request !== undefined)
    attach()
    tool = await spawnOwned([process.execPath, '-e', "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"], {
      stdout: 'pipe', stderr: 'ignore', ledger: request!.input.ledger, kind: 'background', what: '次序测试工具', cwd: root,
    })
    await Promise.race([
      tool.process.stdout.getReader().read(),
      tool.process.exited.then(() => { throw new Error('次序测试工具提前退出，未报 ready') }),
      Bun.sleep(15_000).then(() => { throw new Error('次序测试工具 15s 未报 ready') }),
    ])
    await until(() => manager.runs().some(row => row.background === 1))
    client.stop('ordered', 'run')
    await until(() => cancelled)
    expect(done).toBe(false); expect(alive(tool.process.pid)).toBe(true)
    expect(manager.executors()).toHaveLength(1)
    exited = true; callbacks[0]!('Agent 已完成异步收尾')
    await until(() => done)
    expect(await tool.process.exited).toBe(137)
    expect(readRuns(paths)[0]?.owned).toBeUndefined()

    const gen = request!.input.gen
    done = false
    client.send({ type: 'input.submit', text: '下一代' })
    await until(() => request!.input.gen !== gen)
    attach()
    client.stop('ordered', 'run')
    await until(() => cancelled)
    callbacks[0]!('旧代重复回调')
    expect(done).toBe(false); expect(manager.executors()).toHaveLength(1)
    exited = true; callbacks[1]!('新代收尾完成')
    await until(() => done)
  } finally {
    if (tool?.process.exitCode === null) { tool.process.kill('SIGKILL'); await tool.process.exited }
    exited = true; for (const callback of callbacks) callback('测试清理')
    client.close(); manager.stop('测试结束'); await manager.waitUntilExit()
    store.close(); rmSync(paths.dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true })
  }
}, 10000)
