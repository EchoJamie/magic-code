import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OwnedProcess } from '@magic/protocol'
import { createProcessLedger, groupAlive, reapOwned, signalGroup, spawnOwned, startTimeOf } from '../../src/index.ts'
import type { ProcessPort } from '../../src/ports.ts'
import { createOwnedStdioTransport } from '../../src/mcp/stdio-transport.ts'

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('同一真实进程的身份时刻不随查询进程时区改变', async () => {
  const actual = await startTimeOf(process.pid)
  expect(actual).toBeNumber()
  if (actual === undefined) throw new Error('无法读取测试进程的真实启动时刻')
  const entry = new URL('../../src/resources/groups.ts', import.meta.url).pathname
  const readings = await Promise.all(['UTC', 'Asia/Shanghai', 'America/Los_Angeles'].map(async (zone) => {
    const child = Bun.spawn([process.execPath, '-e', `import { startTimeOf } from ${JSON.stringify(entry)}; console.log(String(await startTimeOf(${process.pid})));`], {
      env: { ...process.env, TZ: zone, NO_COLOR: '1', FORCE_COLOR: '0' }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    })
    const output = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    return Number(output.trim())
  }))
  expect(readings).toEqual([actual, actual, actual])
})

test('工具必须先登记再执行；登记失败与屏障期间取消不产生副作用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magic-barrier-'))
  try {
    for (const mode of ['saved', 'failed', 'cancelled'] as const) {
      const signal = new AbortController()
      let release!: () => void
      let registered!: () => void
      const registration = new Promise<void>(done => { registered = done })
      const barrier = new Promise<void>(done => { release = done })
      const marker = join(root, mode)
      const starting = spawnOwned(['/bin/sh', '-c', 'printf started > "$1"', 'test', marker], {
        cwd: root, stdout: 'ignore', stderr: 'ignore', kind: 'exec', what: 'barrier test', signal: signal.signal,
        ledger: {
          async add(identity) {
            expect(identity.startedAt).toBeNumber()
            registered()
            await barrier
            if (mode === 'failed') throw new Error('归属落账失败')
          },
          list: () => [], onChange: () => {},
        },
      })
      await registration
      expect(existsSync(marker)).toBe(false)
      if (mode === 'cancelled') signal.abort(new Error('停止当前工作'))
      release()
      if (mode === 'saved') {
        const child = await starting
        expect(await child.process.exited).toBe(0)
        expect(existsSync(marker)).toBe(true)
      } else {
        await expect(starting).rejects.toThrow(mode === 'failed' ? '归属落账失败' : '停止当前工作')
        expect(existsSync(marker)).toBe(false)
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('登记屏障尚未放行时执行进程消失，工具随 stdin EOF 退出且没有副作用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'magic-barrier-parent-')), marker = join(root, 'executed')
  const source = new URL('../../src/resources/process.ts', import.meta.url).pathname
  const parent = Bun.spawn([process.execPath, '-e', `
    import { spawnOwned } from ${JSON.stringify(source)};
    await spawnOwned(['/bin/sh', '-c', 'echo executed > "$1"', 'tool', ${JSON.stringify(marker)}], {
      stdout: 'ignore', stderr: 'ignore', kind: 'exec', what: 'barrier',
      ledger: { async add(identity) { console.log(JSON.stringify(identity)); await new Promise(() => {}); }, list: () => [], onChange() {} }
    });`], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  let pid: number | undefined
  try {
    const reader = parent.stdout.getReader()
    const first = await Promise.race([
      reader.read(),
      parent.exited.then(() => { throw new Error(`父进程提前退出（code=${parent.exitCode}），未报 pgid`) }),
      waitMs(15_000).then(() => { throw new Error('父进程 15s 未报 pgid') }),
    ])
    pid = JSON.parse(new TextDecoder().decode(first.value)).pgid; reader.releaseLock()
    expect(existsSync(marker)).toBe(false)
    parent.kill('SIGKILL'); await parent.exited
    const end = Date.now() + 5000
    const alive = () => { try { process.kill(pid!, 0); return true } catch { return false } }
    while (alive() && Date.now() < end) await waitMs(10)
    expect(alive()).toBe(false); expect(existsSync(marker)).toBe(false)
  } finally {
    if (parent.exitCode === null) { parent.kill('SIGKILL'); await parent.exited }
    if (pid) { try { process.kill(-pid, 'SIGKILL') } catch {} }
    rmSync(root, { recursive: true, force: true })
  }
}, 10000)

test('启动屏障不污染 stdio 首条输入，普通工具收到 EOF', async () => {
  const interactive = await spawnOwned(['/bin/cat'], {
    stdout: 'pipe', stderr: 'ignore', keepStdin: true, kind: 'mcp', what: 'protocol input',
  })
  interactive.process.stdin.write('{"jsonrpc":"2.0","id":1}\n')
  interactive.process.stdin.end()
  expect(await new Response(interactive.process.stdout).text()).toBe('{"jsonrpc":"2.0","id":1}\n')
  expect(await interactive.process.exited).toBe(0)
  const ordinary = await spawnOwned(['/bin/cat'], { stdout: 'pipe', stderr: 'ignore', kind: 'exec', what: 'EOF' })
  expect(await new Response(ordinary.process.stdout).text()).toBe('')
  expect(await ordinary.process.exited).toBe(0)
})

test('进程组回收：忽略 TERM 升级 KILL、宿主 EOF 自收、身份校验不误伤与关闭准入阻断', async () => {
  const childTerm = await spawnOwned(['/bin/sh', '-c', "trap '' TERM; echo ready; while :; do sleep 1; done"], {
    cwd: '/tmp', stdout: 'pipe', stderr: 'pipe', kind: 'exec', what: 'TERM escalation test',
  })
  const r1 = childTerm.process.stdout.getReader()
  await r1.read()
  r1.releaseLock()
  const target = { pgid: childTerm.process.pid, startedAt: childTerm.startedAt, what: 'TERM escalation test' }
  const first = reapOwned(target, { settleMs: 0, termMs: 100, killMs: 1000 })
  expect(reapOwned(target)).toBe(first)
  expect((await first).kind).toBe('reaped')
  await childTerm.process.exited
  expect(groupAlive(childTerm.process.pid)).toBe(false)

  const childEof = await spawnOwned(['/bin/sh', '-c', "trap '' TERM; echo ready; sleep 30"], {
    cwd: '/tmp', stdout: 'pipe', stderr: 'pipe', kind: 'exec', what: 'owner EOF test',
  })
  const r2 = childEof.process.stdout.getReader()
  await r2.read()
  r2.releaseLock()
  childEof.process.stdin.end()
  await childEof.process.exited
  const deadline = Date.now() + 1000
  while (groupAlive(childEof.process.pid) && Date.now() < deadline) await waitMs(10)
  expect(groupAlive(childEof.process.pid)).toBe(false)

  const childId = await spawnOwned(['/bin/sleep', '30'], { stdout: 'ignore', stderr: 'ignore', kind: 'exec', what: 'identity test' })
  const idTarget = { pgid: childId.process.pid, startedAt: childId.startedAt, what: 'identity test' }
  try {
    expect((await reapOwned({ ...idTarget, startedAt: childId.startedAt - 10_000 })).kind).toBe('stranger')
    expect(groupAlive(childId.process.pid)).toBe(true)
  } finally { await reapOwned(idTarget, { settleMs: 0 }) }

  const orphaned = Bun.spawn(['/bin/sh', '-c', 'sleep 30 & exit 0'], {
    stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true,
  })
  const orphanGroup = orphaned.pid
  try {
    await orphaned.exited
    const orphanWait = Date.now() + 2000
    while ((await startTimeOf(orphanGroup)) !== undefined && Date.now() < orphanWait) await waitMs(10)
    expect(await startTimeOf(orphanGroup)).toBeUndefined()
    expect(groupAlive(orphanGroup)).toBe(true)
    const outcome = await reapOwned({ pgid: orphanGroup, startedAt: undefined, what: 'orphan group' }, { settleMs: 10, termMs: 50, killMs: 50 })
    expect(outcome.kind).toBe('unprovable')
    expect(groupAlive(orphanGroup)).toBe(true)
  } finally { signalGroup(orphanGroup, 'SIGKILL') }

  const root = mkdtempSync(join(tmpdir(), 'magic-ledger-close-'))
  try {
    const marker = join(root, 'must-not-start')
    const ledger = createProcessLedger()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const blockedLedger = { ...ledger, async add(input: Parameters<typeof ledger.add>[0]) {
      entered.resolve(); await release.promise; await ledger.add(input)
    } }
    const started = spawnOwned(['/bin/sh', '-c', `touch '${marker}'`], {
      stdout: 'ignore', stderr: 'ignore', ledger: blockedLedger, kind: 'exec', what: 'spawn barrier',
    }).then(() => false, () => true)
    await entered.promise
    const closed = ledger.close!()
    release.resolve()
    expect(await started).toBe(true)
    await closed
    expect(existsSync(marker)).toBe(false)
    expect(ledger.list()).toEqual([])
    await expect(spawnOwned(['/bin/true'], { stdout: 'ignore', stderr: 'ignore', ledger, kind: 'exec', what: 'late' })).rejects.toThrow()
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('spawnOwned 在进程退出或登记后中止时主动从归属账摘除并落盘空账', async () => {
  const snapshots: (readonly OwnedProcess[])[] = []
  const emptied = Promise.withResolvers<void>()
  const ledger = createProcessLedger((owned) => {
    snapshots.push(owned)
    if (snapshots.length >= 2 && owned.length === 0) emptied.resolve()
  })
  const child = await spawnOwned(['/bin/sh', '-c', 'exit 0'], {
    stdout: 'ignore', stderr: 'ignore', ledger, kind: 'exec', what: 'ledger remove on exit',
  })
  expect(await child.process.exited).toBe(0)
  await Promise.race([
    emptied.promise,
    waitMs(2_000).then(() => { throw new Error('等待归属账在进程退出后主动落盘空账超时') }),
  ])
  expect(snapshots[0]?.map((entry) => entry.pgid)).toEqual([child.process.pid])
  expect(snapshots.at(-1)).toEqual([])

  const abortSnapshots: (readonly OwnedProcess[])[] = []
  const base = createProcessLedger((owned) => { abortSnapshots.push(owned) })
  const controller = new AbortController()
  const abortAfterAdd = {
    ...base,
    async add(input: Parameters<typeof base.add>[0]) {
      await base.add(input)
      controller.abort(new Error('登记后取消'))
    },
  }
  await expect(spawnOwned(['/bin/sleep', '30'], {
    stdout: 'ignore', stderr: 'ignore', ledger: abortAfterAdd, signal: controller.signal, kind: 'exec', what: 'abort after add',
  })).rejects.toThrow('登记后取消')
  expect(abortSnapshots[0]).toHaveLength(1)
  expect(abortSnapshots.at(-1)).toEqual([])

  const live = await spawnOwned(['/bin/sleep', '30'], {
    stdout: 'ignore', stderr: 'ignore', ledger, kind: 'exec', what: 'remove identity guard',
  })
  try {
    const countBefore = snapshots.length
    ledger.remove?.(live.process.pid, live.startedAt - 10_000)
    expect(snapshots).toHaveLength(countBefore)
    ledger.remove?.(live.process.pid, live.startedAt)
    expect(snapshots.at(-1)).toEqual([])
  } finally {
    await reapOwned({ pgid: live.process.pid, startedAt: live.startedAt, what: 'remove identity guard' }, { settleMs: 0 })
  }
})

test('reapOwned 在组长先死于 SIGTERM 而后代忽略 TERM 时仍升级 SIGKILL 收净', async () => {
  const leader = Bun.spawn([
    '/bin/sh', '-c',
    "/bin/sh -c \"trap '' TERM; echo \\$\\$; exec /bin/sleep 30\" & exec /bin/sleep 30",
  ], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', detached: true })
  try {
    const reader = leader.stdout.getReader()
    const first = await Promise.race([
      reader.read(),
      waitMs(5_000).then(() => { throw new Error('等待忽略 TERM 的后代上报 PID 超时') }),
    ])
    reader.releaseLock()
    const descPid = Number(new TextDecoder().decode(first.value).trim())
    expect(Number.isInteger(descPid) && descPid > 0).toBe(true)

    const startedAt = await startTimeOf(leader.pid)
    expect(startedAt).toBeNumber()
    const outcome = await reapOwned(
      { pgid: leader.pid, startedAt, what: 'leader dies on term' },
      { settleMs: 0, termMs: 150, killMs: 1_000 },
    )
    expect(outcome.kind).toBe('reaped')
    expect(groupAlive(leader.pid)).toBe(false)
    let descAlive = true
    try { process.kill(descPid, 0) } catch { descAlive = false }
    expect(descAlive).toBe(false)
  } finally {
    signalGroup(leader.pid, 'SIGKILL')
    await leader.exited
  }
})

test('createOwnedStdioTransport 在 startedAt 不匹配时不误杀陌生进程，并在收尾后清空 pgid', async () => {
  const stranger = Bun.spawn(['/bin/sleep', '30'], {
    stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true,
  })
  try {
    const strangerStartedAt = await startTimeOf(stranger.pid)
    expect(strangerStartedAt).toBeNumber()

    const exited = Promise.withResolvers<number>()
    const fakePort: ProcessPort = {
      async spawn() {
        return {
          pid: stranger.pid,
          startedAt: strangerStartedAt! - 10_000,
          stdin: { write() {}, flush: async () => 0, end() {} },
          stdout: new ReadableStream<Uint8Array>({ start(controller) { controller.close() } }),
          exited: exited.promise,
        }
      },
    }

    const transport = createOwnedStdioTransport({ process: fakePort, command: 'fake-mcp' })
    await transport.start()
    expect(transport.pgid).toBe(stranger.pid)

    exited.resolve(0)
    const deadline = Date.now() + 2_000
    while (transport.pgid !== undefined && Date.now() < deadline) await waitMs(10)
    expect(transport.pgid).toBeUndefined()
    expect(await transport.shutdown()).toBeUndefined()
    expect(groupAlive(stranger.pid)).toBe(true)

    const transport2 = createOwnedStdioTransport({ process: fakePort, command: 'fake-mcp-shutdown' })
    await transport2.start()
    expect(transport2.pgid).toBe(stranger.pid)
    expect(await transport2.shutdown()).toBeUndefined()
    expect(transport2.pgid).toBeUndefined()
    expect(groupAlive(stranger.pid)).toBe(true)
  } finally {
    signalGroup(stranger.pid, 'SIGKILL')
    await stranger.exited
  }
})
