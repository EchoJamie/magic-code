import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRecordsStore } from '@magic/engine'

import { createSettings, type SettingsContext } from '@magic/engine'

import { cliGround } from './resident-cli-fixture.ts'
import { nativeModelsDevCatalog } from './native-settings-fixture.ts'
import type { SettingsAction } from '@magic/protocol'
import type { ModelCatalogRow } from '@magic/protocol'
const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })
function setup() {
  const g = cliGround(), workspace = join(g.root, 'workspace'), config = join(g.base, 'config.json')
  mkdirSync(workspace)
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [] })
  cleanups.push(() => { store.close(); g.close() })
  const context: SettingsContext = { magic: { base: g.base, home: g.home }, environment: {}, fetch: (input, init) =>
    String(input) === 'https://models.dev/api.json' ? Promise.resolve(Response.json(nativeModelsDevCatalog)) : fetch(input, init) }
  const settings = createSettings(context)
  return { ...g, workspace, config, store, settings, context,
    apply: async (action: SettingsAction) => {
      const snap = await settings.read()
      return settings.apply(action, action.type === 'prefs.set' ? (snap.preferencesStamp ?? null) : snap.stamp)
    },
    raw: () => JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown> }
}

test('显式刷新真实本地列表，保存映射与偏好后仍能读取缓存；无自动外连', async () => {
  const g = setup(); let requests = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return Response.json({ data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }] }) } })
  cleanups.push(() => server.stop(true))
  await g.apply({ type: 'provider.save', provider: 'local', vendor: 'deepseek', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'SENTINEL_REFRESH' })
  await g.settings.read(); expect(requests).toBe(0)
  await g.apply({ type: 'model.refresh', provider: 'local' }); expect(requests).toBe(1)
  expect(JSON.stringify(await g.settings.read())).toContain('deepseek-v4-pro')
  await g.apply({ type: 'model.configure', choice: 'cantrip', provider: 'local', model: 'deepseek-v4-pro' })
  await g.apply({ type: 'prefs.set', motionStyle: 'off' })
  const after = await g.settings.read(); expect(JSON.stringify(after.catalog)).toContain('deepseek-v4-pro'); expect(JSON.stringify(after)).not.toContain('SENTINEL_REFRESH'); expect(requests).toBe(1)
})

test('自定义连接（没有 vendor）按所选协议取列表；读面不自动外连', async () => {
  const g = setup(); const calls: { url: string; authorization: string | null }[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    calls.push({ url: new URL(request.url).pathname, authorization: request.headers.get('authorization') })
    return Response.json({ object: 'list', data: [{ id: 'Qwen-Flash', name: '快' }, { id: 'GLM' }] })
  } })
  cleanups.push(() => server.stop(true))
  await g.apply({ type: 'provider.save', provider: 'relay', baseURL: `http://127.0.0.1:${server.port}/api`, protocol: 'responses', auth: 'bearer', apiKey: 'SENTINEL_RELAY' })
  await g.settings.read(); expect(calls).toEqual([])
  const note = await g.apply({ type: 'model.refresh', provider: 'relay' })
  expect(note).toContain('模型列表与 Models.dev 资料已刷新')
  expect(calls).toEqual([{ url: '/api/models', authorization: 'Bearer SENTINEL_RELAY' }])
  const row = (await g.settings.read()).catalog[0] as ModelCatalogRow
  expect(row.modelInfo?.['Qwen-Flash']).toEqual({ id: 'Qwen-Flash', name: '快' })
  expect(row.cache?.snapshot?.models.map(one => one.id)).toEqual(['Qwen-Flash', 'GLM'])
  expect(JSON.stringify(await g.settings.read())).not.toContain('SENTINEL_RELAY')
})
