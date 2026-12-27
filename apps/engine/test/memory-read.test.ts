import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { createMaterialReader, createWorkingNotes } from '@magic/agent-core'
import { createNoteSandbox } from '@magic/coding'
import { createNativeServer, createRecordsStore, readMemory, readMemorySource } from '@magic/engine'
import type { Wire } from '@magic/protocol'
import { removeDir, tempDir } from './support/stage.ts'

type ServerLink = Parameters<ReturnType<typeof createNativeServer>['receive']>[0]

test('原生真实记忆读面与来源分页不创建会话或触发执行，归档仍可读，来源权限不扩大', async () => {
  const dir = tempDir('magic-memory-native-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const sent: Wire[] = []
  let resolvePending: ((value: Extract<Wire, { t: 'native.memory.result' }>) => void) | undefined
  let waitingRequest: string | undefined
  const link = {
    closed: false,
    send(value: Wire) {
      sent.push(value)
      if (value.t === 'native.memory.result' && waitingRequest !== undefined && value.request === waitingRequest) {
        const done = resolvePending
        resolvePending = undefined
        waitingRequest = undefined
        done?.(value)
      }
      return true
    },
    onClose() {},
    close() {},
  } as unknown as ServerLink

  let execution = 0
  const identity = { protocol: 1, version: 'test', source: 'test', base: dir, serviceInstance: 'engine' }
  const server = createNativeServer({
    identity,
    store,
    accepting: () => true,
    inspect: async () => undefined,
    works: async () => [],
    sessions: async () => ({ sessions: [] }),
    manage: item => ({ ...item, ok: false }),
    stop: () => { execution++ },
  })
  const receive = (message: Extract<Wire, { t: 'native.memory' | 'native.memory.source' }>) => {
    const existing = sent.findLast(one => one.t === 'native.memory.result' && one.request === message.request)
    if (existing?.t === 'native.memory.result') return Promise.resolve(existing)
    return new Promise<Extract<Wire, { t: 'native.memory.result' }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('未取得原生读取回执')), 2000)
      waitingRequest = message.request
      resolvePending = result => {
        clearTimeout(timer)
        resolve(result)
      }
      server.receive(link, message)
    })
  }
  try {
    const records = store.serviceFor('session')
    const entry = records.appendEntry({ kind: 'user', content: { text: '原文材料需要分页读取' }, at: 1 })
    const other = store.serviceFor('other').appendEntry({ kind: 'assistant', content: { text: '没有授权的另一条材料' }, at: 2 })
    const notes = createWorkingNotes(dir, 'session')
    const path = join(notes.directory, 'MEMORY.md')
    await createNoteSandbox(notes).bindTarget(notes.resolve(path)!, 'write').sandbox.write(path, { text: `[来源](session#${entry})` })
    store.setSessionArchived('session', true)
    server.receive(link, { t: 'hello', role: 'observer', ...identity })
    const before = await store.listSessions()
    const result = await receive({ t: 'native.memory', request: 'read', session: 'session' })
    expect(result.notes?.page?.path).toBe('MEMORY.md')
    const first = await receive({ t: 'native.memory.source', request: 'source', session: 'session', path: 'MEMORY.md', source: { session: 'session', entry }, limit: 4 })
    expect(first.material?.text).toBe('原文材料')
    const next = await receive({ t: 'native.memory.source', request: 'next', session: 'session', path: 'MEMORY.md', source: { session: 'session', entry, offset: first.material?.next } })
    expect(first.material!.text + next.material!.text).toBe('原文材料需要分页读取')
    const denied = await receive({ t: 'native.memory.source', request: 'denied', session: 'session', path: 'MEMORY.md', source: { session: 'other', entry: other } })
    expect(denied.error).toContain('范围')
    expect(execution).toBe(0)
    expect((await store.listSessions()).map(one => one.id)).toEqual(before.map(one => one.id))
    await expect(readMemorySource(store, { session: 'session', source: { session: 'session', entry } })).rejects.toThrow('明确')
  } finally {
    server.close()
    store.close()
    removeDir(dir)
  }
})

test('无会话阅读不建立会话，缺失会话明确报错', async () => {
  const dir = tempDir('magic-memory-empty-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  try {
    expect(await readMemory(store, undefined, [dir])).toEqual({ workspace: [dir] })
    await expect(readMemory(store, 'missing')).rejects.toThrow('不可读取')
    expect(await store.listSessions()).toHaveLength(0)
  } finally {
    store.close()
    removeDir(dir)
  }
})

test('已受理引用的读面目录与模型来源读取都保留原范围，后来追加不能进入', async () => {
  const dir = tempDir('magic-memory-reference-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  try {
    const records = store.serviceFor('target')
    const origin = store.serviceFor('origin')
    const entry = origin.appendEntry({ kind: 'user', at: 1, content: { text: '原要求' } })
    const input = records.inputs.accept({ ref: 'fixed', text: '引用@历史', refs: [{ kind: 'session', source: 'origin', through: entry, at: 2, marker: '@历史' }] }, 2)
    records.inputs.consume(input.ref, input.revision, { kind: 'user', at: 3, content: { text: input.input.text } })
    const later = origin.appendEntry({ kind: 'assistant', at: 4, content: { text: '后来的内容' } })
    const result = await readMemory(store, 'target')
    expect(result.references).toEqual([{ inputRef: 'fixed', title: '@历史', source: 'origin', through: entry, sources: [{ session: 'origin', entry }] }])
    const reader = createMaterialReader({ records, session: 'target', references: [{ kind: 'session', source: 'origin', through: entry, at: 2, marker: '@历史' }] })
    expect((await reader({ session: 'origin', entry })).text).toBe('原要求')
    expect((await readMemorySource(store, { session: 'target', inputRef: 'fixed', source: { session: 'origin', entry } })).text).toBe('原要求')
    await expect(reader({ session: 'origin', entry: later })).rejects.toThrow('范围')
    await expect(readMemorySource(store, { session: 'target', inputRef: 'fixed', source: { session: 'origin', entry: later } })).rejects.toThrow('范围')
  } finally {
    store.close()
    removeDir(dir)
  }
})
