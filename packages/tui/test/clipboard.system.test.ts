/**
 * 剪贴板系统命令取图（pngpaste / osascript PATH 桩进程调用边界）。
 */

import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readClipboardImage } from '../src/clipboard.ts'

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

function stubBin(commands: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tui-clip-stub-'))
  for (const [name, script] of Object.entries(commands)) {
    const file = join(dir, name)
    writeFileSync(file, script, 'utf8')
    chmodSync(file, 0o755)
  }
  return dir
}

async function withStubs<T>(dir: string, body: () => Promise<T>): Promise<T> {
  const before = process.env.PATH
  process.env.PATH = `${dir}:${before ?? ''}`
  try {
    return await body()
  } finally {
    process.env.PATH = before
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('readClipboardImage 系统命令取图', () => {
  test('pngpaste 在则优先走之并返回精确字节；失败走 osascript 分档报错', async () => {
    const payload = Buffer.concat([Buffer.from(PNG), Buffer.from('CLIPMARK')])
    const bin1 = stubBin({ pngpaste: '#!/bin/sh\ncat "$(dirname "$0")/payload.bin"\n' })
    writeFileSync(join(bin1, 'payload.bin'), payload)
    const got1 = await withStubs(bin1, () => readClipboardImage())
    expect(got1.ok).toBe(true)
    if (got1.ok) expect(Buffer.from(got1.bytes).equals(payload)).toBe(true)

    const bin2 = stubBin({ pngpaste: '#!/bin/sh\nexit 1\n', osascript: '#!/bin/sh\necho EMPTY\n' })
    const got2 = await withStubs(bin2, () => readClipboardImage())
    expect(got2.ok).toBe(false)
    if (!got2.ok) expect(got2.reason).toContain('剪贴板是空的')

    const bin3 = stubBin({ pngpaste: '#!/bin/sh\nexit 1\n', osascript: '#!/bin/sh\necho NOIMAGE:4\n' })
    const got3 = await withStubs(bin3, () => readClipboardImage())
    expect(got3.ok).toBe(false)
    if (!got3.ok) expect(got3.reason).toContain('只有文字或文件那一类')

    const bin4 = mkdtempSync(join(tmpdir(), 'tui-clip-stub-'))
    mkdirSync(join(bin4, 'osascript'))
    const before = process.env.PATH
    process.env.PATH = bin4
    try {
      const got4 = await readClipboardImage()
      expect(got4.ok).toBe(false)
      if (!got4.ok) {
        expect(got4.reason).toContain('osascript')
        expect(got4.reason).toContain('远端')
      }
    } finally {
      process.env.PATH = before
      rmSync(bin4, { recursive: true, force: true })
    }
  })
})
