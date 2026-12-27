import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { settingsRequest, settingsResult } from '../src/shared/settings-codec.ts'
import { decodeHostDiscovery, decodeNativeMessage } from '../src/conversation/native-codec.ts'

const directory = new URL('../../../tests/fixtures/native-wire/', import.meta.url).pathname
const RETIRED_ATTACHED_FIXTURES = new Set([
  'attached-draft.json',
  'attached-session.json',
  'invalid-attached-missing-session.json',
])
for (const file of readdirSync(directory).filter((name) => name.endsWith('.json') && !RETIRED_ATTACHED_FIXTURES.has(name))) {
  test(`TS/Swift 共享契约 ${file}`, () => {
    const fixture = JSON.parse(readFileSync(join(directory, file), 'utf8')) as { family: string; valid: boolean; message: unknown }
    const settingsValid = fixture.family === 'SettingsRequest' ? settingsRequest(fixture.message) : fixture.family === 'SettingsResult' ? settingsResult(fixture.message) : undefined
    const value = settingsValid !== undefined ? (settingsValid ? fixture.message : undefined) : fixture.family === 'HostDiscovery' ? decodeHostDiscovery(fixture.message) : decodeNativeMessage(fixture.message)
    expect(value !== undefined).toBe(fixture.valid)
    if (fixture.valid) expect(JSON.parse(JSON.stringify(value))).toEqual(fixture.message)
  })
}

test('已退役 native.attached 消息不再解码', () => {
  expect(decodeNativeMessage({ t: 'native.attached', request: 'req-1', session: 's1' })).toBeUndefined()
  expect(decodeNativeMessage({ t: 'native.attached', request: 'req-2', session: null })).toBeUndefined()
})


test('旧 dataDir 协议与已撤除的 data.set 动作不再解码', () => {
  const hello = { t: 'hello', role: 'observer', protocol: 1, version: '0.1.0', source: '/helper', dataDir: '/old' }
  expect(decodeNativeMessage(hello)).toBeUndefined()
  expect(decodeHostDiscovery({ ...hello, hostInstance: 'host', serviceInstance: 'service', socket: '/s', app: '/app' })).toBeUndefined()
  expect(decodeNativeMessage({ t: 'native.settings.apply', request: 'r', serviceInstance: 's', base: '/profile/.magic', stamp: null, action: { type: 'data.set', directory: '/other' } })).toBeUndefined()
})

test('阶段 2 治理请求与工作图派生态非法载荷拒绝解码', () => {
  expect(decodeNativeMessage({ t: 'native.question.answer', request: 'q1', answer: { kind: 'secret-auth', requestId: 'r1', secret: 'x' } })).toBeUndefined()
  expect(decodeNativeMessage({ t: 'native.goal.toggle', request: 'g1', serviceInstance: 's', session: 'sess', action: 'set', text: '   ' })).toBeUndefined()
  expect(decodeNativeMessage({ t: 'native.goal.toggle', request: 'g2', serviceInstance: 's', session: 'sess', action: 'clear' })).toBeUndefined()
  expect(decodeNativeMessage({ t: 'native.goal.toggle', request: 'g3', serviceInstance: 's', session: 'sess', action: 'pause' })).toBeDefined()
  expect(decodeNativeMessage({ t: 'native.goal.toggle', request: 'g4', serviceInstance: 's', session: 'sess', action: 'resume' })).toBeDefined()
  expect(decodeNativeMessage({ t: 'native.goal.toggle', request: 'g5', serviceInstance: 's', session: 'sess', action: 'stop' })).toBeDefined()
  expect(decodeNativeMessage({ t: 'native.collaboration.resolve', request: 'c1', serviceInstance: 's', session: 'sess', delegation: 1, action: 'receive' })).toBeUndefined()
  expect(decodeNativeMessage({
    t: 'native.projection',
    projection: {
      serviceInstance: 's', revision: 1, accepting: true,
      works: [{
        session: 'sess', title: 't', workspace: [], state: 'idle', since: 1, gen: null,
        affected: false, archived: false, canArchive: true, terminalOpen: false,
        board: {
          collabId: 'sess',
          tasks: [{ id: 'n1', title: 'bad status', status: 'failed', dependsOn: [], blocked: false }],
          messages: [],
        },
      }],
    },
  })).toBeUndefined()
  expect(decodeNativeMessage({
    t: 'native.projection',
    projection: {
      serviceInstance: 's', revision: 1, accepting: true,
      works: [{
        session: 'sess', title: 't', workspace: [], state: 'idle', since: 1, gen: null,
        affected: false, archived: false, canArchive: true, terminalOpen: false,
        workGraph: {
          collaborationId: 'c1', authorized: true,
          nodes: [],
        },
      }],
    },
  })).toBeUndefined()
})

