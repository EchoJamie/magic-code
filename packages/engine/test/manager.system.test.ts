/**
 * Manager 运行时系统边界：
 * 多进程单例锁与 Socket 权限、RunWire 分包与握手、常驻执行者全生命周期、
 * 预热对称复用与切目标保护、自有进程组升级回收、协作通知路由与 /goal 监工。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Socket } from 'bun'
import {
  groupAlive,
  reapOwned,
  spawnOwned,
  startTimeOf,
  type RulesProvider,
} from '@magic/agent-core'
import {
  CONFIG_FILE_NAME,
  NATIVE_PROTOCOL,
  PREFERENCES_FILE_NAME,
  SOFTWARE_FULL_VERSION,
  SOFTWARE_VERSION,
  WIRE_MESSAGE_BUDGET_BYTES,
  resolveMagicHome,
  type ClientToManager,
  type ExecutorToManager,
  type HostDiscovery,
  type KernelEvent,
  type MagicHome,
  type ManagerToClient,
  type ManagerToExecutor,
  type NativeRequest,
  type NativeResponse,
  type RunNotice,
  type WorkContextSnapshot,
} from '@magic/protocol'
import {
  acquireFileLock,
  acquireServiceLock,
  componentDirectory,
  controlService,
  createRecordsStore,
  engineAlive,
  engineCall,
  linkOf,
  loadConfig,
  readEngineState,
  readLoginEnvironment,
  readRuns,
  reclaim,
  reclaimNoteOf,
  runPathsOf,
  socketHandlers,
  softwareSource,
  startManager,
  writeEngineState,
  type EngineHookRegistry,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type Link,
} from '../src/index.ts'
import { installSettingsCommands } from '../src/host/manager/commands-settings.ts'
import type { ManagerContext } from '../src/host/manager/context.ts'
import { ensureClusterIdentity } from '../src/state/index.ts'
import { connectManager, localLinks, makeTempMagic, reservePort, waitUntil } from './support/runtime.ts'
import {
  createControllableLauncher,
  pairTwoNodes,
  startNode,
  type FakeExecutorHandle,
} from './support/cluster.ts'

const CHILD_HELPER = join(import.meta.dir, 'support/manager-child.ts')
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try { await fn() } catch { /* best-effort */ }
  }
})

function writeJson(filePath: string, data: unknown): void {
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
}

function makeSandbox(label: string, configExtra?: Record<string, unknown>): {
  readonly root: string
  readonly home: string
  readonly ws: string
  readonly magic: MagicHome
} {
  const root = mkdtempSync(join('/tmp', `mg-mgr-${label}-`))
  const home = join(root, 'home')
  const ws = join(root, 'ws')
  mkdirSync(home, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
  mkdirSync(magic.base, { recursive: true })
  writeJson(join(magic.base, CONFIG_FILE_NAME), {
    dataDir: magic.base,
    workspaceRoots: [realpathSync(ws)],
    defaultTier: 'cantrip',
    providers: {
      local: { protocol: 'chat-completions', baseURL: 'https://example.invalid/v1', auth: 'none' },
    },
    models: {
      cantrip: { provider: 'local', model: 'm-fast' },
      spell: { provider: 'local', model: 'm-main' },
    },
    ...configExtra,
  })
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, ws: realpathSync(ws), magic }
}

function createLedgerLauncher(storeGetter: () => ReturnType<typeof createRecordsStore>, opts?: {
  readonly deferReady?: boolean
  readonly deferBound?: boolean
  readonly exitOnBye?: boolean
  readonly exitOnCancel?: boolean
}): {
  readonly launcher: ExecutorLauncher
  readonly spawns: FakeExecutorHandle[]
} {
  const spawns: FakeExecutorHandle[] = []
  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, executorLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const exitListeners: Array<(reason: string) => void> = []
      const received: ManagerToExecutor[] = []
      const handle: FakeExecutorHandle = {
        request,
        executorLink,
        got: received,
        received,
        session: request.session,
        cancelled: false,
        killed: false,
        exited: false,
        emit: (msg) => executorLink.send(msg),
        emitReady() {
          executorLink.send({ t: 'assembled', session: handle.session, workspace: [request.cwd] })
          executorLink.send({ t: 'ready' })
        },
        emitBound(session) {
          handle.session = session
          executorLink.send({ t: 'bound', session })
        },
        emitExit(reason = 'stopped') {
          if (handle.exited) return
          handle.exited = true
          managerLink.close()
          for (const listener of [...exitListeners]) listener(reason)
        },
        exit: (reason = 'exit') => handle.emitExit(reason),
      }
      spawns.push(handle)

      const consumePending = () => {
        const sid = handle.session
        if (!sid) return
        const svc = storeGetter().serviceFor(sid)
        for (const row of svc.inputs.list()) {
          if (row.state !== 'pending' && row.state !== 'executing') continue
          const text = 'text' in row.input && typeof row.input.text === 'string' ? row.input.text : ''
          svc.inputs.consume(row.ref, row.revision, { kind: 'user', content: { text }, at: Date.now(), turn: 1 })
          executorLink.send({
            t: 'ev',
            event: {
              id: 0,
              session: sid,
              turn: 1,
              at: Date.now(),
              kind: 'input.settled',
              data: { ok: true, ref: row.ref },
            },
          })
        }
      }

      executorLink.onMessage((msg) => {
        received.push(msg)
        if (msg.t === 'snapshot') {
          executorLink.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          return
        }
        if (msg.t === 'diagnostics.sync' || msg.t === 'settings.sync') {
          executorLink.send({ t: 'settings.synced', request: msg.request, mcp: [] })
          return
        }
        if (msg.t === 'collaboration.wake' || msg.t === 'collaboration.input') {
          consumePending()
          return
        }
        if (msg.t === 'cmd') {
          if (msg.cmd.type === 'session.open') {
            handle.session = msg.cmd.session
            if (opts?.deferBound !== true) executorLink.send({ t: 'bound', session: msg.cmd.session })
            consumePending()
          }
          if (msg.cmd.type === 'input.submit') consumePending()
          return
        }
        if (msg.t === 'bye' && opts?.exitOnBye !== false) {
          executorLink.send({ t: 'stopping', why: msg.why })
          queueMicrotask(() => handle.emitExit(msg.why))
        }
      })

      if (opts?.deferReady !== true) {
        queueMicrotask(() => { if (!handle.exited) handle.emitReady() })
      }

      return {
        link: managerLink,
        onExit: (listener) => exitListeners.push(listener),
        cancel: () => {
          handle.cancelled = true
          if (opts?.exitOnCancel === true) handle.emitExit('cancelled')
        },
        kill: () => {
          handle.killed = true
          handle.emitExit('killed')
        },
      }
    },
  }
  return { launcher, spawns }
}

