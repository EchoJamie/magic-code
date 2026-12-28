/**
 * 会话全生命周期系统边界：
 * 归档门禁与状态收敛、在途输入与通知竞态、只读历史分页与编码边界、协作原子归档及无头压缩恢复。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveMagicHome,
  type CompactState,
  type ExecutorToManager,
  type KernelEvent,
  type MagicHome,
  type ManagerToExecutor,
  type NativeRequest,
  type NativeResponse,
  type RunNotice,
} from '@magic/protocol'
import {
  createRecordsStore,
  linkOf,
  runPathsOf,
  socketHandlers,
  startManager,
  type ExecutorLauncher,
  type ExecutorSpawn,
  type ExecutorSpawned,
  type Manager,
} from '../src/index.ts'
import { connectManager, localLinks, waitUntil, type ManagerClient } from './support/runtime.ts'
import { FAST_TIMINGS, type FakeExecutorHandle } from './support/cluster.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    try { await fn() } catch { /* cleanup best-effort */ }
  }
})

type SessionHarness = {
  readonly root: string
  readonly ws: string
  readonly magic: MagicHome
  readonly paths: ReturnType<typeof runPathsOf>
  readonly store: ReturnType<typeof createRecordsStore>
  readonly manager: Manager
  readonly spawns: FakeExecutorHandle[]
  emitStored(spawn: FakeExecutorHandle, event: Omit<KernelEvent, 'id'> & { readonly id?: number }): KernelEvent
  connect(opts?: { readonly session?: string; readonly label?: string }): Promise<ManagerClient>
  openObserver(): Promise<{
    readonly received: NativeResponse[]
    send(req: NativeRequest): void
    close(): void
  }>
}

function createPersistingLauncher(getStore: () => ReturnType<typeof createRecordsStore>): {
  readonly launcher: ExecutorLauncher
  readonly spawns: FakeExecutorHandle[]
} {
  const spawns: FakeExecutorHandle[] = []
  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, executorLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      const exitListeners: Array<(reason: string) => void> = []
      const handle: FakeExecutorHandle = {
        request,
        executorLink,
        got: [],
        received: [],
        session: request.session,
        cancelled: false,
        killed: false,
        exited: false,
        emit: (msg) => executorLink.send(msg),
        emitReady() {
          executorLink.send({ t: 'assembled', session: handle.session, workspace: [request.cwd] })
          executorLink.send({ t: 'ready' })
        },
        emitBound(session) {
          handle.session = session
          executorLink.send({ t: 'bound', session })
        },
        emitExit(reason = 'stopped') {
          if (handle.exited) return
          handle.exited = true
          managerLink.close()
          for (const listener of [...exitListeners]) listener(reason)
        },
        exit: (reason = 'exit') => handle.emitExit(reason),
      }
      spawns.push(handle)

      const consumePending = () => {
        const sid = handle.session
        if (!sid) return
        const svc = getStore().serviceFor(sid)
        for (const row of svc.inputs.list()) {
          if (row.state !== 'pending' && row.state !== 'executing') continue
          const text = 'text' in row.input && typeof row.input.text === 'string' ? row.input.text : ''
          svc.inputs.consume(row.ref, row.revision, { kind: 'user', content: { text }, at: Date.now(), turn: 1 })
          executorLink.send({
            t: 'ev',
            event: {
              id: 0,
              session: sid,
              turn: 1,
              at: Date.now(),
              kind: 'input.settled',
              data: { ok: true, ref: row.ref },
            },
          })
        }
      }

      executorLink.onMessage((msg) => {
        handle.received.push(msg)
        if (msg.t === 'snapshot') {
          executorLink.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
          return
        }
        if (msg.t === 'collaboration.wake') {
          consumePending()
          return
        }
        if (msg.t === 'cmd') {
          if (msg.cmd.type === 'session.open') {
            handle.session = msg.cmd.session
            executorLink.send({ t: 'bound', session: msg.cmd.session })
            consumePending()
          }
          if (msg.cmd.type === 'input.submit') {
            consumePending()
          }
          return
        }
        if (msg.t === 'bye') {
          executorLink.send({ t: 'stopping', why: msg.why })
          queueMicrotask(() => handle.emitExit(msg.why))
        }
      })

      queueMicrotask(() => { if (!handle.exited) handle.emitReady() })

      return {
        link: managerLink,
        onExit: (listener) => exitListeners.push(listener),
        cancel: () => { handle.cancelled = true; handle.emitExit('cancelled') },
        kill: () => { handle.killed = true; handle.emitExit('killed') },
      }
    },
  }
  return { launcher, spawns }
}