test('ServiceIdentity.nodeId 与 native.delivered.receiver 可选字段校验', () => {
  const validNodeId = 'a'.repeat(64)
  const baseWelcome = {
    t: 'native.welcome' as const,
    identity: {
      protocol: 2, version: '0.2.0', source: '/helper', serviceInstance: 'svc-1', base: '/tmp/.magic',
      nodeId: validNodeId,
    },
    projection: { serviceInstance: 'svc-1', revision: 1, accepting: true, works: [] },
  }
  expect(decodeNativeMessage(baseWelcome)).toEqual(baseWelcome)
  expect(decodeNativeMessage({ ...baseWelcome, identity: { ...baseWelcome.identity, nodeId: 'node-abc' } })).toBeUndefined()
  expect(decodeNativeMessage({ ...baseWelcome, identity: { ...baseWelcome.identity, nodeId: 123 } })).toBeUndefined()

  const delivered = { t: 'native.delivered' as const, serviceInstance: 'svc-1', receiver: 'macos:r1', ids: ['n1'] }
  expect(decodeNativeMessage(delivered)).toEqual(delivered)
  expect(decodeNativeMessage({ t: 'native.delivered', serviceInstance: 'svc-1', ids: ['n1'] })).toBeDefined()
  expect(decodeNativeMessage({ t: 'native.delivered', serviceInstance: 'svc-1', receiver: 42, ids: ['n1'] })).toBeUndefined()

  // E-P1-8: native.stop 可选 targetServiceInstance 校验
  const stopWithTarget = {
    t: 'native.stop' as const,
    request: 'req-1',
    serviceInstance: 'entry-svc',
    targetServiceInstance: 'worker-svc',
    session: 's1',
    nodeId: validNodeId,
    gen: 3,
  }
  expect(decodeNativeMessage(stopWithTarget)).toEqual(stopWithTarget)
  expect(decodeNativeMessage({
    t: 'native.stop',
    request: 'req-2',
    serviceInstance: 'entry-svc',
    session: 's1',
    gen: 3,
  })).toBeDefined()
  expect(decodeNativeMessage({ ...stopWithTarget, targetServiceInstance: '   ' })).toBeUndefined()
  expect(decodeNativeMessage({ ...stopWithTarget, targetServiceInstance: 123 })).toBeUndefined()

  const projWithConfig = {
    t: 'native.projection' as const,
    projection: {
      serviceInstance: 'svc-1',
      revision: 1,
      accepting: true,
      works: [],
      configuration: { stamp: 'cfg-1' },
    },
  }
  expect(decodeNativeMessage(projWithConfig)).toEqual(projWithConfig)
  expect(decodeNativeMessage({
    ...projWithConfig,
    projection: {
      ...projWithConfig.projection,
      configuration: { stamp: 'cfg-1', preferencesStamp: 'pref-1' },
    },
  })).toBeUndefined()
})

test('战报只能由真实回复转正', () => {
  const request = { t: 'companion.session.submit', request: 'r', session: 'report' }
  expect(decodeNativeMessage({ ...request, input: { text: '  ' } })).toBeUndefined()
  expect(decodeNativeMessage({ t: 'companion.schedule', request: 'r', command: {
    type: 'schedule.inbox.setStatus', runId: 'run', status: 'promoted',
  } })).toBeUndefined()
})