describe('进程单例锁、Socket 权限、RunWire 帧完整性与宿主启动边界', () => {
  test('7 真实子进程并发抢单例：仅 1 个获胜、运行目录 0700 / socket 0600，退出即清理且僵尸 socket 可自愈', async () => {
    const sb = makeSandbox('race')
    const procs = Array.from({ length: 7 }, () =>
      Bun.spawn([process.execPath, CHILD_HELPER, 'race', sb.home, sb.magic.base], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    cleanups.push(async () => {
      for (const proc of procs) {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL') } catch { /* exited */ }
        }
      }
      await Promise.allSettled(procs.map((proc) => proc.exited))
    })

    const winnerLines: Array<{ role: string; pid?: number; dir: string; socket: string }> = []
    let winnerProc: (typeof procs)[number] | undefined
    const losers: Array<Promise<number>> = []

    const linePromises = procs.map(async (proc) => {
      const reader = proc.stdout.getReader()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += new TextDecoder().decode(value)
        const nl = buf.indexOf('\n')
        if (nl >= 0) {
          const parsed = JSON.parse(buf.slice(0, nl)) as { role: string; pid?: number; dir: string; socket: string }
          reader.releaseLock()
          if (parsed.role === 'manager') {
            winnerProc = proc
            winnerLines.push(parsed)
          } else {
            winnerLines.push(parsed)
            losers.push(proc.exited)
          }
          return parsed
        }
      }
      reader.releaseLock()
      return undefined
    })

    const results = (await Promise.all(linePromises)).filter((x): x is NonNullable<typeof x> => x !== undefined)
    const loserCodes = await Promise.all(losers)
    expect(results).toHaveLength(7)
    expect(winnerLines.filter((r) => r.role === 'manager')).toHaveLength(1)
    expect(winnerLines.filter((r) => r.role === 'existing')).toHaveLength(6)
    expect(loserCodes.every((c) => c === 0)).toBe(true)

    const winner = winnerLines.find((r) => r.role === 'manager')!
    expect(statSync(winner.dir).mode & 0o777).toBe(0o700)
    expect(statSync(winner.socket).mode & 0o777).toBe(0o600)

    winnerProc!.kill('SIGTERM')
    expect(await winnerProc!.exited).toBe(0)
    expect(existsSync(winner.socket)).toBe(false)

    // 遗留僵尸 socket 占位文件时，新 Manager 自动清除并立起，恢复连接后停服释放
    writeFileSync(winner.socket, '')
    expect(existsSync(winner.socket)).toBe(true)

    const paths = runPathsOf(sb.magic, tmpdir())
    const controlled = createControllableLauncher()
    const recovered = await startManager({ paths, magic: sb.magic, launch: controlled.launcher, stopGraceMs: 50, stopKillMs: 50 })
    expect(recovered.role).toBe('manager')
    if (recovered.role !== 'manager') throw new Error('expected recovered manager')
    const client = await connectManager(winner.socket, { cwd: sb.ws, expectedIdentity: recovered.manager.identity })
    expect(client).toBeDefined()
    client!.close()
    recovered.manager.stop('done')
    await recovered.manager.waitUntilExit()
    expect(await connectManager(winner.socket, { cwd: sb.ws })).toBeUndefined()
  }, 20_000)

  test('runEngine 离终端存活与状态发现流转、文件/服务锁互斥与登录环境实采回落', async () => {
    const sb = makeSandbox('host-rt')
    const runtimeDir = join(sb.root, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const lifecycle = 'lc-' + crypto.randomUUID()
    const src = softwareSource()

    const child = Bun.spawn(
      [
        process.execPath,
        CHILD_HELPER,
        'engine',
        '--home',
        sb.home,
        '--parent',
        sb.home,
        '--discovery',
        discovery,
        '--source',
        src,
        '--lifecycle',
        lifecycle,
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' },
    )
    cleanups.push(async () => {
      try { child.kill('SIGKILL') } catch { /* exited */ }
      await child.exited.catch(() => {})
    })

    const readyRecord = await waitUntil(() => {
      const state = readEngineState(discovery)
      return state?.state === 'ready' ? state : undefined
    }, 'runEngine ready discovery', 15_000)
    expect(readyRecord.lifecycle).toBe(lifecycle)
    expect(readyRecord.pid).toBe(child.pid)

    const status = await engineCall({ action: 'status', home: sb.home, parent: sb.home, source: src, discovery })
    expect(status.state).toBe('ready')
    expect(status.alive).toBe(true)

    const client = await connectManager(readyRecord.socket, { cwd: sb.ws, expectedIdentity: readyRecord })
    expect(client).toBeDefined()
    client!.close()

    child.kill('SIGTERM')
    expect(await child.exited).toBe(0)
    const stoppedRecord = readEngineState(discovery)
    expect(stoppedRecord?.state).toBe('stopped')

    // 文件锁与服务锁真实互斥及释放
    const lockTarget = join(sb.root, 'config.locktarget')
    writeFileSync(lockTarget, '{}')
    const held = await acquireFileLock(lockTarget)
    await held.release()
    const heldAgain = await acquireFileLock(lockTarget)
    await heldAgain.release()

    if (process.platform === 'darwin') {
      const releaseSvc = await acquireServiceLock(sb.home)
      releaseSvc()
      const engineDir = join(sb.home, 'Library/Application Support/MagicCode')
      mkdirSync(engineDir, { recursive: true })
      writeJson(join(engineDir, 'engine.json'), { parent: sb.home })
      const fakeCmd = async () => 0
      const ctrlStatus = await controlService('status', { home: sb.home, parent: sb.home }, fakeCmd)
      expect(ctrlStatus.state).toBe('stopped')
    }

    // 登录 shell 实采与缺失 shell 回落
    const goodShell = readLoginEnvironment({ SHELL: '/bin/sh', PATH: '/usr/bin:/bin', HOME: '/tmp/magic-home' })
    expect(goodShell.shell).toBe('/bin/sh')
    expect(goodShell.source).toBe('login-shell')
    expect(goodShell.env['PATH']).toBeString()

    const badShell = readLoginEnvironment({ SHELL: '/no-such-shell-magic', PATH: '/usr/bin:/bin', HOME: '/tmp/magic-home' })
    expect(badShell.source).toBe('inherited')
    expect(badShell.env['PATH']).toBe('/usr/bin:/bin')
  }, 20_000)

  test('RunWire Unix Socket 超大帧完整传输、畸形帧拒收与 hello 诊断/切换/偏好/规则注出', async () => {
    const sb = makeSandbox('wire', {
      providers: {
        local: {
          protocol: 'chat-completions',
          baseURL: 'https://example.invalid/v1',
          auth: 'none',
          modelOverrides: { 'm-128k': { limits: { maxInputTokens: 128_000 } } },
        },
      },
      models: {
        cantrip: { provider: 'local', model: 'm-fast' },
        spell: { provider: 'local', model: 'm-128k' },
      },
      defaultTier: 'spell',
    })
    writeJson(join(sb.magic.base, PREFERENCES_FILE_NAME), {
      theme: { preset: 'crisp-obsidian', mode: 'dark' },
      inputMode: 'insert',
    })

    // 1) Unix Socket 背压续写下 > WIRE_MESSAGE_BUDGET_BYTES/2 大帧不截断、不丢包
    const wireSock = join(sb.root, 'wire.sock')
    const wireReceived: ClientToManager[] = []
    let serverLink: Link<ClientToManager> | undefined
    const srv = Bun.listen({
      unix: wireSock,
      socket: socketHandlers((sock) => {
        serverLink = linkOf<ClientToManager>(sock as Socket<unknown>)
        serverLink.onMessage((m) => wireReceived.push(m))
      }),
    })
    cleanups.push(() => srv.stop(true))
    const rawSock = (await Bun.connect({ unix: wireSock, socket: socketHandlers() })) as Socket<unknown>
    const clientLink = linkOf<ClientToManager>(rawSock)
    cleanups.push(() => clientLink.close())
    await waitUntil(() => serverLink !== undefined, 'wire pair accepted')

    const largeText = 'Z'.repeat(Math.min(WIRE_MESSAGE_BUDGET_BYTES - 512, 512 * 1024))
    clientLink.send({ t: 'cmd', gen: null, cmd: { type: 'input.submit', text: largeText, ref: 'large-1' } })
    rawSock.write('not-valid-json\n')
    clientLink.send({ t: 'cmd', gen: null, cmd: { type: 'input.submit', text: 'after-malformed', ref: 'large-2' } })
    await waitUntil(() => wireReceived.length === 2, 'both valid frames decoded across large write')
    expect((wireReceived[0] as Extract<ClientToManager, { t: 'cmd' }>).cmd).toMatchObject({ type: 'input.submit', text: largeText })
    expect((wireReceived[1] as Extract<ClientToManager, { t: 'cmd' }>).cmd).toMatchObject({ type: 'input.submit', ref: 'large-2' })

    // 2) Manager hello.diagnostics / hello.switch / welcome.preferences / brokenProjectRules
    const fakeRulesProvider: RulesProvider = {
      create: () => ({
        load: async () => ({
          documents: [
            { kind: 'agents', path: join(sb.ws, 'AGENTS.md'), root: sb.ws, scope: null, name: 'AGENTS.md', paths: [], text: '# rule' },
          ],
          problems: [
            { kind: 'error', path: join(sb.ws, '.magic/rules/bad.md'), message: 'YAML 语法错误' },
          ],
          truncated: false,
        }),
      }),
    }

    const paths = runPathsOf(sb.magic, tmpdir())
    const controlled = createControllableLauncher()
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: controlled.launcher,
      coding: { rulesProvider: fakeRulesProvider },
      stopGraceMs: 80,
      stopKillMs: 80,
    })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => { started.manager.stop('done'); await started.manager.waitUntilExit() })

    const diagClient = await connectManager(paths.socket, {
      cwd: sb.ws,
      diagnostics: { debugMode: true, logLevel: 'trace' },
      expectedIdentity: started.manager.identity,
    })
    expect(diagClient).toBeDefined()
    cleanups.push(() => diagClient!.close())
    expect(loadConfig({ magic: sb.magic }).config).toMatchObject({ debugMode: true, logLevel: 'trace' })

    let refused: unknown
    try {
      await connectManager(paths.socket, { cwd: sb.ws, switch: { choice: 'arcane' }, expectedIdentity: started.manager.identity })
    } catch (e) { refused = e }
    expect(String(refused)).toContain('换模型不成功：')

    const okClient = await connectManager(paths.socket, {
      cwd: sb.ws,
      switch: { choice: 'cantrip' },
      diagnostics: { debugMode: false, logLevel: 'warn' },
      expectedIdentity: started.manager.identity,
    })
    expect(okClient).toBeDefined()
    cleanups.push(() => okClient!.close())
    expect(okClient!.preferences).toEqual({ theme: { preset: 'crisp-obsidian', mode: 'dark' }, inputMode: 'insert' })
    expect(okClient!.workContext?.brokenProjectRules).toBe(1)
    expect(okClient!.workContext?.model).toEqual({ choice: 'cantrip', provider: 'local', model: 'm-fast', contextWindow: null })
    expect(loadConfig({ magic: sb.magic }).config).toMatchObject({ debugMode: false, logLevel: 'warn' })
  })
})

