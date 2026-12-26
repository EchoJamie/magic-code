import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClientToManager,
  type ManagerToClient,
} from '@magic/protocol'
import {
  connectApp,
  createStandaloneClusterPort,
  hostDiscoveryPath,
  linkOf,
  locateHost,
  reopenApp,
  runEngineDoctor,
  socketHandlers,
  type Link,
} from '../src/index.ts'
import { ipcGround } from './ipc-ground.ts'

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function fakeApp(
  ground: ReturnType<typeof ipcGround>,
  onHello?: (link: Link<ClientToManager>, hello: Extract<ClientToManager, { t: 'hello' }>) => void,
) {
  const messages: ClientToManager[] = []
  const links: Link<ClientToManager>[] = []
  const welcome: Extract<ManagerToClient, { t: 'welcome' }> = {
    t: 'welcome',
    identity: ground.identity,
    conn: 1,
    base: ground.base,
    revision: 1,
    mcp: [],
    runs: [],
    notices: [{ id: 'unread', session: 'real-session', kind: 'needs-you', at: 1, unread: true }],
  }
  const server = Bun.listen({
    unix: ground.discovery.socket,
    socket: socketHandlers((socket) => {
      const link = linkOf<ClientToManager>(socket as never)
      links.push(link)
      link.onMessage((message) => {
        messages.push(message)
        if (message.t === 'hello') {
          if (onHello) onHello(link, message)
          else link.send(welcome)
        }
      })
    }),
  })
  return {
    messages,
    links,
    welcome,
    close() {
      for (const link of links) link.close()
      server.stop(true)
    },
  }
}

