import { describe, expect, test } from 'bun:test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configureModel, loadConfig, removeProvider, saveProvider } from '../../src/index.ts'
import { magicAt, removeDir, tempDir, writeConfig } from '../support/faux-stage.ts'

const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
const providersOf = (path: string): Record<string, Record<string, unknown>> =>
  readJson(path)['providers'] as Record<string, Record<string, unknown>>

describe('保存连接配置', () => {
  test('自定义协议与认证可保存；改名保留自动协议，清除显式选择不改凭据', async () => {
    const dir = tempDir('magic-save-')
    try {
      const path = join(dir, 'config.json')
      expect(await saveProvider({ path, request: { provider: 'local', baseURL: 'http://127.0.0.1:9000/prefix', protocol: 'responses', auth: 'none' } })).toEqual({ ok: true })
      const local = loadConfig({ path, magic: magicAt(dir) }).config.providers.local!
      expect(local).toMatchObject({ protocol: 'responses', auth: 'none', baseURL: 'http://127.0.0.1:9000/prefix' })
      expect(local.vendor).toBeUndefined()
      await saveProvider({ path, request: { provider: 'official', vendor: 'minimax', apiKey: 'private' } })
      await saveProvider({ path, request: { provider: 'official', name: '工作连接' } })
      expect(providersOf(path).official).not.toHaveProperty('protocol')
      await saveProvider({ path, request: { provider: 'official', protocol: 'messages' } })
      await saveProvider({ path, request: { provider: 'official', protocol: null } })
      expect(providersOf(path).official).toEqual({ vendor: 'minimax', apiKey: 'private', name: '工作连接' })
    } finally { removeDir(dir) }
  })

  test('更换服务地址须重新明确认证，拒绝时保留完整旧配置', async () => {
    const dir = tempDir('magic-save-')
    try {
      const path = join(dir, 'config.json')
      await saveProvider({ path, request: { provider: 'local', baseURL: 'https://first.example/v1', auth: 'bearer', apiKey: 'first-secret' } })
      const before = readFileSync(path, 'utf8')
      expect((await saveProvider({ path, request: { provider: 'local', baseURL: 'https://second.example/v1' } })).ok).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(await saveProvider({ path, request: { provider: 'local', baseURL: 'https://second.example/v1', auth: 'none', apiKey: '' } })).toEqual({ ok: true })
      expect(providersOf(path).local).toEqual({ baseURL: 'https://second.example/v1', auth: 'none' })
    } finally { removeDir(dir) }
  })

  test('首次新建写回可被加载；只改点名字段、空串清空与保留无关项均正常，文件权限 0600', async () => {
    const dir = tempDir('magic-save-')
    try {
      const path = join(dir, 'config.json')
      expect(await saveProvider({ path, request: { provider: 'ds', vendor: 'deepseek', apiKey: 'sk-x' } })).toEqual({ ok: true })
      const loaded = loadConfig({ path, magic: magicAt(dir) })
      expect(loaded.config.providers['ds']).toEqual({ vendor: 'deepseek', apiKey: 'sk-x' })
      expect(loaded.providerId).toBeUndefined()
      expect(statSync(path).mode & 0o777).toBe(0o600)

      writeFileSync(path, JSON.stringify({
        models: { default: { provider: 'a', model: 'm1' }, cantrip: { provider: 'b', model: 'm2' } },
        providers: {
          a: { vendor: 'minimax', baseURL: 'https://a/v1', apiKey: 'sk-secret-a' },
          b: { vendor: 'minimax', baseURL: 'https://b/v1', apiKey: 'sk-secret-b' },
        },
        permissions: { rules: [{ tool: 'read', path: 'src/**', op: 'allow' }] },
        mcp: { servers: { echo: { command: 'echo' } } },
        workspaceRoots: ['/work'],
        customKey: { keep: true },
      }))
      expect(await saveProvider({ path, request: { provider: 'a', name: '我的那条' } })).toEqual({ ok: true })
      expect(providersOf(path)['a']).toEqual({ baseURL: 'https://a/v1', apiKey: 'sk-secret-a', vendor: 'minimax', name: '我的那条' })
      expect(providersOf(path)['b']).toEqual({ baseURL: 'https://b/v1', apiKey: 'sk-secret-b', vendor: 'minimax' })
      expect(readJson(path)['permissions']).toEqual({ rules: [{ tool: 'read', path: 'src/**', op: 'allow' }] })
      expect(readJson(path)['mcp']).toEqual({ servers: { echo: { command: 'echo' } } })
      expect(readJson(path)['workspaceRoots']).toEqual(['/work'])
      expect(readJson(path)['customKey']).toEqual({ keep: true })

      await saveProvider({ path, request: { provider: 'a', name: '', apiKey: '' } })
      const entry = providersOf(path)['a'] ?? {}
      expect('name' in entry).toBe(false)
      expect('apiKey' in entry).toBe(false)
      expect(entry['vendor']).toBe('minimax')
    } finally { removeDir(dir) }
  })
})

