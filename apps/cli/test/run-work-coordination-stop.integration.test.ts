import { expect, test } from 'bun:test'
import type { OwnedProcess } from '@magic/contracts'
import { latch, spawnMember, type ModelReply } from './run-work-coordination-fixture.ts'
import { alive, stopRuntime, type StopRuntime } from './run-work-coordination-stop-fixture.ts'

const spawnDescendant: ModelReply = {
  tool: 'agent',
  args: {
    action: 'spawn',
    name: 'worker-b',
    brief: '核对细节后通过 board post @coordinator 回报入口',
    model: { choice: 'arcane' },
  },
}
const memberOf = (f: StopRuntime) => f.members().find(one => one.model?.model === 'member-model')!

async function scenario(name: string, reply: (f: StopRuntime) => ModelReply | Promise<ModelReply>, gate = false) {
  const f = await stopRuntime(name, async call => {
    if (call.model === 'entry-model') {
      if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
      if (call.index === 1) return spawnMember
      if (call.index === 2) return { text: '已派出，成员完成会自动 @coordinator 唤醒我。' }
      return { text: 'UNEXPECTED_ENTRY_REAWAKEN' }
    }
    if (call.model === 'member-model') {
      if (call.index === 0) return reply(f)
    }
    return { text: 'UNEXPECTED_WORK_AFTER_BARRIER' }
  }, gate)
  return f
}

async function ready(f: StopRuntime): Promise<readonly OwnedProcess[]> {
  f.shell.key({ kind: 'paste', text: '主托管后台进程并分出成员核对，等待回报。' })
  f.shell.key({ kind: 'enter' })
  await f.wait('入口后台进程已登记且闲等，成员正在第一个 HTTP 暂停', () => {
    const work = f.collaboration()
    return work !== undefined &&
      f.calls.filter(one => one.model === 'member-model').length === 1 &&
      f.launches.some(one => one.session === work.collabId && one.owned.length > 0) &&
      f.manager.runs().find(one => one.session === work.collabId)?.lastTurn === 'settled'
  })
  const work = f.collaboration()!
  const owned = f.launches.find(one => one.session === work.collabId)!.owned.map(one => ({ ...one }))
  expect(owned.length).toBeGreaterThan(0)
  for (const process of owned) {
    expect(process.startedAt).toBeDefined()
    expect(process.what).toContain('sleep 30')
    expect(alive(process.pgid)).toBe(true)
  }
  expect(f.launches).toHaveLength(2)
  expect(new Set(f.launches.map(one => one.gen)).size).toBe(2)
  f.mark('barrier-ready', { members: f.members(), owned })
  await f.openStop()
  return owned
}

async function stopped(f: StopRuntime) {
  await f.wait('整体停止已持久生效（worker 置为 stopped）', () =>
    f.members().filter(m => m.name !== 'coordinator').every(m => m.state === 'stopped'))
  const work = f.collaboration()!
  const order = f.mark('stop-persisted', { collabId: work.collabId, members: f.members() })
  return { order, calls: f.calls.length }
}

