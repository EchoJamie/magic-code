import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CompanionResult, CompanionSettings } from '@magic/protocol'

const homes: string[] = []
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true })
})

function offlineSettings() {
  const home = mkdtempSync(join(tmpdir(), 'magic-offline-'))
  homes.push(home)
  mkdirSync(join(home, '.magic'))
  return async (message: CompanionSettings) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/engine.ts'), 'settings', '--home', home, '--stdin'], {
      env: { HOME: home, PATH: process.env.PATH }, stdin: new Blob([JSON.stringify(message)]), stdout: 'pipe',
    })
    const output = await new Response(child.stdout).text()
    const result = JSON.parse(output) as CompanionResult
    expect(await child.exited).toBe(result.error ? 1 : 0)
    expect(result).toMatchObject({ t: 'companion.result', request: message.request })
    expect(output).not.toContain('fake-private-value')
    return result
  }
}

test('停机时通过标准输入保存配置，保留并发写入且不回显凭据', async () => {
  const request = offlineSettings()
  const read = await request({ t: 'companion.settings.read', request: 'read' })
  expect(read.snapshot?.stamp).toBeNull()
  const save = await request({
    t: 'companion.settings.apply', request: 'save', stamp: read.snapshot!.stamp,
    action: { type: 'provider.save', provider: 'demo', protocol: 'responses', baseURL: 'https://example.invalid/v1', apiKey: 'fake-private-value' },
  })
  expect(save.error).toBeUndefined()
  expect(save.snapshot?.configuration.providers).toMatchObject({ demo: { keyConfigured: true } })
  const stale = await request({ t: 'companion.settings.apply', request: 'stale', stamp: null, action: { type: 'provider.remove', provider: 'demo' } })
  expect(stale.error).toContain('重新读取')
  expect(readFileSync(save.snapshot!.configPath, 'utf8')).toContain('fake-private-value')
})

test('停机时读取配置错误及文件指纹，修正错误字段保留其余内容，坏 JSON 不覆盖', async () => {
  const request = offlineSettings()
  const first = await request({ t: 'companion.settings.read', request: 'initial' })
  const path = first.snapshot!.configPath
  writeFileSync(path, JSON.stringify({ defaultTier: 'bad', untouched: 42 }))
  const broken = await request({ t: 'companion.settings.read', request: 'broken' })
  expect(broken.error).toContain('defaultTier')
  expect(broken.snapshot?.configPath).toBe(path)
  expect(broken.snapshot?.stamp).toBeString()
  const action = { type: 'model.defaultTier', tier: 'spell' } as const
  const repaired = await request({ t: 'companion.settings.apply', request: 'repair', stamp: broken.snapshot!.stamp, action })
  expect(repaired.error).toBeUndefined()
  expect(repaired.snapshot?.configuration.defaultTier).toBe('spell')
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ defaultTier: 'spell', untouched: 42 })

  const truncated = '{"apiKey":"fake-private-value",'
  writeFileSync(path, truncated)
  const malformed = await request({ t: 'companion.settings.read', request: 'malformed' })
  expect(malformed.error).toContain('合法 JSON')
  const failed = await request({ t: 'companion.settings.apply', request: 'blocked', stamp: malformed.snapshot!.stamp, action })
  expect(failed.error).toContain('合法 JSON')
  expect(readFileSync(path, 'utf8')).toBe(truncated)
})
