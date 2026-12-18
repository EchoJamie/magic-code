import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClientToManager,
  type HostDiscovery,
  type ManagerToClient,
  type ServiceIdentity,
} from '@magic/protocol'
import {
  connectApp,
  createStandaloneClusterPort,
  hostDiscoveryPath,
  linkOf,
  locateHost,
  readHostDiscovery,
  selectedHostMagic,
  socketHandlers,
  softwareSource,
  runEngineDoctor,
  type Link,
} from '../src/index.ts'

const cleanups: Array<() => void | Promise<void>> = []

function makeTempGround() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tui-ipc-test-')))
  const home = join(root, 'home')
  const base = join(root, 'selected/.magic')
  mkdirSync(home, { recursive: true })
  mkdirSync(base, { recursive: true })
  const discoveryPath = hostDiscoveryPath(home)
  const identity: ServiceIdentity = {
    protocol: NATIVE_PROTOCOL,
    version: SOFTWARE_VERSION,
    source: softwareSource(),
    serviceInstance: 'svc-ipc-test',
    base,
  }
  const discovery: HostDiscovery = {
    ...identity,
    state: 'ready',
    lifecycle: 'life-ipc-test',
    socket: join(root, 'm.sock'),
  }
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, base, discoveryPath, identity, discovery }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('packages/tui IPC 只读发现与连接', () => {
  test('softwareSource 精确指向仓库根 apps/engine/src/engine.ts', () => {
    const source = softwareSource()
    expect(existsSync(source)).toBe(true)
    expect(source.endsWith('/apps/engine/src/engine.ts')).toBe(true)
  })

  test('readHostDiscovery 只读校验且不创建文件，selectedHostMagic 不读盘配置', () => {
    const g = makeTempGround()
    const location = locateHost({ home: g.home })
    expect(readHostDiscovery(location)).toBeUndefined()

    mkdirSync(join(g.home, 'Library/Application Support/Magic Code/runtime'), { recursive: true })
    writeFileSync(g.discoveryPath, JSON.stringify({ ...g.discovery, base: 'relative' }))
    expect(() => readHostDiscovery(location)).toThrow('服务信息不完整')

    writeFileSync(g.discoveryPath, '{invalid')
    expect(() => readHostDiscovery(location)).toThrow('不是有效 JSON')
    expect(readFileSync(g.discoveryPath, 'utf8')).toBe('{invalid')

    const magic = selectedHostMagic(g.discovery, { home: g.home, cwd: g.root, env: {} })
    expect(magic).toEqual({ home: g.home, base: g.base })
    expect(() =>
      selectedHostMagic(g.discovery, { home: g.home, cwd: g.root, env: { MAGIC_HOME: 'elsewhere' } }),
    ).toThrow('数据实例不匹配')
  })

  test('connectApp 透传 hello.diagnostics、保存 welcome.preferences/workContext，并在 welcome.refuse 时抛错', async () => {
    const g = makeTempGround()
    mkdirSync(join(g.home, 'Library/Application Support/Magic Code/runtime'), { recursive: true })
    writeFileSync(g.discoveryPath, JSON.stringify(g.discovery))

    const receivedHellos: Extract<ClientToManager, { t: 'hello' }>[] = []
    let nextRefuse: string | undefined

    const server = Bun.listen({
      unix: g.discovery.socket,
      socket: socketHandlers((socket) => {
        const link: Link<ClientToManager> = linkOf<ClientToManager>(socket as never)
        link.onMessage((msg) => {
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
              origin: {
                nodeName: 'local',
                dataLocation: g.base,
                serviceInstance: g.identity.serviceInstance,
                isRemote: false,
              },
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
      env: {},
    })
    try {
      expect(receivedHellos[0]?.diagnostics).toEqual({ debugMode: true, logLevel: 'debug' })
      expect(receivedHellos[0]?.switch).toEqual({ choice: 'spell' })
      expect(conn.client.preferences).toEqual({
        turnDuration: 'active',
        inputMode: 'insert',
        experimental: { voice: true },
      })
      expect(conn.client.workContext?.model?.contextWindow).toBe(128_000)
      expect(conn.client.workContext?.brokenProjectRules).toBe(2)
      expect(conn.client.workContext?.noModelAdvice).toContain('/model')
    } finally {
      conn.client.close()
    }

    nextRefuse = '换模型不成功：尚未配置 spell'
    await expect(
      connectApp({
        home: g.home,
        intent: 'open',
        connect: { cwd: g.root, switch: { choice: 'spell' } },
        env: {},
      }),
    ).rejects.toThrow('换模型不成功：尚未配置 spell')
  })

  test('runEngineDoctor 核验 --version --json 后透传执行 doctor 参数与退出码', async () => {
    const g = makeTempGround()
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
      'doctor',
      '--home',
      g.home,
      '--cwd',
      g.root,
      '--workspace',
      '/tmp/ws',
      '--json',
    ])

    const mismatchEngine = join(g.root, 'mismatch-engine')
    writeFileSync(
      mismatchEngine,
      `#!/usr/bin/env bun
console.log(JSON.stringify({ component: 'engine', version: '9.9.9', protocol: 999 }))
`,
      { mode: 0o755 },
    )
    await expect(runEngineDoctor({ home: g.home, enginePath: mismatchEngine })).rejects.toThrow('版本或协议不匹配')
  })

  test('createStandaloneClusterPort 离线调用 magic-engine cluster 并映射返回字段', async () => {
    const g = makeTempGround()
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