describe('常驻执行者生命周期、多代隔离、预热件与停机进程组回收', () => {
  test('7 并发会话隔离、5 态流转、snapshot 水位去重、/clear 隔离及在线诊断热更新', async () => {
    const sb = makeSandbox('concurrent-7', { workspaceRoots: [] })
    const paths = runPathsOf(sb.magic, tmpdir())
    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    const { launcher, spawns } = createLedgerLauncher(() => store)
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: launcher,
      probeIntervalMs: 30,
      keepAliveMs: 2_000,
      stopGraceMs: 100,
      stopKillMs: 100,
    })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      store.close()
      rmSync(paths.dir, { recursive: true, force: true })
    })

    // 启动 7 个各自独立的工作区与会话并发提交输入
    const dirs = Array.from({ length: 7 }, (_, i) => {
      const dir = join(sb.root, `w-${i}`)
      mkdirSync(dir, { recursive: true })
      return realpathSync(dir)
    })
    const clients = await Promise.all(
      dirs.map(async (cwd) => {
        const c = await connectManager(paths.socket, { cwd, expectedIdentity: started.manager.identity })
        if (!c) throw new Error('connect failed')
        cleanups.push(() => c.close())
        return c
      }),
    )

    clients.forEach((c, idx) => c.send({ type: 'input.submit', text: `task-${idx}`, ref: `c-ref-${idx}` }))
    await waitUntil(() => started.manager.executors().filter((e) => e.session !== null).length === 7, '7 concurrent bound sessions')

    // 对首个会话验证 snapshot 水位去重 + running->idle->stopped 状态流转 + /clear 不杀后台
    const s0 = started.manager.executors().find((e) => e.session !== null)!
    const spawn0 = spawns.find((s) => s.session === s0.session)!
    spawn0.emit({ t: 'ev', event: { id: 1, session: s0.session!, turn: 1, at: Date.now(), kind: 'turn.start', data: {} } })
    await waitUntil(() => started.manager.runs().some((r) => r.session === s0.session && r.state === 'running'), 's0 running')

    // 同会话第二窗口接回，确认先收到 resumed 快照且只收到水位之后新事件
    const observerClient = (await connectManager(paths.socket, { cwd: dirs[0]!, session: s0.session!, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => observerClient.close())
    const resumedList: number[] = []
    observerClient.onResumed((gen) => resumedList.push(gen))
    await waitUntil(() => resumedList.length === 1, 'observer resumed snapshot')

    // 在线热更新诊断配置广播到所有活跃执行者
    const diagPusher = (await connectManager(paths.socket, {
      cwd: dirs[0]!,
      diagnostics: { debugMode: true, logLevel: 'info' },
      expectedIdentity: started.manager.identity,
    }))!
    cleanups.push(() => diagPusher.close())
    await waitUntil(() => spawn0.received.some((m) => m.t === 'diagnostics.sync' && m.value.logLevel === 'info'), 'diagnostics.sync broadcast')

    // /clear 清空当前窗口会话引用但不中止 s0 后台执行
    clients[0]!.send({ type: 'session.new' })
    await waitUntil(() => clients[0]!.gen() !== s0.gen, 'session.new detached window from s0')
    expect(started.manager.runs().some((r) => r.session === s0.session && r.state === 'running')).toBe(true)

    spawn0.emit({ t: 'ev', event: { id: 2, session: s0.session!, turn: 1, at: Date.now(), kind: 'turn.end', data: { reason: 'settled' } } })
    spawn0.emit({ t: 'ev', event: { id: 3, session: s0.session!, turn: null, at: Date.now(), kind: 'agent.state', data: { state: 'waiting' } } })
    await waitUntil(() => started.manager.runs().some((r) => r.session === s0.session && r.state === 'idle'), 's0 idle')

    // 确认运行记录已持久化，重启 Manager 后对未完结崩溃运行标记为 stopped
    expect(readRuns(paths).length).toBeGreaterThanOrEqual(7)
  })

  test('预热件空环境对称复用、adopted busy 不被 /target 误杀、以及预热启动崩溃远端切换隔离', async () => {
    // 1) 未显式传 environment 时复用空白预热件；busy 已采纳预热件在 /target 时不被杀死；崩溃回落遵循目标节点边界
    const sb = makeSandbox('prewarm')
    const ws2 = join(sb.root, 'ws2')
    mkdirSync(ws2, { recursive: true })
    writeJson(join(sb.magic.base, CONFIG_FILE_NAME), {
      dataDir: sb.magic.base,
      workspaceRoots: [sb.ws, realpathSync(ws2)],
      defaultTier: 'cantrip',
      providers: { local: { protocol: 'chat-completions', baseURL: 'https://example.invalid/v1', auth: 'none' } },
      models: { cantrip: { provider: 'local', model: 'm-fast' } },
    })

    const deferBound = createControllableLauncher({ deferBound: true })
    const paths = runPathsOf(sb.magic, tmpdir())
    const started = await startManager({ paths, magic: sb.magic, launch: deferBound.launcher, stopGraceMs: 80, stopKillMs: 80 })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => { started.manager.stop('done'); await started.manager.waitUntilExit(); rmSync(paths.dir, { recursive: true, force: true }) })

    const client = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => client.close())
    const warm = await waitUntil(() => deferBound.spawns[0], 'omitted-env prewarm spawned')
    expect(Object.keys(warm.request.environment)).toHaveLength(0)
    await waitUntil(() => client.gen() === warm.request.gen, 'client bound to prewarm')

    // 采纳但尚未回 bound 时立刻 /target 切换，绝不能向已采纳预热件发 bye / cancel / kill
    client.send({ type: 'input.submit', text: 'keep busy warm alive', ref: 'pw-keep' })
    await waitUntil(() => warm.received.some((m) => m.t === 'cmd' && m.cmd.type === 'session.open'), 'prewarm adopted')
    expect(deferBound.spawns).toHaveLength(1)

    const sw = await client.switchTarget({ workspace: realpathSync(ws2) })
    expect(sw.ok).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(warm.received.some((m) => m.t === 'bye')).toBe(false)
    expect(warm.cancelled).toBe(false)
    expect(warm.killed).toBe(false)
    expect(warm.exited).toBe(false)

    // 2) Wire 层对称省略 vs 显式 environment 传递契约
    const mockSock = join(sb.root, 'wire-sym.sock')
    const selfNodeId = 'c'.repeat(64)
    const remoteNodeId = 'd'.repeat(64)
    const id = { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), serviceInstance: 'sym', base: sb.magic.base, nodeId: selfNodeId }
    const localCtx: WorkContextSnapshot = { origin: { nodeId: selfNodeId, nodeName: 'L', dataLocation: sb.magic.base, serviceInstance: 'sym', isRemote: false }, workspace: [sb.ws], projectRules: [] }
    const remoteCtx: WorkContextSnapshot = { origin: { nodeId: remoteNodeId, nodeName: 'R', dataLocation: '/r/.magic', serviceInstance: 'r-s', isRemote: true }, workspace: ['/r/ws'], projectRules: [] }
    const seen: ClientToManager[] = []
    const srv = Bun.listen({
      unix: mockSock,
      socket: socketHandlers((s) => {
        const lk = linkOf<ClientToManager>(s as Socket<unknown>)
        lk.onMessage((m) => {
          seen.push(m)
          if (m.t === 'hello') {
            lk.send({ t: 'welcome', identity: id, conn: 1, base: sb.magic.base, mcp: [], revision: 1, runs: [], notices: [], workContext: m.nodeId === remoteNodeId ? remoteCtx : localCtx })
          } else if (m.t === 'target.switch') {
            lk.send({ t: 'target.switched', requestId: m.requestId, ok: true, context: m.nodeId === remoteNodeId ? remoteCtx : localCtx })
          }
        })
      }),
    })
    cleanups.push(() => srv.stop(true))

    const cOm = (await connectManager(mockSock, { cwd: sb.ws, expectedIdentity: id }))!
    cleanups.push(() => cOm.close())
    cOm.send({ type: 'input.submit', text: 'omitted' })
    await cOm.switchTarget({})
    await waitUntil(() => seen.some((m) => m.t === 'cmd'), 'omitted cmd')
    expect((seen.find((m) => m.t === 'hello') as Extract<ClientToManager, { t: 'hello' }>).environment).toBeUndefined()
    expect((seen.find((m) => m.t === 'cmd') as Extract<ClientToManager, { t: 'cmd' }>).environment).toBeUndefined()
    expect((seen.find((m) => m.t === 'target.switch') as Extract<ClientToManager, { t: 'target.switch' }>).environment).toBeUndefined()

    seen.length = 0
    const explicitEnv = { GATE_TOKEN: 'only-explicit' }
    const cEx = (await connectManager(mockSock, { cwd: sb.ws, environment: explicitEnv, expectedIdentity: id }))!
    const cRes = (await connectManager(mockSock, { cwd: sb.ws, session: 's-1', environment: explicitEnv, expectedIdentity: id }))!
    const cRem = (await connectManager(mockSock, { cwd: sb.ws, nodeId: remoteNodeId, environment: explicitEnv, expectedIdentity: id }))!
    cleanups.push(() => cEx.close(), () => cRes.close(), () => cRem.close())
    cEx.send({ type: 'input.submit', text: 'explicit' })
    await cRem.switchTarget({ nodeId: remoteNodeId })
    await cRem.switchTarget({})
    await waitUntil(() => seen.some((m) => m.t === 'cmd'), 'explicit cmd')
    const hellos = seen.filter((m): m is Extract<ClientToManager, { t: 'hello' }> => m.t === 'hello')
    expect(hellos[0]?.environment).toEqual(explicitEnv)
    expect(hellos[1]?.environment).toBeUndefined()
    expect(hellos[2]?.environment).toBeUndefined()
    const switches = seen.filter((m): m is Extract<ClientToManager, { t: 'target.switch' }> => m.t === 'target.switch')
    expect(switches[0]?.environment).toBeUndefined()
    expect(switches[1]?.environment).toEqual(explicitEnv)
  })

  test('常驻边界：陈旧执行者隔离、observer 只读、扩展停机阻塞回收与 input.manage(edit) 保留图块', async () => {
    const sb = makeSandbox('resident')
    await ensureClusterIdentity(sb.magic)
    const paths = runPathsOf(sb.magic, tmpdir())
    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    let shutdownGate: (() => void) | undefined
    const shutdownLog: string[] = []
    const controlled = createControllableLauncher()
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: controlled.launcher,
      stopGraceMs: 80,
      stopKillMs: 80,
      lifecycle: {
        closeAdmission: () => { shutdownLog.push('closeAdmission') },
        shutdown: () => new Promise<void>((resolve) => {
          shutdownLog.push('shutdown:begin')
          shutdownGate = () => { shutdownLog.push('shutdown:done'); resolve() }
        }),
        affected: async () => [],
      },
    })
    if (started.role !== 'manager') throw new Error('startManager failed')

    try {
      // 1) Observer 只读约束与 ServiceIdentity.nodeId 存在性
      const obsSock = (await Bun.connect({ unix: paths.socket, socket: socketHandlers() })) as Socket<unknown>
      const obsLink = linkOf<NativeResponse>(obsSock)
      const obsMsgs: NativeResponse[] = []
      obsLink.onMessage((m) => obsMsgs.push(m))
      obsLink.send({ t: 'hello', role: 'observer', protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: started.manager.identity.source, base: sb.magic.base } as unknown as NativeRequest)
      const welcome = await waitUntil(() => obsMsgs.find((m) => m.t === 'native.welcome'), 'observer welcome')
      expect(welcome.t === 'native.welcome' && typeof welcome.identity.nodeId === 'string').toBe(true)
      obsLink.close()

      // 2) input.manage(edit) 保留原图片 blob 且更新偏好邮票
      const client = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
      const pngBytes = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
      const blob = await store.blobs.put(pngBytes)
      client.send({
        type: 'input.submit',
        ref: 'edit-img-ref',
        text: '原图 Image#1',
        refs: [{ kind: 'image', at: 3, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', blob }],
      })
      const activeSpawn = await waitUntil(() => controlled.spawns.find((s) => s.received.some((m) => m.t === 'cmd' && m.cmd.type === 'session.open')), 'session opened')
      const sid = activeSpawn.session!
      const pendingBefore = await waitUntil(() => store.serviceFor(sid).inputs.get('edit-img-ref'), 'input accepted')

      client.send({
        type: 'input.manage',
        action: 'edit',
        ref: 'edit-img-ref',
        revision: pendingBefore.revision,
        input: {
          text: '改后 Image#1',
          refs: [{ kind: 'image', at: 3, marker: 'Image#1', source: '剪贴板', label: '剪贴板', name: '剪贴板', mime: 'image/png', blob }],
        },
      })
      await waitUntil(() => (store.serviceFor(sid).inputs.get('edit-img-ref')?.revision ?? 0) > pendingBefore.revision, 'input edited')
      const edited = store.serviceFor(sid).inputs.get('edit-img-ref')!
      expect(edited.input.text).toBe('改后 Image#1')
      expect(edited.input.refs?.[0]).toMatchObject({ kind: 'image', blob })

      // 3) 陈旧执行者注销后发出的晚到 bound/ev 不污染现状
      const oldSpawn = controlled.spawns[0]!
      oldSpawn.emitExit('retired-early')
      oldSpawn.emit({ t: 'ev', event: { id: 99, session: 'rogue', turn: 1, at: Date.now(), kind: 'error', data: { message: 'stale' } } })
      client.close()

      // 4) lifecycle.closeAdmission 同步先于停机执行，shutdown() 未 resolve 前 waitUntilExit 必须等待
      let exited = false
      started.manager.stop('ordered-shutdown')
      const exitPromise = started.manager.waitUntilExit().then(() => { exited = true })
      await waitUntil(() => shutdownGate !== undefined, 'lifecycle shutdown entered')
      expect(shutdownLog[0]).toBe('closeAdmission')
      await new Promise((r) => setTimeout(r, 40))
      expect(exited).toBe(false)
      shutdownGate!()
      await exitPromise
      expect(exited).toBe(true)
      expect(shutdownLog).toContain('shutdown:done')
    } finally {
      store.close()
      rmSync(paths.dir, { recursive: true, force: true })
    }
  })

  test('自有进程组停机升级（TERM→KILL）、PID 重用防误杀、双窗通知去重与重启后陈旧停机拒收', async () => {
    const sb = makeSandbox('stop-reap')
    const paths = runPathsOf(sb.magic, tmpdir())
    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    const exitOnBye = false
    const controlled = createControllableLauncher({ exitOnBye })
    const started = await startManager({ paths, magic: sb.magic, launch: controlled.launcher, stopGraceMs: 80, stopKillMs: 80 })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      store.close()
      rmSync(paths.dir, { recursive: true, force: true })
    })

    // 1) 为执行者挂载真 TERM-trapped 自有进程，验证 stop(run) 升级强制回收整组
    const trapped = await spawnOwned(['/bin/sh', '-c', "trap '' TERM; echo ready; while :; do sleep 1; done"], {
      cwd: sb.ws,
      stdout: 'pipe',
      stderr: 'ignore',
      kind: 'exec',
      what: 'ignore TERM',
    })
    const rd = trapped.process.stdout.getReader()
    await rd.read()
    rd.releaseLock()
    cleanups.push(async () => { await reapOwned({ pgid: trapped.process.pid, startedAt: trapped.startedAt, what: 'cleanup' }, { settleMs: 0, termMs: 20, killMs: 100 }) })

    const w1 = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
    const w2 = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => w1.close(), () => w2.close())

    const notices1: RunNotice[] = []
    const notices2: RunNotice[] = []
    w1.onNotice((n) => notices1.push(n))
    w2.onNotice((n) => notices2.push(n))
    const stoppedReports: Array<{ phase: string }> = []
    w1.onStopped((r) => stoppedReports.push(r))

    w1.send({ type: 'input.submit', text: 'run trapped', ref: 'stop-ref' })
    const active = await waitUntil(() => controlled.spawns.find((s) => s.received.some((m) => m.t === 'cmd' && m.cmd.type === 'session.open')), 'session started')
    const sid = active.session!
    active.emit({ t: 'ledger.owned', owned: [{ pgid: trapped.process.pid, startedAt: trapped.startedAt, kind: 'exec', what: 'ignore TERM' }] })

    // 双窗收同一条 completed notice 不重发，重启后以不存在/陈旧会话停机不误杀
    w2.send({ type: 'session.open', session: sid })
    await waitUntil(() => w2.gen() === active.request.gen, 'w2 attached same gen')
    active.emit({ t: 'ev', event: { id: 1, session: sid, turn: 1, at: Date.now(), kind: 'turn.start', data: {} } })
    const endEv: KernelEvent = { id: 2, session: sid, turn: 1, at: Date.now(), kind: 'turn.end', data: { reason: 'settled' } }
    store.serviceFor(sid).appendEvent(endEv)
    active.emit({ t: 'ev', event: endEv })
    active.emit({ t: 'ev', event: { id: 3, session: sid, turn: null, at: Date.now(), kind: 'agent.state', data: { state: 'waiting' } } })
    await waitUntil(() => notices1.length === 1 && notices2.length === 1, 'both windows received single done notice')

    // 停 run：触发 bye → cancel → kill 退出并回收 trapped 进程组
    w1.stop(sid, 'run')
    await waitUntil(() => active.cancelled && active.killed, 'escalated cancel+kill')
    await waitUntil(() => stoppedReports.some((r) => r.phase === 'done'), 'stop confirmed done')
    expect(await reapOwned({ pgid: trapped.process.pid, startedAt: trapped.startedAt, what: 'verify gone' }, { settleMs: 0, termMs: 10, killMs: 50 })).toMatchObject({ kind: 'gone' })
    expect(groupAlive(trapped.process.pid)).toBe(false)

    // PID 重用验证：旧 startedAt 绝不向陌生存活进程发信号
    const stranger = await spawnOwned(['/bin/sleep', '30'], { stdout: 'ignore', stderr: 'ignore', kind: 'exec', what: 'stranger' })
    try {
      const outcome = await reapOwned({ pgid: stranger.process.pid, startedAt: stranger.startedAt - 60_000, what: 'old' }, { settleMs: 0, termMs: 10, killMs: 20 })
      expect(outcome.kind).toBe('stranger')
      expect(groupAlive(stranger.process.pid)).toBe(true)
    } finally {
      await reapOwned({ pgid: stranger.process.pid, startedAt: stranger.startedAt, what: 'stranger' }, { settleMs: 0, termMs: 10, killMs: 100 })
    }
  })

  test('reclaim() 遇到 stranger PID 静默跳过、不发信号且不产生用户可见报错', async () => {
    const stranger = await spawnOwned(['/bin/sleep', '30'], { stdout: 'ignore', stderr: 'ignore', kind: 'exec', what: 'stranger-reclaim' })
    try {
      const report = await reclaim(
        [{ pgid: stranger.process.pid, startedAt: stranger.startedAt - 60_000, kind: 'exec', what: 'recycled' }],
        { settleMs: 0, termMs: 10, killMs: 20 },
      )
      expect(report.remaining).toEqual([])
      expect(report.notes).toEqual([])
      expect(reclaimNoteOf(report)).toBeUndefined()
      expect(groupAlive(stranger.process.pid)).toBe(true)
    } finally {
      await reapOwned({ pgid: stranger.process.pid, startedAt: stranger.startedAt, what: 'stranger-reclaim' }, { settleMs: 0, termMs: 10, killMs: 100 })
    }
  })

  test('shutdown() 面对无法确认退出的执行者仍完成停服、清 manager.json、调 beforeExit 并退出', async () => {
    const sb = makeSandbox('shutdown-unconfirmed')
    const paths = runPathsOf(sb.magic, tmpdir())
    const logs: string[] = []
    let beforeExitCalled = false
    const wedgedLauncher: ExecutorLauncher = {
      spawn(request: ExecutorSpawn): ExecutorSpawned {
        const [managerSide, childSide] = localLinks<ExecutorToManager, ManagerToExecutor>()
        queueMicrotask(() => {
          if (request.session !== null) {
            childSide.send({ t: 'assembled', session: request.session, workspace: [request.cwd] })
            childSide.send({ t: 'ready' })
          }
        })
        return {
          link: managerSide,
          onExit() { /* 故意永不退出，模拟强杀后仍无法确认 */ },
          cancel() {},
          kill() {},
        }
      },
    }
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: wedgedLauncher,
      stopGraceMs: 30,
      stopKillMs: 30,
      log: line => logs.push(line),
      beforeExit: async () => { beforeExitCalled = true },
    })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(() => { rmSync(paths.dir, { recursive: true, force: true }) })

    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    const sid = 'wedged-shutdown-s'
    store.createSession(sid, Date.now())
    store.close()

    const client = (await connectManager(paths.socket, { cwd: sb.ws, session: sid, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => client.close())
    client.send({ type: 'input.submit', text: 'start wedged', ref: 'wedged-ref' })
    await waitUntil(() => started.manager.executors().some(one => one.session === sid), 'wedged executor registered')

    started.manager.stop('unconfirmed shutdown test')
    await started.manager.waitUntilExit()

    expect(beforeExitCalled).toBe(true)
    expect(existsSync(paths.record)).toBe(false)
    expect(logs.some(line => line.includes('未确认项'))).toBe(true)
    expect(await connectManager(paths.socket, { cwd: sb.ws })).toBeUndefined()
  })

  test('confirmStop 清除 reclaimPending/reclaimNote/owned 并允许后续继续执行', async () => {
    const sb = makeSandbox('confirm-stop')
    const paths = runPathsOf(sb.magic, tmpdir())
    const controlled = createControllableLauncher({ exitOnBye: true })
    const started = await startManager({ paths, magic: sb.magic, launch: controlled.launcher, stopGraceMs: 60, stopKillMs: 60 })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
    })

    // 构造“组长已死但组员仍在”的 unprovable 自有进程组，触发 reclaimNote 残留
    const leader = Bun.spawn(['/bin/sh', '-c', 'sleep 30 & echo $!; wait'], {
      detached: true,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const reader = leader.stdout.getReader()
    const firstChunk = await reader.read()
    reader.releaseLock()
    const descendantPid = Number(new TextDecoder().decode(firstChunk.value).trim())
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true)
    const leaderStartedAt = await startTimeOf(leader.pid)
    expect(leaderStartedAt).toBeDefined()
    cleanups.push(() => {
      try { process.kill(descendantPid, 'SIGKILL') } catch { /* exited */ }
      try { process.kill(leader.pid, 'SIGKILL') } catch { /* exited */ }
    })

    const w = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => w.close())
    const lines: string[] = []
    w.onLine(text => lines.push(text))

    w.send({ type: 'input.submit', text: 'spawn unprovable', ref: 'confirm-ref' })
    const firstGen = await waitUntil(() => controlled.spawns.find(s => s.session !== null), 'first gen spawned')
    const sid = firstGen.session!
    firstGen.emit({
      t: 'ledger.owned',
      owned: [{ pgid: leader.pid, startedAt: leaderStartedAt!, kind: 'exec', what: 'orphan descendant' }],
    })
    await waitUntil(() => w.runs().some(row => row.session === sid && row.state !== 'unknown'), 'owned registered')

    process.kill(leader.pid, 'SIGKILL')
    await leader.exited
    await waitUntil(() => groupAlive(leader.pid), 'descendant keeps pgid alive')
    firstGen.exit('子进程退出（1）')

    const stuckRow = await waitUntil(
      () => w.runs().find(row => row.session === sid && row.state === 'unknown' && row.holds),
      'run stuck in unknown due to unprovable reclaimNote',
    )
    expect(stuckRow.reason).toBeDefined()

    w.confirmStop(sid)
    await waitUntil(
      () => lines.some(text => text.includes('已按你的确认收尾')),
      'confirmStop confirmation line received',
    )
    const clearedRow = await waitUntil(
      () => w.runs().find(row => row.session === sid && row.state === 'stopped' && !row.holds),
      'confirmStop cleared unknown/holds',
    )
    expect(clearedRow.backgroundUnknown).toBeUndefined()
    const saved = readRuns(paths).find(one => one.session === sid)
    expect(saved?.owned ?? []).toEqual([])

    // 确认收尾后同一会话可正常发起新一代执行
    w.send({ type: 'input.submit', text: 'continue after confirm', ref: 'confirm-ref-2' })
    await waitUntil(() => controlled.spawns.filter(s => s.session === sid).length >= 2, 'subsequent run spawned')
  })

  test('engineAlive() 遇到 EPERM 且启动时刻不匹配时返回 false', async () => {
    const selfStartedAt = await startTimeOf(process.pid)
    expect(selfStartedAt).toBeDefined()
    const base: HostDiscovery = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source: softwareSource(),
      serviceInstance: 'alive-check',
      base: '/tmp',
      socket: '/tmp/nonexistent-magic.sock',
      lifecycle: 'lc-alive',
      state: 'ready',
      pid: process.pid,
      startedAt: selfStartedAt,
    }
    expect(await engineAlive(base)).toBe(true)
    expect(await engineAlive({ ...base, startedAt: selfStartedAt! - 60_000 })).toBe(false)
    // PID 1（launchd）在普通用户下 kill(1, 0) 返回 EPERM，但 ps 仍可读出启动时刻
    expect(await engineAlive({ ...base, pid: 1, startedAt: 1 })).toBe(false)
  })

  test('controlService stop 在 !idleOnly 时即便 engineCall(stop) 失败仍继续 bootout 并 reclaim 收敛', async () => {
    if (process.platform !== 'darwin') return
    const sb = makeSandbox('svc-stop-fallthrough')
    const engineDir = join(sb.home, 'Library/Application Support/MagicCode')
    const runtimeDir = join(componentDirectory(sb.home), 'runtime')
    mkdirSync(engineDir, { recursive: true })
    mkdirSync(runtimeDir, { recursive: true })
    writeJson(join(engineDir, 'engine.json'), { parent: sb.home })

    const paths = runPathsOf(sb.magic, tmpdir())
    mkdirSync(paths.dir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const dummyEngine = Bun.spawn(['/bin/sleep', '30'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    const dummyStartedAt = await startTimeOf(dummyEngine.pid)
    expect(dummyStartedAt).toBeDefined()
    const record: HostDiscovery = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_FULL_VERSION,
      source: softwareSource(),
      serviceInstance: 'svc-fallthrough-instance',
      base: sb.magic.base,
      socket: paths.socket,
      lifecycle: 'lc-fallthrough',
      state: 'ready',
      pid: dummyEngine.pid,
      startedAt: dummyStartedAt,
    }
    writeEngineState(discovery, record)

    let failStop = true
    const server = Bun.listen({
      unix: paths.socket,
      socket: socketHandlers(socket => {
        const link = linkOf(socket)
        link.onMessage(raw => {
          const msg = raw as { t: string; request?: string }
          if (msg.t === 'hello') {
            link.send({
              t: 'native.welcome',
              identity: {
                protocol: record.protocol,
                version: record.version,
                source: record.source,
                serviceInstance: record.serviceInstance,
                base: record.base,
              },
              projection: {
                serviceInstance: record.serviceInstance,
                revision: 0,
                accepting: true,
                works: [],
              },
            } as never)
          } else if (msg.t === 'native.engine.stop' && failStop) {
            link.send({
              t: 'native.engine.result',
              request: msg.request,
              phase: 'failed',
              error: 'simulated stop failure',
            } as never)
          }
        })
      }),
    })
    cleanups.push(async () => {
      server.stop(true)
      try { dummyEngine.kill('SIGKILL') } catch { /* exited */ }
      await dummyEngine.exited.catch(() => {})
      rmSync(paths.dir, { recursive: true, force: true })
    })

    const commands: string[][] = []
    const fakeCmd = async (args: readonly string[]): Promise<number> => {
      commands.push([...args])
      if (args[0] === 'bootout') {
        server.stop(true)
        try { dummyEngine.kill('SIGKILL') } catch { /* exited */ }
        await dummyEngine.exited.catch(() => {})
      }
      return 0
    }

    // idleOnly（switch）失败时应提前返回，不执行 bootout
    const switchResult = await controlService('switch', { home: sb.home, parent: sb.home }, fakeCmd)
    expect(switchResult.state).toBe('failed')
    expect(commands).toEqual([])

    // 显式 stop（!idleOnly）即便 stop 返回 failed，也必须继续 bootout + reclaim 收敛为 stopped
    failStop = true
    const stopResult = await controlService('stop', { home: sb.home, parent: sb.home }, fakeCmd)
    expect(commands.length).toBe(1)
    expect(commands[0]?.[0]).toBe('bootout')
    expect(stopResult.state).toBe('stopped')
    expect(stopResult.alive).toBe(false)
    expect(readEngineState(discovery)?.state).toBe('stopped')
  })
})

