/**
 * 模型信息缓存落盘契约：文件名安全编码、0600/0700 权限、原子替换、损坏丢弃、范围隔离与在途复用。
 */

import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelCacheAccess, ModelInfoSnapshot } from '@magic/protocol'
import { attachShell } from '@magic/faux'
import {
  MODEL_CACHE_DIR,
  acquireFileLock,
  assemble,
  createFileModelInfoCache,
  createSettings,
  loadConfig,
} from '../../src/index.ts'
import { magicAt } from '../support/faux-stage.ts'

const access = (id: string): ModelCacheAccess => ({ id })

function fileNameOf(providerId: string, accessId: string): string {
  const slug = (raw: string) => createHash('sha256').update(raw, 'utf8').digest('base64url').slice(0, 22)
  return `${slug(providerId)}.${slug(accessId)}.json`
}

function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'magic-cache-'))
}

function filesOf(dataDir: string): readonly string[] {
  try {
    return readdirSync(join(dataDir, MODEL_CACHE_DIR))
  } catch {
    return []
  }
}

function snapshotOf(over: Partial<ModelInfoSnapshot> = {}): ModelInfoSnapshot {
  return {
    provider: 'ds',
    scope: 'deepseek@https://api.deepseek.com',
    fetchedAt: 1_000,
    models: [{ id: 'a' }],
    ...over,
  }
}

const SAME_SCOPE = 'deepseek@https://api.deepseek.com'

