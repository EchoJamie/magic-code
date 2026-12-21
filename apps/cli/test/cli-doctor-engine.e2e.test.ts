import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { startTimeOf } from '@magic/agent-core'
import { componentDirectory, serviceLabel } from '@magic/engine'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/protocol'
import { createUiSession, createSandbox } from './ui/index.ts'
import { removeDir, tempDir, validConfig, writeConfig } from './tmp.ts'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const ENGINE_PKG_ENTRY = join(REPO_ROOT, 'packages', 'engine', 'src', 'index.ts')

type Run = { readonly stdout: string; readonly stderr: string; readonly exitCode: number }

async function runCli(
  home: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly magicHome?: string; readonly extraPath?: string } = {},
): Promise<Run> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === 'MAGIC_HOME' || /^MAGIC_.*_API_KEY$/.test(key)) continue
    env[key] = value
  }
  env['HOME'] = home
  env['FORCE_COLOR'] = '0'
  if (options.extraPath !== undefined) env['PATH'] = `${options.extraPath}:${env['PATH'] ?? ''}`
  if (options.magicHome !== undefined) env['MAGIC_HOME'] = options.magicHome

  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: options.cwd ?? home,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

function put(root: string, rel: string, body: string): string {
  const path = join(root, rel)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body, 'utf8')
  return path
}

