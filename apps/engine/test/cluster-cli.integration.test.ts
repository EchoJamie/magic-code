import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveMagicHome, type MagicHome } from '@magic/contracts'
import { loadNetworkFile, ensureClusterIdentity } from '@magic/state'
import { runPathsOf, startManager, type Manager } from '@magic/host'
import { runClusterCommand } from '../src/cluster.ts'
import { engineMain } from '../src/engine.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempEnv(label: string): { readonly home: string; readonly parent: string; readonly magic: MagicHome } {
  const root = mkdtempSync(join(tmpdir(), `u142-cli-${label}-`))
  const home = join(root, 'home')
  const parent = join(root, 'data')
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { home, parent, magic: resolveMagicHome({ MAGIC_HOME: parent }, home) }
}

function reservePort(): number {
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = probe.port
  probe.stop(true)
  return port
}

async function execClusterCli(
  args: readonly string[],
  options: { readonly stdinText?: string } = {},
): Promise<{ readonly code: number; readonly json: Record<string, any>; readonly raw: string }> {
  const lines: string[] = []
  const code = await runClusterCommand(args, {
    readStdin: async () => options.stdinText ?? '',
    env: {},
    stdout: (line) => lines.push(line),
  })
  const raw = lines.join('\n')
  return { code, json: JSON.parse(raw) as Record<string, any>, raw }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

describe('magic-engine cluster CLI', () => {
  test('Engine 未运行时离线读写 network.json，报告 running: false 且绝不泄露私钥/凭据', async () => {
    const nodeA = makeTempEnv('node-a')
    const nodeB = makeTempEnv('node-b')
    const portA = reservePort()
    const portB = reservePort()

    // 1. status（离线，不启动 Engine）
    const st0 = await execClusterCli(['status', '--home', nodeA.home, '--parent', nodeA.parent])
    expect(st0.code).toBe(0)
    expect(st0.json.ok).toBe(true)
    expect(st0.json.running).toBe(false)
    expect(st0.json.cluster.listening).toBe(false)
    expect(st0.raw).not.toContain('privateKey')
    expect(st0.raw).not.toContain('accessKey')

    // 2. enable / port / export
    const en = await execClusterCli(['enable', '--home', nodeA.home, '--parent', nodeA.parent, '--host', '127.0.0.1', '--port', String(portA)])
    expect(en.code).toBe(0)
    expect(en.json.running).toBe(false)
    expect(en.json.cluster.listen).toEqual({ enabled: true, host: '127.0.0.1', port: portA })

    const nextPort = reservePort()
    const setPort = await execClusterCli(['port', String(nextPort), '--home', nodeA.home, '--parent', nodeA.parent])
    expect(setPort.code).toBe(0)
    expect(setPort.json.cluster.listen.port).toBe(nextPort)

    const expB = await execClusterCli(['export', '--home', nodeB.home, '--parent', nodeB.parent, '--endpoint', `127.0.0.1:${portB}`])
    expect(expB.code).toBe(0)
    expect(typeof expB.json.invite).toBe('string')
    expect(expB.raw).not.toContain('privateKey')

    // 3. 拒绝 --invite（防止凭据进 argv）；必须通过 --stdin 添加
    const rejectedInviteFlag = await execClusterCli(['add', '--home', nodeA.home, '--parent', nodeA.parent, '--invite', expB.json.invite])
    expect(rejectedInviteFlag.code).toBe(1)
    expect(rejectedInviteFlag.json.ok).toBe(false)

    const added = await execClusterCli(
      ['add', '--home', nodeA.home, '--parent', nodeA.parent, '--endpoint', `127.0.0.1:${portB}`, '--label', 'worker-b', '--stdin'],
      { stdinText: expB.json.invite },
    )
    expect(added.code).toBe(0)
    expect(added.json.ok).toBe(true)
    const peerId = added.json.nodeId as string
    expect(added.json.cluster.peers).toHaveLength(1)
    expect(added.json.cluster.peers[0].label).toBe('worker-b')
    expect(added.raw).not.toContain('privateKey')
    expect(added.raw).not.toContain('accessKey')

    // 4. status 校验脱敏与落盘一致性
    const st1 = await execClusterCli(['status', '--home', nodeA.home, '--parent', nodeA.parent])
    expect(st1.code).toBe(0)
    expect(st1.raw).not.toContain('privateKey')
    expect(st1.raw).not.toContain('accessKey')
    expect(st1.raw).not.toContain('pendingAccessKey')

    // 5. edit / pause / resume / reconnect(offline) / remove / reset-pairing
    const portB2 = reservePort()
    const edited = await execClusterCli(['edit', peerId, '--home', nodeA.home, '--parent', nodeA.parent, '--endpoint', `127.0.0.1:${portB2}`, '--label', 'worker-b2'])
    expect(edited.code).toBe(0)
    expect(edited.json.cluster.peers[0].endpoint).toBe(`127.0.0.1:${portB2}`)
    expect(edited.json.cluster.peers[0].label).toBe('worker-b2')

    const paused = await execClusterCli(['pause', peerId, '--home', nodeA.home, '--parent', nodeA.parent])
    expect(paused.code).toBe(0)
    expect(paused.json.cluster.peers[0].enabled).toBe(false)

    const resumed = await execClusterCli(['resume', peerId, '--home', nodeA.home, '--parent', nodeA.parent])
    expect(resumed.code).toBe(0)
    expect(resumed.json.cluster.peers[0].enabled).toBe(true)

    const reconn = await execClusterCli(['reconnect', peerId, '--home', nodeA.home, '--parent', nodeA.parent])
    expect(reconn.code).toBe(1)
    expect(reconn.json.running).toBe(false)

    const reset = await execClusterCli(['reset-pairing', '--home', nodeA.home, '--parent', nodeA.parent])
    expect(reset.code).toBe(0)
    expect(reset.json.cluster.peers[0].paired).toBe(false)
    expect(reset.json.cluster.peers[0].enabled).toBe(false)

    const removed = await execClusterCli(['remove', peerId, '--home', nodeA.home, '--parent', nodeA.parent])
    expect(removed.code).toBe(0)
    expect(removed.json.cluster.peers).toHaveLength(0)

    const net = loadNetworkFile(nodeA.magic)
    expect(net.ok).toBe(true)
  })

  test('Engine 运行中时 magic-engine cluster 走本地观察连接并热更新在线状态', async () => {
    const node = makeTempEnv('online')
    await ensureClusterIdentity(node.magic)
    const started = await startManager({
      paths: runPathsOf(node.magic, tmpdir()),
      magic: node.magic,
      stopGraceMs: 400,
      stopKillMs: 200,
      launch: {
        spawn() {
          throw new Error('cluster CLI 不得启动执行者')
        },
      },
    })
    expect(started.role).toBe('manager')
    const manager = (started as { role: 'manager'; manager: Manager }).manager
    cleanups.push(async () => {
      manager.stop('cleanup')
      await manager.waitUntilExit()
    })

    const port = reservePort()
    const en = await execClusterCli(['enable', '--home', node.home, '--parent', node.parent, '--host', '127.0.0.1', '--port', String(port)])
    expect(en.code).toBe(0)
    expect(en.json.running).toBe(true)
    expect(en.json.cluster.listening).toBe(true)
    expect(en.json.cluster.listen.port).toBe(port)

    const st = await execClusterCli(['status', '--home', node.home, '--parent', node.parent])
    expect(st.code).toBe(0)
    expect(st.json.running).toBe(true)
    expect(st.json.cluster.listening).toBe(true)
    expect(st.raw).not.toContain('privateKey')
    expect(st.raw).not.toContain('accessKey')

    // 验证 engineMain 入口在 service 分支之前分派 cluster
    const oldLog = console.log
    const captured: string[] = []
    console.log = (msg?: unknown) => captured.push(String(msg ?? ''))
    try {
      const exitCode = await engineMain(['cluster', 'disable', '--home', node.home, '--parent', node.parent])
      expect(exitCode).toBe(0)
    } finally {
      console.log = oldLog
    }
    const disabled = JSON.parse(captured.join('\n')) as Record<string, any>
    expect(disabled.ok).toBe(true)
    expect(disabled.running).toBe(true)
    expect(disabled.cluster.listening).toBe(false)
  })
})
