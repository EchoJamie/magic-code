import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelEvent, ManagerToClient, RunNotice, RunSnapshot, MagicHome, WorkContextSnapshot } from '@magic/protocol'
import { resolveMagicHome } from '@magic/protocol'
import {
  connectApp,
  connectClusterObserver,
  connectManager,
  createShell,
  executionEnvironment,
  reopenApp,
  runPathsOf,
} from '@magic/tui'
import { setClusterListen, startManager, type ExecutorLauncher, type Manager } from '@magic/engine'
import { connectTerminal, parseArgs, reconnectTerminal } from '../src/cli.ts'
import { clientTransport, effectiveResumeSession, terminalConnection, terminalOptions } from '../src/run/terminal.ts'
import { cliGround, fakeApp, waitFor } from './resident-cli-fixture.ts'

const NODE_B = '2'.repeat(64)
const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `magic-run-client-${label}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

function reservePort(): number {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = probe.port
  probe.stop(true)
  return port
}

function initialEvents(): KernelEvent[] {
  return [
    {
      id: 0,
      session: 'real-session',
      turn: null,
      at: 1,
      kind: 'session.state',
      data: { active: 'real-session', sessions: [{ archived: false, id: 'real-session', at: 1, title: '工作' }] },
    },
    {
      id: 0,
      session: 'real-session',
      turn: null,
      at: 1,
      kind: 'session.history',
      data: { session: 'real-session', entries: [{ id: 1, kind: 'assistant', at: 1, content: { text: '初次历史内容不会丢失' } }], done: true },
    },
  ]
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!
    await task()
  }
})

describe('run-client 系统边界：Unix Socket 握手、重连与 RunWire 元数据', () => {
  test('hello/welcome 缓存、gen=null 历史查询、createShell 装配与空白连接安全收尾', async () => {
    const g = cliGround()
    const events = initialEvents()
    const notice: RunNotice = { id: 'replayed', session: 'real-session', kind: 'done', at: 1, unread: true }
    const server = fakeApp(g, (link) => {
      link.send({ t: 'target', gen: null, session: 'real-session' })
      link.send({ t: 'ev', gen: null, event: events[0]! })
      link.send(server.welcome)
      link.send({ t: 'ev', gen: null, event: events[1]! })
      link.send({ t: 'notice', notice })
    })
    try {
      const client = (await connectManager(g.discovery.socket, { expectedIdentity: g.identity }))!
      await Bun.sleep(5)
      const targets: (string | null)[] = []
      const received: KernelEvent[] = []
      const notices: RunNotice[] = []
      client.onNotice((item) => notices.push(item))
      client.onTarget((target) => targets.push(target))
      const transport = clientTransport(client)
      const unsubscribe = transport.subscribe((event) => received.push(event))
      expect(received).toEqual([])
      await waitFor(() => received.length === 2)
      expect(received).toEqual(events)
      expect(notices).toEqual([notice])
      expect(server.messages.filter((m) => m.t === 'read')).toEqual([])
      expect(targets).toEqual(['real-session'])
      expect(client.gen()).toBeNull()
      transport.send({ type: 'history.read', session: 'real-session' })
      await waitFor(() => server.messages.some((m) => m.t === 'cmd'))
      expect(server.messages.find((m) => m.t === 'cmd')).toEqual({ t: 'cmd', gen: null, cmd: { type: 'history.read', session: 'real-session' } })
      unsubscribe()
      client.close()

      const gShell = cliGround()
      const shellServer = fakeApp(gShell, (link) => {
        for (const event of initialEvents()) link.send({ t: 'ev', gen: null, event })
        link.send(shellServer.welcome)
      })
      try {
        const shellClient = (await connectManager(gShell.discovery.socket))!
        const shell = createShell(clientTransport(shellClient), { magicBase: '/test/.magic' })
        await waitFor(() => shell.getView().sessionId === 'real-session')
        expect(JSON.stringify(shell.getView())).toContain('初次历史内容不会丢失')
        shell.dispose()
        shellClient.close()
      } finally {
        shellServer.close()
        gShell.close()
      }

      const gBlank = cliGround()
      const blankServer = fakeApp(gBlank)
      try {
        const blank = (await connectManager(gBlank.discovery.socket))!
        blank.send({ type: 'history.read' })
        blank.close()
        await Bun.sleep(0)
        expect(blank.closed).toBe(true)
      } finally {
        blankServer.close()
        gBlank.close()
      }
    } finally {
      server.close()
      g.close()
    }
  })

  test('握手校验：不同软件版本可接，身份冲突/超时/welcome.refuse 严格拒绝并透传', async () => {
    const gDiff = cliGround()
    const sDiff = fakeApp(gDiff, (link) =>
      link.send({ ...sDiff.welcome, identity: { ...gDiff.identity, version: '0.2.0+202612150144' } }),
    )
    try {
      const client = (await connectManager(gDiff.discovery.socket, { expectedIdentity: gDiff.identity }))!
      expect(client.identity.version).toBe('0.2.0+202612150144')
      client.close()
    } finally {
      sDiff.close()
      gDiff.close()
    }

    for (const [patch, error] of [
      [{ protocol: 999 }, '协议不兼容'],
      [{ source: '/different/runtime' }, '软件来源不匹配'],
      [{ base: '/different/data' }, '数据实例不匹配'],
      [{ serviceInstance: 'new-service' }, 'Engine 实例不一致'],
    ] as const) {
      const g = cliGround()
      const server = fakeApp(g, (link) => link.send({ ...server.welcome, identity: { ...g.identity, ...patch } }))
      try {
        await expect(connectManager(g.discovery.socket, { expectedIdentity: g.identity })).rejects.toThrow(error)
      } finally {
        server.close()
        g.close()
      }
    }

    const g = cliGround()
    let mode: 'badBase' | 'missingIdentity' | 'silent' | 'lineClose' | 'welcomeRefuse' = 'badBase'
    const server = fakeApp(g, (link) => {
      if (mode === 'badBase') { link.send({ ...server.welcome, base: '/other-data' }); return }
      if (mode === 'missingIdentity') { link.send({ ...server.welcome, identity: undefined } as unknown as ManagerToClient); return }
      if (mode === 'silent') return
      if (mode === 'lineClose') { link.send({ t: 'line', text: '软件来源不匹配：请退出原 App' }); link.close(); return }
      link.send({ ...server.welcome, refuse: '换模型不成功：未配置 arcane' })
      link.close()
    })
    try {
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('welcome 的数据目录与服务身份不一致')
      mode = 'missingIdentity'
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('协议不兼容')
      mode = 'silent'
      await expect(connectManager(g.discovery.socket, { timeoutMs: 15 })).rejects.toThrow('等待 Magic Code 握手超时')
      expect(await connectManager(`${g.discovery.socket}.missing`)).toBeUndefined()
      mode = 'lineClose'
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('软件来源不匹配：请退出原 App')
      mode = 'welcomeRefuse'
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('换模型不成功：未配置 arcane')
    } finally {
      server.close()
      g.close()
    }
  })

  test('hello.diagnostics、本机 preferences.json、workContext.{contextWindow, brokenProjectRules} 与 environment 投递', async () => {
    const g = cliGround()
    writeFileSync(
      join(g.base, 'preferences.json'),
      JSON.stringify({
        inputMode: 'insert',
        motion: { style: 'off' },
        statusLine: { cells: [], color: false },
        experimental: { voice: true },
      }),
    )
    const server = fakeApp(g, (link) => {
      link.send({
        ...server.welcome,
        workContext: {
          origin: { nodeId: '1'.repeat(64), nodeName: 'local', dataLocation: g.base, serviceInstance: g.identity.serviceInstance, isRemote: false },
          workspace: [g.root],
          projectRules: [],
          brokenProjectRules: 1,
          model: { choice: 'spell', provider: 'alpha', model: 'alpha-1', contextWindow: 64_000 },
        },
      })
    })
    const env = { PATH: '/work/bin', SHELL: '/bin/zsh', LANG: 'zh_CN.UTF-8', API_KEY: 'secret', HOME: '/private-home', MAGIC_HOME: undefined }
    try {
      g.publish()
      const passive = await connectApp({ home: g.home, env, diagnostics: { debugMode: true, logLevel: 'trace' } })
      const passiveHello = server.messages.find((m) => m.t === 'hello')!
      expect(passiveHello).toMatchObject({ t: 'hello', diagnostics: { debugMode: true, logLevel: 'trace' } })
      expect(passiveHello).not.toHaveProperty('environment')

      const opts = await terminalOptions({ client: passive.client, magic: passive.magic })
      expect(opts.inputMode).toBe('insert')
      expect(opts.spinnerStyle).toBe('off')
      expect(opts.voiceEnabled).toBe(true)
      expect(opts.contextWindow).toBe(64_000)
      expect(opts.receipts?.join('\n')).toContain('项目规约里有 1 条没能加载')
      passive.client.close()

      const active = await connectTerminal(
        parseArgs(['resume', 'session-real', '--model', 'spell']),
        { home: g.home, env },
      )
      const terminalHello = server.messages.filter((m) => m.t === 'hello').at(-1)!
      expect(terminalHello).toMatchObject({ t: 'hello', session: 'session-real', switch: { choice: 'spell' } })
      expect(JSON.stringify(terminalHello)).not.toContain('secret')
      active.client.close()

      const opened = await connectApp({ home: g.home, env, intent: 'open' })
      const openHello = server.messages.filter((m) => m.t === 'hello').at(-1)!
      expect(openHello).toMatchObject({ t: 'hello', environment: executionEnvironment(env) })
      opened.client.close()
    } finally {
      server.close()
      g.close()
    }
  })

  test('detached/ctrl+r 重连、在途关闭拦截、同 gen target 认领与 welcome.resume 解析', async () => {
    const a = cliGround(), b = cliGround()
    const first = fakeApp(a), second = fakeApp(b)
    a.publish()
    let opens = 0
    try {
      const initial = await connectApp({ home: a.home, env: {} })
      const oldEvents: ((event: KernelEvent, gen: number | null) => void)[] = []
      const subscribe = initial.client.onEvent.bind(initial.client)
      initial.client.onEvent = (listener) => { oldEvents.push(listener); subscribe(listener) }
      const connection = terminalConnection(initial.client, async (session) => {
        opens++
        expect(session).toBe('real-session')
        return (await connectManager(b.discovery.socket, { session }))!
      })
      const options = await terminalOptions({ client: connection.client, magic: initial.magic, reopen: connection.reopen })
      const shell = createShell(options.transport, { magicBase: '/test/.magic', detached: options.detached, reopen: options.reopen })
      options.onGone?.(() => shell.hostGone())
      const detaches: string[] = []
      connection.client.onDetached((why) => detaches.push(why))
      const received: KernelEvent[] = []
      connection.client.onEvent((event) => received.push(event))

      first.links[0]!.send({ t: 'target', gen: 1, session: 'real-session' })
      for (const event of initialEvents()) first.links[0]!.send({ t: 'ev', gen: 1, event })
      await waitFor(() => shell.getView().sessionId === 'real-session')
      shell.key({ kind: 'paste', text: '保留草稿' })
      first.links[0]!.send({ t: 'detached', why: '本代已核销' })
      await waitFor(() => detaches.length === 1)
      expect(connection.client.gen()).toBeNull()
      first.close()
      await waitFor(() => connection.client.closed)
      shell.key({ kind: 'ctrl+r' })
      await waitFor(() => opens === 1 && !connection.client.closed)
      expect(shell.getView().draft).toBe('保留草稿')
      expect(second.messages.find((m) => m.t === 'hello')).toMatchObject({ session: 'real-session' })
      const before = received.length
      for (const listener of oldEvents) listener(initialEvents()[0]!, 1)
      expect(received).toHaveLength(before)
      shell.dispose()
      connection.client.close()
    } finally {
      first.close()
      second.close()
      a.close()
      b.close()
    }

    const c = cliGround(), d = cliGround()
    const sC = fakeApp(c), sD = fakeApp(d)
    try {
      const init = (await connectManager(c.discovery.socket))!
      const next = (await connectManager(d.discovery.socket))!
      init.close()
      let release!: () => void
      const ready = new Promise<void>((r) => { release = r })
      const conn = terminalConnection(init, async () => { await ready; return next })
      const pending = conn.reopen()
      conn.client.close()
      release()
      await expect(pending).rejects.toThrow('终端已经关闭')
      expect(next.closed).toBe(true)
    } finally {
      sC.close(); sD.close(); c.close(); d.close()
    }

    const gClaim = cliGround()
    const sClaim = fakeApp(gClaim)
    const claimClient = (await connectManager(gClaim.discovery.socket))!
    const snapshot: RunSnapshot = { watermark: 10, turnOpen: true, text: '正在输出的正文', tools: [] }
    const claimShell = createShell(clientTransport(claimClient), {
      magicBase: '/test/.magic',
      resumed: { subscribe: (listener) => claimClient.onResumed(listener) },
    })
    try {
      const link = sClaim.links[0]!
      link.send({ t: 'target', gen: 1, session: null })
      for (const event of initialEvents()) link.send({ t: 'ev', gen: 1, event })
      link.send({ t: 'resumed', gen: 1, snapshot })
      await waitFor(() => JSON.stringify(claimShell.getView()).includes(snapshot.text!))
      link.send({ t: 'target', gen: 1, session: 'real-session' })
      await waitFor(() => claimClient.gen() === 1)
      const cmds = sClaim.messages.filter((m) => m.t === 'cmd').map((m) => m.cmd)
      expect(cmds).toEqual([
        { type: 'history.read', session: 'real-session' },
        expect.objectContaining({ type: 'plan.read', session: 'real-session' }),
      ])
    } finally {
      claimShell.dispose(); claimClient.close(); sClaim.close(); gClaim.close()
    }

    const gResume = cliGround()
    const sResume = fakeApp(gResume, (link, hello) => {
      if (hello.session === '44c5') {
        link.send({ ...sResume.welcome, resume: { status: 'matched', query: '44c5', session: '44c5e3f4-0000-0000-0000-000000000001', title: '前缀命中', archived: false } })
        link.send({ t: 'target', gen: null, session: '44c5e3f4-0000-0000-0000-000000000001' })
        return
      }
      link.send({ ...sResume.welcome, resume: { status: 'missing', query: hello.session ?? 's-typo' } })
      link.send({ t: 'target', gen: null, session: null })
    })
    gResume.publish()
    try {
      const matched = await connectApp({ home: gResume.home, env: {}, connect: { session: '44c5' } })
      expect(effectiveResumeSession(matched.client.resume, '44c5')).toBe('44c5e3f4-0000-0000-0000-000000000001')
      matched.client.close()

      const missing = await connectApp({ home: gResume.home, env: {}, connect: { session: 's-typo' } })
      expect(effectiveResumeSession(missing.client.resume, 's-typo')).toBeUndefined()
      let reconnectArg: string | undefined = 'stale'
      const conn = terminalConnection(missing.client, async (session) => {
        reconnectArg = session
        return (await connectManager(gResume.discovery.socket))!
      }, 's-typo')
      missing.client.close()
      await waitFor(() => conn.client.closed)
      await conn.reopen()
      expect(reconnectArg).toBeUndefined()
      conn.client.close()
    } finally {
      sResume.close()
      gResume.close()
    }
  })

  test('软链接规范路径重连与跨节点 --node/--workspace 远端接入及环境隐私边界', async () => {
    const gSym = cliGround()
    const sSym = fakeApp(gSym)
    const choice = join(gSym.root, 'choice')
    symlinkSync(gSym.root, choice, 'dir')
    const aliasBase = join(choice, 'selected/.magic')
    try {
      gSym.publish({ ...gSym.discovery, base: aliasBase })
      const first = await connectTerminal(parseArgs(['resume', 'session-existing']), { home: gSym.home, env: {} })
      first.client.close()
      const reopened = await reopenApp({
        home: gSym.home,
        env: {},
        enginePath: gSym.identity.source,
        expectedInstance: { base: first.magic.base },
        connect: { session: 'session-existing' },
        control: async () => { throw new Error('should not spawn control on symlink match') },
      })
      reopened.client.close()
      await expect(reopenApp({
        home: gSym.home,
        env: {},
        enginePath: gSym.identity.source,
        expectedInstance: { base: join(gSym.root, 'other-base') },
        connect: { session: 'session-existing' },
      })).rejects.toThrow('数据实例已改变')
      expect(existsSync(join(gSym.dataDir, 'records.db'))).toBe(false)
    } finally {
      sSym.close()
      gSym.close()
    }

    // 真实双 Manager 跨节点集群配对 + connectTerminal --node --workspace
    const entryMagic = makeTempMagic('entry')
    const workerMagic = makeTempMagic('worker')
    const portA = reservePort()
    const portB = reservePort()
    await setClusterListen(entryMagic, { host: '127.0.0.1', port: portA, enabled: true })
    await setClusterListen(workerMagic, { host: '127.0.0.1', port: portB, enabled: true })

    const workerWorkspace = join(workerMagic.base, 'remote-proj')
    mkdirSync(workerWorkspace, { recursive: true })
    const entryCwd = join(entryMagic.base, 'local-proj')
    mkdirSync(entryCwd, { recursive: true })

    const fakeLauncher: ExecutorLauncher = {
      spawn() { throw new Error('unexpected executor spawn') },
    }
    const runManagerFor = async (magic: MagicHome, nodeName: string): Promise<Manager> => {
      const started = await startManager({ paths: runPathsOf(magic, tmpdir()), magic, nodeName, launch: fakeLauncher })
      if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
      cleanups.push(async () => { started.manager.stop('test-cleanup'); await started.manager.waitUntilExit() })
      return started.manager
    }
    const entryMgr = await runManagerFor(entryMagic, 'entry-node')
    await runManagerFor(workerMagic, 'worker-node')

    const obsWorker = await connectClusterObserver(workerMagic)
    const obsEntry = await connectClusterObserver(entryMagic)
    if (!obsWorker || !obsEntry) throw new Error('cluster observer unavailable')
    cleanups.push(() => obsWorker.close(), () => obsEntry.close())

    const exported = await obsWorker.applyAction({ type: 'invite.export' })
    const workerNodeId = exported.nodeId ?? obsWorker.current().nodeId!
    await obsEntry.applyAction({ type: 'invite.import', invite: exported.encodedInvite!, endpoint: `127.0.0.1:${portB}`, label: 'mini-worker' })
    await waitFor(() => obsEntry.current().peers.some((p) => p.nodeId === workerNodeId && p.state === 'online'))

    const entryPaths = runPathsOf(entryMagic, tmpdir())
    const remoteConn = await connectTerminal(parseArgs(['--node', 'mini-worker', '--workspace', workerWorkspace]), {
      env: { MAGIC_HOME: entryMagic.home },
      expectedInstance: { base: entryMagic.base },
      home: entryMagic.home,
      control: async () => ({
        state: 'ready',
        base: entryMagic.base,
        alive: true,
        record: { ...entryMgr.identity, socket: entryPaths.socket, lifecycle: 'standalone', state: 'ready', pid: process.pid, startedAt: Date.now() },
      }),
      connect: { cwd: entryCwd, label: 'cli-remote', environment: { SECRET_LOCAL_ONLY: 'never-send-to-remote' } },
    })
    expect(remoteConn.client.workContext?.origin.isRemote).toBe(true)
    expect(remoteConn.client.workContext?.origin.nodeId).toBe(workerNodeId)
    expect(remoteConn.client.workContext?.workspace).toEqual([realpathSync(workerWorkspace)])
    remoteConn.client.close()

    // reconnectTerminal 远端重连不传 environment，切回 local 时 target.switch 携带本地 environment
    const gRe = cliGround()
    const remoteCtx: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/m', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/app'],
      projectRules: [],
    }
    const sRe = fakeApp(gRe, (link, hello) => {
      link.send({ ...sRe.welcome, workContext: hello.nodeId !== undefined ? remoteCtx : undefined })
      link.onMessage((msg) => {
        if (msg.t === 'target.switch') {
          link.send({
            t: 'target.switched',
            requestId: msg.requestId,
            ok: true,
            context: { origin: { nodeId: '1'.repeat(64), nodeName: 'local', dataLocation: gRe.base, serviceInstance: gRe.identity.serviceInstance, isRemote: false }, workspace: [gRe.root], projectRules: [] },
          })
        }
      })
    })
    gRe.publish()
    try {
      const reopened = await reconnectTerminal(
        { magicBase: gRe.base, target: { nodeId: NODE_B, workspace: '/Users/mini/work/app' } },
        { home: gRe.home, env: { PATH: '/local/reopen/bin', LOCAL_REOPEN_SECRET: 'only-for-local-switch' } },
      )
      const hello = sRe.messages.find((m) => m.t === 'hello')!
      expect(hello).not.toHaveProperty('environment')
      await reopened.client.switchTarget({ workspace: gRe.root })
      await waitFor(() => sRe.messages.some((m) => m.t === 'target.switch'))
      const switchMsg = sRe.messages.find((m) => m.t === 'target.switch')!
      expect(switchMsg.t === 'target.switch' ? switchMsg.environment : undefined).toMatchObject({
        PATH: '/local/reopen/bin',
        LOCAL_REOPEN_SECRET: 'only-for-local-switch',
      })
      reopened.client.close()
    } finally {
      sRe.close()
      gRe.close()
    }
  })
})
