/** 验证执行者登记、快照、代次、停止与通知路由。 */

import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventKind, KernelEvent, RunRow, RunSnapshot } from '@magic/protocol'
import { createRecordsStore } from '@magic/engine'
import { connectManager } from '@magic/tui'
import type { ManagerClient } from '@magic/tui'
import { startManager } from '@magic/engine'
import type { ExecutorLauncher, ExecutorSpawn, ExecutorSpawned, Manager } from '@magic/engine'
import type { ExecutorToManager, ManagerToExecutor } from '@magic/protocol'
import type { Link } from '@magic/tui'
import { localLinks } from './executor-test-channel.ts'
import { runPathsOf } from '@magic/tui'
import { removeDir, tempDir } from './tmp.ts'
import { attentionFacts } from './resident-attention-fixture.ts'

/** 一块沙地——形制与 `run-executor.test.ts` 那一处同（两处各是一片独立沙地，不共用状态）。 */
type Ground = {
  readonly root: string
  readonly magic: { readonly home: string; readonly base: string }
  readonly dataDir: string
  readonly tmp: string
  readonly ws: string
  dispose(): void
}

function ground(name: string): Ground {
  const root = tempDir(`magic-runs-${name}-`)
  const home = join(root, 'home')
  const base = join(root, 'base')
  const dataDir = base
  const ws = join(root, 'ws')
  for (const dir of [home, base, dataDir, ws]) mkdirSync(dir, { recursive: true })

  writeFileSync(
    join(base, 'config.json'),
    JSON.stringify({
      models: {default: {provider: "x", model: 'm'}, cantrip: {provider: "x", model: 'm'}, spell: {provider: "x", model: 'm'}, arcane: {provider: "x", model: 'm'}},
      providers: { x: { protocol: 'chat-completions', baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-test' } },
      dataDir,
    }),
  )

  return {
    root,
    magic: { home, base },
    dataDir,
    // socket 路径有 104 字节上限，沙地本身已经很深——第二落点取系统临时目录（同 U48）
    tmp: tmpdir(),
    ws,
    dispose: () => {
      removeDir(runPathsOf({ home, base }, tmpdir()).dir)
      removeDir(root)
    },
  }
}

/**
 * 一个**说线上话的假执行者**——它替真进程说话，故这一支里每一条判据都只问管理者。
 *
 * 它只做真执行者会做的那几件：登记（`hello`）、报 `ready`、开张（`bound`）、发事件、
 * 答快照、收摊前说一声（`done` / `stopping`）。
 */
type Fake = {
  readonly gen: number
  readonly request: ExecutorSpawn
  /** 管理者送到这一头的东西（按到达序）——命令与快照请求都在里头。 */
  readonly got: ManagerToExecutor[]
  send(message: ExecutorToManager): void
  /** 一条内核事件——返回它的 id。 */
  emit(kind: EventKind, data: unknown, session: string | null, at?: number): number
  /** 这一条工具调用开始了（`tool.call` 与那次的 id 一起交回）。 */
  toolCall(name: string, session: string): number
  ready(session: string | null): void
  stopping(why: string): void
  exit(reason: string): void
  close(): void
}

type Bench = {
  readonly manager: Manager
  /** 发过几次车（按序）——各支按第几次取那一头。 */
  readonly requests: readonly { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[]
  /** 把第 `index` 次发车的执行者「接上」（它连回管理者、报上姓名）。 */
  attach(index: number): Promise<Fake>
  /** 所有接上的那一头。 */
  readonly fakes: Fake[]
  dispose(): Promise<void>
}

/** 等一个条件成立（默认 5 秒）——**轮询是用例的事**，产品那几跳都是事件驱动的。 */
async function waitFor(what: string, ok: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`)
    await Bun.sleep(10)
  }
}

/** 立一摊：真管理者 ＋ 假执行者。 */
async function bench(g: Ground, overrides: Record<string, unknown> = {}): Promise<Bench> {
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.ws] })
  const requests: { readonly request: ExecutorSpawn; readonly link: Link<ManagerToExecutor> }[] = []
  const exits = new Map<number, (reason: string) => void>()
  const fakes: Fake[] = []

  const launcher: ExecutorLauncher = {
    spawn(request: ExecutorSpawn): ExecutorSpawned {
      const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
      requests.push({ request, link: agentLink })
      return {
          link: managerLink,
        // 假进程号：只作诊断（这一支里没人按 PID 找它）——取一段不会撞上真进程的号
        onExit(listener) {
          exits.set(request.gen, listener)
        },
        cancel() {
          exits.get(request.gen)?.('被叫停')
        },
      }
    },
  }

  const started = await startManager({
    paths: runPathsOf(g.magic, g.tmp),
    magic: g.magic,
    launch: launcher,
    // 生命探测调快（那一跳顺带重推运行事实、也顺带核对「待确认」那些）
    probeIntervalMs: 60,
    ...overrides,
  })
  if (started.role !== 'manager') throw new Error(`没立起来：${started.role}`)
  const manager = started.manager

  const attach = async (index: number): Promise<Fake> => {
    const entry = requests[index]
    if (entry === undefined) throw new Error(`第 ${index} 次发车都还没有`)

    const link = entry.link
    const got: ManagerToExecutor[] = []
    link.onMessage((message) => got.push(message))

    const fake: Fake = {
      gen: entry.request.gen,
      request: entry.request,
      got,
      send: (message) => void link.send(message),
      emit(kind, data, session, at = Date.now()) {
        const id = store.serviceFor(session ?? '').nextId()
        const event = { id, session: session ?? '', turn: null, at, kind, data } as KernelEvent
        store.appendEvent(event)
        link.send({ t: 'ev', event })
        return id
      },
      toolCall(name, session) {
        return fake.emit('tool.call', { name, args: {} }, session)
      },
      ready(session) {
        link.send({ t: 'assembled', session, workspace: [g.ws] })
        link.send({ t: 'ready' })
      },
      stopping(why) {
        link.send({ t: 'stopping', why })
      },
      exit(reason) {
        exits.get(entry.request.gen)?.(reason)
      },
      close() {
        link.close()
      },
    }

    fakes.push(fake)
    return fake
  }

  return {
    manager,
    requests,
    fakes,
    attach,
    dispose: async () => {
      for (const fake of fakes) fake.close()
      manager.stop('用例收尾')
      await manager.waitUntilExit()
      store.close()
      g.dispose()
    },
  }
}

/**
 * 让几条会话**真在库里**——列表按目录说话（`rows()` 只对点得出名的会话说状态）。
 *
 * 真跑时那是执行者写出来的；这一支里假执行者不发条目，故由用例自己把它们落进库
 * （改一次名就是「这一行在」，判据与 `resume` 那道校验同一把尺子）。
 */
function seed(g: Ground, sessions: readonly string[]): void {
  const store = createRecordsStore({ dataDir: g.dataDir, workspace: [g.ws] })
  for (const [at, session] of sessions.entries()) {
    store.setSessionTitle(session, `会话 ${session}`, 1_000 + at)
  }
  store.close()
}

/** 连一个窗口上去——顺带把它收到的运行事实收着（各支直接读最后一份）。 */
async function open(g: Ground, manager: Manager): Promise<ManagerClient> {
  const client = await connectManager(manager.socketPath, { cwd: g.ws, label: '窗口' })
  if (client === undefined) throw new Error('连不上管理者')
  return client
}

/** 一条读数（按会话找）——找不到返回 `undefined`（不是空行）。 */
const rowOf = (client: ManagerClient, session: string): RunRow | undefined =>
  client.runs().find((row) => row.session === session)

describe('那五行在真管理者上逐行走一遍', () => {
  test('同一代上把状态推着走——每一步读到的都是事实说的那一行', async () => {
    const g = ground('states')
    seed(g, ['s-1'])
    const b = await bench(g)
    const client = await open(g, b.manager)

    try {
      client.send({ type: 'input.submit', text: '受控执行者测试输入' })
      await waitFor('发车', () => b.requests.length === 1)
      const fake = await b.attach(0)

      // ① **发车到 ready 之间**：还没开张，故列表里没有它——但那一代的事实是「在跑」
      fake.ready(null)
      await waitFor('接上了', () => b.manager.executors().length === 1)
      expect(client.runs().some((row) => row.state === 'running')).toBe(false) // 还没会话可挂

      fake.send({ t: 'bound', session: 's-1' })
      fake.emit('agent.state', { state: 'waiting' }, 's-1')
      await waitFor('开张', () => rowOf(client, 's-1') !== undefined)

      // ② **当前空闲**——起来了、手上没事

      // ③ **执行中**——一轮起来、模型调用在途
      fake.emit('turn.start', {}, 's-1')
      fake.emit('agent.state', { state: 'resumed' }, 's-1')
      await waitFor('执行中', () => rowOf(client, 's-1')?.state === 'running')
      const asked = fake.emit('model.call.start', { model: 'm', inputBudget: 200_000 }, 's-1')
      await waitFor('在等模型', () => rowOf(client, 's-1')?.action === '正在等 m 回话')

      // ④ **执行中 · 正在跑工具**
      const call = fake.toolCall('bash', 's-1')
      await waitFor('在跑工具', () => rowOf(client, 's-1')?.action === '正在跑 bash')

      // ⑤ **当前空闲**——一轮好好收束
      fake.emit('tool.result', { call, ok: true, output: { text: 'ok' } }, 's-1')
      fake.emit('turn.end', { reason: 'settled' }, 's-1')
      fake.emit('agent.state', { state: 'waiting' }, 's-1')
      await waitFor('收束回空闲', () => rowOf(client, 's-1')?.state === 'idle')
      expect(rowOf(client, 's-1')?.progress?.what).toBe('本轮已完成')
      expect(asked).toBeGreaterThan(0)

      // ⑥ **停止中**——它受理了停止，资源还没退完
      fake.stopping('没人看了，手上也没有在跑的事')
      await waitFor('停止中', () => rowOf(client, 's-1')?.state === 'stopping')
      expect(rowOf(client, 's-1')?.holds).toBe(true)

      // ⑦ **当前空闲**——它自己走完了（上一轮是好好收的）
      fake.exit('进程正常退出')
      await waitFor('收摊', () => rowOf(client, 's-1')?.state === 'idle')
      expect(rowOf(client, 's-1')?.holds).toBe(false)
    } finally {
      client.close()
      await b.dispose()
    }
  }, 30_000)

  test('被打断的那一代收摊 ⇒ 已停止 · 手动中断（不是「当前空闲」）', async () => {
    const g = ground('aborted')
    seed(g, ['s-2'])
    const b = await bench(g)
    const client = await open(g, b.manager)

    try {
      client.send({ type: 'input.submit', text: '受控执行者测试输入' })
      await waitFor('发车', () => b.requests.length === 1)
      const fake = await b.attach(0)
      fake.ready(null)
      fake.send({ t: 'bound', session: 's-2' })
      await waitFor('开张', () => rowOf(client, 's-2') !== undefined)

      fake.emit('turn.start', {}, 's-2')
      fake.emit('agent.state', { state: 'resumed' }, 's-2')
      await waitFor('跑起来了', () => rowOf(client, 's-2')?.state === 'running')

      // 这一轮被**打断**（Ctrl+C 那条路），随后这一代自己收了摊
      fake.emit('turn.end', { reason: 'aborted' }, 's-2')
      fake.emit('agent.state', { state: 'waiting' }, 's-2')
      fake.stopping('没人看了')
      // 「受理了停止」与「进程真退了」是**两条**，次序要在用例里立得住：
      // 真执行者那两跳之间隔着收尾（几秒），这一支得等管理者先收下那一句
      await waitFor('受理了停止', () => rowOf(client, 's-2')?.state === 'stopping')
      fake.exit('进程正常退出')

      await waitFor('已停止', () => rowOf(client, 's-2')?.state === 'stopped')
      expect(rowOf(client, 's-2')?.reason).toBe('手动中断')
    } finally {
      client.close()
      await b.dispose()
    }
  }, 30_000)

  test('被杀的那一代 ⇒ 已停止 · 异常退出（没有收场回执，就不伪报正常收束）', async () => {
    const g = ground('crashed')
    seed(g, ['s-3'])
    const b = await bench(g)
    const client = await open(g, b.manager)

    try {
      client.send({ type: 'input.submit', text: '受控执行者测试输入' })
      await waitFor('发车', () => b.requests.length === 1)
      const fake = await b.attach(0)
      fake.ready(null)
      fake.send({ t: 'bound', session: 's-3' })
      await waitFor('开张', () => rowOf(client, 's-3') !== undefined)
      fake.emit('turn.start', {}, 's-3')
      await waitFor('跑起来了', () => rowOf(client, 's-3')?.state === 'running')

      // 半路没了——**没说过 `stopping`、也没说过 `done`**
      fake.exit('进程退出（码 null）')

      await waitFor('已停止', () => rowOf(client, 's-3')?.state === 'stopped')
      expect(rowOf(client, 's-3')?.reason).toContain('异常退出')
    } finally {
      client.close()
      await b.dispose()
    }
  }, 30_000)

  test('入口自己空闲时，列表里照旧看得见别条在跑（不显示成整件工作已结束）', async () => {
    const g = ground('summary')
    seed(g, ['s-a', 's-b'])
    const b = await bench(g)
    const client = await open(g, b.manager)

    try {
      // **预热件让位**（三期）：先选中种子会话（预热件就地请退），提交经「明确继续」
      // 按会话发车——假执行者叙事保持：bind 到 s-a，行叙事与旧契约同形。
      client.send({ type: 'session.open', session: 's-a' })
      client.send({ type: 'input.submit', text: '受控执行者测试输入' })
      await waitFor('发车', () => b.requests.some(one => one.request.session === 's-a'))
      const one = await b.attach(b.requests.length - 1)
      one.ready('s-a')
      one.send({ t: 'bound', session: 's-a' })
      one.emit('turn.start', {}, 's-a')
      one.emit('agent.state', { state: 'resumed' }, 's-a')
      await waitFor('s-a 在跑', () => rowOf(client, 's-a')?.state === 'running')

      // **另一个窗口**开一条新的（它那条空闲）
      const other = await open(g, b.manager)
      other.send({ type: 'session.open', session: 's-b' })
      other.send({ type: 'input.submit', text: '另一个窗口的明确输入' })
      await waitFor('第二代发车', () => b.requests.some(one => one.request.session === 's-b'))
      const two = await b.attach(b.requests.length - 1)
      two.ready('s-b')
      two.send({ t: 'bound', session: 's-b' })
      two.emit('agent.state', { state: 'waiting' }, 's-b')
      await waitFor('s-b 空闲', () => rowOf(other, 's-b')?.state === 'idle')

      // 这一头空闲，而那一条仍在跑——**两行都在**
      expect(rowOf(other, 's-a')?.state).toBe('running')
      expect(other.runs().filter((row) => row.state === 'running').length).toBe(1)

      other.close()
    } finally {
      client.close()
      await b.dispose()
    }
  }, 30_000)
})

describe('接回＝快照 ＋ 水位', () => {
  test('先订阅并缓冲、快照到了才放行——水位之后的一条不多一条不少，且按 id 去重', async () => {
    const g = ground('snapshot')
    seed(g, ['s-live'])
    const b = await bench(g)
    const client = await open(g, b.manager)

    try {
      const resumed: RunSnapshot[] = []
      const seen: number[] = []
      client.onResumed((_gen, snapshot) => resumed.push(snapshot))
      client.onEvent((event) => {
        // manager 的目录/历史投影 id=0 不是执行者持久事件。
        if (event.id !== 0) seen.push(event.id)
      })

      client.send({ type: 'session.open', session: 's-live' })
      client.send({ type: 'input.submit', text: '受控执行者测试输入' })
      // 预热件（三期）：连接即发车一次（转向会话时已让位）——attach 指向 s-live 那一代
      await waitFor('发车', () => b.requests.some(one => one.request.session === 's-live'))
      const fake = await b.attach(b.requests.length - 1)
      fake.ready('s-live')
      await waitFor('开张', () => rowOf(client, 's-live') !== undefined)

      // 管理者在绑定执行者时先要快照，再递交明确输入。
      await waitFor('管理者要快照', () => fake.got.some((one) => one.t === 'snapshot'))
      const asked = fake.got.find((one) => one.t === 'snapshot')
      if (asked === undefined || asked.t !== 'snapshot') throw new Error('管理者没要快照')
      const seq = asked.seq

      // 快照回来之前，这一段里发生的事——**一条都不许丢**（那正是缓冲区的用处）
      fake.emit('turn.start', {}, 's-live')
      fake.emit('agent.state', { state: 'resumed' }, 's-live')
      const early = fake.emit('tool.call', { name: 'bash', args: { command: 'pwd' } }, 's-live')
      // 重复的一条（同一 id 又发了一遍）——放行时按 id 去重
      fake.send({
        t: 'ev',
        event: {
          id: early,
          session: 's-live',
          turn: null,
          at: Date.now(),
          kind: 'tool.call',
          data: { name: 'bash', args: { command: 'pwd' } },
        } as KernelEvent,
      })

      // 快照：水位停在 `early` **之前**（那一条还没进快照）——于是它必须由缓冲补上
      fake.send({
        t: 'snapshot',
        seq,
        snapshot: {
          watermark: early - 1,
          turnOpen: true,
          text: '正在想……',
          tools: [],
        },
      })

      await waitFor('快照到了', () => resumed.length === 1)
      expect(resumed[0]?.text).toBe('正在想……')

      // 三条缓冲事件按水位放行，只有 tool.call 在水位之后，重放只留一份。
      await waitFor('缓冲放完', () => seen.includes(early))
      expect(seen).toEqual([early]) // 水位之前不重复，之后不漏且同 id 只一份

      // 此后是**直接**来的
      const later = fake.emit('tool.result', { call: early, ok: true, output: { text: 'ok' } }, 's-live')
      await waitFor('后续照常', () => seen.includes(later))
      expect(seen).toEqual([early, later])

      client.close()
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

describe('`/clear` 是这个窗口的', () => {
  test('一个窗口开一条新的——另一个窗口那一页不跟着走', async () => {
    const g = ground('clear')
    seed(g, ['s-share'])
    const b = await bench(g)
    const one = await open(g, b.manager)
    const two = await open(g, b.manager)

    try {
      one.send({ type: 'session.open', session: 's-share' })
      one.send({ type: 'input.submit', text: '受控执行者测试输入' })
      // 预热件两条（两个连接各一）＋ 会话那一代（三期）；attach 指向**会话执行者**
      await waitFor('发车', () => b.requests.some(one => one.request.session === 's-share'))
      const fake = await b.attach(b.requests.length - 1)
      fake.ready('s-share')
      await waitFor('开张', () => rowOf(one, 's-share') !== undefined)

      two.send({ type: 'session.open', session: 's-share' })
      await waitFor('两个窗口同一代', () => two.gen() === one.gen() && two.gen() !== null)
      const shared = one.gen() as number

      fake.emit('agent.state', { state: 'waiting' }, 's-share')
      await waitFor('原工作空闲', () => rowOf(two, 's-share')?.state === 'idle')
      // 第二个窗口清空自己的目标；明确输入之前不产生空执行者或空会话。
      two.send({ type: 'session.new' })
      await waitFor('第二窗口清空目标', () => two.gen() === null)
      // 发车数（三期）：两个连接各预热一次（one 的预热件在转向会话时已让位）＋ 会话那一代；
      // 钉的事实是**不产生空会话**。
      expect(b.requests).toHaveLength(3)

      // 第一个窗口**一步没动**：还认着原来那一代、还在看原来那条会话
      expect(one.gen()).toBe(shared)
      expect(rowOf(one, 's-share')?.state).toBe('idle')

      // 而它那一代照旧活着（切走不是取消工作）
      expect(b.manager.executors().map((row) => row.gen)).toContain(shared)
      two.send({ type: 'input.submit', text: '新对话的首次输入' })
      // 预热件配对（三期）：two 的预热件已在转向 s-share 时让位——这里按旧路发车一代，
      // 发车数停在四次（两个预热＋会话那一代＋新对话这一代）；不产生空会话行
      await waitFor('明确输入才另起一代', () => two.gen() !== null && b.requests.length === 4)
      expect(b.requests[3]?.request.session).not.toBeNull()
      expect(one.gen()).toBe(shared)

      one.close()
      two.close()
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

describe('登记落盘与重启核对', () => {
  test('Engine 重启后旧 Agent 标为中断；接回只读，明确输入才创建新代', async () => {
    const g = ground('restart')
    seed(g, ['s-old'])
    const paths = runPathsOf(g.magic, g.tmp)
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 })
    const seeded = createRecordsStore({ dataDir: paths.dataDir, workspace: [g.ws] })
    seeded.runs.upsert({ id: 'legacy-7', session: 's-old', generation: 7, state: 'running', startedAt: 1000, updatedAt: 1100, workspace: [g.ws] })
    seeded.close()
    const b = await bench(g), client = await open(g, b.manager)
    try {
      await waitFor('旧代已中断', () => rowOf(client, 's-old')?.state === 'stopped')
      expect(rowOf(client, 's-old')?.holds).toBe(false)
      let historyDone = false
      client.onEvent(event => { if (event.kind === 'session.history' && event.data.done) historyDone = true })
      client.send({ type: 'session.open', session: 's-old' })
      await waitFor('历史只读完成', () => historyDone)
      // 预热件一条（三期）：连接即配对，历史只读不再发车
      expect(b.requests.filter(one => one.request.session !== null)).toHaveLength(0)
      client.send({ type: 'input.submit', text: '明确继续' })
      await waitFor('创建新代', () => b.requests.some(one => one.request.session === 's-old'))
      expect(b.requests.filter(one => one.request.session === 's-old')).toHaveLength(1)
    } finally { client.close(); await b.dispose() }
  }, 30000)

  test('这一趟的登记会落盘——下一次启动读得到「上一次有哪几代」', async () => {
    const g = ground('persist')
    seed(g, ['s-persist'])
    const paths = runPathsOf(g.magic, g.tmp)
    const b = await bench(g)
    const client = await open(g, b.manager)

    try {
      client.send({ type: 'session.open', session: 's-persist' })
      client.send({ type: 'input.submit', text: '受控执行者测试输入' })
      await waitFor('发车', () => b.requests.length === 1)
      const fake = await b.attach(0)
      fake.ready('s-persist')
      await waitFor('开张', () => rowOf(client, 's-persist') !== undefined)

      // 落盘是**合并写**（见 `saveRuns`）——等它一次
      await waitFor('写进盘里了', () => {
        try {
          const db = new Database(paths.database, { readonly: true })
          try {
            return db.query<{ session: string | null }, []>('SELECT session FROM runs').all().some(one => one.session === 's-persist')
          } finally { db.close() }
        } catch {
          return false
        }
      })

      client.close()
    } finally {
      await b.dispose()
    }
  }, 30_000)
})

test('同会话终端接收具体事项；离线事项持久保留且未投递', async () => {
  const g = ground('notification-routing')
  seed(g, ['a', 'b'])
  const b = await bench(g)
  const a = (await connectManager(b.manager.socketPath, { cwd: g.ws, session: 'a' }))!
  const other = (await connectManager(b.manager.socketPath, { cwd: g.ws, session: 'b' }))!
  const notices: string[] = []
  a.onNotice(notice => notices.push(notice.id))
  try {
    a.send({ type: 'input.submit', text: '启动 A' })
    other.send({ type: 'input.submit', text: '启动 B' })
    await waitFor('两个执行者', () => b.requests.length === 2)
    const first = await b.attach(b.requests.findIndex(entry => entry.request.session === 'a'))
    const second = await b.attach(b.requests.findIndex(entry => entry.request.session === 'b'))
    first.ready('a'); second.ready('b')
    first.emit('turn.start', {}, 'a')
    first.emit('turn.end', { reason: 'settled' }, 'a')
    first.emit('agent.state', { state: 'waiting' }, 'a')
    await waitFor('终端显示结果事项', () => notices.length === 1)
    other.close()
    await waitFor('B 终端已脱离', () => b.manager.clients() === 1)
    second.emit('turn.start', {}, 'b')
    second.emit('turn.end', { reason: 'error' }, 'b')
    second.emit('agent.state', { state: 'waiting' }, 'b')
    await waitFor('B 离线事项落盘', () => attentionFacts(g.dataDir, g.ws).some(one => one.session === 'b'))
    const twin = (await connectManager(b.manager.socketPath, { cwd: g.ws, session: 'a' }))!
    twin.close()
    await waitFor('A 的第二窗口已脱离', () => b.manager.clients() === 1)
    first.emit('turn.start', {}, 'a')
    first.emit('agent.state', { state: 'resumed' }, 'a')
    first.emit('turn.end', { reason: 'error' }, 'a')
    first.emit('agent.state', { state: 'waiting' }, 'a')
    await waitFor('剩余窗口显示失败事项', () => notices.length === 2)
    expect(attentionFacts(g.dataDir, g.ws).filter(one => one.session === 'a').map(one => one.kind)).toEqual(['failed'])
    a.close()
    await waitFor('A 最后窗口已脱离', () => b.manager.clients() === 0)
    first.emit('turn.end', { reason: 'error' }, 'a')
    first.emit('agent.state', { state: 'waiting' }, 'a')
    await waitFor('最后连接离开后的当前事项落盘', () => attentionFacts(g.dataDir, g.ws).find(one => one.session === 'a')?.kind === 'failed')
    expect(attentionFacts(g.dataDir, g.ws).map(one => ({ session: one.session, kind: one.kind, unread: one.unread }))).toEqual([
      { session: 'b', kind: 'failed', unread: true }, { session: 'a', kind: 'failed', unread: true },
    ])
    expect(notices).toHaveLength(2)
    expect(attentionFacts(g.dataDir, g.ws).every(one => one.deliveredTo.length === 0)).toBe(true)
  } finally { a.close(); other.close(); await b.dispose() }
}, 30000)