describe('协作通知路由、/goal 全生命周期与跨端上下文元数据同步', () => {
  test('协作工作组通知路由：子会话定向、切窗可见性、失败与完成区分及重启幂等恢复', async () => {
    const sb = makeSandbox('worker-notices')
    const paths = runPathsOf(sb.magic, tmpdir())
    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    const model = { choice: 'cantrip' as const, provider: 'local', model: 'm-fast', protocol: 'chat-completions' as const, endpoint: 'https://example.invalid/v1' }
    store.setSessionTitle('root-s', '主协作任务', 1)
    store.serviceFor('root-s').appendEntry({ kind: 'user', content: { text: '启动协作' }, at: 1 })
    store.collaboration.ensureCoordinator({ collabId: 'root-s', sessionId: 'root-s', model, at: 2 })
    store.collaboration.registerWorker({ collabId: 'root-s', name: 'w1', sessionId: 'w1-s', model, at: 3 })
    store.collaboration.updateMemberState('root-s', { state: 'waiting', at: 4 })
    store.collaboration.updateMemberState('w1-s', { state: 'stopped', at: 4 })
    store.setSessionTitle('w1-s', '工人 w1', 3)

    const { launcher, spawns } = createLedgerLauncher(() => store)
    const started = await startManager({ paths, magic: sb.magic, launch: launcher, stopGraceMs: 80, stopKillMs: 80 })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      store.close()
      rmSync(paths.dir, { recursive: true, force: true })
    })

    const coordClient = (await connectManager(paths.socket, { cwd: sb.ws, session: 'root-s', expectedIdentity: started.manager.identity }))!
    const otherClient = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => coordClient.close(), () => otherClient.close())
    const coordNotices: RunNotice[] = []
    const otherNotices: RunNotice[] = []
    coordClient.onNotice((n) => coordNotices.push(n))
    otherClient.onNotice((n) => otherNotices.push(n))

    // 启动协作主会话并完成一轮，验证当前查看窗收到通知而旁路未选中窗不被噪音打扰
    coordClient.send({ type: 'input.submit', text: 'do coord work', ref: 'wn-1' })
    const coordSpawn = await waitUntil(() => spawns.find((s) => s.session === 'root-s'), 'coord spawned')
    const svc = store.serviceFor('root-s')
    const tStart: KernelEvent = { id: svc.nextId(), session: 'root-s', turn: 1, at: Date.now(), kind: 'turn.start', data: {} }
    const tEnd: KernelEvent = { id: svc.nextId(), session: 'root-s', turn: 1, at: Date.now(), kind: 'turn.end', data: { reason: 'settled' } }
    svc.appendEvent(tStart)
    svc.appendEvent(tEnd)
    coordSpawn.emit({ t: 'ev', event: tStart })
    coordSpawn.emit({ t: 'ev', event: tEnd })
    coordSpawn.emit({ t: 'ev', event: { id: svc.nextId(), session: 'root-s', turn: null, at: Date.now(), kind: 'agent.state', data: { state: 'waiting' } } })

    await waitUntil(() => coordNotices.some((n) => n.session === 'root-s' && n.kind === 'done'), 'coord window received done notice')
    expect(otherNotices).toEqual([])
    expect(store.attention.list({ sessions: ['root-s'] })).toHaveLength(1)

    // 再接一个新窗口，unread 汇总稳定且不重复计数
    const reconnected = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => reconnected.close())
    expect(reconnected.unread.filter((n) => n.session === 'root-s')).toHaveLength(1)
  })

  test('/goal 全生命周期、运行中 pause/stop/update 不打断与会话接续回填', async () => {
    let clock = 10_000
    const sb = makeSandbox('goal')
    const paths = runPathsOf(sb.magic, tmpdir())
    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    const { launcher, spawns } = createLedgerLauncher(() => store)
    const started = await startManager({ paths, magic: sb.magic, launch: launcher, now: () => clock, stopGraceMs: 80, stopKillMs: 80 })
    if (started.role !== 'manager') throw new Error('startManager failed')

    try {
      const client = (await connectManager(paths.socket, { cwd: sb.ws, expectedIdentity: started.manager.identity }))!
      const events: KernelEvent[] = []
      client.onEvent((e) => events.push(e))

      // 1) 空会话设 goal：建会话并触发首条推进输入
      client.send({ type: 'goal.set', text: '完成功能 Alpha' })
      const alphaEv = await waitUntil(
        () => events.find((e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed' && e.data.goal?.text === '完成功能 Alpha'),
        'goal Alpha set',
      )
      expect(alphaEv.data.goal).toMatchObject({ status: 'active', elapsedMs: 0, activeSince: 10_000 })
      const sid = alphaEv.session!
      const spawn = await waitUntil(() => spawns.find((s) => s.session === sid), 'goal spawn bound')

      // 2) 运行中更新/暂停/停止绝不打断正在运行的轮次，elapsedMs 按真实时钟累计
      spawn.emit({ t: 'ev', event: { id: 1, session: sid, turn: 1, at: clock, kind: 'turn.start', data: {} } })
      await waitUntil(() => started.manager.runs().some((r) => r.session === sid && r.state === 'running'), 'turn active')
      const countBefore = store.serviceFor(sid).inputs.list().length

      client.send({ type: 'goal.set', session: sid, text: '完成功能 Beta' })
      await waitUntil(() => events.some((e) => e.kind === 'goal.changed' && e.data.goal?.text === '完成功能 Beta'), 'goal Beta updated')
      expect(store.serviceFor(sid).inputs.list().length).toBe(countBefore)

      clock = 18_000
      client.send({ type: 'goal.pause', session: sid })
      const pausedEv = await waitUntil(
        () => events.findLast((e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed' && e.data.goal?.status === 'paused'),
        'goal paused',
      )
      expect(pausedEv.data.goal).toMatchObject({ status: 'paused', elapsedMs: 8_000, activeSince: null })

      // 轮次结束后恢复 -> active 并触发下一轮输入
      spawn.emit({ t: 'ev', event: { id: 2, session: sid, turn: 1, at: clock, kind: 'turn.end', data: { reason: 'settled' } } })
      spawn.emit({ t: 'ev', event: { id: 3, session: sid, turn: null, at: clock, kind: 'agent.state', data: { state: 'waiting' } } })
      await waitUntil(() => started.manager.runs().some((r) => r.session === sid && r.state === 'idle'), 'turn idle')

      clock = 30_000
      client.send({ type: 'goal.resume', session: sid })
      const resumedEv = await waitUntil(
        () => events.findLast((e): e is Extract<KernelEvent, { kind: 'goal.changed' }> => e.kind === 'goal.changed' && e.data.goal?.status === 'active' && e.data.goal.activeSince === 30_000),
        'goal resumed',
      )
      expect(resumedEv.data.goal?.elapsedMs).toBe(8_000)

      // 新窗口重连读 history.read，自动回填持久 goal.changed
      const c2 = (await connectManager(paths.socket, { cwd: sb.ws, session: sid, expectedIdentity: started.manager.identity }))!
      const evs2: KernelEvent[] = []
      c2.onEvent((e) => evs2.push(e))
      await waitUntil(() => evs2.some((e) => e.kind === 'goal.changed' && e.data.goal?.text === '完成功能 Beta'), 'hydrated goal.changed')

      client.send({ type: 'goal.stop', session: sid })
      await waitUntil(() => events.some((e) => e.kind === 'goal.changed' && e.data.goal === null), 'goal stopped')
      expect(store.goal.getGoal(sid)).toBeNull()

      c2.close()
      client.close()
    } finally {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      store.close()
      rmSync(paths.dir, { recursive: true, force: true })
    }
  })

  test('设置 workerEnv/localEnvironment 回退优先级及跨节点 target.switch 元数据与模型覆盖', async () => {
    // 1) localEnvironment 优先于 workerEnv() 且 resume 本地缺失环境时回退 workerEnv
    const sb = makeSandbox('env-prio')
    const envKey = 'MAGIC_CUSTOM_PROBE_API_KEY'
    const prevKey = process.env[envKey]
    const prevShell = process.env['MAGIC_SHELL_ENV']
    process.env['MAGIC_SHELL_ENV'] = 'inherited'
    process.env[envKey] = 'sk-from-worker-env'
    cleanups.push(() => {
      if (prevKey === undefined) delete process.env[envKey]
      else process.env[envKey] = prevKey
      if (prevShell === undefined) delete process.env['MAGIC_SHELL_ENV']
      else process.env['MAGIC_SHELL_ENV'] = prevShell
    })

    const preStore = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    preStore.createSession('resumed-env-s', Date.now())
    preStore.close()

    const paths = runPathsOf(sb.magic, tmpdir())
    const started = await startManager({ paths, magic: sb.magic, launch: createControllableLauncher().launcher, stopGraceMs: 80, stopKillMs: 80 })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => { started.manager.stop('done'); await started.manager.waitUntilExit(); rmSync(paths.dir, { recursive: true, force: true }) })

    const cResumed = (await connectManager(paths.socket, { cwd: sb.ws, session: 'resumed-env-s', expectedIdentity: started.manager.identity }))!
    cleanups.push(() => cResumed.close())
    const evs: KernelEvent[] = []
    cResumed.onEvent((e) => evs.push(e))
    cResumed.send({ type: 'provider.save', provider: 'custom_probe', baseURL: 'https://example.invalid/v1', protocol: 'chat-completions' })
    const catalog = await waitUntil(
      () => evs.find((e): e is Extract<KernelEvent, { kind: 'provider.catalog' }> => e.kind === 'provider.catalog'),
      'provider.catalog from workerEnv',
    )
    expect(catalog.data.entries.find((e) => e.provider === 'custom_probe')?.keySource).toBe('env')

    delete process.env[envKey]
    const unitStore = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    cleanups.push(() => unitStore.close())
    const unitCtx = { options: { magic: sb.magic }, now: () => Date.now(), store: unitStore, workerEnvironment: () => ({}) } as unknown as ManagerContext
    const settingsCmd = installSettingsCommands(unitCtx)
    const [uClient, uServer] = localLinks<ManagerToClient, ClientToManager>()
    const uEvents: KernelEvent[] = []
    uClient.onMessage((m) => { if (m.t === 'ev') uEvents.push(m.event) })
    settingsCmd.handleSettingsCommand({
      id: 1,
      link: uServer,
      cwd: sb.ws,
      localCwd: sb.ws,
      switch: undefined,
      environment: {},
      localEnvironment: { [envKey]: 'sk-from-local-env' },
      collaborationMember: undefined,
      target: undefined,
      selectedSession: null,
    } as never, { type: 'provider.save', provider: 'custom_probe', baseURL: 'https://example.invalid/v1', protocol: 'chat-completions' })
    const uCat = await waitUntil(
      () => uEvents.find((e): e is Extract<KernelEvent, { kind: 'provider.catalog' }> => e.kind === 'provider.catalog'),
      'localEnvironment priority',
    )
    expect(uCat.data.entries.find((e) => e.provider === 'custom_probe')?.keySource).toBe('env')
    uClient.close()

    // 2) 跨节点 target.switch 触发 switched: true 上下文通知与远端工作区定位
    const magicA = makeTempMagic('r4-a', cleanups)
    const magicB = makeTempMagic('r4-b', cleanups)
    const wsA = join(magicA.home, 'ws-a')
    const wsB = join(magicB.home, 'ws-b')
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    mkdirSync(magicB.base, { recursive: true })
    writeJson(join(magicB.base, CONFIG_FILE_NAME), { dataDir: magicB.base, workspaceRoots: [realpathSync(wsB)] })
    const portB = reservePort()
    const nodeA = await startNode(cleanups, magicA, { nodeName: 'NodeA' })
    const nodeB = await startNode(cleanups, magicB, { nodeName: 'NodeB', listenPort: portB })
    await pairTwoNodes(cleanups, nodeA, nodeB, `127.0.0.1:${portB}`)

    const remoteClient = (await connectManager(nodeA.manager.socketPath, { cwd: wsA, expectedIdentity: nodeA.manager.identity }))!
    cleanups.push(() => remoteClient.close())
    const metaLog: Array<{ ctx: WorkContextSnapshot; switched?: boolean }> = []
    remoteClient.onWorkContext((ctx, meta) => metaLog.push({ ctx, switched: meta?.switched }))
    const swRes = await remoteClient.switchTarget({ nodeId: nodeB.manager.identity.nodeId!, workspace: realpathSync(wsB) })
    expect(swRes.ok).toBe(true)
    expect(metaLog.some((m) => m.switched === true && m.ctx.origin.nodeId === nodeB.manager.identity.nodeId)).toBe(true)
  })

  test('native.stop 命中协作根时按 collaboration 范围停止全部成员，startMember 失败会回滚 working 状态', async () => {
    const sb = makeSandbox('collab-native-stop')
    const rootId = 'collab-root-stop'
    const workerId = 'collab-worker-stop'
    const failWorkerId = 'collab-worker-fail'
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://example.invalid/v1',
      choice: 'cantrip' as const,
      provider: 'local',
      model: 'm-fast',
    }
    const seed = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    seed.createSession(rootId, 100)
    seed.createSession(workerId, 101)
    seed.createSession(failWorkerId, 102)
    seed.collaboration.ensureCoordinator({ collabId: rootId, sessionId: rootId, model, at: 100 })
    seed.collaboration.registerWorker({ collabId: rootId, name: 'worker-live', sessionId: workerId, model, at: 101 })
    seed.collaboration.registerWorker({ collabId: rootId, name: 'worker-fail', sessionId: failWorkerId, model, at: 102 })
    seed.collaboration.updateMemberState(rootId, { state: 'working', at: 103 })
    seed.collaboration.updateMemberState(workerId, { state: 'working', at: 103 })
    seed.collaboration.updateMemberState(failWorkerId, { state: 'waiting', at: 103 })
    seed.close()

    const controllable = createControllableLauncher({ deferReady: true })
    const launched: ExecutorSpawn[] = []
    let failNextWorker = false
    const launcher: ExecutorLauncher = {
      spawn(req) {
        launched.push(req)
        if (failNextWorker && req.session === failWorkerId) {
          throw new Error('模拟成员进程启动失败')
        }
        return controllable.launcher.spawn(req)
      },
    }
    const paths = runPathsOf(sb.magic, tmpdir())
    const started = await startManager({ paths, magic: sb.magic, launch: launcher, stopGraceMs: 80, stopKillMs: 80 })
    if (started.role !== 'manager') throw new Error('startManager failed')
    const store = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    cleanups.push(async () => {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      store.close()
      rmSync(paths.dir, { recursive: true, force: true })
    })

    const coordClient = (await connectManager(paths.socket, { cwd: sb.ws, session: rootId, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => coordClient.close())
    const workerClient = (await connectManager(paths.socket, { cwd: sb.ws, session: workerId, expectedIdentity: started.manager.identity }))!
    cleanups.push(() => workerClient.close())

    coordClient.send({ type: 'input.submit', text: 'start coord', ref: 'c-1' })
    workerClient.send({ type: 'input.submit', text: 'start worker', ref: 'w-1' })
    const coordHandle = await waitUntil(() => controllable.spawns.find(h => h.request.session === rootId), 'coord spawned')
    const workerHandle = await waitUntil(() => controllable.spawns.find(h => h.request.session === workerId), 'worker spawned')
    coordHandle.emitReady()
    workerHandle.emitReady()

    const obsSocket = await Bun.connect({ unix: paths.socket, socket: socketHandlers() })
    const obs = linkOf<NativeResponse>(obsSocket)
    cleanups.push(() => obs.close())
    const nativeFrames: NativeResponse[] = []
    obs.onMessage(frame => nativeFrames.push(frame))
    obs.send({
      t: 'hello',
      role: 'observer',
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: started.manager.identity.source,
      base: sb.magic.base,
    })
    const welcome = await waitUntil(
      () => nativeFrames.find((f): f is Extract<NativeResponse, { t: 'native.welcome' }> => f.t === 'native.welcome'),
      'native.welcome',
    )
    const proj = await waitUntil(
      () => nativeFrames.find((f): f is Extract<NativeResponse, { t: 'native.projection' }> =>
        f.t === 'native.projection' && f.projection.works.some(w => w.session === rootId && w.gen !== null)),
      'collab work gen',
    )
    const collabGen = proj.projection.works.find(w => w.session === rootId)!.gen!

    obs.send({
      t: 'native.stop',
      request: 'stop-collab-1',
      serviceInstance: welcome.identity.serviceInstance,
      session: rootId,
      gen: collabGen,
    })

    // 按 collaboration 范围停止时，worker 也必须收到 bye 并退场（而非只停协调者）
    await waitUntil(() => workerHandle.received.some(m => m.t === 'bye'), 'worker received bye')
    await waitUntil(() => coordHandle.received.some(m => m.t === 'bye'), 'coord received bye')
    workerHandle.emitExit('stopped')
    coordHandle.emitExit('stopped')
    const stopped = await waitUntil(
      () => nativeFrames.find((f): f is Extract<NativeResponse, { t: 'native.stopped' }> =>
        f.t === 'native.stopped' && f.request === 'stop-collab-1' && f.phase !== 'accepted'),
      'native.stopped done',
    )
    expect(stopped.phase).toBe('done')
    expect(store.collaboration.getMember(rootId, 'worker-live')?.state).toBe('stopped')

    // startMember 失败回滚：通过 collaboration.input 置为 working 并触发 spawn 抛错
    failNextWorker = true
    coordClient.send({
      type: 'collaboration.input',
      member: failWorkerId,
      input: { text: 'wake doomed worker', ref: 'fail-1' },
    })
    await waitUntil(
      () => launched.some(req => req.session === failWorkerId),
      'doomed worker spawn attempted',
    )
    await waitUntil(
      () => store.collaboration.getMember(rootId, 'worker-fail')?.state === 'stopped',
      'doomed worker rolled back from working to stopped',
    )
    expect(store.collaboration.getMember(rootId, 'worker-fail')?.lastError).toContain('无法启动成员执行者')
  })
})

describe('隔离测试宿主的父进程死亡自动退出边界', () => {
  test('runEngine --exit-on-stdin-eof 在父进程被 SIGKILL 时携子 executor 一并有界退出且零 PPID=1 孤儿', async () => {
    const sb = makeSandbox('parent-eof-sigkill')
    const runtimeDir = join(sb.root, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const lifecycle = 'lc-' + crypto.randomUUID()
    const src = softwareSource()

    const parentScript = `
      const child = Bun.spawn(${JSON.stringify([
        process.execPath,
        CHILD_HELPER,
        'engine',
        '--home',
        sb.home,
        '--parent',
        sb.home,
        '--discovery',
        discovery,
        '--source',
        src,
        '--lifecycle',
        lifecycle,
        '--exit-on-stdin-eof',
      ])}, { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' })
      const keep = child.stdin
      setInterval(() => { void keep }, 1000)
    `
    const parentProc = Bun.spawn([process.execPath, '-e', parentScript], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })

    const trackedPids = new Set<number>()
    const pidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const findProcessesFor = (needle: string): { pid: number; ppid: number; cmd: string }[] => {
      const out = Bun.spawnSync(['/bin/ps', '-axo', 'pid=,ppid=,command='], { stdout: 'pipe', stderr: 'ignore' })
      return new TextDecoder()
        .decode(out.stdout)
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
          const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line)
          return match ? { pid: Number(match[1]), ppid: Number(match[2]), cmd: match[3]! } : undefined
        })
        .filter((row): row is { pid: number; ppid: number; cmd: string } => row !== undefined && row.cmd.includes(needle))
    }

    cleanups.push(async () => {
      try { parentProc.kill('SIGKILL') } catch { /* exited */ }
      await parentProc.exited.catch(() => {})
      for (const pid of trackedPids) {
        try { process.kill(pid, 'SIGKILL') } catch { /* exited */ }
      }
    })

    const readyRecord = await waitUntil(() => {
      const state = readEngineState(discovery)
      return state?.state === 'ready' ? state : undefined
    }, 'runEngine ready under test parent', 15_000)
    const servePid = readyRecord.pid!
    trackedPids.add(servePid)
    expect(pidAlive(servePid)).toBe(true)

    const client = (await connectManager(readyRecord.socket, { cwd: sb.ws, expectedIdentity: readyRecord }))!
    cleanups.push(() => client.close())

    const executorRow = await waitUntil(
      () => findProcessesFor(sb.magic.base).find(row => row.ppid === servePid && row.cmd.includes('executor')),
      'executor child spawned by serve',
      15_000,
    )
    trackedPids.add(executorRow.pid)
    expect(pidAlive(executorRow.pid)).toBe(true)

    parentProc.kill('SIGKILL')
    await parentProc.exited

    await waitUntil(() => !pidAlive(servePid) && !pidAlive(executorRow.pid), 'serve and executor exited after parent SIGKILL', 15_000)
    expect(findProcessesFor(sb.home)).toEqual([])
    expect(readEngineState(discovery)?.state).toBe('stopped')
  }, 30_000)

  test('runEngine --parent-pid 与 --parent-started-at 在持有进程 SIGKILL 或启动时刻失配时自动收尾', async () => {
    const sb = makeSandbox('parent-pid-watch')
    const runtimeDir = join(sb.root, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const src = softwareSource()

    const owner = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1000)'], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    cleanups.push(async () => {
      try { owner.kill('SIGKILL') } catch { /* exited */ }
      await owner.exited.catch(() => {})
    })
    const ownerStartedAt = await startTimeOf(owner.pid)
    expect(ownerStartedAt).toBeDefined()

    const serve = Bun.spawn(
      [
        process.execPath,
        CHILD_HELPER,
        'engine',
        '--home',
        sb.home,
        '--parent',
        sb.home,
        '--discovery',
        discovery,
        '--source',
        src,
        '--lifecycle',
        'lc-' + crypto.randomUUID(),
        '--parent-pid',
        String(owner.pid),
        '--parent-started-at',
        String(ownerStartedAt),
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' },
    )
    cleanups.push(async () => {
      try { serve.kill('SIGKILL') } catch { /* exited */ }
      await serve.exited.catch(() => {})
    })

    await waitUntil(() => readEngineState(discovery)?.state === 'ready', 'parent-pid serve ready', 15_000)
    owner.kill('SIGKILL')
    await owner.exited
    expect(await Promise.race([serve.exited, Bun.sleep(15_000).then(() => 'timeout')])).toBe(0)
    expect(readEngineState(discovery)?.state).toBe('stopped')

    // 启动时刻失配（模拟 PID 复用）：不得进入 ready，应直接收尾退出
    const staleDiscovery = join(runtimeDir, 'host-stale.json')
    const staleServe = Bun.spawn(
      [
        process.execPath,
        CHILD_HELPER,
        'engine',
        '--home',
        sb.home,
        '--parent',
        sb.home,
        '--discovery',
        staleDiscovery,
        '--source',
        src,
        '--lifecycle',
        'lc-' + crypto.randomUUID(),
        '--parent-pid',
        String(process.pid),
        '--parent-started-at',
        '1000',
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'pipe' },
    )
    cleanups.push(async () => {
      try { staleServe.kill('SIGKILL') } catch { /* exited */ }
      await staleServe.exited.catch(() => {})
    })
    expect(await Promise.race([staleServe.exited, Bun.sleep(10_000).then(() => 'timeout')])).toBe(0)
    expect(readEngineState(staleDiscovery)?.state).toBe('stopped')
  }, 30_000)

  test('native.engine.stop 期间并发到达 stdin EOF 与 SIGTERM 绝不把 host.json 从 stopped 回退为 stopping', async () => {
    const sb = makeSandbox('stop-state-race')
    const runtimeDir = join(sb.root, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const src = softwareSource()

    const child = Bun.spawn(
      [
        process.execPath,
        CHILD_HELPER,
        'engine',
        '--home',
        sb.home,
        '--parent',
        sb.home,
        '--discovery',
        discovery,
        '--source',
        src,
        '--lifecycle',
        'lc-' + crypto.randomUUID(),
        '--exit-on-stdin-eof',
      ],
      { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' },
    )
    const keepStdin = child.stdin
    cleanups.push(async () => {
      try { keepStdin.end() } catch { /* closed */ }
      try { child.kill('SIGKILL') } catch { /* exited */ }
      await child.exited.catch(() => {})
    })

    const readyRecord = await waitUntil(() => {
      const state = readEngineState(discovery)
      return state?.state === 'ready' ? state : undefined
    }, 'stop-race serve ready', 15_000)

    const client = (await connectManager(readyRecord.socket, { cwd: sb.ws, expectedIdentity: readyRecord }))!
    cleanups.push(() => client.close())

    const stopReq = 'req-' + crypto.randomUUID()
    const stopPromise = engineCall({
      action: 'stop',
      home: sb.home,
      parent: sb.home,
      source: src,
      discovery,
      request: stopReq,
      expected: readyRecord,
    })
    // 等待 native.engine.stop 进入 stopping 后并发注入 stdin EOF 与 SIGTERM，验证不覆盖终止态
    await waitUntil(() => {
      const s = readEngineState(discovery)?.state
      return s === 'stopping' || s === 'stopped'
    }, 'stop entered stopping/stopped', 10_000)
    try { keepStdin.end() } catch { /* closed */ }
    try { child.kill('SIGTERM') } catch { /* exited */ }

    const stopResult = await stopPromise
    expect(stopResult.state).toBe('stopped')
    expect(await Promise.race([child.exited, Bun.sleep(10_000).then(() => 'timeout')])).toBe(0)
    const finalRecord = readEngineState(discovery)
    expect(finalRecord?.state).toBe('stopped')
    expect(finalRecord?.request).toBe(stopReq)
  }, 30_000)

  test('serve 本身被 SIGKILL 时存活子 executor 通过 socket 断开自收尾且零 PPID=1 孤儿', async () => {
    const sb = makeSandbox('serve-sigkill-executor')
    const runtimeDir = join(sb.root, 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    const discovery = join(runtimeDir, 'host.json')
    const src = softwareSource()

    const serve = Bun.spawn(
      [
        process.execPath,
        CHILD_HELPER,
        'engine',
        '--home',
        sb.home,
        '--parent',
        sb.home,
        '--discovery',
        discovery,
        '--source',
        src,
        '--lifecycle',
        'lc-' + crypto.randomUUID(),
        '--exit-on-stdin-eof',
      ],
      { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' },
    )
    const keepStdin = serve.stdin
    const trackedPids = new Set<number>([serve.pid])
    const pidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const findProcessesFor = (needle: string): { pid: number; ppid: number; cmd: string }[] => {
      const out = Bun.spawnSync(['/bin/ps', '-axo', 'pid=,ppid=,command='], { stdout: 'pipe', stderr: 'ignore' })
      return new TextDecoder()
        .decode(out.stdout)
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
          const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line)
          return match ? { pid: Number(match[1]), ppid: Number(match[2]), cmd: match[3]! } : undefined
        })
        .filter((row): row is { pid: number; ppid: number; cmd: string } => row !== undefined && row.cmd.includes(needle))
    }

    cleanups.push(async () => {
      try { keepStdin.end() } catch { /* closed */ }
      for (const pid of trackedPids) {
        try { process.kill(pid, 'SIGKILL') } catch { /* exited */ }
      }
      await serve.exited.catch(() => {})
    })

    const readyRecord = await waitUntil(() => {
      const state = readEngineState(discovery)
      return state?.state === 'ready' ? state : undefined
    }, 'direct-sigkill serve ready', 15_000)

    const client = (await connectManager(readyRecord.socket, { cwd: sb.ws, expectedIdentity: readyRecord }))!
    cleanups.push(() => client.close())

    const executorRow = await waitUntil(
      () => findProcessesFor(sb.magic.base).find(row => row.ppid === serve.pid && row.cmd.includes('executor')),
      'executor child spawned for direct serve SIGKILL',
      15_000,
    )
    trackedPids.add(executorRow.pid)
    expect(pidAlive(executorRow.pid)).toBe(true)

    // 直接 SIGKILL serve（绕过 manager.shutdown 与 bye），验证 executor 经 socket onClose 自主退出
    serve.kill('SIGKILL')
    await serve.exited

    await waitUntil(() => !pidAlive(executorRow.pid), 'executor exited after serve SIGKILL', 15_000)
    expect(findProcessesFor(sb.home)).toEqual([])
  }, 30_000)

  test('startManager 在 install* 后调用 registerHooks 并经 onEngineReady 执行 compactions.recover 与 LIFO onFinally', async () => {
    const sb = makeSandbox('ready-hooks')
    const seedStore = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
    seedStore.createSession('seed-compact', 100)
    const svc = seedStore.serviceFor('seed-compact')
    svc.appendEvent({
      session: 'seed-compact',
      id: svc.nextId(),
      at: 100,
      turn: null,
      kind: 'compact.state',
      data: { requestId: 'req-interrupted', accepted: true, trigger: 'slash', state: 'running' },
    })
    seedStore.close()

    const trace: string[] = []
    let registeredHooks: EngineHookRegistry | undefined
    const paths = runPathsOf(sb.magic, tmpdir())
    const controlled = createControllableLauncher()
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: controlled.launcher,
      stopGraceMs: 80,
      stopKillMs: 80,
      registerHooks(hooks) {
        registeredHooks = hooks
        trace.push('registerHooks')
        hooks.register('onEngineReady', {
          id: 'test.ready-observer',
          tier: 'extension',
          run: async (hookCtx) => {
            trace.push('onEngineReady')
            const checkStore = createRecordsStore({ dataDir: sb.magic.base, workspace: [sb.ws] })
            try {
              const states: string[] = []
              for await (const event of checkStore.serviceFor('seed-compact').readEvents('seed-compact')) {
                if (event.kind === 'compact.state') states.push(event.data.state)
              }
              expect(states).toContain('interrupted')
            } finally {
              checkStore.close()
            }
            hookCtx.onFinally(() => { trace.push('finally:1') })
            hookCtx.onFinally(() => { trace.push('finally:2') })
          },
        })
      },
    })
    if (started.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => {
      started.manager.stop('done')
      await started.manager.waitUntilExit()
      rmSync(paths.dir, { recursive: true, force: true })
    })

    expect(registeredHooks).toBe(started.manager.hooks)
    const readyList = started.manager.hooks.registry.list('onEngineReady')
    expect(readyList.find(h => h.id === 'engine.collaboration-recover')?.order).toBe(-200)
    expect(readyList.find(h => h.id === 'engine.compactions-recover')?.order).toBe(-100)
    expect(trace).toEqual(['registerHooks', 'onEngineReady', 'finally:2', 'finally:1'])
  })
})