async function setupHarness(prefix: string, overrides?: {
  readonly keepAliveMs?: number
  readonly probeIntervalMs?: number
  readonly launch?: ExecutorLauncher
  readonly now?: () => number
}): Promise<SessionHarness> {
  const root = mkdtempSync(join(tmpdir(), `magic-sess-${prefix}-`))
  const home = join(root, 'home')
  const ws = join(root, 'ws')
  mkdirSync(home, { recursive: true })
  mkdirSync(ws, { recursive: true })
  const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
  mkdirSync(magic.base, { recursive: true })
  writeFileSync(
    join(magic.base, 'config.json'),
    JSON.stringify({
      dataDir: magic.base,
      workspaceRoots: [realpathSync(ws)],
      defaultTier: 'cantrip',
      providers: {
        mock: { protocol: 'chat-completions', baseURL: 'https://example.invalid/v1', auth: 'none' },
      },
      models: {
        cantrip: { provider: 'mock', model: 'm-fast' },
        spell: { provider: 'mock', model: 'm-main' },
      },
    }),
  )

  const paths = runPathsOf(magic, tmpdir())
  const store = createRecordsStore({ dataDir: magic.base, workspace: [realpathSync(ws)] })
  const controlled = createPersistingLauncher(() => store)
  const started = await startManager({
    paths,
    magic,
    launch: overrides?.launch ?? controlled.launcher,
    clusterTimings: FAST_TIMINGS,
    stopGraceMs: 120,
    stopKillMs: 120,
    ...(overrides?.now === undefined ? {} : { now: overrides.now }),
    probeIntervalMs: overrides?.probeIntervalMs ?? 30,
    keepAliveMs: overrides?.keepAliveMs ?? 2_000,
  })
  if (started.role !== 'manager') throw new Error(`startManager failed: ${started.role}`)
  const clients: ManagerClient[] = []
  const observerClosers: Array<() => void> = []

  cleanups.push(async () => {
    for (const c of clients) c.close()
    for (const closeObs of observerClosers) closeObs()
    started.manager.stop('test done')
    await started.manager.waitUntilExit()
    store.close()
    rmSync(paths.dir, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  })

  return {
    root,
    ws: realpathSync(ws),
    magic,
    paths,
    store,
    manager: started.manager,
    spawns: controlled.spawns,
    emitStored(spawn, partial) {
      const svc = store.serviceFor(partial.session)
      const full = { ...partial, id: partial.id ?? svc.nextId() } as KernelEvent
      svc.appendEvent(full)
      spawn.emit({ t: 'ev', event: full })
      return full
    },
    async connect(opts) {
      const client = await connectManager(paths.socket, {
        cwd: realpathSync(ws),
        expectedIdentity: started.manager.identity,
        ...opts,
      })
      if (!client) throw new Error('connectManager returned undefined')
      clients.push(client)
      return client
    },
    async openObserver() {
      const sock = await Bun.connect({ unix: paths.socket, socket: socketHandlers() })
      const link = linkOf<NativeResponse>(sock as never)
      const received: NativeResponse[] = []
      link.onMessage((m) => received.push(m))
      link.send({
        t: 'hello',
        role: 'observer',
        protocol: started.manager.identity.protocol,
        version: started.manager.identity.version,
        source: started.manager.identity.source,
        base: magic.base,
      } as unknown as NativeRequest)
      await waitUntil(() => received.some((m) => m.t === 'native.welcome'), 'observer welcome')
      observerClosers.push(() => link.close())
      return {
        received,
        send: (req: NativeRequest) => { link.send(req as unknown as never) },
        close: () => link.close(),
      }
    },
  }
}

function seedSession(store: ReturnType<typeof createRecordsStore>, session: string, opts?: { title?: string; at?: number }): number {
  const at = opts?.at ?? Date.now()
  store.createSession(session, at)
  if (opts?.title) store.setSessionTitle(session, opts.title, at)
  const svc = store.serviceFor(session)
  svc.appendEntry({ kind: 'user', content: { text: opts?.title ?? `init-${session}` }, at })
  svc.appendEntry({ kind: 'assistant', content: { text: `reply-${session}` }, at: at + 1 })
  return at
}

describe('会话归档门禁、状态收敛与在途通知生命周期', () => {
  test('空闲探测只更新终端，真实会话变更仍推送给原生客户端', async () => {
    const h = await setupHarness('idle-probe')
    const session = 'probe-session'
    seedSession(h.store, session)
    h.store.serviceFor(session).inputs.accept({ text: '待处理', ref: 'queued' }, Date.now())
    const terminal = await h.connect({ session })
    let revision = 0
    terminal.onRuns((_, value) => { revision = value })
    await waitUntil(() => revision >= 2, 'terminal runs')
    const observer = await h.openObserver()
    expect(observer.received.some(message => message.t === 'native.welcome' &&
      message.projection.works.some(work => work.session === session && work.queuedInputs === 1))).toBe(true)
    const start = revision
    await waitUntil(() => revision >= start + 2, 'idle probes')
    expect(observer.received.some(message => message.t === 'native.projection')).toBe(false)

    terminal.send({ type: 'input.manage', action: 'withdraw', ref: 'queued', revision: 0 })
    await waitUntil(() => observer.received.some(message => message.t === 'native.projection' &&
      message.projection.works.some(work => work.session === session && !work.queuedInputs)), 'queue drained')
  })

  test('运行中拒绝归档；停稳后归档禁用输入与改名，恢复解冻且历史可读', async () => {
    const h = await setupHarness('guard')
    seedSession(h.store, 's-guard', { title: '原始会话' })

    const client = await h.connect({ session: 's-guard' })
    const events: KernelEvent[] = []
    client.onEvent((e) => events.push(e))

    client.send({ type: 'input.submit', text: '启动轮次', ref: 'guard-init' })
    await waitUntil(
      () => events.some((e) => e.kind === 'input.settled' && e.data.ref === 'guard-init' && e.data.ok),
      'guard-init settled',
    )
    const spawn = await waitUntil(() => h.spawns.find((s) => s.session === 's-guard'), 's-guard spawn')
    h.emitStored(spawn, { session: 's-guard', turn: 1, at: Date.now(), kind: 'turn.start', data: {} })
    await waitUntil(() => h.manager.runs().some((r) => r.session === 's-guard' && r.state === 'running'), 'run running')

    // 运行中归档必须拒绝
    client.send({ type: 'session.archive', session: 's-guard' })
    const denied = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'session.managed' }> =>
        e.kind === 'session.managed' && e.data.session === 's-guard' && e.data.action === 'archive'),
      'running archive denied',
    )
    expect(denied.data.ok).toBe(false)
    expect(denied.data.error).toContain('暂不能归档')

    // 轮次结束后等待状态回到 idle，即可归档
    h.emitStored(spawn, { session: 's-guard', turn: 1, at: Date.now(), kind: 'turn.end', data: { reason: 'settled' } })
    h.emitStored(spawn, { session: 's-guard', turn: null, at: Date.now(), kind: 'agent.state', data: { state: 'waiting' } })
    await waitUntil(() => h.manager.runs().some((r) => r.session === 's-guard' && r.state === 'idle'), 'run idle')

    events.length = 0
    client.send({ type: 'session.archive', session: 's-guard' })
    const archived = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'session.managed' }> =>
        e.kind === 'session.managed' && e.data.action === 'archive'),
      'idle archived',
    )
    expect(archived.data).toMatchObject({ ok: true, archived: true })
    expect(h.store.isSessionArchived('s-guard')).toBe(true)

    // 已归档会话禁止改名与提交新输入
    events.length = 0
    client.send({ type: 'session.rename', session: 's-guard', title: '不该生效' })
    const renameDenied = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'session.managed' }> =>
        e.kind === 'session.managed' && e.data.action === 'rename'),
      'archived rename denied',
    )
    expect(renameDenied.data.ok).toBe(false)
    expect(renameDenied.data.error).toContain('已归档')

    client.send({ type: 'input.submit', text: '归档后再写', ref: 'arch-reject-ref' })
    const submitDenied = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'input.settled' }> =>
        e.kind === 'input.settled' && e.data.ref === 'arch-reject-ref'),
      'archived input rejected',
    )
    expect(submitDenied.data.ok).toBe(false)

    // 恢复会话后可正常改名并提交输入
    client.send({ type: 'session.restore', session: 's-guard' })
    const restored = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'session.managed' }> =>
        e.kind === 'session.managed' && e.data.action === 'restore'),
      'restored',
    )
    expect(restored.data).toMatchObject({ ok: true, archived: false })

    client.send({ type: 'session.rename', session: 's-guard', title: '恢复后新名' })
    const renamed = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'session.managed' }> =>
        e.kind === 'session.managed' && e.data.action === 'rename' && e.data.ok),
      'renamed after restore',
    )
    expect(renamed.data.ok).toBe(true)
    expect((await h.store.listSessions()).find((s) => s.id === 's-guard')?.title).toBe('恢复后新名')
  })

  test('先受理后归档清理未读通知，多轮完成/失败按序更新并在新轮清除旧通知', async () => {
    let clock = 10_000
    const h = await setupHarness('notices', { now: () => clock })
    seedSession(h.store, 's-n1', { title: '通知会话1', at: 1_000 })
    seedSession(h.store, 's-n2', { title: '通知会话2', at: 2_000 })

    const obs = await h.openObserver()
    const c1 = await h.connect({ session: 's-n1' })
    const notices1: RunNotice[] = []
    c1.onNotice((n) => notices1.push(n))
    const evs1: KernelEvent[] = []
    c1.onEvent((e) => evs1.push(e))

    c1.send({ type: 'input.submit', text: 'n1', ref: 'n1-init' })
    await waitUntil(() => evs1.some((e) => e.kind === 'input.settled' && e.data.ref === 'n1-init' && e.data.ok), 'n1-init settled')
    const spawn1 = await waitUntil(() => h.spawns.find((s) => s.session === 's-n1'), 'spawn s-n1')
    h.emitStored(spawn1, { session: 's-n1', turn: 1, at: 3_000, kind: 'turn.start', data: {} })
    h.emitStored(spawn1, { session: 's-n1', turn: 1, at: 3_100, kind: 'turn.end', data: { reason: 'settled' } })
    h.emitStored(spawn1, { session: 's-n1', turn: null, at: 3_100, kind: 'agent.state', data: { state: 'waiting' } })
    await waitUntil(() => notices1.some((n) => n.session === 's-n1' && n.kind === 'done'), 'done notice arrived')

    // 重连查看 unread，并开启第二会话生成更晚的 failed notice 验证排序
    clock = 20_000
    const c2 = await h.connect({ session: 's-n2' })
    const evs2: KernelEvent[] = []
    c2.onEvent((e) => evs2.push(e))
    c2.send({ type: 'input.submit', text: 'n2', ref: 'n2-init' })
    await waitUntil(() => evs2.some((e) => e.kind === 'input.settled' && e.data.ref === 'n2-init' && e.data.ok), 'n2-init settled')
    const spawn2 = await waitUntil(() => h.spawns.find((s) => s.session === 's-n2'), 'spawn s-n2')
    h.emitStored(spawn2, { session: 's-n2', turn: 1, at: 4_000, kind: 'turn.start', data: {} })
    h.emitStored(spawn2, { session: 's-n2', turn: 1, at: 4_100, kind: 'turn.end', data: { reason: 'error' } })
    h.emitStored(spawn2, { session: 's-n2', turn: null, at: 4_100, kind: 'agent.state', data: { state: 'waiting' } })
    await waitUntil(() => h.store.attention.list().length === 2, 'two unread notices persisted')

    const cCheck = await h.connect()
    expect(cCheck.unread.map((n) => [n.session, n.kind])).toEqual([
      ['s-n1', 'done'],
      ['s-n2', 'failed'],
    ])

    // s-n1 归档必须原子清空其未读通知，并同步给原生观察者
    c1.send({ type: 'session.archive', session: 's-n1' })
    await waitUntil(() => h.store.isSessionArchived('s-n1'), 's-n1 archived')
    await waitUntil(() => h.store.attention.list().every((n) => n.session !== 's-n1'), 's-n1 notice cleared on archive')
    await waitUntil(
      () => obs.received.some((m) => m.t === 'native.projection' && m.projection.works.every((w) => w.session !== 's-n1' || !w.currentNotice?.unread)),
      'observer projection updated',
    )

    // s-n2 开启新一轮：自动清除 s-n2 既有未读完成/失败提示
    c2.send({ type: 'input.submit', text: '继续新轮', ref: 'next-turn-clear' })
    await waitUntil(() => h.store.attention.list().length === 0, 'new turn clears previous notice')
  })

  test('只读历史分页、多行/组合 Unicode 通知完整性与空会话零创建契约', async () => {
    const h = await setupHarness('readonly')

    // 空会话读历史绝不建立会话行也不返回伪造历史
    const emptyClient = await h.connect()
    const emptyEvs: KernelEvent[] = []
    emptyClient.onEvent((e) => emptyEvs.push(e))
    emptyClient.send({ type: 'history.read' })
    // 借由 sync 命令作为事件环屏障，替代固定睡眠
    emptyClient.send({ type: 'session.list' })
    await waitUntil(() => emptyEvs.some((e) => e.kind === 'session.state'), 'session.list barrier')
    expect(emptyEvs.some((e) => e.kind === 'session.history')).toBe(false)
    expect(await h.store.listSessions()).toEqual([])

    // 多行 + Unicode 组合字符长文本会话，归档后仍可经原生读历史分页读取且不拉起执行者
    const complexText = '第一行摘要 e\u0301 👨🏽‍💻\n'.repeat(20) + '结尾标记'
    h.store.createSession('s-hist', 1_000)
    const svc = h.store.serviceFor('s-hist')
    svc.appendEntry({ kind: 'user', content: { text: '提问' }, at: 1_001 })
    svc.appendEntry({ kind: 'assistant', content: { text: complexText }, at: 1_002 })
    h.store.setSessionArchived('s-hist', true)

    const spawnsBefore = h.spawns.length
    const obs = await h.openObserver()
    obs.send({ t: 'native.history', request: 'ro-1', session: 's-hist' })
    const res = await waitUntil(
      () => obs.received.find((m) => m.t === 'native.history.result' && m.request === 'ro-1'),
      'native history result',
    )
    if (res.t !== 'native.history.result') throw new Error('bad type')
    expect(res.entries?.some((e) => e.content && 'text' in e.content && e.content.text === complexText)).toBe(true)
    expect(h.spawns.length).toBe(spawnsBefore)
  })

  test('伴侣从最近历史向上续读，跨页配对工具调用与大输出，不启动执行者', async () => {
    const h = await setupHarness('rich')
    const session = 'rich-report'
    h.store.createSession(session, 1)
    const svc = h.store.serviceFor(session)
    const blob = await h.store.blobs.put('对话记录中的工具输出')
    svc.appendEntry({ kind: 'user', content: { text: '检查' }, at: 1 })
    for (let i = 0; i < 26; i++) {
      svc.appendEntry({ kind: 'tool-call', content: { text: '' }, at: i + 2, payload: { id: String(i), name: 'read', args: { path: i + '.ts' } } })
    }
    for (let i = 0; i < 26; i++) {
      svc.appendEntry({ kind: 'tool-result', content: { text: '完成' }, at: i + 28, payload: { call: String(i), ok: true, output: { blob } } })
    }
    for (let i = 0; i < 49; i++) svc.appendEntry({ kind: 'assistant', at: i + 54, content: { text: '# 结论 ' + i } })
    const obs = await h.openObserver()
    async function history(request: string, before?: number) {
      obs.send({ t: 'companion.history', session, request, before })
      const response = await waitUntil(
        () => obs.received.find(m => m.t === 'companion.result' && m.request === request),
        '伴侣历史 ' + request,
      )
      if (response.t !== 'companion.result' || !response.rich) throw Error(JSON.stringify(response))
      return response
    }
    const last = await history('最新')
    expect(last.rich?.at(-1)?.blocks).toMatchObject([{ kind: 'heading', spans: [{ text: '结论 48' }] }])
    expect(last.before).toBeDefined()
    const first = await history('前页', last.before)
    const rows = [...first.rich!, ...last.rich!]
    expect(rows).toHaveLength(51)
    expect(rows[1]?.activity?.steps).toHaveLength(26)
    expect(rows[1]?.activity?.steps.every(s => s.name === 'read' && s.output === '对话记录中的工具输出')).toBe(true)
    expect(first.before).toBeUndefined()

    const large = 'a'.repeat(600 * 1024)
    svc.appendEntry({ kind: 'user', at: 103, content: { text: large } })
    const block = (await history('长消息')).rich?.at(-1)?.blocks[0]
    expect(block?.kind === 'prose' && block.spans[0]?.text.length).toBe(large.length)
    svc.appendEntry({ kind: 'user', at: 104, content: { text: large + large } })
    const preview = (await history('超帧')).rich?.at(-1)?.blocks[0]
    expect(preview?.kind === 'prose' && preview.spans[0]?.text).toContain('已截断')
    svc.appendEntry({ kind: 'assistant', at: 105, content: { text: '结论' }, payload: {
      reasoning: large, reasoningState: {
        protocol: 'responses', endpoint: 'https://example.test/v1', provider: 'local', model: 'm', items: [{ opaque: large }],
      },
    } })
    expect((await history('推理摘要')).rich?.at(-1)?.reasoning?.length).toBe(large.length)
    expect(h.spawns).toHaveLength(0)
  })

  test('协作组根会话原子归档与子会话共享未读清空', async () => {
    const h = await setupHarness('collab')
    seedSession(h.store, 'coord', { title: '协调主会话', at: 1_000 })
    const model = {
      choice: 'cantrip' as const,
      provider: 'mock',
      model: 'm-fast',
      protocol: 'chat-completions' as const,
      endpoint: 'https://example.invalid/v1',
    }
    const coord = h.store.collaboration.ensureCoordinator({ collabId: 'coord', sessionId: 'coord', model, at: 1_001 })
    h.store.collaboration.registerWorker({ collabId: coord.collabId, name: 'worker-1', sessionId: 'w-1', model, at: 1_002 })
    h.store.collaboration.updateMemberState('coord', { state: 'stopped', at: 1_003 })
    h.store.collaboration.updateMemberState('w-1', { state: 'stopped', at: 1_003 })
    seedSession(h.store, 'w-1', { title: '工人1', at: 1_003 })
    const coordSvc = h.store.serviceFor('coord')
    const coordEndId = coordSvc.nextId()
    coordSvc.appendEvent({ id: coordEndId, session: 'coord', turn: 1, at: 2_000, kind: 'turn.end', data: { reason: 'settled' } })
    const wSvc = h.store.serviceFor('w-1')
    const wEndId = wSvc.nextId()
    wSvc.appendEvent({ id: wEndId, session: 'w-1', turn: 1, at: 2_001, kind: 'turn.end', data: { reason: 'settled' } })
    h.store.attention.put({ id: `coord:done:${coordEndId}`, session: 'coord', kind: 'done', fact: String(coordEndId), at: 2_000, detail: '协调用完', source: { session: 'coord', event: coordEndId }, unread: true, deliveredTo: [] })
    h.store.attention.put({ id: `coord:done:${wEndId}`, session: 'coord', kind: 'done', fact: String(wEndId), at: 2_001, detail: '工人用完', source: { session: 'w-1', event: wEndId }, unread: true, deliveredTo: [] })

    const client = await h.connect()
    const events: KernelEvent[] = []
    client.onEvent((e) => events.push(e))

    // 从 worker 会话调用 archive 会规范映射到根会话完成全组原子归档，且清空组内未读通知
    client.send({ type: 'session.archive', session: 'w-1' })
    const managed = await waitUntil(
      () => events.find((e): e is Extract<KernelEvent, { kind: 'session.managed' }> =>
        e.kind === 'session.managed' && e.data.action === 'archive'),
      'collab archived via root',
    )
    expect(managed.data).toMatchObject({ ok: true, session: 'coord', archived: true })
    expect(h.store.isSessionArchived('coord')).toBe(true)
    expect(h.store.attention.list()).toEqual([])
  })
})

