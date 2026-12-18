import { describe, expect, test } from 'bun:test'
import { isAbsolute, join, resolve } from 'node:path'
import { createToolRuntime } from '@magic/agent-core'
import { createCodingToolExtension, defineToolsetV1 } from '@magic/coding'
import { makeFauxWorkspace } from '../support/faux/index.ts'
import { execCall, makeToolDeps, ROOT } from './helpers.ts'

describe('dispatch 活跃基准解析与跨工作树轻提示', () => {
  test('sandbox.resolve 在场时相对路径优先按活跃基准解析，写入与 exec 跨树仅附轻提示不拦截', async () => {
    const wtRoot = '/magic/worktrees/proj-123/feat-a'
    const baseDeps = makeToolDeps({
      exec: {
        'touch other': { ok: true, exit: 0, stdout: 'ran', stderr: '' },
      },
    })
    let currentCwd = wtRoot
    const sandbox = {
      ...baseDeps.sandbox,
      activeRoot: () => wtRoot,
      sessionCwd: () => currentCwd,
      resolve: (raw: string) => ({
        absolute: isAbsolute(raw) ? resolve(raw) : join(wtRoot, raw),
        identity: null,
      }),
    }
    const runtime = createToolRuntime({
      gate: baseDeps.gate,
      sink: baseDeps.sink,
      stamper: baseDeps.stamper,
      blobs: baseDeps.records.blobs,
      tools: defineToolsetV1(),
      extension: createCodingToolExtension({
        sandbox,
        workspace: makeFauxWorkspace({ root: ROOT }),
        gate: baseDeps.gate,
        trashAvailable: false,
        crossTreeHint: (info) => {
          if (info.tool === 'write' && info.targetPath === join(ROOT, 'src/a.ts')) {
            return '[提示：本次写入落在同仓另一工作树「main」（/work/proj），当前活跃 worktree 为「feat/a」。]'
          }
          if (info.tool === 'exec' && info.execCwd === ROOT) {
            return '[提示：本次命令工作目录位于同仓另一工作树「main」（/work/proj），当前活跃 worktree 为「feat/a」。]'
          }
          return undefined
        },
      }),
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

    // 显式绝对路径写回 Primary：照常成功，尾部附轻提示
    const crossWrite = await runtime.invoke({
      id: 'c2',
      name: 'write',
      args: { path: join(ROOT, 'src/a.ts'), content: 'export const y = 2' },
    }, {})
    expect(crossWrite.ok).toBe(true)
    expect(crossWrite.output).toContain('[提示：本次写入落在同仓另一工作树「main」（/work/proj），当前活跃 worktree 为「feat/a」。]')

    // exec 跑完后停在 Primary：照常成功，尾部附轻提示
    currentCwd = ROOT
    const crossExec = await runtime.invoke(execCall('touch other', 'c3'), {})
    expect(crossExec.ok).toBe(true)
    expect(crossExec.output).toContain('[提示：本次命令工作目录位于同仓另一工作树「main」（/work/proj），当前活跃 worktree 为「feat/a」。]')
  })
})
