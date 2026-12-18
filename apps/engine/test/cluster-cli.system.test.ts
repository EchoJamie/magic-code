import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveMagicHome, type MagicHome } from '@magic/protocol'
import { ensureClusterIdentity, runPathsOf, startManager, type Manager } from '@magic/engine'
import { runClusterCommand } from '../src/cluster.ts'
import { engineMain } from '../src/engine.ts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTempEnv(label: string): { readonly home: string; readonly parent: string; readonly magic: MagicHome } {
  const root = mkdtempSync(join(tmpdir(), `cluster-cli-sys-${label}-`))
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

async function execClusterCli(args: readonly string[]): Promise<{ readonly code: number; readonly json: Record<string, any>; readonly raw: string }> {
  const lines: string[] = []
  const code = await runClusterCommand(args, { readStdin: async () => '', env: {}, stdout: (line) => lines.push(line) })
  const raw = lines.join('\n')
  return { code, json: JSON.parse(raw) as Record<string, any>, raw }
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('magic-engine cluster 在线观察与主入口分派', () => {
  test('Engine 运行中时 cluster 命令走本地观察连接并热更新在线状态', async () => {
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
