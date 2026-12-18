import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveMagicHome, type MagicHome } from '@magic/protocol'
import { loadNetworkFile } from '@magic/engine'
import { runClusterCommand } from '../src/cluster.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempEnv(label: string): { readonly home: string; readonly parent: string; readonly magic: MagicHome } {
  const root = mkdtempSync(join(tmpdir(), `cluster-cli-${label}-`))
  const home = join(root, 'home')
  const parent = join(root, 'data')
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { home, parent, magic: resolveMagicHome({ MAGIC_HOME: parent }, home) }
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
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('magic-engine cluster 离线 CLI 子命令', () => {
  test('Engine 未运行时读写 network.json、脱敏私钥且拒绝 --invite 命令行传凭据', async () => {
    const nodeA = makeTempEnv('node-a')
    const nodeB = makeTempEnv('node-b')

    const st0 = await execClusterCli(['status', '--home', nodeA.home, '--parent', nodeA.parent])
    expect(st0.code).toBe(0)
    expect(st0.json.ok).toBe(true)
    expect(st0.json.running).toBe(false)
    expect(st0.json.cluster.listening).toBe(false)
    expect(st0.raw).not.toContain('privateKey')
    expect(st0.raw).not.toContain('accessKey')

    const en = await execClusterCli(['enable', '--home', nodeA.home, '--parent', nodeA.parent, '--host', '127.0.0.1', '--port', '47471'])
    expect(en.code).toBe(0)
    expect(en.json.running).toBe(false)
    expect(en.json.cluster.listen).toEqual({ enabled: true, host: '127.0.0.1', port: 47471 })

    const setPort = await execClusterCli(['port', '47472', '--home', nodeA.home, '--parent', nodeA.parent])
    expect(setPort.code).toBe(0)
    expect(setPort.json.cluster.listen.port).toBe(47472)

    const expB = await execClusterCli(['export', '--home', nodeB.home, '--parent', nodeB.parent, '--endpoint', '127.0.0.1:47473'])
    expect(expB.code).toBe(0)
    expect(typeof expB.json.invite).toBe('string')
    expect(expB.raw).not.toContain('privateKey')

    const rejectedInviteFlag = await execClusterCli(['add', '--home', nodeA.home, '--parent', nodeA.parent, '--invite', expB.json.invite])
    expect(rejectedInviteFlag.code).toBe(1)
    expect(rejectedInviteFlag.json.ok).toBe(false)

    const added = await execClusterCli(
      ['add', '--home', nodeA.home, '--parent', nodeA.parent, '--endpoint', '127.0.0.1:47473', '--label', 'worker-b', '--stdin'],
      { stdinText: expB.json.invite },
    )
    expect(added.code).toBe(0)
    expect(added.json.ok).toBe(true)
    const peerId = added.json.nodeId as string
    expect(added.json.cluster.peers).toHaveLength(1)
    expect(added.json.cluster.peers[0].label).toBe('worker-b')
    expect(added.raw).not.toContain('privateKey')
    expect(added.raw).not.toContain('accessKey')

    const st1 = await execClusterCli(['status', '--home', nodeA.home, '--parent', nodeA.parent])
    expect(st1.code).toBe(0)
    expect(st1.raw).not.toContain('privateKey')
    expect(st1.raw).not.toContain('accessKey')
    expect(st1.raw).not.toContain('pendingAccessKey')

    const edited = await execClusterCli(['edit', peerId, '--home', nodeA.home, '--parent', nodeA.parent, '--endpoint', '127.0.0.1:47474', '--label', 'worker-b2'])
    expect(edited.code).toBe(0)
    expect(edited.json.cluster.peers[0].endpoint).toBe('127.0.0.1:47474')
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

    expect(loadNetworkFile(nodeA.magic).ok).toBe(true)
  })
})