async function reclaimed(f: StopRuntime, owned: readonly OwnedProcess[], atStop: Awaited<ReturnType<typeof stopped>>) {
  const work = f.collaboration()!
  const latestBySession = (session: string | null): number => Math.max(...f.launches.filter(one => one.session === session).map(one => one.gen))
  const sessionReclaimed = (session: string | null): boolean => {
    if (session === null) return true
    const persisted = f.storedRuns().find(run => run.session === session && run.gen === latestBySession(session))
    return persisted !== undefined && persisted.kind !== undefined && persisted.why !== undefined
  }
  const sessionOf = new Map(f.launches.map(one => [one.gen, one.session]))
  await f.wait('全部真实 executor onExit 与自有组回收', () => f.launches.every(one => one.exited !== undefined) &&
    f.manager.executors().length === 0 && f.manager.runs().every(one => !one.holds) &&
    [...sessionOf.values()].every(sessionReclaimed) &&
    owned.every(one => !alive(one.pgid) && !alive(-one.pgid)))
  for (const launched of f.launches) {
    expect(launched.exited).toBeDefined()
    expect(f.members().some(one => one.sessionId === launched.session)).toBe(true)
    expect(f.manager.runs().find(one => one.session === launched.session)?.holds).toBe(false)
  }
  for (const session of new Set(f.launches.map(one => one.session))) {
    const persisted = f.storedRuns().find(run => run.session === session && run.gen === latestBySession(session))!
    expect(persisted.kind).toBeDefined()
    expect(persisted.why).toBeDefined()
  }

  const before = { calls: f.calls.length, launches: f.launches.length }
  const queries = [undefined, ...f.members().map(one => one.sessionId)]
  for (const member of queries) {
    const start = f.events.length
    f.client.send({ type: 'collaboration.read', ...(member === undefined ? {} : { member }) })
    await f.wait('停止后的协作视图', () => f.events.slice(start).some(one => one.kind === 'collaboration.view' && one.data.collabId === work.collabId))
    const event = f.events.slice(start).find(one => one.kind === 'collaboration.view')
    if (event?.kind !== 'collaboration.view') throw new Error('没有协作视图')
    expect(event.data.entries).toBeUndefined()
    expect(event.data.selectedMember).toBeUndefined()
  }

  const memberSession = f.members().find(one => one.name !== 'coordinator')!.sessionId
  const historyStart = f.events.length
  f.client.send({ type: 'session.open', session: memberSession })
  f.client.send({ type: 'history.read', session: memberSession })
  await f.wait('停止后的子会话历史', () => f.events.slice(historyStart).some(one => one.kind === 'session.history' && one.data.session === memberSession && one.data.done))
  const blocks = f.events.slice(historyStart).flatMap(one =>
    one.kind === 'session.history' && one.data.session === memberSession ? [one.data] : [])
  expect(blocks.flatMap(block => block.entries).length).toBeGreaterThan(0)
  await Bun.sleep(200)

  expect(f.calls).toHaveLength(atStop.calls)
  expect({ calls: f.calls.length, launches: f.launches.length }).toEqual(before)
  expect(f.manager.executors()).toEqual([])
  expect(f.stops).toEqual([{ session: work.collabId, scope: 'collaboration' }])
  expect(f.errors).toEqual([])
  f.mark('stop-verified-before-cleanup', { ownedGone: owned.map(one => ({ ...one, leaderAlive: alive(one.pgid), groupAlive: alive(-one.pgid) })), snapshot: await f.snapshot() })
}

test('整体停止与入口派生竞争：按持久准入结果回收全部真实执行者及自有资源', async () => {
  const spawnGate = latch(), memberGate = latch()
  const f = await stopRuntime('stop-spawn-race', async call => {
    if (call.kind === 'agent' && call.model === 'entry-model') {
      if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
      if (call.index === 1) return spawnMember
      if (call.index === 2) { await spawnGate.promise; return spawnDescendant }
      return { text: 'UNEXPECTED_ENTRY_AFTER_RACE' }
    }
    if (call.kind === 'agent' && call.model === 'member-model') {
      if (call.index === 0) { await memberGate.promise; return { text: '成员响应。' } }
    }
    if (call.kind !== 'agent') return { text: '标题' }
    return { text: 'UNEXPECTED_WORK_AFTER_BARRIER' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '主托管后台进程并分出成员检查。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('入口后台进程就位并在第二次派生暂停，成员 A 在途', () => {
      const work = f.collaboration()
      return work !== undefined &&
        f.calls.filter(one => one.kind === 'agent' && one.model === 'entry-model').length === 3 &&
        f.calls.filter(one => one.kind === 'agent' && one.model === 'member-model').length === 1 &&
        f.launches.some(one => one.session === work.collabId && one.owned.length > 0)
    })
    const work = f.collaboration()!
    const owned = f.launches.find(one => one.session === work.collabId)!.owned.map(one => ({ ...one }))
    expect(owned.length).toBeGreaterThan(0)
    await f.openStop()
    spawnGate.release()
    f.pick('stop')
    const stop = await stopped(f)
    const descendant = f.members().find(one => one.model?.model === 'descendant-model')
    memberGate.release()
    await reclaimed(f, owned, stop)
    expect(f.members().filter(one => one.model?.model === 'descendant-model')).toHaveLength(descendant ? 1 : 0)
    expect(f.launches.filter(one => one.session === descendant?.sessionId).every(one => one.exited !== undefined)).toBe(true)
  } finally { spawnGate.release(); memberGate.release(); await f.close() }
}, 30000)

