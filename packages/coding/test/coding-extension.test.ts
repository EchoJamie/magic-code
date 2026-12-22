import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorktreePromptInfo } from '@magic/protocol'
import {
  CROSS_TREE_HINT_HOOK_ORDER,
  MECHANISM_WAIT_HOOK_ORDER,
  OUTPUT_CANCELED_BEFORE_RUN,
  PERMISSION_GATE_HOOK_ORDER,
  createAgentHooks,
  createToolRuntime,
  createWorkingNotes,
  type EngineCodingExtension,
  type ToolDefinition,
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

    // 工具运行时接上 plugin.toolExtension 与 plugin.registerHooks 后，可执行 read 读取工作区文件与写入/编辑自有笔记
    const sessionHooks = createAgentHooks()
    plugin.registerHooks!(sessionHooks)
    const runtime = createToolRuntime({
      hooks: sessionHooks,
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

  test('registerHooks 注册全部 5 个内置钩子，覆盖权限闸门/ownNote/跨树提示/尾块/后台等待/会话关闭', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-coding-hooks-'))
    dirs.push(base)
    const repoDir = join(base, 'repo')
    const wtDir = join(base, 'wt-feat')
    const wtGitDir = join(repoDir, '.git', 'worktrees', 'feat')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    mkdirSync(wtGitDir, { recursive: true })
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/hooks\n')
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
    const realRepoDir = realpathSync(repoDir)

    const notes = createWorkingNotes(join(base, '.magic-notes'), 's-hooks')
    let activeRuns: Array<{
      readonly id: string
      readonly command: string
      readonly outputPath: string
      readonly startedAt: number
      readonly state: 'running'
    }> = []
    const fakeRuns = {
      async start() {
        const run = {
          id: 'bg-1',
          command: 'sleep 10',
          outputPath: '/virtual/bg-1.log',
          startedAt: 1,
          state: 'running' as const,
        }
        activeRuns = [run]
        return { ok: true as const, id: run.id, outputPath: run.outputPath }
      },
      async adopt() {
        return { ok: false as const, reason: 'unused' }
      },
      running: () => activeRuns,
      stop: async () => ({ ok: true as const, note: 'ok' }),
    }

    const sink = makeFauxSink()
    const stamper = makeTestStamper({ session: 's-hooks' })
    const ext = createCodingExtension({ backgroundRuns: fakeRuns, trashAvailable: false })
    const workspace = ext.workspace.create({ roots: [repoDir] })
    const plugin = ext.createSession({
      session: 's-hooks',
      workspace,
      sink,
      stamper,
      notes,
      activeWorktreeRoot: wtDir,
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
          repoName: 'repo',
          branch: 'feat/hooks',
          isWorktree: true,
          isSubmodule: false,
        },
      })),
    })

    const hooks = createAgentHooks()
    expect(plugin.registerHooks).toBeDefined()
    plugin.registerHooks!(hooks)

    expect(hooks.has('beforeToolCall')).toBe(true)
    expect(hooks.has('afterToolCall')).toBe(true)
    expect(hooks.has('beforeModelCall')).toBe(true)
    expect(hooks.has('beforeIdle')).toBe(true)
    expect(hooks.has('onSessionClose')).toBe(true)

    const beforeToolList = hooks.registry.list('beforeToolCall')
    expect(beforeToolList.map((h) => [h.id, h.tier, h.order])).toEqual([
      ['coding.permission-gate', 'builtin', PERMISSION_GATE_HOOK_ORDER],
    ])
    expect(PERMISSION_GATE_HOOK_ORDER).toBe(-1000)

    const afterToolList = hooks.registry.list('afterToolCall')
    expect(afterToolList.map((h) => [h.id, h.tier, h.order])).toEqual([
      ['coding.cross-tree-hint', 'builtin', CROSS_TREE_HINT_HOOK_ORDER],
    ])

    const beforeIdleList = hooks.registry.list('beforeIdle')
    expect(beforeIdleList.map((h) => [h.id, h.tier, h.order])).toEqual([
      ['coding.background-wait', 'builtin', MECHANISM_WAIT_HOOK_ORDER],
    ])

    const dummyDef = plugin.tools.find((t) => t.spec.name === 'exec')!
    const writeDef = plugin.tools.find((t) => t.spec.name === 'write')!
    const permCtx = plugin.toolExtension.permissionContext!()

    // 下游 beforeToolCall 钩子在禁止清单拦截后绝不被调用
    let downstreamCalled = 0
    hooks.register('beforeToolCall', {
      id: 'ext.observer',
      tier: 'extension',
      order: 0,
      run() {
        downstreamCalled += 1
        return { action: 'continue' }
      },
    })

    const rmCtx = await hooks.run('beforeToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'c-rm', name: 'exec', args: { command: 'rm -rf tmp', description: '删除' } },
        definition: dummyDef,
        callRef: 1,
        ownNote: false,
        permissionContext: permCtx,
      },
      result: undefined,
    })
    expect(rmCtx.status).toBe('rejected')
    expect(rmCtx.rejection?.reason).toContain('rm')
    expect(rmCtx.rejection?.reason).toContain('trash')
    expect(downstreamCalled).toBe(0)

    const suCtx = await hooks.run('beforeToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'c-su', name: 'exec', args: { command: 'su - root', description: '切用户' } },
        definition: dummyDef,
        callRef: 2,
        ownNote: false,
        permissionContext: permCtx,
      },
      result: undefined,
    })
    expect(suCtx.status).toBe('rejected')
    expect(suCtx.rejection?.reason).toContain('su')
    expect(downstreamCalled).toBe(0)

    // toolExtension.prepare 对自有笔记返回 ownNote: true，不再输出 skipGate 或 afterExecute
    const notePath = join(notes.directory, 'MEMORY.md')
    const preparedNote = await plugin.toolExtension.prepare!({
      call: { id: 'c-note', name: 'write', args: { path: notePath, content: 'hi' } },
      definition: writeDef,
      callRef: 3,
      opts: {},
    })
    expect(preparedNote?.ownNote).toBe(true)
    expect('skipGate' in (preparedNote ?? {})).toBe(false)
    expect('afterExecute' in (preparedNote ?? {})).toBe(false)

    // 不依赖 skipGate，全部 ownNote 文件工具经 coding.permission-gate 均被放行
    for (const toolName of ['read', 'write', 'edit', 'ls', 'grep', 'glob'] as const) {
      const def: ToolDefinition = plugin.tools.find((t) => t.spec.name === toolName)!
      const ctx = await hooks.run('beforeToolCall', {
        sessionId: 's-hooks',
        input: {
          call: { id: `n-${toolName}`, name: toolName, args: { path: notePath } },
          definition: def,
          callRef: 10,
          targetPath: notePath,
          ownNote: true,
          permissionContext: permCtx,
        },
        result: undefined,
      })
      expect(ctx.status).toBe('completed')
    }

    // 取消信号在 beforeToolCall 立即拒绝且不放行下游
    const aborted = new AbortController()
    aborted.abort()
    downstreamCalled = 0
    const canceledCtx = await hooks.run('beforeToolCall', {
      sessionId: 's-hooks',
      signal: aborted.signal,
      input: {
        call: { id: 'c-ls', name: 'exec', args: { command: 'ls', description: '列目录' } },
        definition: dummyDef,
        callRef: 11,
        ownNote: false,
        permissionContext: permCtx,
      },
      result: undefined,
    })
    expect(canceledCtx.status).toBe('rejected')
    expect(canceledCtx.rejection?.reason).toBe(OUTPUT_CANCELED_BEFORE_RUN)
    expect(canceledCtx.rejection?.meta).toEqual({ aborted: true })
    expect(downstreamCalled).toBe(0)

    // afterToolCall 跨树提示：主仓写入追加提示；!ok 或 ownNote 或同树写入跳过
    const crossWrite = await hooks.run('afterToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'a1', name: 'write', args: { path: join(realRepoDir, 'src/a.ts'), content: 'x' } },
        definition: writeDef,
        callRef: 20,
        targetPath: join(realRepoDir, 'src/a.ts'),
        ownNote: false,
      },
      result: { ok: true, output: '已写入' },
    })
    expect(crossWrite.result.output).toContain('已写入\n[提示：本次写入落在同仓另一工作树「main」')
    expect(crossWrite.result.output).toContain('「feat/hooks」')

    const failedWrite = await hooks.run('afterToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'a2', name: 'write', args: { path: join(realRepoDir, 'src/a.ts'), content: 'x' } },
        definition: writeDef,
        callRef: 21,
        targetPath: join(realRepoDir, 'src/a.ts'),
        ownNote: false,
      },
      result: { ok: false, output: '失败' },
    })
    expect(failedWrite.result.output).toBe('失败')

    const ownNoteAfter = await hooks.run('afterToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'a3', name: 'write', args: { path: notePath, content: 'x' } },
        definition: writeDef,
        callRef: 22,
        targetPath: notePath,
        ownNote: true,
      },
      result: { ok: true, output: '已写入' },
    })
    expect(ownNoteAfter.result.output).toBe('已写入')

    // 空输出时直接输出提示，不前导换行；exec 在活跃工作树上不追加跨树提示
    const emptyCrossEdit = await hooks.run('afterToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'a4', name: 'edit', args: { path: join(realRepoDir, 'src/a.ts'), old: 'x', new: 'y' } },
        definition: plugin.tools.find((t) => t.spec.name === 'edit')!,
        callRef: 23,
        targetPath: join(realRepoDir, 'src/a.ts'),
        ownNote: false,
      },
      result: { ok: true, output: '' },
    })
    expect(emptyCrossEdit.result.output.startsWith('[提示：本次写入落在同仓另一工作树「main」')).toBe(true)

    const sameTreeExec = await hooks.run('afterToolCall', {
      sessionId: 's-hooks',
      input: {
        call: { id: 'a5', name: 'exec', args: { command: 'pwd', description: '目录' } },
        definition: dummyDef,
        callRef: 24,
        ownNote: false,
      },
      result: { ok: true, output: wtDir },
    })
    expect(sameTreeExec.result.output).toBe(wtDir)

    // beforeIdle：无后台命令放行；有后台命令后拦截，且 beforeModelCall 追加后台与 worktree 尾块
    const idleEmpty = await hooks.run('beforeIdle', {
      sessionId: 's-hooks',
      input: { session: 's-hooks' },
      result: undefined,
    })
    expect(idleEmpty.status).toBe('completed')

    const execTool = plugin.tools.find((t) => t.spec.name === 'exec')!
    const bgTool = plugin.tools.find((t) => t.spec.name === 'background')!
    const preparedExec = await plugin.toolExtension.prepare!({
      call: { id: 'bg-start', name: 'exec', args: { command: 'sleep 10', description: '启动后台', background: true } },
      definition: execTool,
      callRef: 30,
      opts: {},
    })
    await execTool.run({ command: 'sleep 10', description: '启动后台', background: true, timeoutMs: null }, {
      signal: undefined,
      onOutput: undefined,
      extensions: preparedExec?.context ?? {},
    })

    const idleRunning = await hooks.run('beforeIdle', {
      sessionId: 's-hooks',
      input: { session: 's-hooks' },
      result: undefined,
    })
    expect(idleRunning.status).toBe('rejected')
    expect(idleRunning.rejection?.reason).toBe('background-wait')

    const modelTail = await hooks.run('beforeModelCall', {
      sessionId: 's-hooks',
      input: { session: 's-hooks', staticSystem: 'SYS' },
      result: ['前置尾块'],
    })
    expect(modelTail.result[0]).toBe('前置尾块')
    expect(modelTail.result.some((b) => b.includes('bg-1'))).toBe(true)
    expect(modelTail.result.some((b) => b.includes('## 当前工作树') && b.includes('feat/hooks'))).toBe(true)

    // onSessionClose 置 closed = true，此后 background.wait 被拒绝
    await hooks.run('onSessionClose', {
      sessionId: 's-hooks',
      input: { session: 's-hooks' },
      result: undefined,
    })
    const preparedBg = await plugin.toolExtension.prepare!({
      call: { id: 'bg-wait', name: 'background', args: { action: 'wait', ids: ['bg-1'] } },
      definition: bgTool,
      callRef: 31,
      opts: {},
    })
    const waitAfterClose = await bgTool.run({ action: 'wait', ids: ['bg-1'] }, {
      signal: undefined,
      onOutput: undefined,
      extensions: preparedBg?.context ?? {},
    })
    expect(waitAfterClose.ok).toBe(false)
    expect(waitAfterClose.output).toContain('执行范围已停止')
  })

  test('coding.permission-gate 合并 extOptions.signal 与 ctx.signal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-coding-ext-sig-'))
    dirs.push(root)
    const extController = new AbortController()
    const ext = createCodingExtension({ signal: extController.signal })
    const workspace = ext.workspace.create({ roots: [root] })
    const plugin = ext.createSession({
      session: 's-sig',
      workspace,
      sink: makeFauxSink(),
      stamper: makeTestStamper({ session: 's-sig' }),
    })
    const hooks = createAgentHooks()
    plugin.registerHooks!(hooks)
    extController.abort()

    const ctx = await hooks.run('beforeToolCall', {
      sessionId: 's-sig',
      input: {
        call: { id: 'c1', name: 'exec', args: { command: 'ls', description: '列目录' } },
        definition: plugin.tools.find((t) => t.spec.name === 'exec')!,
        callRef: 1,
        ownNote: false,
        permissionContext: plugin.toolExtension.permissionContext!(),
      },
      result: undefined,
    })
    expect(ctx.status).toBe('rejected')
    expect(ctx.rejection?.reason).toBe(OUTPUT_CANCELED_BEFORE_RUN)
    expect(ctx.rejection?.meta).toEqual({ aborted: true })
    await plugin.close?.()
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
