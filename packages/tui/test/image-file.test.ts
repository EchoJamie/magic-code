import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IMAGE_DIR, saveImageFile } from '../src/index.ts'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])

function clean(paths: readonly string[]): void {
  for (const path of paths) {
    try {
      rmSync(path)
    } catch {
      // ignore missing file
    }
  }
}

describe('导出原图：落盘命名、目录隔离与原子写出', () => {
  test('成功返回临时目录下唯一路径且字节一致', async () => {
    const saved = await saveImageFile({ name: '报错截图.png', mime: 'image/png', bytes: PNG })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    try {
      expect(existsSync(saved.path)).toBe(true)
      expect(new Uint8Array(readFileSync(saved.path))).toEqual(PNG)
      expect(saved.path.startsWith(join(tmpdir(), IMAGE_DIR))).toBe(true)
      expect(saved.path).toContain('报错截图')
      expect(saved.path.endsWith('.png')).toBe(true)
    } finally {
      clean([saved.path])
    }
  })

  test('同一张图导两次得两条路，绝不覆盖前一份', async () => {
    const first = await saveImageFile({ name: 'same.png', mime: 'image/png', bytes: PNG })
    const second = await saveImageFile({ name: 'same.png', mime: 'image/png', bytes: PNG })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    try {
      expect(second.path).not.toBe(first.path)
      expect(existsSync(first.path)).toBe(true)
      expect(new Uint8Array(readFileSync(first.path))).toEqual(PNG)
    } finally {
      clean([first.path, second.path])
    }
  })

  test('文件名中的路径分隔符与 .. 被清洗；无扩展名按 MIME 补全', async () => {
    const trav = await saveImageFile({ name: '../../../.ssh/authorized_keys', mime: 'image/png', bytes: PNG })
    expect(trav.ok).toBe(true)
    if (trav.ok) {
      try {
        expect(trav.path.startsWith(join(tmpdir(), IMAGE_DIR) + '/')).toBe(true)
        expect(trav.path).not.toContain('..')
        expect(trav.path).toContain('authorized_keys')
      } finally {
        clean([trav.path])
      }
    }

    const noExt = await saveImageFile({ name: '剪贴板', mime: 'image/jpeg', bytes: PNG })
    expect(noExt.ok).toBe(true)
    if (noExt.ok) {
      try {
        expect(noExt.path.endsWith('.jpg')).toBe(true)
      } finally {
        clean([noExt.path])
      }
    }
  })

  test('原子导出成功或失败均不遗留 .tmp 临时文件且不覆盖已有文件', async () => {
    const isolatedTmp = mkdtempSync(join(tmpdir(), 'magic-image-export-'))
    const prevTmpdir = process.env.TMPDIR
    process.env.TMPDIR = isolatedTmp
    const exportDir = join(isolatedTmp, IMAGE_DIR)
    try {
      const okRes = await saveImageFile({ name: 'shot.png', mime: 'image/png', bytes: PNG })
      expect(okRes.ok).toBe(true)
      if (!okRes.ok) return
      expect(readdirSync(exportDir).filter(name => name.endsWith('.tmp'))).toEqual([])

      const existing = join(exportDir, 'sentinel.png')
      writeFileSync(existing, new Uint8Array([9, 9, 9]))
      chmodSync(exportDir, 0o500)
      try {
        const denied = await saveImageFile({ name: 'denied.png', mime: 'image/png', bytes: PNG })
        expect(denied.ok).toBe(false)
        expect(readdirSync(exportDir).filter(name => name.endsWith('.tmp'))).toEqual([])
        expect(new Uint8Array(readFileSync(existing))).toEqual(new Uint8Array([9, 9, 9]))
      } finally {
        chmodSync(exportDir, 0o700)
      }
    } finally {
      process.env.TMPDIR = prevTmpdir
      rmSync(isolatedTmp, { recursive: true, force: true })
    }
  })
})
