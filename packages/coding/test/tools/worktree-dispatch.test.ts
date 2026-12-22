import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createAgentHooks, createToolRuntime } from '@magic/agent-core'
import { createCodingExtension, createCodingToolExtension, defineToolsetV1 } from '@magic/coding'
import { makeFauxSink, makeFauxWorkspace, makeTestStamper } from '../support/faux/index.ts'
import { makeGateHooks, makeToolDeps, ROOT } from './helpers.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('dispatch 活跃基准解析与跨工作树轻提示', () => {
  test('sandbox.resolve 在场时相对路径优先按活跃基准解析，不再依赖 afterExecute', async () => {
    const wtRoot = '/magic/worktrees/proj-123/feat-a'
    const baseDeps = makeToolDeps()
    const sandbox = {
      ...baseDeps.sandbox,
      activeRoot: () => wtRoot,
      sessionCwd: () => wtRoot,
      resolve: (raw: string) => ({
        absolute: isAbsolute(raw) ? resolve(raw) : join(wtRoot, raw),
        identity: null,
      }),
    }
    const extension = createCodingToolExtension({
      sandbox,
      workspace: makeFauxWorkspace({ root: ROOT }),
      gate: baseDeps.gate,
      trashAvailable: false,
    })
    const runtime = createToolRuntime({
      hooks: makeGateHooks(baseDeps.gate, extension),
      sink: baseDeps.sink,
      stamper: baseDeps.stamper,
      blobs: baseDeps.records.blobs,
      tools: defineToolsetV1(),
      extension,
    })

    // 相对路径落到 wtRoot（sandbox.resolve 优先于 workspace.resolve）
    const relWrite = await runtime.invoke({
      id: 'c1',
      name: 'write',
      args: { path: 'src/in-wt.ts', content: 'export const x = 1' },
    }, {})
    expect(relWrite.ok).toBe(true)
    expect(relWrite.output).not.toContain('[提示：')
    expect(baseDeps.sandbox.writes.at(-1)?.path).toBe(join(wtRoot, 'src/in-wt.ts'))
  })

  test('coding.cross-tree-hint 经 afterToolCall 对跨树 write 追加轻提示，活跃工作树内写入不提示', async () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-wt-dispatch-'))
    dirs.push(base)
    const repoDir = join(base, 'repo')
    const wtDir = join(base, 'wt-feat-a')
    const wtGitDir = join(repoDir, '.git', 'worktrees', 'feat-a')
    mkdirSync(join(repoDir, 'src'), { recursive: true })
    mkdirSync(wtGitDir, { recursive: true })
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(wtGitDir, 'HEAD'), 'ref: refs/heads/feat/a\n')
    writeFileSync(join(wtGitDir, 'commondir'), '../..\n')
    writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
    const realRepoDir = realpathSync(repoDir)
    const realWtDir = realpathSync(wtDir)

    const ext = createCodingExtension()
    const workspace = ext.workspace.create({ roots: [repoDir] })
    const plugin = ext.createSession({
      session: 's-wt-dispatch',
      workspace,
      sink: makeFauxSink(),
      stamper: makeTestStamper({ session: 's-wt-dispatch' }),
      activeWorktreeRoot: wtDir,
    })
    const hooks = createAgentHooks()
    plugin.registerHooks!(hooks)
    const writeDef = plugin.tools.find((t) => t.spec.name === 'write')!

    const inWt = await hooks.run('afterToolCall', {
      sessionId: 's-wt-dispatch',
      input: {
        call: { id: 'c1', name: 'write', args: { path: join(realWtDir, 'src/in-wt.ts'), content: 'x' } },
        definition: writeDef,
        callRef: 1,
        targetPath: join(realWtDir, 'src/in-wt.ts'),
        ownNote: false,
      },
      result: { ok: true, output: 'ok' },
    })
    expect(inWt.result.output).toBe('ok')

    const crossWrite = await hooks.run('afterToolCall', {
      sessionId: 's-wt-dispatch',
      input: {
        call: { id: 'c2', name: 'write', args: { path: join(realRepoDir, 'src/a.ts'), content: 'y' } },
        definition: writeDef,
        callRef: 2,
        targetPath: join(realRepoDir, 'src/a.ts'),
        ownNote: false,
      },
      result: { ok: true, output: 'ok' },
    })
    expect(crossWrite.result.output).toContain(`[提示：本次写入落在同仓另一工作树「main」（${realRepoDir}），当前活跃 worktree 为「feat/a」。]`)
    await plugin.close?.()
  })
})
