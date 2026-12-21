import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MagicHome } from '@magic/protocol'
import { createModelConfiguration } from '../../src/assembly/agent-assembly/model-configuration.ts'
import { configStamp, loadConfig } from '../../src/state/index.ts'
import { cacheAccessFor } from '../../src/state/cache-access.ts'
import { createFileModelInfoCache } from '../../src/state/model-cache.ts'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'magic-model-cfg-'))
  const base = join(root, '.magic')
  const home = root
  const magic: MagicHome = { base, home }
  const configPath = join(base, 'config.json')
  const initialConfig = {
    providers: {
      custom: {
        protocol: 'chat-completions',
        baseURL: 'https://old.example/v1',
        apiKey: 'FAKE_KEY',
      },
      keep: {
        protocol: 'chat-completions',
        baseURL: 'https://keep.example/v1',
        apiKey: 'FAKE_KEY',
      },
    },
    models: {
      default: { provider: 'keep', model: 'm-1' },
      cantrip: { provider: 'keep', model: 'm-1' },
      spell: { provider: 'keep', model: 'm-1' },
      arcane: { provider: 'keep', model: 'm-1' },
    },
  }
  mkdirSync(base, { recursive: true })
  writeFileSync(configPath, JSON.stringify(initialConfig, null, 2))
  const loaded = loadConfig({ path: configPath, magic })
  return { root, base, magic, configPath, initialConfig, loaded }
}

describe('model-configuration · 旧范围缓存清理与写入串行化', () => {
  test('syncProviderBook 在切换 providerBook 前按旧范围作废内存缓存且不递归栈溢出', async () => {
    const s = setup()
    try {
      const oldAccess = cacheAccessFor({ vendor: undefined, baseURL: 'https://old.example/v1', protocol: 'chat-completions' })
      const cache = createFileModelInfoCache(s.base)
      await cache.replace({
        provider: 'custom',
        scope: '@https://old.example/v1#chat-completions',
        fetchedAt: 1000,
        models: [{ id: 'old-model' }],
      }, oldAccess)

      const errors: string[] = []
      const cfg = createModelConfiguration({
        loaded: s.loaded,
        magic: s.magic,
        environment: {},
        fetch: async () => Response.json({ object: 'list', data: [] }),
        now: () => 1000,
        onError: (msg) => errors.push(msg),
        onChange: () => {},
      })
      expect(cfg.info.peek('custom').snapshot?.models.map(m => m.id)).toEqual(['old-model'])

      const updated = {
        ...s.initialConfig,
        providers: {
          ...s.initialConfig.providers,
          custom: { ...s.initialConfig.providers.custom, baseURL: 'https://new.example/v1' },
        },
      }
      writeFileSync(s.configPath, JSON.stringify(updated, null, 2))
      await cfg.sync()

      expect(errors).toEqual([])
      expect(cfg.providers.custom?.baseURL).toBe('https://new.example/v1')
      expect(cache.read('custom', oldAccess)).toBeUndefined()
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  })

  test('remove 在删除 providerBook 前对旧范围清理内存与磁盘缓存，且与 save 串行化', async () => {
    const s = setup()
    try {
      const oldAccess = cacheAccessFor({ vendor: undefined, baseURL: 'https://old.example/v1', protocol: 'chat-completions' })
      const cache = createFileModelInfoCache(s.base)
      await cache.replace({
        provider: 'custom',
        scope: '@https://old.example/v1#chat-completions',
        fetchedAt: 1000,
        models: [{ id: 'old-model' }],
      }, oldAccess)

      let fetchStarted!: () => void
      const fetchInFlight = new Promise<void>(resolve => { fetchStarted = resolve })
      let releaseFetch!: (r: Response) => void
      const fetchGate = new Promise<Response>(resolve => { releaseFetch = resolve })

      const cfg = createModelConfiguration({
        loaded: s.loaded,
        magic: s.magic,
        environment: {},
        fetch: async () => {
          fetchStarted()
          return fetchGate
        },
        now: () => 1000,
        onError: () => {},
        onChange: () => {},
      })
      expect(cfg.info.peek('custom').snapshot?.models.map(m => m.id)).toEqual(['old-model'])

      const inflight = cfg.info.refresh('custom')
      await fetchInFlight

      const removePromise = cfg.remove('custom')
      const savePromise = cfg.save({
        type: 'provider.save',
        provider: 'second',
        protocol: 'chat-completions',
        baseURL: 'https://second.example/v1',
        auth: 'none',
      })

      const removed = await removePromise
      const saved = await savePromise
      releaseFetch(Response.json({ object: 'list', data: [{ id: 'stale-model', object: 'model' }] }))
      await inflight

      expect(removed.ok).toBe(true)
      expect(saved.saved).toBe(true)
      expect(cfg.providers.custom).toBeUndefined()
      expect(cfg.providers.second?.baseURL).toBe('https://second.example/v1')
      expect(cache.read('custom', oldAccess)).toBeUndefined()
      const onDisk = JSON.parse(readFileSync(s.configPath, 'utf8')) as { providers: Record<string, unknown> }
      expect(Object.keys(onDisk.providers).sort()).toEqual(['keep', 'second'])
      expect(configStamp(s.configPath)).toBe(cfg.stamp)

      // 若 remove 曾先删 providerBook 再调 modelInfo.drop，旧内存快照会残留；重新加回同 scope 必须读不到旧快照。
      const readded = await cfg.save({
        type: 'provider.save',
        provider: 'custom',
        protocol: 'chat-completions',
        baseURL: 'https://old.example/v1',
        auth: 'none',
      })
      expect(readded.saved).toBe(true)
      expect(cfg.info.peek('custom').snapshot).toBeUndefined()
    } finally {
      rmSync(s.root, { recursive: true, force: true })
    }
  })
})
