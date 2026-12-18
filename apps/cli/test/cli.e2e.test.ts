/** CLI 真子进程：help/version/doctor 不启动服务、不开库或运行 MCP 工具，退役参数拒绝。 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { removeDir, tempDir, validConfig, writeConfig } from './tmp.ts'

import { cliGround } from './resident-cli-fixture.ts'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

describe('resident-cli 短路径与终端接回参数', () => {
  test('help/version 无需可用配置或 App，doctor 不执行 MCP 或创建库', async () => {
    const g = cliGround()
    try {
      mkdirSync(join(g.home, '.magic'))
      const config = join(g.home, '.magic/config.json')
      writeFileSync(config, 'bad config')
      g.publish({ invalid: true })
      for (const flag of ['--help', '-h', 'help', '--version', '-v']) {
        const result = await run(g.home, flag)
        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe('')
      }
      const marker = join(g.root, 'mcp-was-started')
      const body = JSON.stringify({ providers: {}, dataDir: g.dataDir, mcp: { servers: {
        forbidden: { command: process.execPath, args: ['-e', `await Bun.write(${JSON.stringify(marker)}, "started")`] },
      } } })
      writeFileSync(config, body)
      expect((await run(g.home, 'doctor')).exitCode).toBe(0)
      expect(existsSync(marker)).toBe(false)
      expect(existsSync(join(g.dataDir, 'records.db'))).toBe(false)
      expect(existsSync(join(g.home, '.magic/run'))).toBe(false)
      expect(readFileSync(config, 'utf8')).toBe(body)

      const prefs = join(g.home, '.magic/preferences.json')
      writeFileSync(prefs, JSON.stringify({ inputMode: 'queue', motion: { style: 'dots' } }))
      const validPrefsCheck = await run(g.home, 'doctor')
      expect(validPrefsCheck.exitCode).toBe(0)
      expect(validPrefsCheck.stdout).toContain(prefs)

      writeFileSync(prefs, '{bad json')
      const badPrefsCheck = await run(g.home, 'doctor')
      expect(badPrefsCheck.exitCode).toBe(1)
      expect(badPrefsCheck.stdout).toContain('preferences.json')
    } finally { g.close() }
  })

  test('已退役标志（--check/--script/--settings/--open-request）均明确拒绝', async () => {
    const home = tempDir('magic-cli-')
    try {
      for (const argv of [
        ['--check'],
        ['--script', 'nope.json'],
        ['--settings'],
        ['--open-request', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
      ]) {
        const result = await run(home, ...argv)
        expect(result.exitCode).toBe(1)
        expect(result.stderr).toContain('不认得的参数')
      }
    } finally { removeDir(home) }
  })
})

type Run = { readonly stdout: string; readonly stderr: string; readonly exitCode: number }

async function run(home: string, ...args: readonly string[]): Promise<Run> {
  return runWith(home, {}, args)
}

async function runWith(
  home: string,
  extra: Record<string, string>,
  args: readonly string[],
): Promise<Run> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === 'MAGIC_HOME') continue
    env[key] = value
  }

  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: home,
    env: { ...env, HOME: home, ...extra },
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

function stageWithConfig(overrides: Record<string, unknown> = {}): { home: string; dataDir: string } {
  const home = tempDir('magic-cli-')
  mkdirSync(join(home, '.magic'), { recursive: true })
  const dataDir = join(home, '.magic')
  writeConfig(join(home, '.magic'), validConfig({ dataDir, ...overrides }))
  return { home, dataDir }
}

describe('入口 magic', () => {
  test('三种帮助入口输出一致，包含常用选项与示例', async () => {
    const home = tempDir('magic-cli-')
    try {
      const results = await Promise.all(['--help', '-h', 'help'].map(flag => run(home, flag)))
      for (const result of results) {
        expect(result.exitCode).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toBe(results[0]!.stdout)
        expect(result.stdout).toContain('magic —— 软件工程智能体')
        expect(result.stdout).toContain('magic [选项]')
        expect(result.stdout).toContain('magic doctor')
        expect(result.stdout).toContain('示例：')
      }
    } finally {
      removeDir(home)
    }
  })

    test('`--help`——不出现 Markdown 标记 · 内部包名 · 架构词（守护）', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--help')

      expect(result.exitCode).toBe(0)
      for (const banned of ['**', '@magic/', '应用层', '接缝', '控制面', '装配', 'playground']) {
        expect(result.stdout).not.toContain(banned)
      }
    } finally {
      removeDir(home)
    }
  })

  test('坏参数——响亮退场（退 1，不是静默忽略）', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--nosuchflag')

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('不认得的参数')
    } finally {
      removeDir(home)
    }
  })

    test('配置坏了——doctor 报配置错误并退 1', async () => {
    const home = tempDir('magic-cli-')
    try {
      mkdirSync(join(home, '.magic'), { recursive: true })
      writeFileSync(join(home, '.magic', 'config.json'), '{ 这不是 JSON }', 'utf8')

      const result = await run(home, 'doctor')

      expect(result.exitCode).toBe(1)
      expect(result.stdout).toContain('配置错误')
      expect(result.stdout).toContain('config.json')
    } finally {
      removeDir(home)
    }
  })

    test('还没有配置——doctor 正常返回 0 而不报配置错误', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, 'doctor')

      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toContain('配置有问题')
    } finally {
      removeDir(home)
    }
  })

  test('doctor 诊断——配置如实报告，数据落点不创建', async () => {
    const { home, dataDir } = (() => {
      const home = tempDir('magic-cli-')
      mkdirSync(join(home, '.magic'), { recursive: true })
      const dataDir = join(home, '.magic')
      writeConfig(join(home, '.magic'), validConfig({ dataDir }))
      return { home, dataDir }
    })()

    try {
      const result = await run(home, 'doctor')

      expect(result.stderr).toBe('')
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(`数据落点：${realpathSync(dataDir)}`)
      expect(result.stdout).toContain('MiniMax-M3')
      expect(result.stdout).toContain('key 取自配置文件')
      expect(result.stdout).not.toContain('sk-test-not-a-real-key')
      expect(result.stdout).toContain('外部工具：')
      expect(result.stdout).not.toContain('undefined')

      expect(existsSync(join(dataDir, 'records.db'))).toBe(false)
      expect(existsSync(join(dataDir, 'blobs'))).toBe(false)
    } finally {
      removeDir(home)
    }
  })

  test('坏工作区根——doctor 退 1 且清楚定位，不是内部栈', async () => {
    const home = tempDir('magic-cli-')
    mkdirSync(join(home, '.magic'), { recursive: true })
    writeConfig(
      join(home, '.magic'),
      validConfig({ dataDir: join(home, 'data'), workspaceRoots: ['relative/nope'] }),
    )

    try {
      const result = await run(home, 'doctor')

      expect(result.exitCode).toBe(1)
      expect(result.stdout).toContain('工作区：错误')
      expect(result.stdout).toContain('工作区根须是绝对路径')
      expect(result.stdout).toContain('第 1 条')
      expect(result.stderr).not.toContain('at normalizeRoot')
    } finally {
      removeDir(home)
    }
  })
})

describe('夹具沙箱化（D24）', () => {
  test('数据落点**每次唯一**，两遍各自跑通，收尾**不留库**', async () => {
    const first = stageWithConfig()
    const second = stageWithConfig()

    try {
      expect(first.dataDir).not.toBe(second.dataDir)
      for (const sandbox of [first, second]) {
        const result = await run(sandbox.home, 'doctor')

        expect(result.exitCode).toBe(0)
        expect(existsSync(join(sandbox.dataDir, 'records.db'))).toBe(false)
      }
    } finally {
      removeDir(first.home)
      removeDir(second.home)
    }

    // 收尾删干净——下一遍（乃至下一个版本）看到的是一块空地，不是上一遍留下的库
    expect(existsSync(first.dataDir)).toBe(false)
    expect(existsSync(second.dataDir)).toBe(false)
  })
})

// ═══════════════════════════════════════════════════════════════════════
// U17 · 运行时切换的**启动参数**入口（`--provider` / `--model`）
// ═══════════════════════════════════════════════════════════════════════

function twoProviders(): Record<string, unknown> {
  return {
    models: {cantrip: {provider: "beta", model: 'beta-1'}, spell: {provider: "alpha", model: 'alpha-1'}, arcane: {provider: "alpha", model: 'alpha-1'}},
    defaultTier: 'arcane',
    providers: {
      alpha: { protocol: 'chat-completions', baseURL: 'https://alpha.example/v1', apiKey: 'sk-alpha-key12' },
      beta: { protocol: 'chat-completions', baseURL: 'https://beta.example/v1', apiKey: 'sk-beta-key12' },
    },
  }
}

describe('入口 magic · 换模型的启动参数', () => {
  test('doctor 报供应商表——几条、当前默认选中哪条', async () => {
    const { home } = stageWithConfig(twoProviders())

    try {
      const result = await run(home, 'doctor')

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('供应商（2）：')
      expect(result.stdout).toContain('alpha:')
      expect(result.stdout).toContain('beta:')
      expect(result.stdout).toContain('默认选中：alpha/alpha-1')
      expect(result.stdout).not.toContain('sk-alpha-key12')
    } finally {
      removeDir(home)
    }
  })

  test('不认识的档位——退 1，缘由点名可选档位', async () => {
    const { home } = stageWithConfig(twoProviders())

    try {
      const result = await run(home, '--model', 'betta')

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('--model 只能选择 cantrip / spell / arcane')
    } finally {
      removeDir(home)
    }
  })

  test('选项缺值——退 1（`--model` 后面紧跟标志不被当成档位名）', async () => {
    const { home } = stageWithConfig(twoProviders())

    try {
      const result = await run(home, '--model', '--debug')

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('--model 缺值')
    } finally {
      removeDir(home)
    }
  })

  test('帮助列出启动选项与子命令', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--help')

      expect(result.stdout).not.toContain('--provider')
      expect(result.stdout).toContain('--model <tier>')
      expect(result.stdout).toContain('magic cluster')
      expect(result.stdout).toContain('magic engine status|start|stop')
    } finally {
      removeDir(home)
    }
  })
})

describe('入口 magic · 接续（`resume` · 恢复入口）', () => {
  test('旧选项通过真实 CLI 退出，不连接 App', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--session', 's-old')
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('不认得的参数「--session」')
      expect(existsSync(join(home, '.magic'))).toBe(false)
    } finally { removeDir(home) }
  })

  test('用法里写清了这条入口（新增入口选项须在设计里登记的那条规矩）', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--help')

      expect(result.stdout).toContain('magic resume <id>')
      expect(result.stdout).not.toContain('--session')
      expect(result.stdout).toContain('输入后继续执行')
    } finally {
      removeDir(home)
    }
  })

  test('选项缺值——退 1（`resume` 缺 id 或紧跟开关）', async () => {
    const { home } = stageWithConfig()

    try {
      const missing = await run(home, 'resume')
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr).toContain('resume 缺值')

      const flag = await run(home, 'resume', '--debug')
      expect(flag.exitCode).toBe(1)
      expect(flag.stderr).toContain('resume 缺值')
    } finally {
      removeDir(home)
    }
  })
})

describe('入口 magic · 已移除的 `--allow-all`', () => {
  test('帮助里不再有这条入口', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--help')
      expect(result.stdout).not.toContain('--allow-all')
      expect(result.stdout).toContain('默认放行')
      expect(result.stdout).toContain('rm / shred / srm')
    } finally {
      removeDir(home)
    }
  })

  test('传入 `--allow-all` 是坏参数', async () => {
    const home = tempDir('magic-cli-')
    try {
      const result = await run(home, '--allow-all')
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('不认得的参数「--allow-all」')
    } finally {
      removeDir(home)
    }
  })
})