describe('CLI / doctor / engine / cluster 跨进程黄金链路', () => {
  test('help/version/退役参数、MAGIC_HOME 隔离与 magic doctor 实检（版本/协议/Skills+Rules/外部工具）', async () => {
    const root = tempDir('magic-cli-doctor-')
    const home = join(root, 'home')
    const magicRoot = join(root, 'magic-home')
    const workspace = join(root, 'ws')
    mkdirSync(home, { recursive: true })
    mkdirSync(magicRoot, { recursive: true })
    mkdirSync(workspace, { recursive: true })

    try {
      // 1. help / version（包括 --json 校验版本与协议常量）
      const help = await runCli(home, ['--help'])
      const helpAlt = await runCli(home, ['-h'])
      const helpCmd = await runCli(home, ['help'])
      expect(help.exitCode).toBe(0)
      expect(help.stdout).toBe(helpAlt.stdout)
      expect(help.stdout).toBe(helpCmd.stdout)
      expect(help.stdout).toContain('--model <tier>')
      expect(help.stdout).toContain('magic resume <id>')
      expect(help.stdout).toContain('magic doctor')
      expect(help.stdout).toContain('magic cluster')
      expect(help.stdout).toContain('magic engine status|start|stop')
      expect(help.stdout).not.toContain('--provider')
      expect(help.stdout).not.toContain('--session')
      expect(help.stdout).not.toContain('--allow-all')

      const ver = await runCli(home, ['--version', '--json'])
      expect(ver.exitCode).toBe(0)
      expect(JSON.parse(ver.stdout)).toEqual({
        component: 'cli',
        version: SOFTWARE_VERSION,
        protocol: NATIVE_PROTOCOL,
      })

      const verText = await runCli(home, ['--version'])
      expect(verText.exitCode).toBe(0)
      expect(verText.stdout.trim()).toBe(`magic ${SOFTWARE_VERSION} (dev)`)

      // 2. 退役参数与坏参数明确退 1，不建 .magic 目录
      for (const bad of [
        ['--check'],
        ['--script', 'nope.json'],
        ['--settings'],
        ['--open-request', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
        ['--session', 's-old'],
        ['--allow-all'],
        ['--model', 'betta'],
        ['--model', '--debug'],
        ['resume'],
        ['resume', '--debug'],
      ]) {
        const res = await runCli(home, bad)
        expect(res.exitCode, bad.join(' ')).toBe(1)
        expect(res.stderr.length).toBeGreaterThan(0)
      }
      expect(existsSync(join(home, '.magic'))).toBe(false)

      // 3. MAGIC_HOME 隔离 + 旧 tree 不碰 + 禁启 MCP + doctor 真实校验 rules/skills/rg+git
      const oldMagic = join(home, '.magic')
      const newMagic = join(magicRoot, '.magic')
      const toolBin = join(root, 'bin')
      mkdirSync(oldMagic, { recursive: true })
      mkdirSync(newMagic, { recursive: true })
      mkdirSync(toolBin, { recursive: true })
      if (Bun.which('rg') === null) {
        const fakeRg = join(toolBin, 'rg')
        writeFileSync(fakeRg, '#!/bin/sh\necho "ripgrep 14.1.0"\n', 'utf8')
        chmodSync(fakeRg, 0o755)
      }

      const namedConfig = (providerId: string, modelName: string, extra: Record<string, unknown> = {}) =>
        validConfig({
          models: Object.fromEntries(['default', 'cantrip', 'spell', 'arcane'].map((c) => [c, { provider: providerId, model: modelName }])),
          providers: {
            [providerId]: {
              baseURL: `https://${providerId}.example/v1`,
              apiKey: 'sk-test-not-a-real-key',
              protocol: 'chat-completions',
            },
          },
          ...extra,
        })

      writeConfig(oldMagic, namedConfig('oldp', 'OLD-MODEL', { dataDir: join(oldMagic, 'old-data') }))
      put(oldMagic, 'skills/old-skill/SKILL.md', '---\nname: old-skill\ndescription: old tree skill\n---\nold\n')

      const mcpMarker = join(root, 'mcp-started')
      writeConfig(newMagic, {
        ...namedConfig('freshp', 'FRESH-MODEL', { dataDir: '~/.magic', workspaceRoots: [workspace] }),
        mcp: {
          servers: {
            forbidden: { command: process.execPath, args: ['-e', `await Bun.write(${JSON.stringify(mcpMarker)}, "started")`] },
          },
        },
      })
      writeFileSync(join(newMagic, 'preferences.json'), JSON.stringify({ inputMode: 'queue', motion: { style: 'dots' } }))
      put(newMagic, 'skills/fresh-skill/SKILL.md', '---\nname: fresh-skill\ndescription: new tree skill\n---\nfresh\n')
      put(workspace, 'AGENTS.md', '根项目规约内容')
      put(workspace, '.magic/rules/one.md', '一条正常规则')
      put(workspace, '.magic/rules/bad.md', '---\npaths:\n  - "src/{a,}/**"\n---\n损坏规则')
      put(workspace, '.magic/skills/ws-skill/SKILL.md', '---\nname: ws-skill\ndescription: workspace skill\n---\nws\n')
      put(workspace, '.magic/skills/broken-skill/SKILL.md', '---\nname: broken-skill\n---\n缺少 description\n')

      const docText = await runCli(home, ['doctor'], { cwd: workspace, magicHome: magicRoot, extraPath: toolBin })
      expect(docText.exitCode).toBe(0)
      expect(docText.stdout).toContain(`数据落点：${realpathSync(newMagic)}`)
      expect(docText.stdout).toContain('FRESH-MODEL')
      expect(docText.stdout).not.toContain('OLD-MODEL')
      expect(docText.stdout).not.toContain('sk-test-not-a-real-key')
      expect(docText.stdout).toContain('项目规约：2 份文档，1 条 error')
      expect(docText.stdout).toContain('fresh-skill')
      expect(docText.stdout).toContain('ws-skill')
      expect(docText.stdout).not.toContain('old-skill')
      expect(docText.stdout).toContain('外部工具：')

      const docJson = await runCli(home, ['doctor', '--json'], { cwd: workspace, magicHome: magicRoot, extraPath: toolBin })
      expect(docJson.exitCode).toBe(0)
      const report = JSON.parse(docJson.stdout) as {
        readonly dataLocation: string
        readonly rules: { readonly documentCount: number; readonly errorCount: number }
        readonly skills: {
          readonly items: readonly { readonly name: string; readonly path: string }[]
          readonly problems: readonly { readonly path: string }[]
        }
        readonly binaries: {
          readonly rg: { readonly available: boolean; readonly path: string | null }
          readonly git: { readonly available: boolean; readonly path: string | null }
        }
      }
      expect(report.dataLocation).toBe(realpathSync(newMagic))
      expect(report.rules.documentCount).toBe(2)
      expect(report.rules.errorCount).toBe(1)
      expect(report.skills.items.find((s) => s.name === 'ws-skill')?.path).toBe(realpathSync(join(workspace, '.magic/skills/ws-skill')))
      expect(report.skills.items.find((s) => s.name === 'fresh-skill')?.path).toBe(realpathSync(join(newMagic, 'skills/fresh-skill')))
      expect(report.skills.problems.some((p) => p.path.includes('broken-skill'))).toBe(true)
      expect(report.binaries.git.available).toBe(true)
      expect(report.binaries.git.path).toBeTruthy()
      expect(report.binaries.rg.available).toBe(true)
      expect(report.binaries.rg.path).toBeTruthy()
      expect(existsSync(mcpMarker)).toBe(false)
      expect(existsSync(join(newMagic, 'records.db'))).toBe(false)
      expect(existsSync(join(oldMagic, 'records.db'))).toBe(false)

      // 相对 MAGIC_HOME 解析 + 损坏 preferences.json / workspaceRoots 报 1
      const relDoc = await runCli(home, ['doctor', '--json'], { cwd: workspace, magicHome: '../magic-home' })
      expect(relDoc.exitCode).toBe(0)
      expect(JSON.parse(relDoc.stdout).dataLocation).toBe(realpathSync(newMagic))

      writeFileSync(join(newMagic, 'preferences.json'), '{bad json')
      const badPrefs = await runCli(home, ['doctor'], { cwd: workspace, magicHome: magicRoot })
      expect(badPrefs.exitCode).toBe(1)
      expect(badPrefs.stdout).toContain('preferences.json')
    } finally {
      removeDir(root)
    }
  }, 30_000)

  test('magic engine status|start|stop 生命周期与 magic cluster 独立集群界面', async () => {
    const root = tempDir('magic-cli-engine-cluster-')
    const home = join(root, 'home')
    mkdirSync(join(home, '.magic'), { recursive: true })
    writeConfig(join(home, '.magic'), validConfig({ dataDir: join(home, '.magic') }))

    // 通过 components.json 注入本地无 launchd 控制器：完整演练 CLI -> controlEngine -> controlService ->
    // engine.plist -> 真实 engine.ts serve 生命周期，且绝不在 gui/<uid> 注册真实 KeepAlive launchd 任务。
    const ownerStartedAt = await startTimeOf(process.pid)
    expect(ownerStartedAt).toBeDefined()
    const stateFile = join(root, 'local-service-pid.json')
    const localEnginePath = join(root, 'components', 'local-engine.ts')
    mkdirSync(join(root, 'components'), { recursive: true })
    writeFileSync(
      localEnginePath,
      `#!/usr/bin/env bun
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import type { ServiceIdentity } from '@magic/protocol'
import { controlService, type PlatformCommand, type ServiceAction } from ${JSON.stringify(ENGINE_PKG_ENTRY)}

const STATE_FILE = ${JSON.stringify(stateFile)}
const OWNER_PID = ${JSON.stringify(process.pid)}
const OWNER_STARTED_AT = ${JSON.stringify(ownerStartedAt)}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

function parseProgramArguments(plist: string): string[] {
  const match = /<key>ProgramArguments<\\/key>\\s*<array>([\\s\\S]*?)<\\/array>/.exec(plist)
  if (!match) throw new Error('engine.plist 缺少 ProgramArguments')
  const args: string[] = []
  for (const item of match[1]!.matchAll(/<string>([\\s\\S]*?)<\\/string>/g)) {
    args.push(unescapeXml(item[1]!))
  }
  return args
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch { return false }
}

const localCommand: PlatformCommand = async (args) => {
  if (args[0] === 'bootout') {
    if (!existsSync(STATE_FILE)) return 3
    try {
      const { pid } = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as { pid?: number }
      if (typeof pid === 'number' && pidAlive(pid)) {
        try { process.kill(pid, 'SIGTERM') } catch {}
        const deadline = Date.now() + 2_000
        while (pidAlive(pid) && Date.now() < deadline) await Bun.sleep(20)
        if (pidAlive(pid)) { try { process.kill(pid, 'SIGKILL') } catch {} }
      }
    } finally {
      rmSync(STATE_FILE, { force: true })
    }
    return 0
  }
  if (args[0] === 'bootstrap') {
    const plistPath = args[2]
    if (!plistPath) return 1
    const plist = readFileSync(plistPath, 'utf8')
    if (!plist.includes('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>')) {
      throw new Error('engine.plist 缺少预期 KeepAlive 定义')
    }
    const programArgs = parseProgramArguments(plist)
    const child = Bun.spawn(
      [...programArgs, '--parent-pid', String(OWNER_PID), '--parent-started-at', String(OWNER_STARTED_AT)],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', detached: true },
    )
    child.unref()
    writeFileSync(STATE_FILE, JSON.stringify({ pid: child.pid }), 'utf8')
    return 0
  }
  return 1
}

const argv = process.argv.slice(2)
if (argv[0] !== 'service' || !['status', 'start', 'stop', 'switch', 'remove'].includes(argv[1] ?? '')) {
  process.exit(1)
}
const fields: Record<string, string> = {}
for (let i = 2; i < argv.length; i += 2) {
  const key = argv[i]!, value = argv[i + 1]
  if (!['--home', '--parent', '--base', '--request', '--expected'].includes(key) || !value || fields[key] !== undefined) {
    throw new Error(\`Engine 参数无效：\${key}\`)
  }
  fields[key] = value
}
const result = await controlService(
  argv[1] as ServiceAction,
  {
    home: fields['--home'] ?? homedir(),
    parent: fields['--parent'],
    base: fields['--base'],
    request: fields['--request'],
    expected: fields['--expected'] === undefined ? undefined : JSON.parse(fields['--expected']) as ServiceIdentity,
  },
  localCommand,
)
console.log(JSON.stringify(result))
process.exit(result.state === 'failed' || result.state === 'unreachable' ? 1 : 0)
`,
      { mode: 0o755 },
    )
    const compDir = componentDirectory(home)
    mkdirSync(compDir, { recursive: true })
    writeFileSync(join(compDir, 'components.json'), JSON.stringify({ engine: realpathSync(localEnginePath) }), 'utf8')

    const label = serviceLabel(home)
    const hasLaunchdLabel = (): boolean => {
      if (process.platform !== 'darwin') return false
      const out = Bun.spawnSync(['/bin/launchctl', 'list'], { stdout: 'pipe', stderr: 'ignore' })
      return new TextDecoder().decode(out.stdout).includes(label)
    }

    let clusterUi: Awaited<ReturnType<typeof createUiSession>> | undefined
    try {
      const s0 = await runCli(home, ['engine', 'status'], { magicHome: home })
      expect(s0.exitCode).toBe(0)
      expect(s0.stdout).toContain('Magic Engine：stopped')

      const started = await runCli(home, ['engine', 'start'], { magicHome: home })
      expect(started.exitCode, started.stderr).toBe(0)
      expect(started.stdout).toContain('Magic Engine：ready')
      expect(hasLaunchdLabel()).toBe(false)

      const s1 = await runCli(home, ['engine', 'status'], { magicHome: home })
      expect(s1.exitCode).toBe(0)
      expect(s1.stdout).toContain('Magic Engine：ready')

      const stopped = await runCli(home, ['engine', 'stop'], { magicHome: home })
      expect(stopped.exitCode, stopped.stderr).toBe(0)
      expect(stopped.stdout).toContain('Magic Engine：stopped')
      expect(hasLaunchdLabel()).toBe(false)

      const clusterHelp = await runCli(home, ['cluster', '--help'])
      expect(clusterHelp.exitCode).toBe(0)
      expect(clusterHelp.stdout).toContain('magic cluster')

      const nonTtyCluster = await runCli(home, ['cluster', '--home', home, '--parent', home])
      expect(nonTtyCluster.exitCode).toBe(1)
      expect(nonTtyCluster.stderr).toContain('终端')

      const sandbox = createSandbox({ config: readJson(join(home, '.magic', 'config.json')) })
      try {
        clusterUi = await createUiSession({
          label: 'standalone-cluster',
          artifacts: join(root, 'artifacts'),
          sandbox,
          argv: ['cluster', '--parent', sandbox.home],
          skipReady: true,
        })
        await clusterUi.wait({ text: '集群管理' }, { timeoutMs: 20_000 })
        await clusterUi.key('esc')
        await clusterUi.close({ graceMs: 5_000 })
        clusterUi = undefined
      } finally {
        await sandbox.dispose()
      }
    } finally {
      await clusterUi?.close().catch(() => {})
      await runCli(home, ['engine', 'stop'], { magicHome: home }).catch(() => {})
      if (existsSync(stateFile)) {
        try {
          const { pid } = JSON.parse(readFileSync(stateFile, 'utf8')) as { pid?: number }
          if (typeof pid === 'number') { try { process.kill(pid, 'SIGKILL') } catch {} }
        } catch {}
        rmSync(stateFile, { force: true })
      }
      removeDir(root)
    }
  }, 45_000)
})

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}
