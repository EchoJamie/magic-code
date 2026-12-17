/**
 * 阶段 2 · 切片 2C：Native Observer（macOS App）与 Terminal Client 并发治理同步集成测试。
 * - `secret-auth` 经 `native.question.answer` 直达执行者，推送 `question.settled` 同步终端，且不落库/不回显密码；重复作答安全拒绝；
 * - `/goal` 启停通过 `native.goal.toggle` 双向同步 `goal.changed` 与 `native.projection`；
 * - 工作图 `choice-input` 开工确认在 App 同意后授权工作图并向终端发送 `question.settled`。
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveMagicHome,
  type EventDataOf,
  type EventKind,
  type KernelEvent,
  type NativeRequest,
  type NativeResponse,
  type NativeWork,
  type QuestionRequest,
} from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import {
  connectManager,
  linkOf,
  runPathsOf,
  socketHandlers,
  startManager,
  type ExecutorSpawn,
  type ExecutorToManager,
  type Link,
  type ManagerToExecutor,
} from '@magic/host'
import { localLinks } from './executor-test-channel.ts'

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 4000
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5)
  expect(predicate()).toBe(true)
}

async function setupSyncHarness() {
  const root = mkdtempSync(join(tmpdir(), 'magic-native-gov-sync-'))
  const magic = resolveMagicHome({}, root)
  const paths = runPathsOf(magic, tmpdir())
  const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [root],
    defaultTier: 'cantrip',
    models: { cantrip: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const model = {
    protocol: 'chat-completions' as const,
    endpoint: 'https://models.example/v1',
    choice: 'cantrip' as const,
    provider: 'controlled',
    model: 'entry-model',
  }
  store.setSessionTitle('s-main', '主会话', 1)
  store.serviceFor('s-main').appendEntry({ kind: 'user', content: { text: '启动协作' }, at: 1 })
  const coord = store.collaboration.registerAgent({
    operationId: 'reg-coord-sync',
    sessionId: 's-main',
    name: '协调者',
    role: '',
    model,
    at: 2,
  })

  const launches: {
    readonly request: ExecutorSpawn
    readonly link: Link<ManagerToExecutor>
    readonly received: ManagerToExecutor[]
  }[] = []

  const started = await startManager({
    magic,
    paths,
    stopGraceMs: 10,
    stopKillMs: 10,
    launch: {
      spawn(request) {
        const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const endings: ((reason: string) => void)[] = []
        const received: ManagerToExecutor[] = []
        agentLink.onMessage(message => {
          received.push(message)
          if (message.t === 'snapshot') agentLink.send({ t: 'snapshot', seq: message.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          if (message.t === 'bye') for (const end of endings) end(message.why)
        })
        launches.push({ request, link: agentLink, received })
        return { link: managerLink, onExit(end) { endings.push(end) }, cancel() { for (const end of endings) end('停止') } }
      },
    },
  })
  if (started.role !== 'manager') throw new Error('Engine 未启动')
  const manager = started.manager

  const observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
  const responses: NativeResponse[] = []
  observer.onMessage(m => responses.push(m))
  observer.send({ t: 'hello', role: 'observer', ...manager.identity })
  await until(() => responses.some(m => m.t === 'native.welcome'))

  const maybeClient = await connectManager(paths.socket, { session: 's-main' })
  if (!maybeClient) throw new Error('终端连接失败')
  const client = maybeClient

  const terminalEvents: KernelEvent[] = []
  const terminalQuestions: ({ readonly kind: 'request'; readonly question: QuestionRequest } | { readonly kind: 'settled'; readonly requestId: string })[] = []
  client.onEvent(event => terminalEvents.push(event))
  client.onQuestion(event => terminalQuestions.push(event))

  client.send({ type: 'input.submit', text: '开始执行', ref: 'boot-sync-1' })
  await until(() => launches.length > 0)
  const launch = launches[0]!
  launch.link.send({ t: 'assembled', session: 's-main', workspace: [root] })
  launch.link.send({ t: 'ready' })
  await until(() => responses.some(m => m.t === 'native.projection'))

  function latestWork(): NativeWork | undefined {
    for (let i = responses.length - 1; i >= 0; i--) {
      const r = responses[i]!
      if (r.t === 'native.projection') {
        const w = r.projection.works.find(item => item.session === 's-main')
        if (w) return w
      }
      if (r.t === 'native.welcome') {
        const w = r.projection.works.find(item => item.session === 's-main')
        if (w) return w
      }
    }
    return undefined
  }

  function emit<K extends EventKind>(kind: K, data: EventDataOf[K], turn: number | null = 1) {
    const event = { id: store.serviceFor('s-main').nextId(), at: Date.now(), turn, session: 's-main', kind, data } as KernelEvent
    store.appendEvent(event)
    launch.link.send({ t: 'ev', event })
    return event
  }

  async function inspectMain(): Promise<NativeWork | undefined> {
    const request = `insp-${Math.random()}`
    observer.send({ t: 'native.inspect', request, session: 's-main' } as NativeRequest)
    await until(() => responses.some(r => r.t === 'native.inspected' && r.request === request))
    const found = responses.find(r => r.t === 'native.inspected' && r.request === request)
    return found && found.t === 'native.inspected' ? found.work : undefined
  }

  async function cleanup() {
    client.close()
    observer.close()
    manager.stop('清理')
    await manager.waitUntilExit()
    store.close()
    rmSync(root, { recursive: true, force: true })
  }

  return {
    store,
    coord,
    manager,
    launch,
    observer,
    client,
    responses,
    terminalEvents,
    terminalQuestions,
    latestWork,
    emit,
    inspectMain,
    cleanup,
  }
}

describe('阶段 2 · Native 与 Terminal 并发轻量治理同步', () => {
  test('secret-auth 直答仅内存转发执行者、同步终端 settled 且零落库零回显，重复提交拒收', async () => {
    const f = await setupSyncHarness()
    const secret = 'ultra-secret-pass-999'
    try {
      f.launch.link.send({
        t: 'question.request',
        question: { kind: 'secret-auth', requestId: 'sec-sync-1', command: 'sudo echo ok' },
      })

      await until(() =>
        f.terminalQuestions.some(q => q.kind === 'request' && q.question.requestId === 'sec-sync-1') &&
        f.latestWork()?.pendingQuestion?.kind === 'secret-auth'
      )

      const reqId = 'gov-sec-1'
      f.observer.send({
        t: 'native.question.answer',
        request: reqId,
        serviceInstance: f.manager.identity.serviceInstance,
        answer: { kind: 'secret-auth', requestId: 'sec-sync-1', secret },
      })

      await until(() =>
        f.responses.some(r => r.t === 'native.action.result' && r.request === reqId) &&
        f.terminalQuestions.some(q => q.kind === 'settled' && q.requestId === 'sec-sync-1')
      )

      const result = f.responses.find(r => r.t === 'native.action.result' && r.request === reqId)
      expect(result?.t).toBe('native.action.result')
      if (result?.t === 'native.action.result') {
        expect(result.ok).toBe(true)
        expect(JSON.stringify(result)).not.toContain(secret)
      }

      // 执行者准确收到内存载荷
      expect(f.launch.received.some(m =>
        m.t === 'question.answer' && m.answer.kind === 'secret-auth' && m.answer.requestId === 'sec-sync-1' && m.answer.secret === secret
      )).toBe(true)

      // 投影立刻清除挂起问题
      const inspected = await f.inspectMain()
      expect(inspected?.pendingQuestion).toBeUndefined()

      // SQLite 条目与事件表零明文残留
      const entries: string[] = []
      for await (const entry of f.store.readEntries('s-main')) entries.push(JSON.stringify(entry))
      const events: string[] = []
      for await (const ev of f.store.readEvents('s-main')) events.push(JSON.stringify(ev))
      expect(entries.join('\n')).not.toContain(secret)
      expect(events.join('\n')).not.toContain(secret)

      // 重复作答同一 requestId 被安全拒绝
      const dupReq = 'gov-sec-dup'
      f.observer.send({
        t: 'native.question.answer',
        request: dupReq,
        serviceInstance: f.manager.identity.serviceInstance,
        answer: { kind: 'secret-auth', requestId: 'sec-sync-1', secret: 'another' },
      })
      await until(() => f.responses.some(r => r.t === 'native.action.result' && r.request === dupReq))
      const dupResult = f.responses.find(r => r.t === 'native.action.result' && r.request === dupReq)
      expect(dupResult?.t === 'native.action.result' && dupResult.ok === false).toBe(true)
    } finally {
      await f.cleanup()
    }
  })

  test('/goal 启停与 choice-input 开工确认在 App 与 Terminal 间双向实时同步', async () => {
    const f = await setupSyncHarness()
    try {
      // 1. Native 开启 /goal → Terminal 收到 goal.changed，Native 投影露出 goal
      const setReq = 'gov-goal-set'
      f.observer.send({
        t: 'native.goal.toggle',
        request: setReq,
        serviceInstance: f.manager.identity.serviceInstance,
        session: 's-main',
        action: 'set',
        text: '保持全量测试绿灯',
      })

      await until(() =>
        f.responses.some(r => r.t === 'native.action.result' && r.request === setReq) &&
        f.terminalEvents.some(ev => ev.kind === 'goal.changed' && ev.data.goal?.text === '保持全量测试绿灯') &&
        f.latestWork()?.goal?.text === '保持全量测试绿灯'
      )

      // 2. Native 暂停 / resume / 停止 /goal → Terminal 与投影同步更新与清空
      const pauseReq = 'gov-goal-pause'
      f.observer.send({
        t: 'native.goal.toggle',
        request: pauseReq,
        serviceInstance: f.manager.identity.serviceInstance,
        session: 's-main',
        action: 'pause',
      })

      await until(() =>
        f.responses.some(r => r.t === 'native.action.result' && r.request === pauseReq) &&
        f.terminalEvents.some(ev => ev.kind === 'goal.changed' && ev.data.goal?.status === 'paused') &&
        f.latestWork()?.goal?.status === 'paused'
      )

      const resumeReq = 'gov-goal-resume'
      f.observer.send({
        t: 'native.goal.toggle',
        request: resumeReq,
        serviceInstance: f.manager.identity.serviceInstance,
        session: 's-main',
        action: 'resume',
      })

      await until(() =>
        f.responses.some(r => r.t === 'native.action.result' && r.request === resumeReq) &&
        f.terminalEvents.some(ev => ev.kind === 'goal.changed' && ev.data.goal?.status === 'active' && ev.data.goal.activeSince !== null) &&
        f.latestWork()?.goal?.status === 'active'
      )

      const stopReq = 'gov-goal-stop'
      f.observer.send({
        t: 'native.goal.toggle',
        request: stopReq,
        serviceInstance: f.manager.identity.serviceInstance,
        session: 's-main',
        action: 'stop',
      })

      await until(() =>
        f.responses.some(r => r.t === 'native.action.result' && r.request === stopReq) &&
        f.terminalEvents.some(ev => ev.kind === 'goal.changed' && ev.data.goal === null) &&
        f.latestWork()?.goal === undefined
      )

      // 3. choice-input 开工确认联动：触发未授权工作图等待确认 → App 点击同意开工 → 终端 settled + workGraph.authorized = true
      const collab = f.store.collaboration.openCollaboration(f.coord.agentId, {
        operationId: 'sync-collab-1',
        at: 10,
        origin: { sessionId: 's-main', entryId: 1 },
      })
      f.store.workGraph.addNodes(collab.collaborationId, [
        { nodeId: 'n1', scope: '拆分实现', expects: '单测全绿', dependsOn: [], tools: ['read', 'edit'], writePaths: ['packages/a.ts'] },
      ])
      f.emit('turn.start', {}, 2)
      f.emit('agent.state', { state: 'waiting' }, 2)

      await until(() => {
        const work = f.latestWork()
        return work?.pendingQuestion?.kind === 'choice-input' &&
          f.terminalQuestions.some(q => q.kind === 'request' && q.question.kind === 'choice-input')
      })

      const choiceQ = f.latestWork()!.pendingQuestion!
      expect(choiceQ.kind).toBe('choice-input')
      const approveReq = 'gov-choice-approve'
      f.observer.send({
        t: 'native.question.answer',
        request: approveReq,
        serviceInstance: f.manager.identity.serviceInstance,
        answer: { kind: 'choice-input', requestId: choiceQ.requestId, action: 'approve' },
      })

      await until(() =>
        f.responses.some(r => r.t === 'native.action.result' && r.request === approveReq) &&
        f.terminalQuestions.some(q => q.kind === 'settled' && q.requestId === choiceQ.requestId)
      )

      const afterApprove = await f.inspectMain()
      expect(afterApprove?.workGraph?.authorized).toBe(true)
      expect(afterApprove?.pendingQuestion).toBeUndefined()
    } finally {
      await f.cleanup()
    }
  })
})