describe('拒写保护、移除与模型档位写入', () => {
  test('损坏 JSON、mtime 外部修改均拒写；mtime 一致正常写入', async () => {
    {
      const dir = tempDir('magic-save-')
      try {
        const path = join(dir, 'config.json')
        writeFileSync(path, '{ 这不是 JSON }', 'utf8')
        const outcome = await saveProvider({ path, request: { provider: 'a', vendor: 'deepseek' } })
        expect(outcome.ok).toBe(false)
        expect(outcome.ok === false && outcome.reason).toMatch(/不是合法 JSON/)
        expect(readFileSync(path, 'utf8')).toBe('{ 这不是 JSON }')
      } finally { removeDir(dir) }
    }

    {
      const dir = tempDir('magic-save-')
      try {
        const path = writeConfig(dir, { providers: { a: { vendor: 'deepseek' } } })
        const loaded = loadConfig({ path, magic: magicAt(dir) })
        writeFileSync(path, `${readFileSync(path, 'utf8')}\n`, 'utf8')
        const rejected = await saveProvider({ path, expectedStamp: loaded.stamp, request: { provider: 'b', vendor: 'deepseek' } })
        expect(rejected.ok).toBe(false)
        expect(rejected.ok === false && rejected.reason).toMatch(/已被修改/)

        const fresh = loadConfig({ path, magic: magicAt(dir) })
        expect(await saveProvider({ path, expectedStamp: fresh.stamp, request: { provider: 'a', name: '改个名' } })).toEqual({ ok: true })
      } finally { removeDir(dir) }
    }
  })

  test('引用检查与移除/档位映射互不串扰', async () => {
    const dir = tempDir('magic-save-')
    try {
      const path = writeConfig(dir, { models: { default: { provider: 'a', model: 'm1' }, spell: { provider: 'b', model: 'm2' } }, providers: { a: { vendor: 'deepseek' }, b: { vendor: 'minimax' } } })
      const before = readFileSync(path, 'utf8')
      expect((await removeProvider({ path, provider: 'a' })).ok).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(before)

      writeFileSync(path, JSON.stringify({ ...readJson(path), models: { spell: { provider: 'b', model: 'm2' } } }))
      expect(await removeProvider({ path, provider: 'a' })).toEqual({ ok: true })
      expect(Object.keys(providersOf(path))).toEqual(['b'])
      expect(readJson(path)['models']).toEqual({ spell: { provider: 'b', model: 'm2' } })

      const refused = await removeProvider({ path, provider: 'nope' })
      expect(refused.ok).toBe(false)
      expect(refused.ok === false && refused.reason).toMatch(/没有「nope」这条连接/)

      await configureModel({ path, request: { choice: 'cantrip', provider: 'b', model: 'main' } })
      expect(readJson(path)['models']).toEqual({ cantrip: { provider: 'b', model: 'main' }, spell: { provider: 'b', model: 'm2' } })
      expect(providersOf(path)['b']).toEqual({ vendor: 'minimax' })
      expect(readJson(path)['webFetch']).toBeUndefined()

      expect((await configureModel({ path, request: { choice: 'spell', provider: 'ghost', model: 'raw' } })).ok).toBe(false)

      writeFileSync(path, JSON.stringify({ models: {}, providers: { only: { vendor: 'deepseek' } } }))
      expect(await removeProvider({ path, provider: 'only' })).toEqual({ ok: true })
      expect(readJson(path)).toEqual({ providers: {}, models: {} })
      const reloaded = loadConfig({ path, magic: magicAt(dir) })
      expect(reloaded.providerId).toBeUndefined()
      expect(Object.keys(reloaded.config.providers)).toEqual([])
    } finally { removeDir(dir) }
  })
})
