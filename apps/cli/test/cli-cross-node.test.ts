import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClusterProjection,
  type MagicHome,
  type WorkContextSnapshot,
} from '@magic/contracts'
import {
  connectClusterObserver,
  runPathsOf,
  softwareSource,
  startManager,
  type ExecutorLauncher,
  type Manager,
  type ManagerClient,
} from '@magic/host'
import { loadConfig, setClusterListen } from '@magic/state'
import { connectTerminal, parseArgs, resolveCliNodeTarget } from '../src/cli.ts'
import { startupResumeNotes, terminalConnection, terminalOptions } from '../src/run/terminal.ts'

const NODE_A = '1'.repeat(64)
const NODE_B = '2'.repeat(64)
const NODE_C = '3'.repeat(64)

const cleanups: Array<() => Promise<void> | void> = []

function makeTempMagic(label: string): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `u143-cli-${label}-`))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

function reservePort(): number {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = probe.port
  probe.stop(true)
  return port
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop()!
    await task()
  }
})

describe('CLI 跨节点参数与节点解析 (U143)', () => {
  test('parseArgs 正确解析 --node 与 --workspace 并校验冲突参数', () => {
    const parsed = parseArgs(['--node', 'mac-mini', '--workspace', '/Users/mini/app', 'resume', 's-123', '--model', 'spell'])
    expect(parsed.node).toBe('mac-mini')
    expect(parsed.workspace).toBe('/Users/mini/app')
    expect(parsed.session).toBe('s-123')
    expect(parsed.switch).toEqual({ choice: 'spell' })

    for (const bad of [
      ['--node'],
      ['--node', '   '],
      ['--node', '--workspace'],
      ['--workspace'],
      ['--workspace', ''],
      ['--check', '--node', 'mini'],
      ['--settings', '--workspace', '/tmp/a'],
    ]) {
      expect(() => parseArgs(bad)).toThrow()
    }
  })

  test('resolveCliNodeTarget 支持本机、ID、名称、前缀、歧义、暂停及在线校验', () => {
    const projection: ClusterProjection = {
      nodeId: NODE_A,
      listen: { enabled: true, host: '127.0.0.1', port: 47471 },
      listening: true,
      peers: [
        {
          nodeId: NODE_B,
          name: 'mac-mini',
          paired: true,
          enabled: true,
          state: 'online',
          label: 'Home Mini',
          summary: { nodeId: NODE_B, name: 'mac-mini', dataLocation: '/m', softwareVersion: SOFTWARE_VERSION, clusterProtocol: 'magic-cluster.v1' },
        },
        {
          nodeId: NODE_C,
          name: 'mac-studio',
          paired: true,
          enabled: true,
          state: 'offline',
          summary: { nodeId: NODE_C, name: 'mac-studio', dataLocation: '/s', softwareVersion: SOFTWARE_VERSION, clusterProtocol: 'magic-cluster.v1' },
        },
        {
          nodeId: '4'.repeat(64),
          name: 'paused-box',
          paired: true,
          enabled: false,
          state: 'offline',
        },
      ],
    }

    expect(resolveCliNodeTarget('local', projection)).toEqual({ ok: true })
    expect(resolveCliNodeTarget('本机', projection)).toEqual({ ok: true })
    expect(resolveCliNodeTarget(NODE_A, projection)).toEqual({ ok: true })
    expect(resolveCliNodeTarget(NODE_B, projection)).toEqual({ ok: true, nodeId: NODE_B })
    expect(resolveCliNodeTarget('home mini', projection)).toEqual({ ok: true, nodeId: NODE_B })
    expect(resolveCliNodeTarget('mac-mi', projection)).toEqual({ ok: true, nodeId: NODE_B })
    expect(resolveCliNodeTarget('mac-stu', projection, { requireOnline: false })).toEqual({ ok: true, nodeId: NODE_C })
    expect(resolveCliNodeTarget('mac-stu', projection, { requireOnline: true }).ok).toBe(false)

    const ambiguous = resolveCliNodeTarget('mac-', projection)
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) expect(ambiguous.error).toContain('匹配多个对端')

    const paused = resolveCliNodeTarget('paused-box', projection)
    expect(paused.ok).toBe(false)
    if (!paused.ok) expect(paused.error).toContain('暂停')

    expect(resolveCliNodeTarget('non-existent', projection).ok).toBe(false)
  })

  test('startupResumeNotes 为远端接回与多候选歧义补全 [nodeName] 标记', () => {
    const remoteMatched = startupResumeNotes({
      status: 'matched',
      query: 'abc12345',
      session: 'abc12345',
      title: '远端任务',
      archived: false,
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/m', serviceInstance: 'i-b', isRemote: true },
    })
    expect(remoteMatched).toHaveLength(1)
    expect(remoteMatched[0]!.text).toContain('[mac-mini]')

    const ambiguous = startupResumeNotes({
      status: 'ambiguous',
      query: 'abc',
      candidates: [
        { id: 'abc11111', at: Date.now(), archived: false, title: '本地会话' },
        {
          id: 'abc22222',
          at: Date.now(),
          archived: false,
          title: '远端会话',
          origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/m', serviceInstance: 'i-b', isRemote: true },
        },
      ],
    })
    expect(ambiguous.some((n) => n.text.includes('abc22222') && n.text.includes('[mac-mini]'))).toBe(true)
    expect(ambiguous.some((n) => n.text.includes('abc11111') && !n.text.includes('[mac-mini]'))).toBe(true)
  })

  test('terminalOptions 对远端 workContext 隔离本机模型建议，且 terminalConnection 重连保持目标节点', async () => {
    const magic = makeTempMagic('term-opts')
    const cwd = join(magic.base, 'local-cwd')
    mkdirSync(cwd, { recursive: true })
    const loaded = loadConfig({ magic })

    const remoteCtx: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/m', serviceInstance: 'i-b', isRemote: true },
      workspace: ['/Users/mini/work/app'],
      projectRules: [],
      noModelAdvice: '远端节点尚未配置供应商',
    }
    const stubClient = (ctx: WorkContextSnapshot, isClosed: boolean): ManagerClient => ({
      conn: 1,
      base: '/m',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), base: '/m', serviceInstance: 'i-b' },
      mcp: [],
      evidencePaths: [],
      resume: undefined,
      workContext: ctx,
      targetStatus: undefined,
      onWorkContext: () => () => {},
      onTargetStatus: () => () => {},
      switchTarget: async () => ({ ok: true, context: ctx }),
      listWorkspaces: async () => ({ ok: true, workspaces: [] }),
      validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
      gen: () => null,
      runs: () => [],
      onRuns: () => {},
      onResumed: () => {},
      onTarget: () => {},
      onDetached: () => {},
      onEvent: () => {},
      stop: () => {},
      confirmStop: () => {},
      onStopped: () => {},
      unread: [],
      onNotice: () => {},
      onLine: () => {},
      onQuestion: () => {},
      answerQuestion: () => {},
      onClose: () => {},
      readCluster: () => {},
      clusterAction: () => 'req-1',
      onClusterState: () => () => {},
      onClusterResult: () => () => {},
      send: () => {},
      markRead: () => {},
      get closed() { return isClosed },
      close: () => {},
    })

    const reconnectTargets: Array<{ readonly session: string | undefined; readonly target?: { readonly nodeId?: string; readonly workspace?: string } }> = []
    const secondClient = stubClient(remoteCtx, false)
    const conn = terminalConnection(stubClient(remoteCtx, true), async (session, target) => {
      reconnectTargets.push({ session, target })
      return secondClient
    }, 'sess-1')
    await conn.reopen()
    expect(reconnectTargets).toEqual([{ session: 'sess-1', target: { nodeId: NODE_B, workspace: '/Users/mini/work/app' } }])

    const opts = await terminalOptions({
      client: stubClient(remoteCtx, false),
      loaded,
      magic,
      cwd,
      modelInfo: () => ({ id: 'test-model', name: 'Test', limits: { maxInputTokens: 128000 } }),
      switch: { choice: 'spell' },
    })
    expect(opts.workspaceRoots).toEqual(['/Users/mini/work/app'])
    expect(opts.targetContext).toEqual(remoteCtx)
    expect(opts.modelChoice).toBeUndefined()
    expect(opts.contextWindow).toBeNull()
    expect(opts.receipts).toContain('远端节点尚未配置供应商')
    expect(opts.receipts?.some((r) => r.includes('mac-mini'))).toBe(true)
  })

  test('connectTerminal 与 connectManager 解析 --node/--workspace 接入远端且不转发本机 environment', async () => {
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
      spawn() {
        throw new Error('unexpected executor spawn in connectManager target test')
      },
    }

    const entryPaths = runPathsOf(entryMagic, tmpdir())

    const runManagerFor = async (magic: MagicHome, nodeName: string): Promise<Manager> => {
      const paths = runPathsOf(magic, tmpdir())
      const started = await startManager({
        paths,
        magic,
        nodeName,
        launch: fakeLauncher,
      })
      if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
      cleanups.push(async () => {
        started.manager.stop('test-cleanup')
        await started.manager.waitUntilExit()
      })
      return started.manager
    }

    const entryMgr = await runManagerFor(entryMagic, 'entry-node')
    const workerMgr = await runManagerFor(workerMagic, 'worker-node')

    const obsWorker = await connectClusterObserver(workerMagic)
    const obsEntry = await connectClusterObserver(entryMagic)
    if (!obsWorker || !obsEntry) throw new Error('cluster observer unavailable')
    cleanups.push(() => obsWorker.close(), () => obsEntry.close())

    const exported = await obsWorker.applyAction({ type: 'invite.export' })
    expect(exported.ok).toBe(true)
    const workerNodeId = exported.nodeId ?? obsWorker.current().nodeId!
    expect(workerNodeId).toBeDefined()

    const imported = await obsEntry.applyAction({
      type: 'invite.import',
      invite: exported.encodedInvite!,
      endpoint: `127.0.0.1:${portB}`,
      label: 'mini-worker',
    })
    expect(imported.ok).toBe(true)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('peer online timeout')), 5_000)
      const check = (p: ClusterProjection) => {
        if (p.peers.some((peer) => peer.nodeId === workerNodeId && peer.state === 'online')) {
          clearTimeout(timer)
          unsub()
          resolve()
        }
      }
      const unsub = obsEntry.subscribe(check)
      check(obsEntry.current())
    })

    const args = parseArgs(['--node', 'mini-worker', '--workspace', workerWorkspace])
    const conn = await connectTerminal(args, {
      env: { MAGIC_HOME: entryMagic.home },
      expectedInstance: { base: entryMagic.base },
      home: entryMagic.home,
      control: async () => ({
        state: 'ready',
        base: entryMagic.base,
        alive: true,
        record: {
          ...entryMgr.identity,
          socket: entryPaths.socket,
          lifecycle: 'standalone',
          state: 'ready',
          pid: process.pid,
          startedAt: Date.now(),
        },
      }),
      connect: {
        cwd: entryCwd,
        label: 'cli-remote-test',
        environment: { SECRET_LOCAL_ONLY: 'should-never-reach-remote' },
      },
    })
    cleanups.push(() => conn.client.close())

    expect(conn.client.workContext?.origin.isRemote).toBe(true)
    expect(conn.client.workContext?.origin.nodeId).toBe(workerNodeId)
    expect(conn.client.workContext?.workspace).toEqual([realpathSync(workerWorkspace)])
    expect(entryMgr.identity.serviceInstance).not.toBe(workerMgr.identity.serviceInstance)
  })
})
