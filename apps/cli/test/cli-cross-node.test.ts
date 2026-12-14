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
  type ExecutorToManager,
  type Manager,
  type ManagerClient,
  type ManagerToExecutor,
} from '@magic/host'
import { loadConfig, setClusterListen } from '@magic/state'
import { connectTerminal, parseArgs, reconnectTerminal, resolveCliNodeTarget, runAppScript } from '../src/cli.ts'
import { clientTargetPort, startupResumeNotes, terminalConnection, terminalOptions } from '../src/run/terminal.ts'
import { localLinks } from './executor-test-channel.ts'
import { cliGround, fakeApp, waitFor } from './resident-cli-fixture.ts'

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
        {
          nodeId: '5'.repeat(64),
          name: 'inbound-mini',
          paired: true,
          enabled: false,
          state: 'online',
          direction: 'inbound',
          summary: { nodeId: '5'.repeat(64), name: 'inbound-mini', dataLocation: '/in', softwareVersion: SOFTWARE_VERSION, clusterProtocol: 'magic-cluster.v1' },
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

    // P0-C1: 入站配对在线节点 enabled=false 但 state=online，不应被误判为“已暂停”
    expect(resolveCliNodeTarget('inbound-mini', projection)).toEqual({ ok: true, nodeId: '5'.repeat(64) })
    expect(resolveCliNodeTarget('inbound-mini', projection, { requireOnline: true })).toEqual({ ok: true, nodeId: '5'.repeat(64) })

    const ambiguous = resolveCliNodeTarget('mac-', projection)
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) expect(ambiguous.error).toContain('匹配多个对端')

    const paused = resolveCliNodeTarget('paused-box', projection)
    expect(paused.ok).toBe(false)
    if (!paused.ok) expect(paused.error).toContain('暂停')

    expect(resolveCliNodeTarget('non-existent', projection).ok).toBe(false)
  })

  test('CLI --help 示例对 ~/project 加单引号避免本机壳提前展开', async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), '--help'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    expect(code).toBe(0)
    expect(out).toContain("--workspace '~/project'")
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

    // 远端上下文带 model.choice 时应透传给 TUI，且不把本机 cwd 塞进 workspaceRoots
    const remoteWithModel: WorkContextSnapshot = {
      ...remoteCtx,
      model: { choice: 'spell', provider: 'remote-p', model: 'remote-m' },
    }
    const optsWithModel = await terminalOptions({
      client: stubClient(remoteWithModel, false),
      loaded,
      magic,
      cwd,
    })
    expect(optsWithModel.modelChoice).toBe('spell')
    expect(optsWithModel.workspaceRoots).toEqual(['/Users/mini/work/app'])

    // P0-C6: Entry 在线但远端目标离线时，terminalConnection.reopen 触发 clusterAction reconnect 而非发送 session.list
    const sentWhenRemoteOffline: unknown[] = []
    const clusterActions: unknown[] = []
    const offlineRemoteClient: ManagerClient = {
      ...stubClient(remoteCtx, false),
      targetStatus: { nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端断开' },
      send: (cmd) => { sentWhenRemoteOffline.push(cmd) },
      clusterAction: (action, reqId) => { clusterActions.push(action); return reqId ?? 'req-x' },
    }
    const offlineConn = terminalConnection(offlineRemoteClient, async () => secondClient, 'sess-1')
    await offlineConn.reopen()
    expect(clusterActions).toEqual([{ type: 'reconnect', nodeId: NODE_B }])
    expect(sentWhenRemoteOffline).toEqual([])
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

  test('runAppScript 在远端节点中途离线时立即报错中止而非死等 120s', async () => {
    const entryMagic = makeTempMagic('script-entry')
    const workerMagic = makeTempMagic('script-worker')
    const portA = reservePort()
    const portB = reservePort()
    await setClusterListen(entryMagic, { host: '127.0.0.1', port: portA, enabled: true })
    await setClusterListen(workerMagic, { host: '127.0.0.1', port: portB, enabled: true })

    const workerWorkspace = join(workerMagic.base, 'remote-script-proj')
    mkdirSync(workerWorkspace, { recursive: true })
    const scriptFile = join(entryMagic.base, 'test.script.json')
    await Bun.write(scriptFile, JSON.stringify({ inputs: ['hello'], timeoutMs: 30_000 }))

    const hangingLauncher: ExecutorLauncher = {
      spawn() {
        const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const exitListeners: Array<(reason: string) => void> = []
        return {
          link,
          onExit(listener) { exitListeners.push(listener) },
          cancel() {
            agentLink.close()
            link.close()
            for (const l of exitListeners.splice(0)) l('cancelled')
          },
        }
      },
    }

    const entryPaths = runPathsOf(entryMagic, tmpdir())
    const workerPaths = runPathsOf(workerMagic, tmpdir())
    const startedEntry = await startManager({ paths: entryPaths, magic: entryMagic, nodeName: 'entry-script', launch: hangingLauncher })
    const startedWorker = await startManager({ paths: workerPaths, magic: workerMagic, nodeName: 'worker-script', launch: hangingLauncher })
    if (startedEntry.role !== 'manager' || startedWorker.role !== 'manager') throw new Error('startManager failed')
    cleanups.push(async () => {
      startedEntry.manager.stop('cleanup')
      await startedEntry.manager.waitUntilExit()
    }, async () => {
      startedWorker.manager.stop('cleanup')
      await startedWorker.manager.waitUntilExit()
    })

    const obsWorker = await connectClusterObserver(workerMagic)
    const obsEntry = await connectClusterObserver(entryMagic)
    if (!obsWorker || !obsEntry) throw new Error('cluster observer unavailable')
    cleanups.push(() => obsWorker.close(), () => obsEntry.close())

    const exported = await obsWorker.applyAction({ type: 'invite.export' })
    const workerNodeId = exported.nodeId ?? obsWorker.current().nodeId!
    await obsEntry.applyAction({
      type: 'invite.import',
      invite: exported.encodedInvite!,
      endpoint: `127.0.0.1:${portB}`,
      label: 'script-worker',
    })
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

    // 启动脚本后暂停对端节点触发 target.status='offline'，验证 runAppScript 立即中止而非死等 120s
    const scriptPromise = runAppScript(
      { ...parseArgs(['--node', 'script-worker', '--workspace', workerWorkspace, '--script', scriptFile]), script: scriptFile },
      {
        env: { MAGIC_HOME: entryMagic.home },
        expectedInstance: { base: entryMagic.base },
        home: entryMagic.home,
        control: async () => ({
          state: 'ready',
          base: entryMagic.base,
          alive: true,
          record: {
            ...startedEntry.manager.identity,
            socket: entryPaths.socket,
            lifecycle: 'standalone',
            state: 'ready',
            pid: process.pid,
            startedAt: Date.now(),
          },
        }),
      },
    )

    setTimeout(() => {
      void obsEntry.applyAction({ type: 'peer.enabled', nodeId: workerNodeId, enabled: false })
    }, 150)

    const startedAt = Date.now()
    await expect(scriptPromise).rejects.toThrow(/已离线/)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
  })

  test('C-P1-2: 标准出站配对节点 (enabled=true) 中途崩溃进入 reconnecting 时，runAppScript 立即中止不死等 120s', async () => {
    const entryMagic = makeTempMagic('script-reconn-entry')
    const workerMagic = makeTempMagic('script-reconn-worker')
    const portA = reservePort()
    const portB = reservePort()
    await setClusterListen(entryMagic, { host: '127.0.0.1', port: portA, enabled: true })
    await setClusterListen(workerMagic, { host: '127.0.0.1', port: portB, enabled: true })

    const workerWorkspace = join(workerMagic.base, 'remote-reconn-proj')
    mkdirSync(workerWorkspace, { recursive: true })
    const scriptFile = join(entryMagic.base, 'reconn.script.json')
    await Bun.write(scriptFile, JSON.stringify({ inputs: ['hello'], timeoutMs: 30_000 }))

    const hangingLauncher: ExecutorLauncher = {
      spawn() {
        const [link, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const exitListeners: Array<(reason: string) => void> = []
        return {
          link,
          onExit(listener) { exitListeners.push(listener) },
          cancel() {
            agentLink.close()
            link.close()
            for (const l of exitListeners.splice(0)) l('cancelled')
          },
        }
      },
    }

    const entryPaths = runPathsOf(entryMagic, tmpdir())
    const workerPaths = runPathsOf(workerMagic, tmpdir())
    const startedEntry = await startManager({ paths: entryPaths, magic: entryMagic, nodeName: 'entry-reconn', launch: hangingLauncher })
    const startedWorker = await startManager({ paths: workerPaths, magic: workerMagic, nodeName: 'worker-reconn', launch: hangingLauncher })
    if (startedEntry.role !== 'manager' || startedWorker.role !== 'manager') throw new Error('startManager failed')
    let workerStopped = false
    cleanups.push(async () => {
      startedEntry.manager.stop('cleanup')
      await startedEntry.manager.waitUntilExit()
    }, async () => {
      if (!workerStopped) {
        startedWorker.manager.stop('cleanup')
        await startedWorker.manager.waitUntilExit()
      }
    })

    const obsWorker = await connectClusterObserver(workerMagic)
    const obsEntry = await connectClusterObserver(entryMagic)
    if (!obsWorker || !obsEntry) throw new Error('cluster observer unavailable')
    cleanups.push(() => obsWorker.close(), () => obsEntry.close())

    const exported = await obsWorker.applyAction({ type: 'invite.export' })
    const workerNodeId = exported.nodeId ?? obsWorker.current().nodeId!
    await obsEntry.applyAction({
      type: 'invite.import',
      invite: exported.encodedInvite!,
      endpoint: `127.0.0.1:${portB}`,
      label: 'reconn-worker',
    })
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

    const scriptPromise = runAppScript(
      { ...parseArgs(['--node', 'reconn-worker', '--workspace', workerWorkspace, '--script', scriptFile]), script: scriptFile },
      {
        env: { MAGIC_HOME: entryMagic.home },
        expectedInstance: { base: entryMagic.base },
        home: entryMagic.home,
        control: async () => ({
          state: 'ready',
          base: entryMagic.base,
          alive: true,
          record: {
            ...startedEntry.manager.identity,
            socket: entryPaths.socket,
            lifecycle: 'standalone',
            state: 'ready',
            pid: process.pid,
            startedAt: Date.now(),
          },
        }),
      },
    )

    // 直接停掉 enabled=true 的远端节点（触发 target.status='reconnecting' 而非 'offline'）
    setTimeout(() => {
      workerStopped = true
      startedWorker.manager.stop('simulated-crash')
    }, 150)

    const startedAt = Date.now()
    await expect(scriptPromise).rejects.toThrow(/重连中|已离线/)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
  })

  test('C-P1-3: 远端冷启 terminalOptions 不泄漏远端 evidencePaths，且 reconnectTerminal 保留远端 hello 隐私并在 /target local 传递环境', async () => {
    // 1) 远端冷启传入远端 client.evidencePaths，terminalOptions 必须改为本机 Entry logs 路径，避免 /target local 展示远端路径
    const magic = makeTempMagic('evidence-local')
    const cwd = join(magic.base, 'local-cwd')
    mkdirSync(cwd, { recursive: true })
    const loaded = loadConfig({ magic })
    const remoteCtx: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/app'],
      projectRules: [],
    }
    const stubRemoteClient: ManagerClient = {
      conn: 1,
      base: '/Users/mini/.magic',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), base: '/Users/mini/.magic', serviceInstance: 'inst-b' },
      mcp: [],
      evidencePaths: ['/Users/mini/.magic/logs/manager.log'],
      resume: undefined,
      workContext: remoteCtx,
      targetStatus: undefined,
      onWorkContext: () => () => {},
      onTargetStatus: () => () => {},
      switchTarget: async () => ({ ok: true, context: remoteCtx }),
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
      closed: false,
      close: () => {},
    }

    const opts = await terminalOptions({ client: stubRemoteClient, loaded, magic, cwd })
    expect(opts.evidencePaths).toEqual([join(magic.base, 'logs')])
    expect(opts.evidencePaths).not.toContain('/Users/mini/.magic/logs/manager.log')

    // 2) reconnectTerminal 在远端重连时 hello 不携带 environment，但切回 /target local 时 target.switch 携带调用方 environment
    const g = cliGround()
    const server = fakeApp(g, (link, hello) => {
      link.send({
        ...server.welcome,
        workContext: hello.nodeId !== undefined ? remoteCtx : undefined,
      })
      link.onMessage((msg) => {
        if (msg.t === 'target.switch') {
          link.send({
            t: 'target.switched',
            requestId: msg.requestId,
            ok: true,
            context: {
              origin: { nodeId: NODE_A, nodeName: 'local-mbp', dataLocation: g.base, serviceInstance: g.identity.serviceInstance, isRemote: false },
              workspace: [g.root],
              projectRules: [],
            },
          })
        }
      })
    })
    cleanups.push(() => { server.close(); g.close() })
    g.publish()

    const reopened = await reconnectTerminal(
      { magicBase: g.base, target: { nodeId: NODE_B, workspace: '/Users/mini/work/app' } },
      {
        home: g.home,
        env: { PATH: '/local/reopen/bin', LOCAL_REOPEN_SECRET: 'only-for-local-switch' },
      },
    )
    cleanups.push(() => reopened.client.close())

    const hello = server.messages.find((m) => m.t === 'hello')
    expect(hello).toBeDefined()
    expect(hello).not.toHaveProperty('environment')
    expect(JSON.stringify(hello)).not.toContain('only-for-local-switch')

    const switched = await reopened.client.switchTarget({ workspace: g.root })
    expect(switched.ok).toBe(true)
    await waitFor(() => server.messages.some((m) => m.t === 'target.switch'))
    const switchMsg = server.messages.find((m) => m.t === 'target.switch')
    expect(switchMsg?.t === 'target.switch' ? switchMsg.environment : undefined).toMatchObject({
      PATH: '/local/reopen/bin',
      LOCAL_REOPEN_SECRET: 'only-for-local-switch',
    })
  })

  test('R3-C-P1-3: terminalConnection 与 clientTargetPort 完整透传 onWorkContext 的 { switched: true } 元数据', () => {
    const received: Array<{ readonly ctx: WorkContextSnapshot; readonly meta?: { readonly switched?: boolean } }> = []
    let rawListener: ((ctx: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) | undefined
    const ctx: WorkContextSnapshot = {
      origin: { nodeId: NODE_A, nodeName: 'local-mbp', dataLocation: '/tmp/.magic', serviceInstance: 'inst-a', isRemote: false },
      workspace: ['/tmp/work'],
      projectRules: [],
    }
    const stubClient: ManagerClient = {
      conn: 1,
      base: '/tmp/.magic',
      identity: { protocol: NATIVE_PROTOCOL, version: SOFTWARE_VERSION, source: softwareSource(), base: '/tmp/.magic', serviceInstance: 'inst-a' },
      mcp: [],
      evidencePaths: [],
      resume: undefined,
      workContext: ctx,
      targetStatus: undefined,
      onWorkContext: (listener: (c: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) => {
        rawListener = listener
        return () => { rawListener = undefined }
      },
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
      closed: false,
      close: () => {},
    }

    const conn = terminalConnection(stubClient, async () => stubClient)
    const port = clientTargetPort(conn.client)
    const unsub = port.subscribeContext((next, meta) => {
      received.push({ ctx: next, ...(meta === undefined ? {} : { meta }) })
    })
    rawListener?.(ctx, { switched: true })
    expect(received).toEqual([{ ctx, meta: { switched: true } }])
    unsub()
  })
})
