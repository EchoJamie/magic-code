import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRecordsStore } from '@magic/engine'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/protocol'
import { runEngineInsights } from '@magic/tui'
import { removeDir, tempDir } from './tmp.ts'

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')

type Run = { readonly stdout: string; readonly stderr: string; readonly exitCode: number }

async function runCli(
  home: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly magicHome?: string } = {},
): Promise<Run> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === 'MAGIC_HOME' || /^MAGIC_.*_API_KEY$/.test(key)) continue
    env[key] = value
  }
  env['HOME'] = home
  env['FORCE_COLOR'] = '0'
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

describe('magic insights 跨进程系统测试', () => {
  test('顶层 help 不含 --session；子帮助独立输出；无库时 overview 返 0，trace/entry 错误写 stderr 返 1', async () => {
    const root = tempDir('magic-insights-sys-')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    try {
      const topHelp = await runCli(home, ['--help'])
      expect(topHelp.exitCode).toBe(0)
      expect(topHelp.stdout).toContain('magic insights overview|trace|entry [选项]')
      expect(topHelp.stdout).not.toContain('--session')

      const subHelp = await runCli(home, ['insights', '--help'])
      expect(subHelp.exitCode).toBe(0)
      expect(subHelp.stdout).toContain('magic insights trace --session <id>')

      const emptyOverview = await runCli(home, ['insights', 'overview'])
      expect(emptyOverview.exitCode).toBe(0)
      expect(emptyOverview.stdout).toContain('暂无历史会话记录')
      expect(emptyOverview.stderr).toBe('')

      const missingTrace = await runCli(home, ['insights', 'trace', '--session', 's-none'])
      expect(missingTrace.exitCode).toBe(1)
      expect(missingTrace.stdout).toBe('')
      expect(missingTrace.stderr).toContain('未找到记录库')

      const missingEntry = await runCli(home, ['insights', 'entry', '--session', 's-none', '--entry', '1'])
      expect(missingEntry.exitCode).toBe(1)
      expect(missingEntry.stdout).toBe('')
      expect(missingEntry.stderr).toContain('未找到记录库')
    } finally {
      removeDir(root)
    }
  })

  test('支持 MAGIC_HOME 与 engine.json 自定义 parent 完整透传 overview/trace/entry', async () => {
    const root = tempDir('magic-insights-parent-')
    const home = join(root, 'home')
    const customParent = join(root, 'custom-parent')
    const magicHomeParent = join(root, 'env-parent')
    mkdirSync(join(home, 'Library/Application Support/Magic Code'), { recursive: true })
    mkdirSync(customParent, { recursive: true })
    mkdirSync(magicHomeParent, { recursive: true })

    // 写入 engine.json 指向 customParent
    writeFileSync(
      join(home, 'Library/Application Support/Magic Code/engine.json'),
      JSON.stringify({ parent: customParent }),
      'utf8',
    )

    const now = Date.now()
    const seed = (parent: string, sessionId: string, text: string): number => {
      const store = createRecordsStore({ dataDir: join(parent, '.magic'), workspace: ['/proj/demo'] })
      const s = store.serviceFor(sessionId)
      const t = s.allocateTurn(now - 2000)
      const entryId = s.appendEntry({ kind: 'user', turn: t, at: now - 2000, content: { text } })
      s.appendEntry({ kind: 'assistant', turn: t, at: now - 1000, content: { text: `回复：${text}` } })
      s.endTurn(t, 'completed', now - 1000)
      store.close()
      return entryId
    }

    const customEntryId = seed(customParent, 's-custom-parent', '来自 engine.json 自定义目录')
    seed(magicHomeParent, 's-env-parent', '来自 MAGIC_HOME 环境变量')

    try {
      // 未设 MAGIC_HOME 时跟随 engine.json selectedParent
      const ovCustom = await runCli(home, ['insights', 'overview'])
      expect(ovCustom.exitCode).toBe(0)
      expect(ovCustom.stdout).toContain('s-custom-parent')
      expect(ovCustom.stdout).not.toContain('s-env-parent')

      const trCustom = await runCli(home, ['insights', 'trace', '--session', 's-custom-parent'])
      expect(trCustom.exitCode).toBe(0)
      expect(trCustom.stdout).toContain('来自 engine.json 自定义目录')

      const enCustom = await runCli(home, ['insights', 'entry', '--session', 's-custom-parent', '--entry', String(customEntryId)])
      expect(enCustom.exitCode).toBe(0)
      expect(enCustom.stdout).toContain('来自 engine.json 自定义目录')

      // 设置 MAGIC_HOME 时优先 MAGIC_HOME
      const ovEnv = await runCli(home, ['insights', 'overview'], { magicHome: magicHomeParent })
      expect(ovEnv.exitCode).toBe(0)
      expect(ovEnv.stdout).toContain('s-env-parent')
      expect(ovEnv.stdout).not.toContain('s-custom-parent')
    } finally {
      removeDir(root)
    }
  })

  test('runEngineInsights 在 Engine 版本/协议不匹配时明确拒绝', async () => {
    const root = tempDir('magic-insights-ver-')
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    const badEngine = join(root, 'bad-engine')
    writeFileSync(
      badEngine,
      `#!/bin/sh\necho '{"component":"engine","version":"${SOFTWARE_VERSION}","protocol":${NATIVE_PROTOCOL + 99}}'\n`,
      'utf8',
    )
    chmodSync(badEngine, 0o755)
    try {
      await expect(runEngineInsights({
        home,
        enginePath: badEngine,
        args: ['overview'],
      })).rejects.toThrow('版本或协议不匹配')
    } finally {
      removeDir(root)
    }
  })
})
