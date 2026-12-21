import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorktreePromptInfo } from '@magic/protocol'
import {
  createToolRuntime,
  createWorkingNotes,
  type EngineCodingExtension,
  type WorkspaceIsolation,
} from '@magic/agent-core'
import { createCodingExtension } from '@magic/coding'
import { makeFauxRecords, makeFauxSink, makeTestStamper } from './support/faux/index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeIsolation(promptInfo: (i: { primaryRoot: string; activeRoot: string; git: WorktreePromptInfo['git'] }) => WorktreePromptInfo): WorkspaceIsolation {
  return {
    reconcileSession: async ({ primaryRoot }) => ({
      activeRoot: primaryRoot,
      worktreeId: null,
      git: null,
    }),
    list: async ({ primaryRoot, activeRoot }) => ({
      primaryRoot,
      activeRoot,
      activeWorktreeId: null,
      multiRepo: false,
      repos: [],
      worktrees: [],
    }),
    promptInfo,
  }
}

describe('createCodingExtension —— 向 agent-core / engine 注入编程能力', () => {
  test('满足 EngineCodingExtension 契约并正确装配 workspace / rules / materials / tools / ownNoteCall / tailBlocks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-coding-ext-'))
    dirs.push(root)
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'AGENTS.md'), '始终先查后改')
    writeFileSync(join(root, 'src', 'index.ts'), 'export const answer = 42\n')

    const notesBase = join(root, '.magic-notes')
    const notes = createWorkingNotes(notesBase, 's-ext')
    const ext: EngineCodingExtension = createCodingExtension({
      backgroundDir: join(root, '.magic-bg'),
      trashAvailable: false,
    })

    const workspace = ext.workspace.create({ roots: [root] })
    expect(workspace.defaultRoot()).toBeTruthy()

    const rules = ext.rules.create({ workspace })
    const loadedRules = await rules.load([workspace.defaultRoot()])
    expect(loadedRules.documents.some((doc) => doc.text.includes('始终先查后改'))).toBe(true)

    const materials = ext.materials.create({ workspace, home: root })
    const candidates = await materials.candidates('src/', 10)
    expect(candidates.rows.some((item) => item.display.includes('src/index.ts'))).toBe(true)

    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 's-ext' })
    const records = makeFauxRecords()

    const plugin = ext.createSession({
      session: 's-ext',
      workspace,
      sink,
      stamper,
      notes,
      enableBackground: true,
      isolation: makeIsolation(({ primaryRoot, activeRoot }) => ({
        primaryRoot,
        activeRoot,
        alias: 'feat',
        managed: true,
        git: {
          root: activeRoot,
          worktreeRoot: activeRoot,
          commonDir: join(primaryRoot, '.git'),
          repoName: 'proj',
          branch: 'feat/ext',
          isWorktree: true,
          isSubmodule: false,
        },
      })),
    })

    const toolNames = plugin.tools.map((tool) => tool.spec.name)
    expect(toolNames).toEqual(['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'worktree', 'background'])
    expect(plugin.hasBackgroundWait?.()).toBe(false)

    // ownNoteCall 只认会话笔记目录，工作区路径返回 false
    const notePath = join(notes.directory, 'MEMORY.md')
    expect(plugin.ownNoteCall({ id: '1', name: 'write', args: { path: notePath, content: 'x' } })).toBe(true)
    expect(plugin.ownNoteCall({ id: '2', name: 'write', args: { path: join(root, 'src', 'index.ts'), content: 'x' } })).toBe(false)

    // 工具运行时接上 plugin.toolExtension 后，可执行 read 读取工作区文件与写入/编辑自有笔记
    const runtime = createToolRuntime({
      gate: plugin.gate,
      sink,
      stamper,
      blobs: records.blobs,
      tools: plugin.tools,
      extension: plugin.toolExtension,
    })

    const readRes = await runtime.invoke({ id: 'r1', name: 'read', args: { path: 'src/index.ts' } }, {})
    expect(readRes.ok).toBe(true)
    expect(readRes.output).toContain('answer = 42')
    expect(readRes.read).toMatchObject({ covers: 'exact', path: join(workspace.defaultRoot(), 'src', 'index.ts') })

    const noteWrite = await runtime.invoke({ id: 'w1', name: 'write', args: { path: notePath, content: '记一条线索' } }, {})
    expect(noteWrite.ok).toBe(true)
    expect((await notes.read()).page?.text).toBe('记一条线索')

    // promptSections + formatRules + tailBlocks 组合产生完整 coding 静态系统前缀与动态尾块
    const baseSections = plugin.promptSections()
    expect(baseSections.map((s) => s.id)).toEqual(['identity', 'conduct', 'tools', 'permission'])
    expect(baseSections.map((s) => s.text).join('\n\n')).toContain('Magic Code')
    expect(plugin.formatRules('SYS', loadedRules)).toContain('始终先查后改')

    const renderedTails = await Promise.all(plugin.tailBlocks.map((fn) => fn()))
    expect(renderedTails.some((block) => block?.includes('## 当前工作树') && block.includes('feat/ext'))).toBe(true)

    // readonlyWorker 时不暴露 background，且 worktree 标记只读
    const roPlugin = ext.createSession({
      session: 's-ro',
      workspace,
      sink,
      stamper,
      readonlyWorker: true,
      enableBackground: true,
      isolation: makeIsolation(({ primaryRoot, activeRoot }) => ({ primaryRoot, activeRoot, git: null })),
    })
    expect(roPlugin.tools.map((t) => t.spec.name)).toEqual(['exec', 'read', 'write', 'edit', 'grep', 'glob', 'ls', 'worktree'])
    expect(roPlugin.tools.find((t) => t.spec.name === 'worktree')?.spec.readOnly).toBe(true)

    await plugin.close?.()
    await roPlugin.close?.()
  })

  test('cancelBackgroundWait 清理内部 waiting 状态并通知视图更新', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-coding-ext-iso-'))
    dirs.push(root)
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 'iso' })
    const workspace = createCodingExtension().workspace.create({ roots: [root] })

    const fakeRuns = {
      async start() { return { ok: true as const, id: 'bg-1', outputPath: '/virtual/bg-1.log' } },
      async adopt() { return { ok: false as const, reason: 'unused' } },
      running: () => [],
      stop: async () => ({ ok: true as const, note: 'ok' }),
    }
    const views: { waiting: readonly string[] }[] = []
    const extFake = createCodingExtension({ backgroundRuns: fakeRuns })
    const p1 = extFake.createSession({
      session: 's-wait',
      workspace,
      sink,
      stamper,
      enableBackground: true,
      backgroundStateChanged: (view) => views.push({ waiting: view.waiting }),
    })
    const bgTool = p1.tools.find((t) => t.spec.name === 'background')!
    const execTool = p1.tools.find((t) => t.spec.name === 'exec')!
    await execTool.run({ command: 'sleep 10', description: '启动', background: true, timeoutMs: null }, {
      signal: undefined,
      onOutput: undefined,
      extensions: { 'coding.sandbox': { sessionCwd: () => root, exec: async () => { throw new Error('unused') }, read: async () => { throw new Error('unused') }, write: async () => {}, list: async () => [], match: async () => [] }, ...((await p1.toolExtension.prepare?.({ call: { id: '1', name: 'exec', args: { command: 'sleep 10', description: '启动', background: true } }, definition: execTool, callRef: 1, opts: {} }))?.context ?? {}) },
    })
    await bgTool.run({ action: 'wait', ids: ['bg-1'] }, {
      signal: undefined,
      onOutput: undefined,
      extensions: { ...((await p1.toolExtension.prepare?.({ call: { id: '2', name: 'background', args: { action: 'wait', ids: ['bg-1'] } }, definition: bgTool, callRef: 2, opts: {} }))?.context ?? {}) },
    })
    expect(views.at(-1)?.waiting).toEqual(['s-wait'])
    p1.cancelBackgroundWait?.()
    expect(views.at(-1)?.waiting).toEqual([])
    await p1.close?.()
  })

  test('worktree host 传递 session 作为 workRoot，remove 默认 target 仍为活跃目录', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-coding-ext-wt-'))
    const wtDir = join(root, 'wt-active')
    mkdirSync(wtDir, { recursive: true })
    const realWtDir = realpathSync(wtDir)
    dirs.push(root)
    const workspace = createCodingExtension().workspace.create({ roots: [root] })
    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 's-wt' })

    const calls: Array<{ op: string; workRoot: string; target?: string }> = []
    const isolation: WorkspaceIsolation = {
      reconcileSession: async ({ primaryRoot }) => ({ activeRoot: primaryRoot, worktreeId: null, git: null }),
      list: async ({ primaryRoot, activeRoot }) => ({
        primaryRoot,
        activeRoot,
        activeWorktreeId: null,
        multiRepo: false,
        repos: [],
        worktrees: [],
      }),
      create: async (input) => {
        calls.push({ op: 'create', workRoot: input.workRoot })
        return { ok: true, activeRoot: wtDir }
      },
      switchTo: async (input) => {
        calls.push({ op: 'switch', workRoot: input.workRoot, target: input.target })
        return { ok: true, activeRoot: wtDir }
      },
      leave: async (input) => {
        calls.push({ op: 'leave', workRoot: input.workRoot })
        return { ok: true, activeRoot: input.primaryRoot }
      },
      remove: async (input) => {
        calls.push({ op: 'remove', workRoot: input.workRoot, target: input.target })
        return { ok: true, activeRoot: input.primaryRoot }
      },
      promptInfo: ({ primaryRoot, activeRoot }) => ({ primaryRoot, activeRoot, git: null }),
    }

    const plugin = createCodingExtension().createSession({
      session: 's-wt',
      workspace,
      sink,
      stamper,
      activeWorktreeRoot: wtDir,
      isolation,
    })
    const tool = plugin.tools.find(t => t.spec.name === 'worktree')!
    const ctx = {} as Parameters<typeof tool.run>[1]
    await tool.run(tool.prepare({ action: 'create', branch: 'feat/a' }), ctx)
    await tool.run(tool.prepare({ action: 'switch', target: 'feat-a' }), ctx)
    await tool.run(tool.prepare({ action: 'remove' }), ctx)
    await tool.run(tool.prepare({ action: 'leave' }), ctx)

    expect(calls).toEqual([
      { op: 'create', workRoot: 's-wt' },
      { op: 'switch', workRoot: 's-wt', target: 'feat-a' },
      { op: 'remove', workRoot: 's-wt', target: realWtDir },
      { op: 'leave', workRoot: 's-wt' },
    ])
    await plugin.close?.()
  })
})
