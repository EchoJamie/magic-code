import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMaterials } from '../../src/resources/materials.ts'
import { createWorkspaceService } from '../../src/resources/workspace.ts'

function materialsAt(root: string) {
  return createMaterials({ workspace: createWorkspaceService({ roots: [root] }) })
}

describe('FIFO 命名管道拒绝（系统边界）', () => {
  test('工作区内 FIFO 即拒且不进候选，避免 open 阻塞', async () => {
    const sand = mkdtempSync(join(tmpdir(), 'magic-materials-fifo-'))
    try {
      const path = join(sand, 'pipe')
      execFileSync('mkfifo', [path])

      const materials = materialsAt(sand)
      const read = await materials.load([{ kind: 'file', source: path }])
      expect(read.ok).toBe(false)
      if (read.ok) return
      expect(read.reason).toContain('不是普通文件')
      expect((await materials.candidates('pipe', 30)).rows).toEqual([])
    } finally {
      rmSync(sand, { recursive: true, force: true })
    }
  })

  test('工作区外 FIFO 同样拒绝列举和读取', async () => {
    const sand = mkdtempSync(join(tmpdir(), 'magic-materials-fifo-'))
    const outside = mkdtempSync(join(tmpdir(), 'magic-out-fifo-'))
    try {
      const pipe = join(outside, 'pipe')
      execFileSync('mkfifo', [pipe])
      const materials = materialsAt(sand)

      const fifo = await materials.candidates(pipe, 30)
      expect(fifo.rows).toEqual([])
      expect(fifo.note).toContain('普通文本文件')

      const read = await materials.load([{ kind: 'file', source: pipe, external: true }])
      expect(read.ok).toBe(false)
      if (!read.ok) expect(read.reason).toContain('不是普通文件')
    } finally {
      rmSync(sand, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
