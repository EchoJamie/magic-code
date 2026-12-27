import { afterEach, expect, test } from 'bun:test'
import { generateKeyPairSync, verify } from 'node:crypto'
import { connect, createServer, type IncomingHttpHeaders, type ServerHttp2Stream } from 'node:http2'
import { once } from 'node:events'
import { createMobilePush } from '../src/host/mobile-push.ts'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  COMPANION_PATH,
  type CompanionInvite,
  type CompanionRPC,
  type CompanionResult,
  type NativeResponse,
} from '@magic/protocol'
import { connectClusterObserver, createRecordsStore, loadConfig } from '../src/index.ts'
import { clusterDnsNameOf, loadNetworkFile } from '../src/state/index.ts'
import { createTempMagic, mkWorkspaceDir, pairTwoNodes, runCleanups, startNode, type CleanupStack } from './support/cluster.ts'
import { reservePort, waitUntil } from './support/runtime.ts'

const cleanups: CleanupStack = []
afterEach(() => runCleanups(cleanups))

async function companionHost(bark?: string) {
  const magic = createTempMagic(cleanups, 'cl', 'companion')
  if (bark) await Bun.write(join(magic.base, 'push.json'), JSON.stringify({ bark, reports: true }))
  const port = reservePort()
  const host = await startNode(cleanups, magic, { nodeName: 'mini', listenPort: port })
  const observer = await connectClusterObserver(magic)
  if (!observer) throw new Error('未接入本机控制面')
  cleanups.push(() => observer.close())
  const loaded = loadNetworkFile(magic)
  if (!loaded.ok) throw new Error(loaded.error)
  const ca = loaded.network.identity!.certificate
  const issue = async (name: string): Promise<CompanionInvite> => {
    const result = await observer.applyAction({ type: 'companion.issue', name, endpoint: `127.0.0.1:${port}` })
    return JSON.parse(result.encodedInvite!)
  }
  const connect = (invite: CompanionInvite) => {
    const messages: NativeResponse[] = []
    const ws = new WebSocket(`wss://${invite.endpoint}${COMPANION_PATH}`, {
      headers: { Authorization: `Bearer ${invite.token}` },
      tls: { ca, serverName: clusterDnsNameOf(invite.nodeId), rejectUnauthorized: true },
    })
    cleanups.push(() => ws.close())
    ws.onmessage = event => messages.push(JSON.parse(String(event.data)))
    return { ws, messages }
  }

  return { host, observer, issue, connect }
}

test('伴侣通过同端口 WSS 接入控制面，拒绝远程密码并按设备独立撤销在线连接和后续接入', async () => {
  const { host, observer, issue, connect } = await companionHost()
  const phone = await issue('iPhone')
  const tablet = await issue('iPad')
  const a = connect(phone)
  const b = connect(tablet)
  const welcome = await waitUntil(() => a.messages.find(m => m.t === 'native.welcome'), 'iPhone 接入')
  await waitUntil(() => b.messages.find(m => m.t === 'native.welcome'), 'iPad 接入')
  expect(welcome.projection.cluster?.peers).toEqual([])
  expect(JSON.stringify(welcome)).not.toContain(phone.token)
  a.ws.send(JSON.stringify({ t: 'companion.push.register', request: 'token', token: 'fake-device-token' }))
  await waitUntil(() => a.messages.find(m => m.t === 'companion.result' && m.request === 'token'), '登记推送')
  const paired = loadNetworkFile(host.magic)
  expect(paired.ok && paired.network.companions?.find(d => d.name === 'iPhone')?.apnsToken).toBe('fake-device-token')
  expect(JSON.stringify(observer.current())).not.toContain('fake-device-token')
  const serviceInstance = welcome.identity.serviceInstance
  a.ws.send(JSON.stringify({ t: 'native.question.answer', request: 'auth', serviceInstance, answer: { kind: 'secret-auth', requestId: 'test', secret: 'fake' } }))
  const auth = await waitUntil(() => a.messages.find(m => m.t === 'native.action.result'), '密码改由本机处理')
  expect(auth.error).toContain('Mac')
  const id = observer.current().companions!.find(d => d.name === 'iPhone')!.id
  const result = await observer.applyAction({ type: 'companion.revoke', id })
  expect(result.projection.companions?.map(d => d.name)).toEqual(['iPad'])
  await waitUntil(() => a.ws.readyState === WebSocket.CLOSED, '已撤销设备断线')
  expect(JSON.stringify(loadNetworkFile(host.magic))).not.toContain('fake-device-token')
  const retry = connect(phone)
  await waitUntil(() => retry.ws.readyState === WebSocket.CLOSED, '撤销后不可再接入')
  expect(retry.messages).toEqual([])
  b.ws.send(JSON.stringify({ t: 'native.sessions', request: 'list' }))
  await waitUntil(() => b.messages.find(m => m.t === 'native.sessions.result'), '其他设备继续查询')
  b.ws.send(JSON.stringify({ t: 'native.cluster.action', request: 'admin', serviceInstance, action: { type: 'invite.export' } }))
  await waitUntil(() => b.ws.readyState === WebSocket.CLOSED, '拒绝伴侣管理节点')
  expect(b.messages.some(m => m.t === 'native.cluster.result')).toBe(false)
})

