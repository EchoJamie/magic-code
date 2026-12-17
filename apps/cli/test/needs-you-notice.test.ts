/**
 * `needs-you` 与 `notice`（消息提醒机制）兼容验证：
 * - `question(choice-input)` / `question(secret-auth)` / `/goal(needs-you)` / `graph-preflight` 均进入 `needs-you` 与 `NativeWork.state === 'waiting'`；
 * - 作答 / 清除后自动撤下对应提醒；
 * - 旧代无实据 `needs-you`（legacy U129）照旧由 `reconcileNotice` 判定失效清除。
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
  type QuestionRequest,
  type RunNotice,
} from '@magic/contracts'
import { createRecordsStore } from '@magic/data'
import { connectManager, linkOf, runPathsOf, socketHandlers, startManager, type ExecutorSpawn, type ExecutorToManager, type Link, type ManagerToExecutor } from '@magic/host'
import { localLinks } from './executor-test-channel.ts'

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5)
  expect(predicate()).toBe(true)
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'magic-needs-you-notice-'))
  const magic = resolveMagicHome({}, root)
  const paths = runPathsOf(magic, tmpdir())
  const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
  writeFileSync(join(magic.base, 'config.json'), JSON.stringify({
    dataDir: magic.base,
    workspaceRoots: [root],
    models: { default: { provider: 'controlled', model: 'entry-model' } },
    providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
  }))
  const model = { protocol: 'chat-completions' as const, endpoint: 'https://models.example/v1', choice: 'cantrip' as const, provider: 'controlled', model: 'entry-model' }
  store.setSessionTitle('s-main', '主会话', 1)
  store.serviceFor('s-main').appendEntry({ kind: 'user', content: { text: '启动 DAG' }, at: 1 })
  const coord = store.collaboration.registerAgent({ operationId: 'reg-coord', sessionId: 's-main', name: '入口', role: '', model, at: 2 })

  const launches: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []
  const started = await startManager({
    magic,
    paths,
    stopGraceMs: 10,
    stopKillMs: 10,
    launch: {
      spawn(request) {
        const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const endings: ((reason: string) => void)[] = []
        agentLink.onMessage(message => {
          if (message.t === 'snapshot') agentLink.send({ t: 'snapshot', seq: message.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          if (message.t === 'bye') for (const end of endings) end(message.why)
        })
        launches.push({ request, link: agentLink })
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
  const notices: RunNotice[] = []
  const questions: { readonly kind: 'request'; readonly question: QuestionRequest }[] = []
  client.onNotice(n => notices.push(n))
  client.onQuestion(q => { if (q.kind === 'request') questions.push(q) })
  client.send({ type: 'input.submit', text: '启动协调执行者', ref: 'boot-1' })

  await until(() => launches.length > 0)
  const launch = launches[0]!
  launch.link.send({ t: 'assembled', session: 's-main', workspace: [root] })
  launch.link.send({ t: 'ready' })
  await until(() => responses.some(m => m.t === 'native.projection'))

  function emit<K extends EventKind>(kind: K, data: EventDataOf[K], turn: number | null = 1) {
    const event = { id: store.serviceFor('s-main').nextId(), at: Date.now(), turn, session: 's-main', kind, data } as KernelEvent
    store.appendEvent(event)
    launch.link.send({ t: 'ev', event })
    return event
  }

  async function inspectMain() {
    const req = `insp-${Math.random()}`
    observer.send({ t: 'native.inspect', request: req, session: 's-main' } as NativeRequest)
    await until(() => responses.some(r => r.t === 'native.inspected' && 'request' in r && r.request === req))
    const found = responses.find(r => r.t === 'native.inspected' && 'request' in r && r.request === req)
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

  return { store, coord, launch, client, notices, questions, responses, emit, inspectMain, cleanup }
}

describe('needs-you 与 notice 消息提醒兼容性', () => {
  test('choice-input 开工确认与 secret-auth 推 needs-you notice 与 waiting 状态，作答后撤下', async () => {
    const f = await setup()
    try {
      // 1. 先放一张有冲突的未授权图 → agent.state='waiting' 只出 graph-preflight needs-you 提醒，不出同意开工卡
      const collab = f.store.collaboration.openCollaboration(f.coord.agentId, {
        operationId: 'c-ny', at: 10, origin: { sessionId: 's-main', entryId: 1 },
      })
      f.store.workGraph.addNodes(collab.collaborationId, [
        { nodeId: 'n1', scope: '改 a', expects: '通过', dependsOn: [], tools: ['read', 'write'], writePaths: ['src/a.ts'] },
        { nodeId: 'n2', scope: '再改 a', expects: '通过', dependsOn: [], tools: ['read', 'write'], writePaths: ['src/a.ts'] },
      ])
      f.emit('agent.state', { state: 'waiting' })
      await until(() => f.notices.some(n => n.kind === 'needs-you') && f.store.attention.list({ sessions: ['s-main'] }).some(a => a.fact.startsWith('graph-preflight:')))
      expect(f.questions.some(q => q.question.kind === 'choice-input')).toBe(false)

      // 2. 补上依赖修通图 → 再收轮 → 推 choice-input + question: needs-you 提醒 + NativeWork waiting
      f.store.workGraph.editNode('n2', { dependsOn: ['n1'] })
      f.emit('turn.start', {}, 2)
      f.emit('agent.state', { state: 'waiting' }, 2)
      await until(() => f.questions.some(q => q.question.kind === 'choice-input'))
      const qChoice = f.questions.find(q => q.question.kind === 'choice-input')!.question
      await until(() => f.store.attention.list({ sessions: ['s-main'] }).some(n => n.fact === `question:${qChoice.requestId}`))
      const inspectedChoice = await f.inspectMain()
      expect(inspectedChoice?.state).toBe('waiting')
      expect(inspectedChoice?.currentNotice?.kind).toBe('needs-you')

      // 作答 feedback 后撤下该 needs-you 提醒（不遗留旧提醒）
      f.client.answerQuestion({ kind: 'choice-input', requestId: qChoice.requestId, action: 'feedback', text: '再拆分一点' })
      await until(() => f.store.attention.list({ sessions: ['s-main'] }).every(a => a.fact !== `question:${qChoice.requestId}`))

      // 3. secret-auth（sudo）→ needs-you notice + NativeWork waiting；取消后撤下
      f.launch.link.send({ t: 'question.request', question: { kind: 'secret-auth', requestId: 'sudo-ny-1', command: 'sudo ls' } })
      await until(() => f.store.attention.list({ sessions: ['s-main'] }).some(n => n.fact === 'question:sudo-ny-1'))
      const inspectedSudo = await f.inspectMain()
      expect(inspectedSudo?.state).toBe('waiting')
      expect(inspectedSudo?.action).toBe('等待 sudo 认证')
      f.client.answerQuestion({ kind: 'secret-auth', requestId: 'sudo-ny-1', cancelled: true })
      await until(() => f.store.attention.list({ sessions: ['s-main'] }).length === 0)
    } finally {
      await f.cleanup()
    }
  })

  test('/goal(needs-you) 跨 turn.end 保留提醒并在下一轮 turn.start 清除；旧代无实据 needs-you 照旧失效', async () => {
    const f = await setup()
    try {
      // 旧代无实据 needs-you 在 inspect 时会被 reconcileNotice 清除
      f.store.attention.put({ id: 'legacy-u129', session: 's-main', kind: 'needs-you', fact: 'unknown-legacy', at: 5, unread: true, deliveredTo: [] })
      const afterLegacy = await f.inspectMain()
      expect(afterLegacy?.currentNotice).toBeUndefined()

      // /goal 判 ends with cause='needs-you' → 写入 needs-you，紧接 turn.end(settled) 不覆盖它
      f.store.goal.setGoal('s-main', { text: '完成改造', setAt: 10 })
      f.emit('turn.start', {}, 1)
      f.emit('goal.changed', {
        goal: { text: '完成改造', setAt: 10, status: 'active', elapsedMs: 0, activeSince: 10 },
        lastVerdict: { at: 20, verdict: 'end', cause: 'needs-you', reason: '需要你提供 API 密钥' },
      }, 1)
      await until(() => f.store.attention.list({ sessions: ['s-main'] }).some(n => n.fact.startsWith('goal:needs-you:')))
      f.emit('turn.end', { reason: 'settled' }, 1)
      await Bun.sleep(30)
      const duringWait = await f.inspectMain()
      expect(duringWait?.currentNotice?.kind).toBe('needs-you')
      expect(duringWait?.currentNotice?.detail).toContain('需要你提供 API 密钥')

      // 用户开始新轮后自动清掉上一轮 needs-you
      f.emit('turn.start', {}, 2)
      await until(() => f.store.attention.list({ sessions: ['s-main'] }).length === 0)

      // source 回填就地更新，保留既有 attention_deliveries 投递记录
      const errEv = { id: f.store.serviceFor('s-main').nextId(), at: Date.now(), turn: 2, session: 's-main', kind: 'turn.end' as const, data: { reason: 'error' as const } }
      f.store.appendEvent(errEv)
      f.store.attention.clear('s-main')
      f.store.attention.put({ id: 'no-source-err', session: 's-main', kind: 'failed', fact: String(errEv.id), at: errEv.at, unread: true, deliveredTo: ['macos:keep'] })
      const inspectedNoSrc = await f.inspectMain()
      expect(inspectedNoSrc?.currentNotice?.source).toEqual({ session: 's-main', event: errEv.id })
      expect(inspectedNoSrc?.currentNotice?.deliveredTo).toEqual(['macos:keep'])
    } finally {
      await f.cleanup()
    }
  })
})
