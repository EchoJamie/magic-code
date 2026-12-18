import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { createRecordsStore } from '@magic/engine'
import { connectManager, type ManagerClient } from '@magic/tui'
import { readRuns, startManager, type ExecutorSpawn } from '@magic/engine'
import type { ExecutorToManager, ManagerToExecutor } from '@magic/protocol'
import type { Link } from '@magic/tui'
import { localLinks } from './executor-test-channel.ts'
import { reconcile, STORED_RUNS_LIMIT } from '@magic/engine'
import { runPathsOf } from '@magic/tui'
import { magicAt, tempDir, removeDir } from './tmp.ts'

test('持久执行身份：未核销代次不受最近历史条数截断，重启核对仍保留原 token', async () => {
  const root = tempDir('collaboration-recovery-record-')
  const magic = magicAt(root)
  const dataDir = magic.base
  const paths = runPathsOf(magic, tmpdir())
  const store = createRecordsStore({ dataDir, workspace: [root] })
  const sessions = Array.from({ length: STORED_RUNS_LIMIT + 1 }, (_, index) => `work-${index}`)
  for (const session of sessions) store.setSessionTitle(session, session, Date.now())
  const launches: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []
  const started = await startManager({ paths, magic, stopGraceMs: 10, stopKillMs: 10,
    launch: { spawn(request) {
      const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      launches.push({ request, link: agentLink })
      let exit = (_reason: string) => {}
      return { link: managerLink, onExit(callback) { exit = callback }, cancel() { exit('登记装置退出') } }
    } },
  })
  if (started.role !== 'manager') throw new Error('管理者未启动')
  const clients: ManagerClient[] = []
  try {
    for (const session of sessions) {
      const client = await connectManager(paths.socket, { session, expectedIdentity: started.manager.identity, cwd: root })
      if (client === undefined) throw new Error('无法连接登记装置')
      clients.push(client); client.send({ type: 'input.submit', text: '登记一份独立责任' })
    }
    const until = Date.now() + 3000
    while (launches.length < sessions.length && Date.now() < until) await Bun.sleep(5)
    expect(launches).toHaveLength(sessions.length)
    const persisted = readRuns(paths)
    expect(persisted).toHaveLength(sessions.length)
    for (const launch of launches) {
      const run = persisted.find(run => run.session === launch.request.session)!
      expect(run.executionId).toBe(launch.request.executionId)
      expect(reconcile(run, Date.now()).executionId).toBe(launch.request.executionId)
    }
  } finally {
    for (const client of clients) client.close()
    started.manager.stop('登记验证结束'); await started.manager.waitUntilExit()
    store.close(); removeDir(paths.dir); removeDir(root)
  }
})