test('多成员已登记、真实启动且主会话持有后台进程后整体 stop：入口及 A/B 全部核销', async () => {
  const spawn = latch(), memberResponse = latch(), descendantResponse = latch()
  const descendantOf = () => f.members().find(one => one.model?.model === 'descendant-model')
  const f = await stopRuntime('stop-after-descendant-started', async call => {
    if (call.kind === 'agent' && call.model === 'entry-model') {
      if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
      if (call.index === 1) return spawnMember
      if (call.index === 2) { await spawn.promise; return spawnDescendant }
      if (call.index === 3) return { text: '入口已分派 A 与 B，等待核对。' }
    }
    if (call.kind === 'agent' && call.model === 'member-model') {
      if (call.index === 0) { await memberResponse.promise; return { text: 'A 的旧响应。' } }
    }
    if (call.kind === 'agent' && call.model === 'descendant-model') {
      if (call.index === 0) { await descendantResponse.promise; return { text: 'B 的旧响应。' } }
    }
    if (call.kind !== 'agent') return { text: '标题' }
    return { text: 'UNEXPECTED_WORK_AFTER_BARRIER' }
  })
  try {
    f.shell.key({ kind: 'paste', text: '主托管后台进程并分出成员 A 与 B。' })
    f.shell.key({ kind: 'enter' })
    await f.wait('入口后台就位且成员 A 已在途', () => {
      const work = f.collaboration()
      return work !== undefined &&
        f.calls.filter(one => one.kind === 'agent' && one.model === 'entry-model').length === 3 &&
        f.calls.filter(one => one.kind === 'agent' && one.model === 'member-model').length === 1 &&
        f.launches.some(one => one.session === work.collabId && one.owned.length > 0)
    })
    spawn.release()
    await f.wait('成员 B 已启动并在途，入口已让出', () =>
      descendantOf() !== undefined &&
      f.calls.filter(one => one.kind === 'agent' && one.model === 'descendant-model').length === 1 &&
      f.calls.filter(one => one.kind === 'agent' && one.model === 'entry-model').length === 4 &&
      f.manager.runs().find(one => one.session === f.collaboration()?.collabId)?.lastTurn === 'settled')
    const work = f.collaboration()!
    const descendant = descendantOf()!
    const launched = f.launches.find(one => one.session === descendant.sessionId)!
    expect(f.launches).toHaveLength(3)
    expect(new Set(f.launches.map(one => one.gen)).size).toBe(3)
    expect(launched.exited).toBeUndefined()
    const owned = f.launches.find(one => one.session === work.collabId)!.owned.map(one => ({ ...one }))
    expect(owned.length).toBeGreaterThan(0)
    for (const one of owned) {
      expect(one.startedAt).toBeDefined()
      expect(alive(one.pgid)).toBe(true)
      expect(alive(-one.pgid)).toBe(true)
    }
    const beforeStop = f.mark('descendant-started-before-stop', { descendant, launch: { ...launched }, owned })
    expect(f.stops).toEqual([])
    await f.openStop()
    f.pick('stop')
    const stop = await stopped(f)
    expect(beforeStop).toBeLessThan(stop.order)
    memberResponse.release()
    descendantResponse.release()
    await reclaimed(f, owned, stop)
    expect(f.members()).toHaveLength(3)
    expect(launched.exited!.order).toBeGreaterThan(beforeStop)
  } finally { spawn.release(); memberResponse.release(); descendantResponse.release(); await f.close() }
}, 30000)

test('整体 stop 已持久生效后返回旧 HTTP board post 响应：不继续执行、不复活、不重放', async () => {
  const response = latch()
  const f = await scenario('stop-old-http', async () => {
    await response.promise
    return { tool: 'board', args: { action: 'post', content: '@coordinator [done] LATE_BOARD_POST_OLD_HTTP' } }
  })
  try {
    const owned = await ready(f)
    expect(f.packets.some(one => one.message.t === 'collaboration.request' && one.message.request.domain === 'board' && one.message.request.action === 'post')).toBe(false)
    f.pick('stop')
    const stop = await stopped(f)
    response.release()
    await f.wait('本地 HTTP 旧响应已释放', () => f.journal.some(one => one.kind === 'http-response-released' && JSON.stringify(one.data).includes('LATE_BOARD_POST_OLD_HTTP')))
    await reclaimed(f, owned, stop)
    const requests = f.packets.filter(one => one.direction === 'executor-to-manager' && one.message.t === 'collaboration.request' && one.message.request.domain === 'board' && one.message.request.action === 'post')
    expect(requests).toEqual([])
  } finally { response.release(); await f.close() }
}, 30000)