test('已配对伴侣按工作区隐式路由，跨节点汇总计划与战报，配置和归档只写目标节点', async () => {
  const pushes: string[] = []
  const bark = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) { pushes.push(new URL(req.url).searchParams.get('url')!); return new Response('ok') },
  })
  cleanups.push(() => bark.stop(true))
  const { host, issue, connect } = await companionHost(bark.url.href)
  const remote = createTempMagic(cleanups, 'cl', 'worker')
  const workspace = realpathSync(mkWorkspaceDir(remote.home, 'project'))
  for (const magic of [host.magic, remote]) {
    const store = createRecordsStore({ dataDir: magic.base, workspace: [magic.home] })
    try {
      // 两台机器使用相同 ID，确保聚合与写入都按节点寻址。
      store.schedules.create({
        id: 'daily', title: '日报', workspace: magic.home, prompt: '汇总进度', now: 1,
        status: 'paused', trigger: { kind: 'interval', everyMs: 86400000 }, nextRunAt: null,
      })
      store.schedules.recordTerminalRun({
        id: 'report', scheduleId: 'daily', sessionId: 'daily-summary', scheduledFor: 1,
        at: 2, outcome: 'succeeded', summary: '已完成',
      })
    } finally {
      store.close()
    }
  }
  const port = reservePort()
  const worker = await startNode(cleanups, remote, { nodeName: 'worker', listenPort: port })
  const { nodeA, nodeB } = await pairTwoNodes(cleanups, host, worker, `127.0.0.1:${port}`)
  const { ws, messages } = connect(await issue('iPhone'))
  await waitUntil(() => messages.find(m => m.t === 'native.welcome'), '伴侣连接入口节点')
  const request = async (rpc: CompanionRPC) => {
    ws.send(JSON.stringify(rpc))
    const result = await waitUntil(() => messages.find((m): m is CompanionResult =>
      m.t === 'companion.result' && m.request === rpc.request), rpc.t)
    expect(result.error, rpc.t).toBeUndefined()
    return result
  }

  const { snapshot } = await request({ t: 'companion.settings.read', request: 'read', nodeId: nodeB })
  expect(snapshot!.configuration).not.toHaveProperty('inputMode')
  expect(snapshot).not.toHaveProperty('preferencesPath')
  const updated = await request({
    t: 'companion.settings.apply', request: 'apply', nodeId: nodeB, stamp: snapshot!.stamp,
    action: { type: 'workspace.set', roots: [workspace] },
  })
  expect(updated.snapshot?.configuration.workspaceRoots).toEqual([workspace])
  expect(loadConfig({ magic: remote }).config.workspaceRoots).toEqual([workspace])
  expect(existsSync(join(host.magic.base, 'config.json'))).toBe(false)

  const { workspaces } = await request({ t: 'companion.workspace.list', request: 'workspaces' })
  expect(workspaces?.some(w => w.nodeId === nodeA)).toBe(true)
  const project = workspaces?.find(w => w.path === workspace)
  expect(project?.nodeId).toBe(nodeB)
  await request({
    t: 'companion.schedule', request: 'create', nodeId: project!.nodeId,
    command: {
      type: 'schedule.create', title: '构建周报', prompt: '汇总变化', workspace: project!.path,
      trigger: { kind: 'once', runAt: Date.now() + 3600000 },
    },
  })
  const { schedules } = await request({ t: 'companion.schedule', request: 'list', command: { type: 'schedule.list' } })
  expect(schedules).toHaveLength(3)
  const weekly = schedules?.find(s => s.title === '构建周报')
  expect(weekly).toMatchObject({ nodeId: nodeB, workspace })
  await request({ t: 'companion.schedule', request: 'run', nodeId: nodeB, command: { type: 'schedule.runNow', id: weekly!.id } })
  const running = await waitUntil(() => messages.find(
    (m): m is Extract<NativeResponse, { t: 'native.projection' }> =>
      m.t === 'native.projection' && m.projection.scheduleSummary?.runningCount === 1
      && m.projection.works.some(w => w.session === worker.spawns[0]?.session),
  ), '远端定时任务投影')
  expect(running.projection.scheduleSummary?.unreadCount).toBe(2)
  expect(running.projection.works.find(w => w.session === worker.spawns[0]?.session)).toMatchObject({
    affected: true, state: 'running', origin: { isRemote: true, nodeId: nodeB },
  })

  const unread = await request({ t: 'companion.schedule', request: 'unread', command: { type: 'schedule.runs', inboxStatus: 'unread' } })
  expect(unread.runs?.map(r => r.nodeId).sort()).toEqual([nodeA, nodeB].sort())
  // 两份战报的启动时间和 ID 都相同，跨页边界仍要保留两个节点的记录。
  const one = { type: 'schedule.runs', inboxStatus: 'unread', limit: 1 } as const
  const first = await request({ t: 'companion.schedule', request: 'first', command: one })
  expect(first.runs).toHaveLength(1)
  const second = await request({ t: 'companion.schedule', request: 'second', command: one, after: first.nextRun })
  expect(second.nextRun).toBeUndefined()
  expect([...first.runs!, ...second.runs!]).toEqual([...unread.runs!])
  await request({
    t: 'companion.schedule', request: 'archive', nodeId: nodeB,
    command: { type: 'schedule.inbox.setStatus', runId: 'report', status: 'archived' },
  })
  const archived = await request({ t: 'companion.schedule', request: 'archived', command: { type: 'schedule.runs', inboxStatus: 'archived' } })
  expect(archived.runs?.map(r => r.nodeId)).toEqual([nodeB])
  const remaining = await request({ t: 'companion.schedule', request: 'remaining', command: { type: 'schedule.runs', inboxStatus: 'unread' } })
  expect(remaining.runs?.map(r => r.nodeId)).toEqual([nodeA])
  await waitUntil(() => messages.some(m => m.t === 'native.projection'
    && m.projection.scheduleSummary?.runningCount === 1 && m.projection.scheduleSummary.unreadCount === 1
    && m.projection.scheduleSummary.latest?.nodeId === nodeA), '归档后仅保留本机战报未读')

  // 周报先启动、后失败，收件箱首项一直是日报。两次推送都应直达各自的战报。
  await request({ t: 'companion.schedule', request: 'daily', nodeId: nodeB, command: { type: 'schedule.runNow', id: 'daily' } })
  for (const index of [1, 0]) {
    const executor = await waitUntil(() => worker.spawns[index], '定时任务执行者')
    executor.emit({ t: 'ev', event: { id: 2, session: executor.session!, turn: 1, at: Date.now(),
      kind: 'turn.end', data: { reason: index ? 'settled' : 'error' } } })
    await waitUntil(() => pushes.length === 2 - index, index ? '日报推送' : '周报推送', 2000)
  }
  const reports = await request({ t: 'companion.schedule', request: 'completed', nodeId: nodeB,
    command: { type: 'schedule.runs', inboxStatus: 'unread' } })
  expect(pushes).toEqual(reports.runs!.map(run => `magiccode://report/${run.id}?node=${nodeB}`))
})

