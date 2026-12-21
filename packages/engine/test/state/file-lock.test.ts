/**
 * 文件锁契约：残留 0 字节/坏正文锁不阻塞、重复释放幂等、同进程并发互斥、路径规范化与同步数据锁重入。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDataLock } from '../../src/data/bootstrap.ts'
import { FileLockTimeoutError, acquireFileLock, acquireFileLockSync } from '../../src/state/file-lock.ts'

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('统一文件锁恢复与幂等性', () => {
  test('未持有的 0 字节或损坏锁文件不阻塞获取，释放后被清理', async () => {
    const dir = tempDir('magic-file-lock-')
    try {
      const target = join(dir, 'config.json')
      const lockPath = `${target}.lock`
      const past = (Date.now() - 20_000) / 1000
      for (const content of ['', '{ broken json', '{"pid":999999}']) {
        writeFileSync(lockPath, content)
        utimesSync(lockPath, past, past)
        const held = await acquireFileLock(target, { waitMs: 100, canonical: false })
        held.release()
        expect(existsSync(lockPath)).toBe(false)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('重复 release 幂等且不会误删后续持有者的锁文件', async () => {
    const dir = tempDir('magic-file-lock-double-')
    try {
      const target = join(dir, 'config.json')
      const lockPath = `${target}.lock`
      const first = await acquireFileLock(target, { waitMs: 100, canonical: false })
      first.release()
      const second = await acquireFileLock(target, { waitMs: 100, canonical: false })
      try {
        first.release()
        expect(existsSync(lockPath)).toBe(true)
        await expect(acquireFileLock(target, { waitMs: 30, canonical: false })).rejects.toThrow(FileLockTimeoutError)
      } finally {
        second.release()
      }
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('规范化路径让目录别名共享同一把锁', async () => {
    const root = tempDir('magic-file-lock-canon-')
    try {
      const realDir = join(root, 'real')
      const aliasDir = join(root, 'alias')
      mkdirSync(realDir, { recursive: true })
      symlinkSync(realDir, aliasDir, 'dir')
      const realFile = join(realDir, 'config.json')
      const aliasFile = join(aliasDir, 'config.json')
      writeFileSync(realFile, '{}')

      const held = await acquireFileLock(realFile, { waitMs: 100 })
      try {
        await expect(acquireFileLock(aliasFile, { waitMs: 30 })).rejects.toThrow(FileLockTimeoutError)
      } finally {
        held.release()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('同路径并发获取严格互斥且收尾不留锁文件', async () => {
    const dir = tempDir('magic-file-lock-race-')
    try {
      const target = join(dir, 'shared.json')
      let active = 0
      let maxActive = 0
      const workers = Array.from({ length: 8 }, async () => {
        const held = await acquireFileLock(target, { waitMs: 500, canonical: false })
        try {
          active += 1
          maxActive = Math.max(maxActive, active)
          await new Promise((resolve) => setTimeout(resolve, 2))
        } finally {
          active -= 1
          held.release()
        }
      })
      await Promise.all(workers)
      expect(maxActive).toBe(1)
      expect(existsSync(`${target}.lock`)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('同步锁与 acquireDataLock 支持残留恢复、互斥与可重入幂等释放', () => {
    const dir = tempDir('magic-data-lock-')
    try {
      const syncTarget = join(dir, 'sync.json')
      const past = (Date.now() - 20_000) / 1000
      writeFileSync(`${syncTarget}.lock`, '')
      utimesSync(`${syncTarget}.lock`, past, past)
      const first = acquireFileLockSync(syncTarget, { waitMs: 100, canonical: false })
      first.release()
      const second = acquireFileLockSync(syncTarget, { waitMs: 100, canonical: false })
      try {
        first.release()
        expect(() => acquireFileLockSync(syncTarget, { waitMs: 20, canonical: false })).toThrow(FileLockTimeoutError)
      } finally {
        second.release()
      }
      expect(existsSync(`${syncTarget}.lock`)).toBe(false)

      const dataDir = join(dir, 'data')
      mkdirSync(dataDir, { recursive: true })
      const recordsLock = join(dataDir, '.records.lock')
      writeFileSync(recordsLock, '')
      utimesSync(recordsLock, past, past)

      const outer = acquireDataLock(dataDir)
      const inner = acquireDataLock(dataDir)
      inner()
      inner()
      expect(existsSync(recordsLock)).toBe(true)
      outer()
      expect(existsSync(recordsLock)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
