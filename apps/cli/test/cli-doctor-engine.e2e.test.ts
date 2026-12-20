import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/protocol'
import { createUiSession, createSandbox } from './ui/index.ts'
import { removeDir, tempDir, validConfig, writeConfig } from './tmp.ts'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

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

    let clusterUi: Awaited<ReturnType<typeof createUiSession>> | undefined
    try {
      const s0 = await runCli(home, ['engine', 'status'], { magicHome: home })
      expect(s0.exitCode).toBe(0)
      expect(s0.stdout).toContain('Magic Engine：stopped')

      const started = await runCli(home, ['engine', 'start'], { magicHome: home })
      expect(started.exitCode, started.stderr).toBe(0)
      expect(started.stdout).toContain('Magic Engine：ready')

      const s1 = await runCli(home, ['engine', 'status'], { magicHome: home })
      expect(s1.exitCode).toBe(0)
      expect(s1.stdout).toContain('Magic Engine：ready')

      const stopped = await runCli(home, ['engine', 'stop'], { magicHome: home })
      expect(stopped.exitCode, stopped.stderr).toBe(0)
      expect(stopped.stdout).toContain('Magic Engine：stopped')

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
      removeDir(root)
    }
  }, 45_000)
})

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}
