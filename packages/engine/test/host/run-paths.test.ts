import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeDataDir, runPathsOf } from '../../src/index.ts'
import { removeDir } from '../support/faux-stage.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

describe('运行路径与 dataDir 规范化', () => {
  test('软链接、尾随斜杠与上级片段归一，且未创建的深层路径保持同一身份', () => {
    const root = mkdtempSync('/tmp/magic-run-norm-')
    cleanups.push(() => removeDir(root))
    const home = join(root, 'home')
    const base = join(root, 'base')
    const tmp = join(root, 'tmp')
    for (const dir of [home, base, tmp]) mkdirSync(dir, { recursive: true })

    const real = normalizeDataDir(base)
    expect(normalizeDataDir(`${base}/`)).toBe(real)
    expect(normalizeDataDir(join(base, '..', 'base'))).toBe(real)
    expect(normalizeDataDir(join(base, 'not-yet', '..'))).toBe(real)
    expect(normalizeDataDir(join(base, 'deep', 'deeper'))).toBe(join(real, 'deep', 'deeper'))

    const one = runPathsOf({ home, base }, tmp)
    const two = runPathsOf({ home, base: `${base}/` }, tmp)
    expect(one.socket).toBe(two.socket)
  })

  test('长短别名与 .magic 符号链接共用运行目录，首次未建目录保持一致', () => {
    const root = mkdtempSync('/tmp/magic-run-alias-')
    cleanups.push(() => removeDir(root))
    const real = join(root, 'store')
    mkdirSync(real)
    const longAlias = join(root, 'alias-' + 'x'.repeat(150))
    const selected = join(root, '.magic')
    symlinkSync(real, longAlias, 'dir')
    symlinkSync(real, selected, 'dir')

    const expected = runPathsOf({ home: root, base: real }, root)
    expect(expected.dir.startsWith(normalizeDataDir(real) + '/run/')).toBe(true)
    for (const base of [longAlias, selected, `${real}/`, normalizeDataDir(real)]) {
      expect(runPathsOf({ home: root, base }, root)).toEqual(expected)
    }

    const pending = join(real, 'first', '.magic')
    const before = runPathsOf({ home: root, base: pending }, root)
    expect(existsSync(pending)).toBe(false)
    expect(runPathsOf({ home: root, base: join(longAlias, 'first', '.magic') }, root)).toEqual(before)
    mkdirSync(pending, { recursive: true })
    expect(runPathsOf({ home: root, base: pending }, root)).toEqual(before)
    expect(runPathsOf({ home: root, base: join(real, 'other', '.magic') }, root)).not.toEqual(before)
  })

  test('/var 与 /private/var 的首次目录共用同一运行身份', () => {
    if (process.platform !== 'darwin') return
    const root = mkdtempSync('/var/tmp/magic-run-var-')
    cleanups.push(() => removeDir(root))
    const base = join(root, 'first', '.magic')
    const canonical = `/private${base}`
    const paths = runPathsOf({ home: root, base }, '/tmp')
    expect(runPathsOf({ home: root, base: canonical }, '/tmp')).toEqual(paths)
    mkdirSync(base, { recursive: true })
    expect(runPathsOf({ home: root, base }, '/tmp')).toEqual(paths)
  })

  test('实体路径过长回退临时目录时，所有别名选定同一短运行目录', () => {
    const root = mkdtempSync('/tmp/magic-run-long-')
    cleanups.push(() => removeDir(root))
    const base = join(root, 'deep-' + 'x'.repeat(140), '.magic')
    mkdirSync(base, { recursive: true })
    const alias = join(root, 'short')
    symlinkSync(base, alias, 'dir')
    const canonical = runPathsOf({ home: root, base }, root)
    expect(canonical.dir.startsWith(join(root, 'magic-run-'))).toBe(true)
    expect(runPathsOf({ home: root, base: alias }, root)).toEqual(canonical)
  })
})
