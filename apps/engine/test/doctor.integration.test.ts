import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_FILE_NAME, PREFERENCES_FILE_NAME, resolveMagicHome } from '@magic/protocol'
import { runDoctorCommand, runDoctorDiagnostic, type DoctorReport } from '../src/doctor.ts'
import { engineMain } from '../src/engine.ts'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!
})

function makeEnv(label: string): {
  readonly root: string
  readonly home: string
  readonly workspace: string
  readonly base: string
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `engine-doctor-${label}-`)))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const base = resolveMagicHome({ MAGIC_HOME: undefined }, home).base
  mkdirSync(base, { recursive: true })
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, workspace, base }
}

describe('magic-engine doctor 诊断入口', () => {
  test('--json 输出完整结构化诊断（配置/偏好/数据落点/工作区/供应商/规约 error+choice/Skills path+problems/rg+git/MCP 摘要）', async () => {
    const sb = makeEnv('full')
    const configSecret = 'sk-secret-from-config-never-leak'
    const mcpSecret = 'mcp-token-secret-never-leak'
    const headerSecret = 'Bearer http-secret-never-leak'

    writeFileSync(join(sb.base, CONFIG_FILE_NAME), JSON.stringify({
      workspaceRoots: [sb.workspace],
      providers: {
        openai: {
          protocol: 'responses',
          baseURL: 'https://api.example.invalid/v1',
          apiKey: configSecret,
        },
        deepseek: {
          vendor: 'deepseek',
          protocol: 'chat-completions',
          baseURL: 'https://ds.example.invalid/v1',
        },
        local: {
          protocol: 'chat-completions',
          baseURL: 'http://127.0.0.1:11434/v1',
          auth: 'none',
        },
      },
      models: {
        spell: { provider: 'openai', model: 'gpt-5-mini' },
      },
      defaultTier: 'spell',
      mcp: {
        servers: {
          fs: { command: 'npx', args: ['-y', 'mcp-fs'], env: { API_TOKEN: mcpSecret } },
          remote: { url: 'https://mcp.example.invalid/mcp', headers: { Authorization: headerSecret } },
        },
      },
    }), 'utf8')

    writeFileSync(join(sb.base, PREFERENCES_FILE_NAME), JSON.stringify({
      theme: { preset: 'crisp-obsidian', mode: 'dark' },
    }), 'utf8')

    // Rules: AGENTS.md + CLAUDE.md (choice) + outside symlink / bad rule (error)
    writeFileSync(join(sb.workspace, 'AGENTS.md'), '# Project Rules\nKeep clean.', 'utf8')
    writeFileSync(join(sb.workspace, 'CLAUDE.md'), '# Claude fallback', 'utf8')
    const outsideRule = join(sb.root, 'outside-rule.md')
    writeFileSync(outsideRule, '# Outside', 'utf8')
    const rulesDir = join(sb.workspace, '.magic', 'rules')
    mkdirSync(rulesDir, { recursive: true })
    symlinkSync(outsideRule, join(rulesDir, 'escaped.md'))

    // Skills: valid skill + broken skill missing description
    const validSkillDir = join(sb.workspace, '.magic', 'skills', 'code-review')
    mkdirSync(validSkillDir, { recursive: true })
    const validSkillFile = join(validSkillDir, 'SKILL.md')
    writeFileSync(validSkillFile, '---\nname: code-review\ndescription: Review diffs safely\n---\nBody', 'utf8')

    const brokenSkillDir = join(sb.workspace, '.magic', 'skills', 'broken-skill')
    mkdirSync(brokenSkillDir, { recursive: true })
    const brokenSkillFile = join(brokenSkillDir, 'SKILL.md')
    writeFileSync(brokenSkillFile, '---\nname: broken-skill\n---\nMissing description', 'utf8')

    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runDoctorCommand(
      ['--home', sb.home, '--cwd', sb.workspace, '--workspace', sb.workspace, '--json'],
      {
        env: { HOME: sb.home, PATH: process.env['PATH'] },
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    )

    expect(code).toBe(0)
    expect(stderr).toEqual([])
    const raw = stdout.join('\n')
    expect(raw).not.toContain(configSecret)
    expect(raw).not.toContain(mcpSecret)
    expect(raw).not.toContain(headerSecret)

    const report = JSON.parse(raw) as DoctorReport
    expect(report.ok).toBe(true)
    expect(report.dataLocation).toBe(sb.base)
    expect(report.config.exists).toBe(true)
    expect(report.config.summary).toContain('openai')
    expect(report.preferences.exists).toBe(true)
    expect(report.preferences.path).toBe(join(sb.base, PREFERENCES_FILE_NAME))
    expect(report.workspace.roots.length).toBe(1)

    const byId = Object.fromEntries(report.providers.items.map((item) => [item.id, item]))
    expect(byId['openai']?.keySource).toBe('config')
    expect(byId['openai']?.keyConfigured).toBe(true)
    expect(byId['deepseek']?.keySource).toBe('missing')
    expect(byId['deepseek']?.keyConfigured).toBe(false)
    expect(byId['local']?.keySource).toBe('none')
    expect(report.providers.activeModel?.provider).toBe('openai')
    expect(report.providers.activeModel?.model).toBe('gpt-5-mini')

    expect(report.rules.errorCount).toBeGreaterThanOrEqual(1)
    expect(report.rules.choiceCount).toBeGreaterThanOrEqual(1)
    expect(report.rules.problems.some((p) => p.kind === 'error')).toBe(true)
    expect(report.rules.problems.some((p) => p.kind === 'choice')).toBe(true)

    expect(report.skills.items.some((s) => s.name === 'code-review' && s.source === 'project' && s.origin === 'magic' && s.path.endsWith('code-review'))).toBe(true)
    expect(report.skills.problems.some((p) => p.path.endsWith('broken-skill/SKILL.md') || p.path.includes('broken-skill'))).toBe(true)

    expect(report.binaries.git.available).toBe(true)
    expect(report.binaries.git.version).toContain('git version')
    expect(report.mcp.serverCount).toBe(2)
    expect(report.mcp.servers.find((s) => s.name === 'fs')).toEqual({
      name: 'fs',
      transport: 'stdio',
      command: 'npx',
      argsCount: 2,
      envKeys: ['API_TOKEN'],
      headerKeys: [],
    })
    expect(report.mcp.servers.find((s) => s.name === 'remote')).toEqual({
      name: 'remote',
      transport: 'http',
      urlOrigin: 'https://mcp.example.invalid',
      envKeys: [],
      headerKeys: ['Authorization'],
    })
  })

  test('非 --json 输出人读诊断，并展示 rg/git 可用性（含缺失工具场景）', async () => {
    const sb = makeEnv('text')
    const skillDir = join(sb.workspace, '.agents', 'skills', 'helper')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: helper\ndescription: Helper skill\n---\n', 'utf8')

    // Inject fake executable `rg` into sandbox bin dir to test Bun.which + spawnSync version probe deterministically
    const binDir = join(sb.root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const fakeRg = join(binDir, 'rg')
    writeFileSync(fakeRg, '#!/bin/sh\necho "ripgrep 14.1.0"\n', 'utf8')
    chmodSync(fakeRg, 0o755)

    const out: string[] = []
    const code = await runDoctorCommand(
      ['--home', sb.home, '--cwd', sb.workspace],
      {
        env: { HOME: sb.home, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
        stdout: (line) => out.push(line),
      },
    )
    expect(code).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('配置：')
    expect(text).toContain('个人偏好：')
    expect(text).toContain(`数据落点：${sb.base}`)
    expect(text).toContain('helper [project/agents]')
    expect(text).toContain(join(sb.workspace, '.agents', 'skills', 'helper'))
    expect(text).toContain('ripgrep 14.1.0')

    // Simulate missing `rg` via empty PATH
    const missingReport = await runDoctorDiagnostic(
      ['--home', sb.home, '--cwd', sb.workspace],
      { env: { HOME: sb.home, PATH: '' } },
    )
    expect(missingReport.binaries.rg.available).toBe(false)
    expect(missingReport.binaries.git.available).toBe(false)
  })

  test('未知参数、缺值参数、损坏 config.json 与非法 --workspace 均报错并退出 1', async () => {
    const sb = makeEnv('errors')
    const outErr: string[] = []
    const errLog: string[] = []

    expect(await runDoctorCommand(['--unknown-flag'], {
      stdout: (l) => outErr.push(l),
      stderr: (l) => errLog.push(l),
    })).toBe(1)
    expect(errLog.join('\n')).toContain('未知 doctor 参数')

    expect(await runDoctorCommand(['--home'], {
      stdout: (l) => outErr.push(l),
      stderr: (l) => errLog.push(l),
    })).toBe(1)

    expect(await runDoctorCommand(['positional-arg'], {
      stdout: (l) => outErr.push(l),
      stderr: (l) => errLog.push(l),
    })).toBe(1)

    writeFileSync(join(sb.base, CONFIG_FILE_NAME), '{ broken json', 'utf8')
    const corruptOut: string[] = []
    const corruptCode = await runDoctorCommand(
      ['--home', sb.home, '--cwd', sb.workspace, '--json'],
      { env: { HOME: sb.home }, stdout: (l) => corruptOut.push(l) },
    )
    expect(corruptCode).toBe(1)
    const parsed = JSON.parse(corruptOut.join('\n')) as DoctorReport
    expect(parsed.ok).toBe(false)
    expect(parsed.config.ok).toBe(false)
    expect(parsed.errors.length).toBeGreaterThan(0)

    // Repair config, pass missing workspace -> exit 1
    writeFileSync(join(sb.base, CONFIG_FILE_NAME), '{}', 'utf8')
    const badWsOut: string[] = []
    expect(await runDoctorCommand(
      ['--home', sb.home, '--cwd', sb.workspace, '--workspace', join(sb.root, 'nonexistent'), '--json'],
      { env: { HOME: sb.home }, stdout: (l) => badWsOut.push(l) },
    )).toBe(1)
    const badWsParsed = JSON.parse(badWsOut.join('\n')) as DoctorReport
    expect(badWsParsed.ok).toBe(false)
    expect(badWsParsed.workspace.ok).toBe(false)
  })

  test('engineMain 分派 doctor 子命令正常工作', async () => {
    const sb = makeEnv('dispatch')
    const oldLog = console.log
    const lines: string[] = []
    console.log = (msg?: unknown) => lines.push(String(msg ?? ''))
    try {
      const code = await engineMain(['doctor', '--home', sb.home, '--cwd', sb.workspace, '--json'])
      expect(code).toBe(0)
    } finally {
      console.log = oldLog
    }
    const parsed = JSON.parse(lines.join('\n')) as DoctorReport
    expect(parsed.ok).toBe(true)
    expect(parsed.home).toBe(sb.home)
    expect(parsed.dataLocation).toBe(sb.base)
  })
})
