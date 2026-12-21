import { expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NATIVE_PROTOCOL, SOFTWARE_FULL_VERSION, type HostDiscovery } from '@magic/protocol'
import { createRecordsStore, engineCall, readRuns, runPathsOf, writeEngineState, writeRuns } from '../../src/index.ts'

test('engineCall reclaim 忽略损坏的旧 runs.json，保留已正常/异常结束且无 owned 的历史记录，仅回收未结束或带 owned 的运行', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magic-engine-call-'))
  const home = join(root, 'home')
  const base = join(home, '.magic')
  const source = join(root, 'magic-engine')
  const discovery = join(root, 'host.json')
  mkdirSync(base, { recursive: true })
  const paths = runPathsOf({ home, base }, tmpdir())
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.runs, '{corrupt legacy json')

  const originalKill = process.kill.bind(process)
  const killSpy = spyOn(process, 'kill').mockImplementation((pid: number, signal?: number | NodeJS.Signals) => {
    if (pid === 999_991 || pid === -999_991 || pid === 999_992 || pid === -999_992) {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
    }
    return originalKill(pid, signal)
  })

  try {
    const store = createRecordsStore({ dataDir: base, workspace: [], busyTimeoutMs: 5_000 })
    try {
      writeRuns(
        paths,
        [
          {
            session: 'done-normal',
            executionId: 'run-normal',
            gen: 1,
            startedAt: 100,
            workspace: ['/ws'],
            state: 'idle',
            since: 200,
            lastTurn: 'settled',
            why: '正常释放实例',
            kind: 'normal',
          },
          {
            session: 'done-crashed',
            executionId: 'run-crashed',
            gen: 2,
            startedAt: 100,
            workspace: ['/ws'],
            state: 'stopped',
            since: 250,
            why: '崩溃退出',
            kind: 'crashed',
          },
          {
            session: 'unfinished',
            executionId: 'run-unfinished',
            gen: 3,
            startedAt: 100,
            workspace: ['/ws'],
            state: 'running',
            since: 300,
          },
          {
            session: 'done-with-owned',
            executionId: 'run-owned',
            gen: 4,
            startedAt: 100,
            workspace: ['/ws'],
            state: 'idle',
            since: 350,
            why: '等待回收',
            kind: 'normal',
            owned: [{ pgid: 999_992, startedAt: 100, kind: 'exec', what: 'stale-group' }],
          },
        ],
        400,
        store,
      )
    } finally {
      store.close()
    }

    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source,
      serviceInstance: 'svc-reclaim-1',
      base,
    }
    const record: HostDiscovery = {
      ...identity,
      socket: join(root, 'missing.sock'),
      lifecycle: 'lc-reclaim-1',
      state: 'stopped',
      pid: 999_991,
      startedAt: 1_000,
    }
    writeEngineState(discovery, record)

    const result = await engineCall(
      { action: 'reclaim', home, parent: home, source, discovery, request: 'req-reclaim-1', expected: identity },
      source,
    )
    expect(result.state).toBe('stopped')
    expect(result.alive).toBe(false)

    const after = createRecordsStore({ dataDir: base, workspace: [], busyTimeoutMs: 5_000 })
    try {
      const byId = new Map(readRuns(after).map(r => [r.executionId, r]))
      expect(byId.get('run-normal')).toMatchObject({ state: 'idle', kind: 'normal', why: '正常释放实例' })
      expect(byId.get('run-crashed')).toMatchObject({ state: 'stopped', kind: 'crashed', why: '崩溃退出' })
      expect(byId.get('run-unfinished')).toMatchObject({ state: 'stopped', kind: 'aborted', why: 'Engine 已停止', owned: [] })
      expect(byId.get('run-owned')).toMatchObject({ state: 'stopped', kind: 'aborted', why: 'Engine 已停止', owned: [] })
    } finally {
      after.close()
    }
  } finally {
    killSpy.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})