describe('无头压缩控制面协议与客户端断连恢复边界', () => {
  test('活跃压缩期间客户端断开保留执行者直至完成，重连可查询终态并支持取消/拒档与空会话检查', async () => {
    let releaseCompact: (() => void) | undefined
    const compactControl = {
      requests: [] as Array<{ requestId: string; focus?: string }>,
      cancellations: [] as string[],
      deferSecond: true,
    }

    const activeHandles = new Map<number, FakeExecutorHandle>()
    let h: SessionHarness

    const compactLauncher: ExecutorLauncher = {
      spawn(request: ExecutorSpawn): ExecutorSpawned {
        const [managerLink, executorLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
        const exitListeners: Array<(reason: string) => void> = []
        const handle: FakeExecutorHandle = {
          request,
          executorLink,
          got: [],
          received: [],
          session: request.session,
          cancelled: false,
          killed: false,
          exited: false,
          emit: (msg) => executorLink.send(msg),
          emitReady() {
            executorLink.send({ t: 'assembled', session: handle.session, workspace: [request.cwd] })
            executorLink.send({ t: 'ready' })
          },
          emitBound(session) {
            handle.session = session
            executorLink.send({ t: 'bound', session })
          },
          emitExit(reason = 'stopped') {
            if (handle.exited) return
            handle.exited = true
            managerLink.close()
            for (const fn of [...exitListeners]) fn(reason)
          },
          exit: (r = 'exit') => handle.emitExit(r),
        }
        activeHandles.set(request.gen, handle)

        executorLink.onMessage((msg) => {
          handle.received.push(msg)
          if (msg.t === 'snapshot') {
            executorLink.send({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
            return
          }
          if (msg.t === 'bye') {
            executorLink.send({ t: 'stopping', why: msg.why })
            queueMicrotask(() => handle.emitExit(msg.why))
            return
          }
          if (msg.t === 'compact') {
            compactControl.requests.push(msg.request)
            executorLink.send({ t: 'compact.started', requestId: msg.request.requestId })
            if (msg.request.requestId === 'cmp-1') {
              releaseCompact = () => {
                const sid = handle.session!
                const recs = h.store.serviceFor(sid)
                const summaryEntry = recs.appendEntry({
                  kind: 'summary',
                  content: { text: '已交接摘要' },
                  payload: { format: 'compaction-v2', previousSummary: null, from: 1, coveredThrough: 2, sources: [] },
                  at: Date.now(),
                })
                const doneState: CompactState = {
                  requestId: 'cmp-1',
                  accepted: true,
                  trigger: 'slash',
                  state: 'completed',
                  summary: summaryEntry,
                }
                recs.appendEvent({ id: recs.nextId(), session: sid, turn: null, at: Date.now(), kind: 'compact.state', data: doneState })
                executorLink.send({ t: 'compact.result', requestId: 'cmp-1', state: doneState })
              }
            }
            return
          }
          if (msg.t === 'compact.cancel') {
            compactControl.cancellations.push(msg.requestId)
            executorLink.send({
              t: 'compact.result',
              requestId: msg.requestId,
              state: { requestId: msg.requestId, state: 'cancelled', reason: '用户已取消本次压缩' },
            })
          }
        })

        queueMicrotask(() => { if (!handle.exited) handle.emitReady() })

        return {
          link: managerLink,
          onExit: (cb) => exitListeners.push(cb),
          cancel: () => { handle.cancelled = true; handle.emitExit('cancelled') },
          kill: () => { handle.killed = true; handle.emitExit('killed') },
        }
      },
    }

    h = await setupHarness('compact', { keepAliveMs: 80, probeIntervalMs: 25, launch: compactLauncher })
    seedSession(h.store, 's-cmp', { title: '压缩会话' })

    const c1 = await h.connect({ session: 's-cmp' })
    const evs1: KernelEvent[] = []
    c1.onEvent((e) => evs1.push(e))

    // 触发首个压缩请求并等待进入 running 态
    c1.send({ type: 'compact.request', requestId: 'cmp-1', session: 's-cmp', focus: '保留关键边界' })
    await waitUntil(() => compactControl.requests.some((r) => r.requestId === 'cmp-1'), 'compact dispatched')
    await waitUntil(
      () => evs1.some((e) => e.kind === 'compact.state' && e.data.requestId === 'cmp-1' && e.data.state === 'running'),
      'compact running',
    )

    // 客户端突然断开：活跃压缩绝不能随客户端断开中止
    c1.close()
    await waitUntil(() => h.manager.clients() === 0, 'client disconnected')
    expect(h.manager.executors().some((e) => e.session === 's-cmp')).toBe(true)

    releaseCompact!()
    await waitUntil(
      async () => {
        for await (const e of h.store.serviceFor('s-cmp').readEvents('s-cmp')) {
          if (e.kind === 'compact.state' && e.data.requestId === 'cmp-1' && e.data.state === 'completed') return true
        }
        return false
      },
      'compact completed while disconnected',
    )
    // 完成后无客户端且空闲：宽限到期自动回收执行者
    await waitUntil(() => h.manager.executors().length === 0, 'executor reclaimed after compact idle')

    // 重连查询终态与不存在的 requestId；并验证第二个请求可取消、空会话/归档会话正确拒收
    const c2 = await h.connect({ session: 's-cmp' })
    const evs2: KernelEvent[] = []
    c2.onEvent((e) => evs2.push(e))

    c2.send({ type: 'compact.query', requestId: 'cmp-1', session: 's-cmp' })
    const queried = await waitUntil(
      () => evs2.find((e): e is Extract<KernelEvent, { kind: 'compact.state' }> =>
        e.kind === 'compact.state' && e.data.requestId === 'cmp-1'),
      'compact.query completed',
    )
    expect(queried.data.state).toBe('completed')

    c2.send({ type: 'compact.query', requestId: 'cmp-missing', session: 's-cmp' })
    const unknown = await waitUntil(
      () => evs2.find((e): e is Extract<KernelEvent, { kind: 'compact.state' }> =>
        e.kind === 'compact.state' && e.data.requestId === 'cmp-missing'),
      'compact.query unknown',
    )
    expect(unknown.data.state).toBe('unknown')

    c2.send({ type: 'compact.request', requestId: 'cmp-2', session: 's-cmp' })
    await waitUntil(() => compactControl.requests.some((r) => r.requestId === 'cmp-2'), 'cmp-2 running')
    c2.send({ type: 'compact.cancel', requestId: 'cmp-2', session: 's-cmp' })
    const cancelled = await waitUntil(
      () => evs2.find((e): e is Extract<KernelEvent, { kind: 'compact.state' }> =>
        e.kind === 'compact.state' && e.data.requestId === 'cmp-2' && e.data.state === 'cancelled'),
      'cmp-2 cancelled',
    )
    expect(cancelled.data.state).toBe('cancelled')
    expect(compactControl.cancellations).toEqual(['cmp-2'])

    c2.send({ type: 'compact.request', requestId: 'cmp-empty', session: 'no-such-session' })
    const noMat = await waitUntil(
      () => evs2.find((e): e is Extract<KernelEvent, { kind: 'compact.state' }> =>
        e.kind === 'compact.state' && e.data.requestId === 'cmp-empty'),
      'no-material rejected',
    )
    expect(noMat.data.state).toBe('no-material')
  })
})
