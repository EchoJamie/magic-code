import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineCodingExtension, RulesProvider } from '@magic/agent-core'
import {
  CONFIG_FILE_NAME,
  PREFERENCES_FILE_NAME,
  resolveMagicHome,
  type KernelEvent,
  type MagicHome,
} from '@magic/protocol'
import {
  assemble,
  buildWorkContextSnapshot,
  loadConfig,
  noticesOf,
  runPathsOf,
  softwareSource,
  startManager,
  validateTargetWorkspace,
  type ExecutorLauncher,
  type Manager,
} from '../../src/index.ts'
import { ManagerRefused, connectManager } from './support/test-client.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function makeSandbox(label: string): {
  readonly root: string
  readonly home: string
  readonly workspace: string
  readonly magic: MagicHome
} {
  const root = mkdtempSync(join(tmpdir(), `engine-rw-${label}-`))
  const home = join(root, 'home')
  const workspace = join(root, 'ws')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
  mkdirSync(magic.base, { recursive: true })
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return { root, home, workspace, magic }
}

function writeJson(filePath: string, data: unknown): void {
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8')
}

const idleLauncher: ExecutorLauncher = {
  spawn() {
    throw new Error('idle launcher should not spawn executor')
  },
}

describe('RunWire 在线协议能力与 coding 可选注入', () => {
  test('hello.diagnostics 持久化 config.json 并支持动态更新日志级别', async () => {
    const sb = makeSandbox('diag')
    writeJson(join(sb.magic.base, CONFIG_FILE_NAME), {
      workspaceRoots: [sb.workspace],
      providers: {
        openai: {
          protocol: 'chat-completions',
          baseURL: 'https://example.invalid/v1',
          auth: 'none',
        },
      },
      models: {
        cantrip: { provider: 'openai', model: 'm-fast' },
        spell: { provider: 'openai', model: 'm-main' },
      },
      defaultTier: 'spell',
    })

    const paths = runPathsOf(sb.magic, tmpdir())
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: idleLauncher,
    })
    expect(started.role).toBe('manager')
    const manager = (started as { role: 'manager'; manager: Manager }).manager
    cleanups.push(async () => {
      manager.stop('test done')
      await manager.waitUntilExit()
    })

    const client = await connectManager(paths.socket, {
      cwd: sb.workspace,
      diagnostics: { debugMode: true, logLevel: 'trace' },
    })
    expect(client).toBeDefined()
    cleanups.push(() => client!.close())

    const reloaded = loadConfig({ magic: sb.magic })
    expect(reloaded.config.debugMode).toBe(true)
    expect(reloaded.config.logLevel).toBe('trace')

    const client2 = await connectManager(paths.socket, {
      cwd: sb.workspace,
      diagnostics: { debugMode: false, logLevel: 'warn' },
    })
    expect(client2).toBeDefined()
    cleanups.push(() => client2!.close())

    const reloaded2 = loadConfig({ magic: sb.magic })
    expect(reloaded2.config.debugMode).toBe(false)
    expect(reloaded2.config.logLevel).toBe('warn')
  })

  test('hello.switch 本地切模型失败时返回 welcome.refuse（换模型不成功）并关闭连接；合法档位允许接入', async () => {
    const sb = makeSandbox('switch')
    writeJson(join(sb.magic.base, CONFIG_FILE_NAME), {
      workspaceRoots: [sb.workspace],
      providers: {
        local: {
          protocol: 'chat-completions',
          baseURL: 'https://example.invalid/v1',
          auth: 'none',
          modelOverrides: {
            'm-spell': { limits: { maxInputTokens: 64_000 } },
          },
        },
      },
      models: {
        cantrip: { provider: 'local', model: 'm-fast' },
        spell: { provider: 'local', model: 'm-spell' },
      },
      defaultTier: 'spell',
    })

    const paths = runPathsOf(sb.magic, tmpdir())
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: idleLauncher,
    })
    expect(started.role).toBe('manager')
    const manager = (started as { role: 'manager'; manager: Manager }).manager
    cleanups.push(async () => {
      manager.stop('test done')
      await manager.waitUntilExit()
    })

    let caught: unknown
    try {
      await connectManager(paths.socket, {
        cwd: sb.workspace,
        switch: { choice: 'arcane' },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ManagerRefused)
    expect((caught as ManagerRefused).reason).toMatch(/^换模型不成功：/)

    const okClient = await connectManager(paths.socket, {
      cwd: sb.workspace,
      switch: { choice: 'cantrip' },
    })
    expect(okClient).toBeDefined()
    cleanups.push(() => okClient!.close())
    expect(okClient!.workContext?.model).toEqual({
      choice: 'cantrip',
      provider: 'local',
      model: 'm-fast',
      contextWindow: null,
    })
  })

  test('welcome.preferences、workContext.model.contextWindow 与 workContext.brokenProjectRules 按协议填充', async () => {
    const sb = makeSandbox('wc-prefs')
    writeJson(join(sb.magic.base, CONFIG_FILE_NAME), {
      workspaceRoots: [sb.workspace],
      providers: {
        local: {
          protocol: 'chat-completions',
          baseURL: 'https://example.invalid/v1',
          auth: 'none',
          modelOverrides: {
            'm-128k': { limits: { maxInputTokens: 128_000 } },
          },
        },
      },
      models: {
        spell: { provider: 'local', model: 'm-128k' },
      },
      defaultTier: 'spell',
    })
    writeJson(join(sb.magic.base, PREFERENCES_FILE_NAME), {
      theme: { preset: 'crisp-obsidian', mode: 'dark' },
      inputMode: 'insert',
    })

    const fakeRulesProvider: RulesProvider = {
      create: () => ({
        load: async () => ({
          documents: [
            {
              kind: 'agents',
              path: join(sb.workspace, 'AGENTS.md'),
              root: sb.workspace,
              scope: null,
              name: 'AGENTS.md',
              paths: [],
              text: '# rule',
            },
          ],
          problems: [
            { kind: 'error', path: join(sb.workspace, '.magic/rules/bad.md'), message: 'YAML 语法错误' },
            { kind: 'choice', path: join(sb.workspace, 'CLAUDE.md'), message: '已有 AGENTS.md，跳过' },
          ],
          truncated: false,
        }),
      }),
    }

    const withoutRules = await buildWorkContextSnapshot({
      magic: sb.magic,
      identity: {
        protocol: 1,
        version: '0.0.0',
        source: softwareSource(),
        serviceInstance: 'inst-1',
        base: sb.magic.base,
      },
      nodeName: 'node-local',
      cwd: sb.workspace,
    })
    expect(withoutRules.model).toEqual({
      choice: 'spell',
      provider: 'local',
      model: 'm-128k',
      contextWindow: 128_000,
    })
    expect(withoutRules.brokenProjectRules).toBeUndefined()
    expect(validateTargetWorkspace(sb.magic, sb.workspace)).toEqual({
      ok: true,
      resolvedPath: realpathSync(sb.workspace),
    })

    const withRules = await buildWorkContextSnapshot({
      magic: sb.magic,
      identity: {
        protocol: 1,
        version: '0.0.0',
        source: softwareSource(),
        serviceInstance: 'inst-1',
        base: sb.magic.base,
      },
      nodeName: 'node-local',
      cwd: sb.workspace,
      rulesProvider: fakeRulesProvider,
    })
    expect(withRules.brokenProjectRules).toBe(1)
    expect(withRules.projectRules).toEqual([
      { path: join(sb.workspace, 'AGENTS.md'), label: 'AGENTS.md' },
    ])

    const paths = runPathsOf(sb.magic, tmpdir())
    const started = await startManager({
      paths,
      magic: sb.magic,
      launch: idleLauncher,
      coding: { rulesProvider: fakeRulesProvider },
    })
    expect(started.role).toBe('manager')
    const manager = (started as { role: 'manager'; manager: Manager }).manager
    cleanups.push(async () => {
      manager.stop('test done')
      await manager.waitUntilExit()
    })

    const client = await connectManager(paths.socket, { cwd: sb.workspace })
    expect(client).toBeDefined()
    cleanups.push(() => client!.close())

    expect(client!.preferences).toEqual({
      theme: { preset: 'crisp-obsidian', mode: 'dark' },
      inputMode: 'insert',
    })
    expect(client!.workContext?.model?.contextWindow).toBe(128_000)
    expect(client!.workContext?.brokenProjectRules).toBe(1)
  })

  test('无 coding 注入时 assemble 可无头运行，noticesOf 使用 magic doctor 文案', async () => {
    const sb = makeSandbox('headless')
    const events: KernelEvent[] = []
    const codingCalls: string[] = []

    const fakeExtension: EngineCodingExtension = {
      workspace: {
        create: ({ roots }) => ({
          roots: () => [...roots],
          declaredRoots: () => [...roots],
          defaultRoot: () => roots[0]!,
          resolve: (target) => ({ kind: 'file', path: target, raw: target, absolute: target, exists: false, outsideWorkspace: false }),
        }),
      },
      git: {
        readContext: () => null,
      },
      rules: {
        create: () => {
          codingCalls.push('rules')
          return { load: async () => ({ documents: [], problems: [], truncated: false }) }
        },
      },
      materials: {
        create: () => ({ candidates: async () => ({ rows: [] }), load: async () => ({ ok: true, materials: [] }) }),
      },
      createSession: () => ({
        tools: [],
        gate: { decide: async () => 'reject', answer: () => {}, cancelAll: () => {} },
        toolExtension: {},
        ownNoteCall: () => false,
        promptSections: () => [],
        formatRules: (base) => base,
        tailBlocks: [],
      }),
    }

    const headless = assemble({ magic: sb.magic, cwd: sb.workspace })
    cleanups.push(() => headless.shutdown())
    const unsub = headless.shell.subscribe((e: KernelEvent) => events.push(e))
    cleanups.push(() => unsub())
    expect(headless.workspaceRoots.length).toBe(1)
    expect(await headless.notices()).toEqual([])

    const withCoding = assemble({ magic: sb.magic, cwd: sb.workspace, coding: fakeExtension })
    cleanups.push(() => withCoding.shutdown())
    await withCoding.readRules()
    expect(codingCalls).toEqual(['rules'])

    const notices = noticesOf(
      [{ kind: 'error', path: '/w/bad.md', message: 'broken' }],
      [],
    )
    expect(notices).toEqual(['项目规约里有 1 条没能加载（`magic doctor` 看缘由）'])
  })

  test('静态守卫：packages/engine 无 @magic/coding 或旧包导入，manager 无 {} as 半初始化强转', () => {
    const pkgDir = join(import.meta.dir, '../..')
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(Object.keys(pkgJson.dependencies ?? {}).sort()).toEqual(['@magic/agent-core', '@magic/protocol', 'undici'])

    const srcRoot = join(pkgDir, 'src')
    const walkTs = (dir: string): string[] => {
      const files: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) files.push(...walkTs(full))
        else if (entry.name.endsWith('.ts')) files.push(full)
      }
      return files
    }

    const forbiddenImports = /from\s+['"]@magic\/(coding|contracts|data|state|host|assembly|transport|resources|conversation|model|tools|mcp|runtime|client)['"]/
    for (const file of walkTs(srcRoot)) {
      const text = readFileSync(file, 'utf8')
      expect(forbiddenImports.test(text)).toBe(false)
      if (file.includes('/host/manager.ts') || file.includes('/host/manager/')) {
        expect(/\{\}\s+as\s+/.test(text)).toBe(false)
      }
    }
  })
})