describe('packages/tui IPC 真实 socket 与子进程边界', () => {
  test('connectApp 透传 hello.diagnostics、保存 welcome.preferences/workContext，并在 welcome.refuse 时抛错', async () => {
    const g = ipcGround()
    cleanups.push(() => g.close())
    g.publish()

    const receivedHellos: Extract<ClientToManager, { t: 'hello' }>[] = []
    const receivedCmds: Extract<ClientToManager, { t: 'cmd' }>[] = []
    let nextRefuse: string | undefined

    const server = Bun.listen({
      unix: g.discovery.socket,
      socket: socketHandlers((socket) => {
        const link: Link<ClientToManager> = linkOf<ClientToManager>(socket as never)
        link.onMessage((msg) => {
          if (msg.t === 'cmd') {
            receivedCmds.push(msg)
            return
          }
          if (msg.t !== 'hello') return
          receivedHellos.push(msg)
          const welcome: Extract<ManagerToClient, { t: 'welcome' }> = {
            t: 'welcome',
            identity: g.identity,
            conn: 1,
            base: g.base,
            revision: 1,
            mcp: [],
            runs: [],
            notices: [],
            ...(nextRefuse === undefined ? {} : { refuse: nextRefuse }),
            preferences: { turnDuration: 'active', inputMode: 'insert', experimental: { voice: true } },
            workContext: {
              origin: { nodeName: 'local', dataLocation: g.base, serviceInstance: g.identity.serviceInstance, isRemote: false },
              workspace: ['/ws/project'],
              projectRules: [],
              brokenProjectRules: 2,
              noModelAdvice: '还没有选好走哪个模型——敲 /model 挑一个',
              model: { choice: 'spell', provider: 'p1', model: 'm1', contextWindow: 128_000 },
            },
          }
          link.send(welcome)
        })
      }),
    })
    cleanups.push(() => server.stop(true))

    const conn = await connectApp({
      home: g.home,
      intent: 'open',
      diagnostics: { debugMode: true, logLevel: 'debug' },
      connect: { cwd: g.root, switch: { choice: 'spell' } },
      env: { MAGIC_OPENAI_API_KEY: 'sk-tui-btw-env' },
    })
    try {
      expect(receivedHellos[0]?.diagnostics).toEqual({ debugMode: true, logLevel: 'debug' })
      expect(receivedHellos[0]?.switch).toEqual({ choice: 'spell' })
      expect(conn.client.preferences).toEqual({ turnDuration: 'active', inputMode: 'insert', experimental: { voice: true } })
      expect(conn.client.workContext?.model?.contextWindow).toBe(128_000)
      expect(conn.client.workContext?.brokenProjectRules).toBe(2)
      expect(conn.client.workContext?.noModelAdvice).toContain('/model')

      conn.client.send({ type: 'btw.ask', session: 's-1', forkId: 'f-1', requestId: 'r-1', text: 'env test' })
      conn.client.send({ type: 'btw.close', session: 's-1', forkId: 'f-1' })
      const deadline = Date.now() + 1_000
      while (Date.now() < deadline && receivedCmds.length < 2) {
        await Bun.sleep(10)
      }
      expect(receivedCmds[0]?.cmd.type).toBe('btw.ask')
      expect(receivedCmds[0]?.environment).toEqual({ MAGIC_OPENAI_API_KEY: 'sk-tui-btw-env' })
      expect(receivedCmds[1]?.cmd.type).toBe('btw.close')
      expect(receivedCmds[1]?.environment).toBeUndefined()

      // 第 5 轮盲测回归：当 Link.send 因超限拒绝发送 btw.ask 时，本地合成 btw.state failed 事件防止视窗卡死
      const localEvents: Array<{ kind: string; data: Record<string, unknown> }> = []
      conn.client.onEvent((ev) => {
        if (ev.kind === 'btw.state') {
          localEvents.push({ kind: ev.kind, data: ev.data as Record<string, unknown> })
        }
      })
      conn.client.send({
        type: 'btw.ask',
        session: 's-1',
        forkId: 'f-too-big',
        requestId: 'r-too-big',
        text: 'X'.repeat(8.2 * 1024 * 1024),
      })
      const failDeadline = Date.now() + 1_000
      while (Date.now() < failDeadline && localEvents.length === 0) {
        await Bun.sleep(10)
      }
      expect(localEvents[0]).toMatchObject({
        kind: 'btw.state',
        data: {
          forkId: 'f-too-big',
          requestId: 'r-too-big',
          state: 'failed',
          beforeFirstToken: true,
        },
      })

      // 当 Link.send 因超限拒绝发送 input.submit 时，本地合成 input.settled { ok: false, keepDraft: true }
      const settledEvents: Array<{ kind: string; data: Record<string, unknown> }> = []
      conn.client.onEvent((ev) => {
        if (ev.kind === 'input.settled') {
          settledEvents.push({ kind: ev.kind, data: ev.data as Record<string, unknown> })
        }
      })
      conn.client.send({
        type: 'input.submit',
        ref: 'ref-too-big',
        text: 'Y'.repeat(8.2 * 1024 * 1024),
        purpose: 'current',
      })
      const settleDeadline = Date.now() + 1_000
      while (Date.now() < settleDeadline && settledEvents.length === 0) {
        await Bun.sleep(10)
      }
      expect(settledEvents[0]).toMatchObject({
        kind: 'input.settled',
        data: {
          ok: false,
          ref: 'ref-too-big',
          keepDraft: true,
        },
      })
    } finally {
      conn.client.close()
    }

    nextRefuse = '换模型不成功：尚未配置 spell'
    await expect(
      connectApp({ home: g.home, intent: 'open', connect: { cwd: g.root, switch: { choice: 'spell' } }, env: {} }),
    ).rejects.toThrow('换模型不成功：尚未配置 spell')
  })

  test('主动入口先读取选择、通过独立控制入口启动并复用连接；协议/来源/数据实例变化拒绝握手', async () => {
    const g = ipcGround()
    cleanups.push(() => g.close())
    const actions: string[] = []
    let appSrv: ReturnType<typeof fakeApp> | undefined
    const control = async (action: 'status' | 'start' | 'stop') => {
      actions.push(action)
      if (action === 'status') return { state: 'stopped' as const, base: g.base }
      appSrv = fakeApp(g)
      g.publish()
      return { state: 'ready' as const, base: g.base, record: g.discovery }
    }
    try {
      const first = await connectApp({ home: g.home, enginePath: g.identity.source, intent: 'open', env: {}, control })
      expect(first.client.identity).toEqual(g.identity)
      first.client.close()
      const again = await reopenApp({ home: g.home, enginePath: g.identity.source, env: {}, control })
      again.client.close()
      expect(actions).toEqual(['status', 'start'])
    } finally {
      appSrv?.close()
    }

    const g2 = ipcGround()
    cleanups.push(() => g2.close())
    const srv2 = fakeApp(g2)
    try {
      g2.publish({ ...g2.discovery, version: '0.2.0+202612150144' })
      const diffVersion = await connectApp({ home: g2.home, enginePath: g2.identity.source, env: {} })
      expect(diffVersion.discovery.version).toBe('0.2.0+202612150144')
      diffVersion.client.close()
      srv2.messages.length = 0

      for (const [change, reason] of [
        [{ protocol: 999 }, '协议不兼容'],
        [{ source: '/another/runtime' }, '来源不匹配'],
      ] as const) {
        g2.publish({ ...g2.discovery, ...change })
        await expect(connectApp({ home: g2.home, enginePath: g2.identity.source, env: {} })).rejects.toThrow(reason)
      }
      g2.publish()
      await expect(reopenApp({ home: g2.home, env: {}, expectedInstance: { base: '/previous/.magic' } })).rejects.toThrow('数据实例已改变')
      expect(srv2.messages).toEqual([])
    } finally {
      srv2.close()
    }
  })

  test('握手中拒绝准入不重试、被动连接不启动；standalone 仅按登记或显式路径定位', async () => {
    const g = ipcGround()
    cleanups.push(() => g.close())
    const srv = fakeApp(g, link => {
      link.send({ t: 'line', text: '正在停止：拒绝新接入' })
      link.close()
    })
    try {
      g.publish()
      await expect(connectApp({ home: g.home, intent: 'open', env: {} })).rejects.toThrow('正在停止：拒绝新接入')
    } finally {
      srv.close()
    }

    const g2 = ipcGround()
    cleanups.push(() => g2.close())
    const actions: string[] = []
    g2.publish()
    await expect(connectApp({
      home: g2.home,
      env: {},
      control: async action => {
        actions.push(action)
        return { state: 'unreachable', base: g2.base, record: g2.discovery }
      },
    })).rejects.toThrow('刷新与重连不会启动')
    expect(actions).toEqual(['status'])
    expect(JSON.parse(readFileSync(g2.discoveryPath, 'utf8'))).toEqual(g2.discovery)

    const engine = join(g2.root, 'independent-engine')
    const alias = join(g2.root, 'engine-link')
    writeFileSync(engine, 'isolated executable fixture')
    symlinkSync(engine, alias)
    const location = locateHost({ home: g2.home, standalone: true, enginePath: alias })
    expect(location.source).toBe(realpathSync(engine))
    expect(location.discoveryPath).toBe(hostDiscoveryPath(g2.home))
    expect(location).not.toHaveProperty('app')

    const manifest = join(g2.home, 'Library/Application Support/Magic Code/components.json')
    mkdirSync(dirname(manifest), { recursive: true })
    writeFileSync(manifest, JSON.stringify({ engine }))
    expect(locateHost({ home: g2.home, standalone: true }).source).toBe(realpathSync(engine))
    const moved = join(g2.root, 'moved-engine')
    renameSync(engine, moved)
    expect(() => locateHost({ home: g2.home, standalone: true })).toThrow('组件不存在')
    writeFileSync(manifest, JSON.stringify({ engine: moved }))
    expect(locateHost({ home: g2.home, standalone: true }).source).toBe(realpathSync(moved))
  })

  test('终端发起者退出不挂断已开始的短时 Engine 控制', async () => {
    const g = ipcGround()
    cleanups.push(() => g.close())
    const native = join(g.root, 'magic-engine')
    const marker = join(g.root, 'accepted')
    const release = join(g.root, 'release')
    const done = join(g.root, 'done')
    mkdirSync(dirname(native), { recursive: true })
    writeFileSync(native, `#!/usr/bin/python3
import os
from pathlib import Path
import time
Path(${JSON.stringify(marker)}).write_text(str(os.getpid()))
while not Path(${JSON.stringify(release)}).exists(): time.sleep(.01)
Path(${JSON.stringify(done)} + '.part').write_text('finished'); Path(${JSON.stringify(done)} + '.part').rename(${JSON.stringify(done)})
`, { mode: 0o700 })
    const source = join(import.meta.dir, '../src/ipc/connect.ts')
    const parent = Bun.spawn(
      [process.execPath, '-e', `import {controlEngine} from ${JSON.stringify(source)}; await controlEngine('stop', ${JSON.stringify({ home: g.home, enginePath: native, env: {} })})`],
      { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
    )
    let controller: number | undefined
    const until = async (check: () => boolean) => {
      const end = Date.now() + 5000
      while (!check()) {
        if (Date.now() > end) throw new Error('短控制状态未到')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    try {
      await until(() => existsSync(marker))
      controller = Number(readFileSync(marker, 'utf8'))
      const group = Number(Bun.spawnSync(['/bin/ps', '-o', 'pgid=', '-p', String(controller)]).stdout.toString().trim())
      expect(group).not.toBe(parent.pid)
      process.kill(-parent.pid, 'SIGHUP')
      await parent.exited
      expect(() => process.kill(controller!, 0)).not.toThrow()
      writeFileSync(release, 'continue')
      await until(() => existsSync(done))
      expect(readFileSync(done, 'utf8')).toBe('finished')
    } finally {
      if (parent.exitCode === null) { parent.kill('SIGKILL'); await parent.exited }
      if (controller) { try { process.kill(controller, 'SIGKILL') } catch {} }
    }
  }, 10000)

  test('runEngineDoctor 核验 --version --json 后透传执行 doctor 参数与退出码', async () => {
    const g = ipcGround()
    cleanups.push(() => g.close())
    const fakeEngine = join(g.root, 'fake-magic-engine')
    const argsLog = join(g.root, 'doctor-args.json')
    writeFileSync(
      fakeEngine,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
if (argv[0] === '--version' && argv.includes('--json')) {
  console.log(JSON.stringify({ component: 'engine', version: ${JSON.stringify(SOFTWARE_VERSION)}, protocol: ${NATIVE_PROTOCOL} }))
  process.exit(0)
}
if (argv[0] === 'doctor') {
  writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(argv))
  process.exit(0)
}
process.exit(1)
`,
      { mode: 0o755 },
    )

    const code = await runEngineDoctor({
      home: g.home,
      cwd: g.root,
      workspace: '/tmp/ws',
      json: true,
      enginePath: fakeEngine,
      env: process.env,
    })
    expect(code).toBe(0)
    expect(JSON.parse(readFileSync(argsLog, 'utf8'))).toEqual([
      'doctor', '--home', g.home, '--cwd', g.root, '--workspace', '/tmp/ws', '--json',
    ])

    const mismatchEngine = join(g.root, 'mismatch-engine')
    writeFileSync(
      mismatchEngine,
      `#!/usr/bin/env bun\nconsole.log(JSON.stringify({ component: 'engine', version: '9.9.9', protocol: 999 }))\n`,
      { mode: 0o755 },
    )
    await expect(runEngineDoctor({ home: g.home, enginePath: mismatchEngine })).rejects.toThrow('版本或协议不匹配')

    const buildMismatchEngine = join(g.root, 'build-mismatch-engine')
    writeFileSync(
      buildMismatchEngine,
      `#!/usr/bin/env bun\nconsole.log(JSON.stringify({ component: 'engine', version: ${JSON.stringify(SOFTWARE_VERSION)}, build: '202612200001', protocol: ${NATIVE_PROTOCOL} }))\n`,
      { mode: 0o755 },
    )
    await expect(runEngineDoctor({ home: g.home, enginePath: buildMismatchEngine })).rejects.toThrow('版本或协议不匹配')
  })

  test('createStandaloneClusterPort 离线调用 magic-engine cluster 并映射返回字段', async () => {
    const g = ipcGround()
    cleanups.push(() => g.close())
    const fakeEngine = join(g.root, 'fake-cluster-engine')
    const invLog = join(g.root, 'cluster-calls.jsonl')
    const nodeId = 'a'.repeat(64)
    writeFileSync(
      fakeEngine,
      `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const stdinText = argv[1] === 'add' ? readFileSync(0, 'utf8') : ''
appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ argv, stdinText }) + '\\n')
const sub = argv[1]
const projection = { nodeId: ${JSON.stringify(nodeId)}, listen: { enabled: sub === 'enable', host: '0.0.0.0', port: 47471 }, listening: false, peers: [] }
if (sub === 'export') {
  console.log(JSON.stringify({ ok: true, running: false, base: ${JSON.stringify(g.base)}, cluster: projection, invite: 'inv-token', nodeId: ${JSON.stringify(nodeId)} }))
} else if (sub === 'add') {
  console.log(JSON.stringify({ ok: true, running: false, base: ${JSON.stringify(g.base)}, cluster: projection, nodeId: ${JSON.stringify('b'.repeat(64))} }))
} else {
  console.log(JSON.stringify({ ok: true, running: false, base: ${JSON.stringify(g.base)}, cluster: projection }))
}
`,
      { mode: 0o755 },
    )

    const magic = resolveMagicHome({ MAGIC_HOME: join(g.root, 'selected') }, g.home)
    const port = await createStandaloneClusterPort(magic, { enginePath: fakeEngine, standalone: true })
    try {
      expect(port.running()).toBe(false)
      expect(port.current()?.nodeId).toBe(nodeId)

      const exported = await port.applyAction({ type: 'invite.export' })
      expect(exported.ok).toBe(true)
      expect(exported.encodedInvite).toBe('inv-token')
      expect(exported.nodeId).toBe(nodeId)
      expect(exported.projection.nodeId).toBe(nodeId)

      const imported = await port.applyAction({
        type: 'invite.import',
        invite: 'raw-invite-secret',
        endpoint: '127.0.0.1:47471',
        label: 'peer-1',
      })
      expect(imported.ok).toBe(true)
      expect(imported.nodeId).toBe('b'.repeat(64))

      const calls = readFileSync(invLog, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { argv: string[]; stdinText: string })
      expect(calls[0]?.argv.slice(0, 2)).toEqual(['cluster', 'status'])
      expect(calls[1]?.argv.slice(0, 2)).toEqual(['cluster', 'export'])
      expect(calls[2]?.argv.slice(0, 3)).toEqual(['cluster', 'add', '--stdin'])
      expect(calls[2]?.stdinText).toBe('raw-invite-secret')
    } finally {
      port.close()
    }
  })
})