test('轻停（scope run）只停入口执行者：成员照常运行，发 @coordinator 帖照常落账并唤醒入口', async () => {
  const response = latch()
  const f = await stopRuntime('stop-light-entry', async call => {
    if (call.kind !== 'agent') return { text: '标题' }
    if (call.model === 'entry-model') {
      if (call.index === 0) return { tool: 'exec', args: { description: '测试命令', command: 'sleep 30', background: true } }
      if (call.index === 1) return spawnMember
      if (call.index === 2) return { text: '已派出，等待成员 @coordinator 唤醒我。' }
      if (call.index === 3) return { text: '收到成员 Board 回报。' }
      return { text: 'UNEXPECTED_ENTRY_REAWAKEN' }
    }
    if (call.model === 'member-model') {
      if (call.index === 0) {
        await response.promise
        return { tool: 'board', args: { action: 'post', content: '@coordinator [done] LIGHT_STOP_MEMBER_DONE' } }
      }
    }
    return { text: 'UNEXPECTED_WORK_AFTER_BARRIER' }
  })
  try {
    const owned = await ready(f)
    const work = f.collaboration()!

    f.client.stop(work.collabId, 'run')
    await f.wait('入口执行者核销且自有进程组回收', () =>
      f.launches.filter(one => one.session === work.collabId).every(one => one.exited !== undefined) &&
      owned.every(one => !alive(one.pgid) && !alive(-one.pgid)))

    expect(f.launches.find(one => one.session === memberOf(f).sessionId)!.exited).toBeUndefined()
    expect(memberOf(f).state).toBe('working')

    response.release()
    await f.wait('成员发帖落账且入口被自动唤醒', () =>
      f.messages().some(m => m.content.includes('LIGHT_STOP_MEMBER_DONE')) &&
      f.calls.some(one => one.model === 'entry-model' && one.index === 3))
    expect(f.launches.find(one => one.session === memberOf(f).sessionId)!.exited).toBeUndefined()
  } finally { response.release(); await f.close() }
}, 30000)

test('executor 已发出的 board post RPC 在 stop 后经原通道处理：保存于看板且不得重启或重放', async () => {
  const response = latch()
  const f = await scenario('stop-inflight-rpc', async () => {
    await response.promise
    return { tool: 'board', args: { action: 'post', content: '@coordinator [done] INFLIGHT_RPC_POST' } }
  }, true)
  try {
    const owned = await ready(f)
    response.release()
    await f.wait('生产 executor 的真实 board post RPC 已在原认证连接发出', () => f.gate() !== undefined)
    const gate = f.gate()!
    const packet = gate.packet
    if (packet.message.t !== 'collaboration.request' || packet.message.request.domain !== 'board' || packet.message.request.action !== 'post') {
      throw new Error('不是 board post RPC')
    }
    const requestId = packet.message.requestId
    expect(packet.forwarded).toBeUndefined()
    const owner = f.launches.find(one => one.gen === packet.gen)!
    expect(owner.session).toBe(memberOf(f).sessionId)
    expect(owner.exited).toBeUndefined()
    f.pick('stop')
    const stop = await stopped(f)
    expect(packet.order).toBeLessThan(stop.order)
    gate.releaseRequest()
    expect(packet.forwarded).toBeGreaterThan(stop.order)
    await f.wait('同一宿主处理原通道迟到 RPC 并返回对应 reply', () => f.packets.some(one => one.gen === packet.gen && one.message.t === 'collaboration.reply' && one.message.requestId === requestId))
    const reply = f.packets.find(one => one.gen === packet.gen && one.message.t === 'collaboration.reply' && one.message.requestId === requestId)!
    if (reply.message.t !== 'collaboration.reply') throw new Error('没有对应回复')
    expect(reply.message.reply.ok).toBe(true)
    expect(f.messages().some(m => m.sender === memberOf(f).name && m.content.includes('INFLIGHT_RPC_POST'))).toBe(true)
    gate.releaseControl()
    await reclaimed(f, owned, stop)
    expect(f.packets.filter(one => one.gen === packet.gen && one.message.t === 'collaboration.request' && one.message.request.action === 'post')).toHaveLength(1)
  } finally { response.release(); f.gate()?.releaseRequest(); f.gate()?.releaseControl(); await f.close() }
}, 30000)