test('APNs 经 HTTP/2 以 P8 签名直推，Bark 同源深链按会话、熔断与战报路由', async () => {
  const { host, issue, connect: attach } = await companionHost()
  const phone = await issue('iPhone')
  const client = attach(phone)
  await waitUntil(() => client.messages.find(m => m.t === 'native.welcome'), '手机接入')
  client.ws.send(JSON.stringify({ t: 'companion.push.register', request: 'token', token: 'aff1' }))
  await waitUntil(() => client.messages.find(m => m.t === 'companion.result'), '登记 APNs')
  client.ws.close()
  const apns = createServer()
  cleanups.push(() => { apns.close() })
  const alerts: Array<{ headers: IncomingHttpHeaders; body: { url: string; aps: { 'interruption-level': string; alert: { 'loc-key': string } } } }> = []
  apns.on('stream', (stream, headers) => {
    let data = ''
    stream.on('data', chunk => { data += chunk })
    stream.on('end', () => {
      alerts.push({ headers, body: JSON.parse(data) })
      ;(stream as ServerHttp2Stream).respond({ ':status': 200 })
      stream.end()
    })
  })
  apns.listen(0, '127.0.0.1')
  await once(apns, 'listening')
  const port = (apns.address() as { port: number }).port
  const received: URL[] = []
  const bark = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req) { received.push(new URL(req.url)); return new Response('ok') },
  })
  cleanups.push(() => bark.stop(true))
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPath = 'key.p8'
  writeFileSync(join(host.magic.base, keyPath), privateKey.export({ format: 'pem', type: 'pkcs8' }))
  const config = {
    apns: { topic: 'com.magiccode.mobile', teamId: 'team', keyId: 'key', keyPath, sandbox: true },
    bark: bark.url + 'fake',
  }
  const file = join(host.magic.base, 'push.json')
  const errors: string[] = []
  const addresses: string[] = []
  const load = () => createMobilePush(host.magic, channel => errors.push(channel), address => {
    addresses.push(address)
    return connect('http://127.0.0.1:' + port)
  })!
  writeFileSync(file, JSON.stringify(config))
  const send = load()
  send('report', 'quiet')
  send('failed', 'failed-run', 'remote')
  send('faulted', 'faulted-run', 'remote')
  send('session', 'a b', 'remote')
  send('schedule', 'task')
  writeFileSync(file, JSON.stringify({ ...config, reports: true }))
  load()('report', 'run', 'remote')
  await waitUntil(() => received.length === 5 && alerts.length === 5, '本地 HTTP/2 与 Bark 收件')
  expect(addresses).toEqual(Array(5).fill('https://api.sandbox.push.apple.com'))
  expect(received.map(url => url.searchParams.get('url')).sort()).toEqual([
    'magiccode://report/failed-run?node=remote', 'magiccode://report/faulted-run?node=remote',
    'magiccode://report/run?node=remote', 'magiccode://schedule/task', 'magiccode://session/a%20b?node=remote',
  ])
  for (const { headers, body } of alerts) {
    expect(headers[':path']).toBe('/3/device/aff1')
    expect(headers['apns-topic']).toBe('com.magiccode.mobile')
    const [header, payload, signature] = String(headers.authorization).slice(7).split('.')
    expect(verify('sha256', Buffer.from(header + '.' + payload), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true)
    const bark = received.find(item => item.searchParams.get('url') === body.url)!
    const passive = body.url === 'magiccode://report/run?node=remote'
    expect(bark.searchParams.get('level')).toBe(passive ? 'passive' : 'timeSensitive')
    expect(body.aps['interruption-level']).toBe(passive ? 'passive' : 'time-sensitive')
    if (body.url.includes('failed-run')) expect(body.aps.alert['loc-key']).toBe('PUSH_FAILED')
    if (body.url.includes('faulted-run')) expect(body.aps.alert['loc-key']).toBe('PUSH_FAULT')
  }
  expect(errors).toEqual([])
})