describe('模型信息缓存落盘形态', () => {
  test('文件名安全编码：id 里的斜杠、父级目录与中文均编码在缓存目录内并可逆回读', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      const ids = ['../../etc/passwd', 'a/b', '中文连接名']
      for (const provider of ids) {
        await cache.replace(snapshotOf({ provider }), access('cfg:one'))
      }
      const files = filesOf(dir)
      expect(files).toHaveLength(ids.length)
      for (const one of files) expect(one.endsWith('.json')).toBe(true)
      for (const provider of ids) {
        expect((await cache.read(provider, access('cfg:one')))?.provider).toBe(provider)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('仅本用户可读写：文件 0600 与目录 0700', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      await cache.replace(snapshotOf(), access('cfg:one'))
      const file = statSync(join(dir, MODEL_CACHE_DIR, fileNameOf('ds', 'cfg:one')))
      expect(file.mode & 0o777).toBe(0o600)
      expect(statSync(join(dir, MODEL_CACHE_DIR)).mode & 0o777).toBe(0o700)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('原子替换：写完不留临时文件', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      await cache.replace(snapshotOf(), access('cfg:one'))
      await cache.replace(snapshotOf({ fetchedAt: 2_000, models: [{ id: 'b' }] }), access('cfg:one'))
      expect(filesOf(dir)).toEqual([fileNameOf('ds', 'cfg:one')])
      expect(readFileSync(join(dir, MODEL_CACHE_DIR, fileNameOf('ds', 'cfg:one')), 'utf8')).toContain('"b"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('损坏可丢弃：读不懂或缺失字段返回空，坏项逐条过滤', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      const path = join(dir, MODEL_CACHE_DIR, fileNameOf('ds', 'cfg:one'))
      mkdirSync(join(dir, MODEL_CACHE_DIR), { recursive: true })

      writeFileSync(path, '{ 这不是 JSON')
      expect(await cache.read('ds', access('cfg:one'))).toBeUndefined()

      writeFileSync(path, JSON.stringify({ provider: 'ds', fetchedAt: 1, models: [] }))
      expect(await cache.read('ds', access('cfg:one'))).toBeUndefined()

      writeFileSync(
        path,
        JSON.stringify({
          provider: 'ds',
          scope: 's',
          fetchedAt: 1,
          models: [{ id: 'keep' }, { name: '没有 id' }, 'string 也不是一条'],
        }),
      )
      expect((await cache.read('ds', access('cfg:one')))?.models).toEqual([{ id: 'keep' }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('drop 后读面回到空，重复 drop 无害', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      await cache.replace(snapshotOf(), access('cfg:one'))
      await cache.drop('ds', access('cfg:one'))
      expect(await cache.read('ds', access('cfg:one'))).toBeUndefined()
      await cache.drop('ds', access('cfg:one'))
      expect(await cache.read('ds', access('cfg:one'))).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('范围隔离与并发写盘', () => {
  test('长身份与长连接 id 均产生定长 50 字节文件名且不超 NAME_MAX', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      const deep = join(...Array.from({ length: 12 }, (_, i) => `segment-${i}-${'x'.repeat(40)}`))
      const longId = `cfg:${'y'.repeat(60)}:${join(dir, deep, 'config.json')}:${Date.now()}000000:12345`
      expect(longId.length).toBeGreaterThan(200)
      await cache.replace(snapshotOf({ models: [{ id: 'DEEP' }] }), access(longId))
      expect((await cache.read('ds', access(longId)))?.models).toEqual([{ id: 'DEEP' }])
      for (const one of filesOf(dir)) expect(Buffer.byteLength(one, 'utf8')).toBeLessThan(255)

      const longProvider = `连接-${'z'.repeat(150)}`
      const longAccess = `cfg:${'w'.repeat(120)}:${'/very/deep/path/'.repeat(8)}config.json:1:2`
      await cache.replace(snapshotOf({ provider: longProvider, models: [{ id: 'BOTH' }] }), access(longAccess))
      expect((await cache.read(longProvider, access(longAccess)))?.models).toEqual([{ id: 'BOTH' }])
      expect(filesOf(dir)).toHaveLength(2)
      expect(filesOf(dir)[0]?.length).toBe(50)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('深层数据目录按需创建；锁冲突在 lockWaitMs 到点显式抛出', async () => {
    const dir = tempDataDir()
    try {
      const deep = join(dir, ...Array.from({ length: 10 }, (_, i) => `d${i}-${'x'.repeat(20)}`))
      const nestedCache = createFileModelInfoCache(deep)
      await nestedCache.replace(snapshotOf({ models: [{ id: 'NESTED' }] }), access('cfg:one'))
      expect((await nestedCache.read('ds', access('cfg:one')))?.models).toEqual([{ id: 'NESTED' }])

      const locked = createFileModelInfoCache(dir, { lockWaitMs: 50 })
      const held = await acquireFileLock(join(dir, MODEL_CACHE_DIR, fileNameOf('ds', 'cfg:one')), { canonical: false })
      try {
        await expect(locked.replace(snapshotOf(), access('cfg:one'))).rejects.toThrow(/等不到缓存锁/)
      } finally {
        held.release()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('未持有的 0 字节残留锁文件不阻塞 replace 且释放后被清理', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir, { lockWaitMs: 100 })
      const cacheDir = join(dir, MODEL_CACHE_DIR)
      const file = fileNameOf('ds', 'cfg:one')
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(cacheDir, `${file}.lock`), '')

      await cache.replace(snapshotOf({ models: [{ id: 'RECOVERED' }] }), access('cfg:one'))
      expect((await cache.read('ds', access('cfg:one')))?.models).toEqual([{ id: 'RECOVERED' }])
      expect(filesOf(dir)).toEqual([file])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('按接入身份隔离读写、定向 drop 与旧残留静默忽略', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      await cache.replace(snapshotOf({ scope: SAME_SCOPE, fetchedAt: 1, models: [{ id: 'OLD' }] }), access('cfg:old'))
      await cache.replace(snapshotOf({ scope: SAME_SCOPE, fetchedAt: 2, models: [{ id: 'NEW' }] }), access('cfg:new'))
      expect((await cache.read('ds', access('cfg:new')))?.models).toEqual([{ id: 'NEW' }])
      expect((await cache.read('ds', access('cfg:old')))?.models).toEqual([{ id: 'OLD' }])

      await cache.drop('ds', access('cfg:old'))
      expect(await cache.read('ds', access('cfg:old'))).toBeUndefined()
      expect((await cache.read('ds', access('cfg:new')))?.models).toEqual([{ id: 'NEW' }])

      await cache.replace(snapshotOf({ models: [{ id: 'STALE' }] }), access('cfg:stale'))
      expect(await cache.read('ds', access('cfg:other'))).toBeUndefined()
      expect(filesOf(dir)).toContain(fileNameOf('ds', 'cfg:stale'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('同范围并发写不丢更新且缺失 access 时读写删均保持无操作', async () => {
    const dir = tempDataDir()
    try {
      const cache = createFileModelInfoCache(dir)
      const who = access('cfg:same')
      await Promise.all([
        cache.replace(snapshotOf({ fetchedAt: 1_000, models: [{ id: 'OLDER' }] }), who),
        cache.replace(snapshotOf({ fetchedAt: 2_000, models: [{ id: 'NEWER' }] }), who),
      ])
      expect((await cache.read('ds', who))?.models).toEqual([{ id: 'NEWER' }])
      expect(filesOf(dir)).toEqual([fileNameOf('ds', 'cfg:same')])

      expect(await cache.read('ds')).toBeUndefined()
      await cache.replace(snapshotOf({ models: [{ id: 'SHOULD-NOT-LAND' }] }))
      await cache.drop('ds')
      expect(filesOf(dir)).toEqual([fileNameOf('ds', 'cfg:same')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('真装配 · 认证轮换缓存复用', () => {
  async function staged() {
    const root = mkdtempSync(join(tmpdir(), 'magic-cache-assembly-'))
    const ws = join(root, 'ws')
    mkdirSync(ws)
    const path = join(root, 'config.json')
    writeFileSync(
      path,
      JSON.stringify({
        models: {
          default: { provider: 'ds', model: 'deepseek-flash' },
          cantrip: { provider: 'ds', model: 'deepseek-flash' },
          spell: { provider: 'ds', model: 'deepseek-flash' },
          arcane: { provider: 'ds', model: 'deepseek-flash' },
        },
        providers: {
          ds: { vendor: 'deepseek', baseURL: 'http://fixture.invalid', apiKey: 'fake-old' },
        },
        dataDir: join(root, 'data'),
      }),
    )

    let release!: (r: Response) => void
    const gate = new Promise<Response>((resolve) => {
      release = resolve
    })
    const authorization: (string | null)[] = []
    const modelFetch = async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/models')) {
        authorization.push(new Headers(init?.headers).get('authorization'))
        if (authorization.length === 1) return gate
        return Response.json({ object: 'list', data: [{ id: 'AFTER-ROTATION', object: 'model' }] })
      }
      return new Response('{}', { status: 200 })
    }

    const assembly = assemble({
      cwd: ws,
      config: loadConfig({ path, magic: magicAt(root) }),
      magic: magicAt(root),
      modelFetch,
    })
    const shell = attachShell(assembly.shell)
    await assembly.ready()

    type ShellCommand = Parameters<typeof shell.send>[0]
    async function command(type: ShellCommand['type'], reply: string, data: Record<string, unknown> = {}): Promise<any> {
      const pending = shell.until((event: any) => event.kind === reply, 3000)
      shell.send({ ...data, type } as ShellCommand)
      return (await pending).data
    }

    return {
      assembly,
      root,
      authorization,
      async rotate(source: '终端保存' | 'App保存' | '外部写入') {
        if (source === '终端保存') {
          const saved = await command('provider.save', 'provider.catalog', { provider: 'ds', apiKey: 'fake-new' })
          expect(saved.saved).toBe(true)
        } else if (source === 'App保存') {
          const settings = createSettings({ magic: magicAt(root), configPath: path, environment: {}, fetch: modelFetch })
          await settings.apply({ type: 'provider.save', provider: 'ds', apiKey: 'fake-new' }, (await settings.read()).stamp)
        } else {
          const config = JSON.parse(readFileSync(path, 'utf8'))
          config.providers.ds.apiKey = 'fake-new'
          writeFileSync(path, JSON.stringify(config))
        }
      },
      command,
      release: (r: Response) => release(r),
      close() {
        shell.dispose()
        assembly.close()
        rmSync(root, { recursive: true, force: true })
      },
    }
  }

  for (const source of ['终端保存', 'App保存', '外部写入'] as const) {
    for (const outcome of ['成功', '失败'] as const) {
      test(`${source}换认证：复用同一端点在途列表并${outcome === '成功' ? '接纳' : '如实标记失败'}`, async () => {
        const s = await staged()
        await s.command('session.new', 'session.state')
        const registry = s.assembly.models
        const selection = registry?.current()
        const stale = s.assembly.modelInfo.refresh('ds')
        try {
          expect(s.authorization).toEqual(['Bearer fake-old'])
          const original = s.assembly.modelInfo.drop
          let dropped = 0
          ;(s.assembly.modelInfo as { drop(id: string): Promise<void> }).drop = (id: string) => {
            dropped += 1
            return original.call(s.assembly.modelInfo, id)
          }

          await s.rotate(source)
          s.assembly.modelInfo.refresh('ds')
          expect(s.authorization).toEqual(['Bearer fake-old'])
          expect(dropped).toBe(0)

          s.release(
            outcome === '成功'
              ? Response.json({ object: 'list', data: [{ id: 'SAME-ENDPOINT-LIST', object: 'model' }] })
              : new Response('old authentication failed', { status: 401 }),
          )
          await stale
          const after = s.assembly.modelInfo.read('ds')
          if (outcome === '成功') {
            expect(after.snapshot?.models.map((one) => one.id)).toEqual(['SAME-ENDPOINT-LIST'])
            expect(after.failure).toBeUndefined()
          } else {
            expect(after.failure).toBeDefined()
          }
          expect(s.assembly.models).toBe(registry)
          expect(s.assembly.models?.current()).toEqual(selection)
        } finally {
          s.release(Response.json({ data: [] }))
          await stale
          s.close()
        }
      })
    }
  }
})
