import { describe, expect, test } from 'bun:test'
import type { KernelEvent, ManagerToClient, RunNotice, RunSnapshot } from '@magic/contracts'
import { createShell } from '@magic/shell'
import { connectManager, executionEnvironment } from '@magic/host'
import { connectApp } from '@magic/host'
import { clientTransport, effectiveResumeSession, terminalOptions, terminalConnection } from '../src/run/terminal.ts'
import { cliGround, fakeApp, waitFor } from './resident-cli-fixture.ts'

function initialEvents(): KernelEvent[] {
  return [
    { id: 0, session: 'real-session', turn: null, at: 1, kind: 'session.state',
      data: { active: 'real-session', sessions: [{ archived: false, id: 'real-session', at: 1, title: '工作' }] } },
    { id: 0, session: 'real-session', turn: null, at: 1, kind: 'session.history',
      data: { session: 'real-session', entries: [{ id: 1, kind: 'assistant', at: 1, content: { text: '初次历史内容不会丢失' } }], done: true } },
  ]
}

describe('resident-cli 客户端握手与纯观察', () => {
  test('hello 前接收，welcome 前后 ev/target 缓存至晚订阅，gen=null 的历史查询照发', async () => {
    const g = cliGround()
    const events = initialEvents()
    const notice: RunNotice = { id: 'replayed', session: 'real-session', kind: 'done', at: 1, unread: true }
    const server = fakeApp(g, (link) => {
      link.send({ t: 'target', gen: null, session: 'real-session' })
      link.send({ t: 'ev', gen: null, event: events[0]! })
      link.send(server.welcome)
      link.send({ t: 'ev', gen: null, event: events[1]! })
      link.send({ t: 'notice', notice })
    })
    try {
      const client = (await connectManager(g.discovery.socket, { expectedIdentity: g.identity }))!
      await Bun.sleep(5) // 消息已到，但 UI 尚未装配。
      const targets: (string | null)[] = []
      const received: KernelEvent[] = []
      const notices: RunNotice[] = []
      client.onNotice(item => notices.push(item))
      expect(notices).toEqual([])
      client.onTarget((target) => targets.push(target))
      const transport = clientTransport(client)
      const unsubscribe = transport.subscribe((event) => received.push(event))
      expect(received).toEqual([]) // 构造中不进行同步回放。
      await waitFor(() => received.length === 2)
      expect(received).toEqual(events)
      expect(notices).toEqual([notice])
      expect(server.messages.filter(message => message.t === 'read')).toEqual([])
      expect(targets).toEqual(['real-session'])
      expect(client.gen()).toBeNull()
      transport.send({ type: 'history.read', session: 'real-session' })
      await waitFor(() => server.messages.some((message) => message.t === 'cmd'))
      expect(server.messages.find((message) => message.t === 'cmd')).toEqual({ t: 'cmd', gen: null, cmd: { type: 'history.read', session: 'real-session' } })
      unsubscribe()
      server.links[0]!.send({ t: 'ev', gen: null, event: events[0]! })
      await Bun.sleep(5)
      expect(received).toHaveLength(2)
      client.close()
    } finally { server.close(); g.close() }
  })

  test('真实 createShell 构造能接收初次 state/history，无初始化异常，不合成假 session', async () => {
    const g = cliGround()
    const server = fakeApp(g, (link) => {
      for (const event of initialEvents()) link.send({ t: 'ev', gen: null, event })
      link.send(server.welcome)
    })
    try {
      const client = (await connectManager(g.discovery.socket))!
      const shell = createShell(clientTransport(client), { magicBase: '/test/.magic' })
      await waitFor(() => shell.getView().sessionId === 'real-session')
      expect(JSON.stringify(shell.getView())).toContain('初次历史内容不会丢失')
      shell.dispose()
      client.close()
    } finally { server.close(); g.close() }
  })

  test('只收到 welcome 的空白连接没有伪造的 session/target/event，快速查询后关闭可收尾', async () => {
    const g = cliGround()
    const server = fakeApp(g)
    try {
      for (let i = 0; i < 5; i++) {
        const client = (await connectManager(g.discovery.socket))!
        const events: KernelEvent[] = []
        const targets: (string | null)[] = []
        client.onEvent((event) => events.push(event))
        client.onTarget((target) => targets.push(target))
        client.send({ type: 'history.read' })
        client.close()
        await Bun.sleep(0)
        expect(client.closed).toBe(true)
        expect(events).toEqual([])
        expect(targets).toEqual([])
      }
    } finally { server.close(); g.close() }
  })

  test('同协议不同软件版本可正常接入；身份协议/source/base/宿主/服务代次必须匹配；welcome 两份 base 不许自相矛盾', async () => {
    const gDiffVer = cliGround()
    const serverDiffVer = fakeApp(gDiffVer, (link) =>
      link.send({ ...serverDiffVer.welcome, identity: { ...gDiffVer.identity, version: '0.2.0+202612150144' } }),
    )
    try {
      const client = (await connectManager(gDiffVer.discovery.socket, { expectedIdentity: gDiffVer.identity }))!
      expect(client).toBeDefined()
      expect(client.identity.version).toBe('0.2.0+202612150144')
      client.close()
    } finally { serverDiffVer.close(); gDiffVer.close() }

    for (const [patch, error] of [
      [{ protocol: 999 }, '协议不兼容'],
      [{ source: '/different/runtime' }, '软件来源不匹配'],
      [{ base: '/different/data' }, '数据实例不匹配'],
      [{ serviceInstance: 'new-service' }, 'Engine 实例不一致'],
    ] as const) {
      const g = cliGround()
      const server = fakeApp(g, (link) => link.send({ ...server.welcome, identity: { ...g.identity, ...patch } }))
      try {
        await expect(connectManager(g.discovery.socket, { expectedIdentity: g.identity })).rejects.toThrow(error)
      } finally { server.close(); g.close() }
    }
    const g = cliGround()
    const server = fakeApp(g, (link) => link.send({ ...server.welcome, base: '/other-data' }))
    try {
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('welcome 的数据目录与服务身份不一致')
    } finally { server.close(); g.close() }
  })

  test('缺 welcome 身份不接受；有端点但无握手具体超时，不泛化为离线', async () => {
    const g = cliGround()
    let reply = true
    const server = fakeApp(g, (link) => {
      if (reply) link.send({ ...server.welcome, identity: undefined } as unknown as ManagerToClient)
    })
    try {
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('协议不兼容')
      reply = false
      await expect(connectManager(g.discovery.socket, { timeoutMs: 15 })).rejects.toThrow('等待 Magic Code 握手超时')
      expect(await connectManager(`${g.discovery.socket}.missing`)).toBeUndefined()
    } finally { server.close(); g.close() }
  })

  test('握手 line 后关闭与 welcome.refuse 保留原始拒绝，不被缓存回放吞掉', async () => {
    const g = cliGround()
    let useWelcome = false
    const server = fakeApp(g, (link) => {
      if (useWelcome) link.send({ ...server.welcome, refuse: '没有这条会话：real-session' })
      else link.send({ t: 'line', text: '软件来源不匹配：请退出原 App' })
      link.close()
    })
    try {
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('软件来源不匹配：请退出原 App')
      useWelcome = true
      await expect(connectManager(g.discovery.socket)).rejects.toThrow('没有这条会话：real-session')
    } finally { server.close(); g.close() }
  })

  test('完整工作环境仅随明确输入传入；观察接入不带 environment，握手/summary 不发 read', async () => {
    const g = cliGround()
    const server = fakeApp(g)
    const env = { PATH: '/work/bin', SHELL: '/bin/zsh', LANG: 'zh_CN.UTF-8', LC_CTYPE: 'UTF-8', LC_SECRET: 'secret', API_KEY: 'secret', HOME: '/private-home', MAGIC_HOME: undefined }
    try {
      expect(executionEnvironment(env)).toEqual({ PATH: '/work/bin', SHELL: '/bin/zsh', LANG: 'zh_CN.UTF-8', LC_CTYPE: 'UTF-8', LC_SECRET: 'secret', API_KEY: 'secret', HOME: '/private-home' })
      g.publish()
      // 观察接入不带 environment（三期契约照旧）——connect 不再传
      const passive = await connectApp({ home: g.home, env })
      const options = (await terminalOptions({ client: passive.client, loaded: passive.loaded, magic: passive.magic, cwd: g.root }))
      expect(options.receipts?.join(' ')).toContain('1')
      const configured = (await terminalOptions({ client: passive.client, loaded: passive.loaded, preferences: { motion: { style: 'off' }, statusLine: { cells: [], color: false } }, magic: passive.magic, cwd: g.root }))
      expect(configured.spinnerStyle).toBe('off')
      expect(configured.statusLine).toEqual({ cells: [], color: false })
      expect(server.messages[0]).not.toHaveProperty('environment')
      expect(server.messages.some((message) => message.t === 'read')).toBe(false)
      passive.client.markRead(['unread'])
      await waitFor(() => server.messages.some((message) => message.t === 'read'))
      expect(server.messages.filter((message) => message.t === 'read')).toEqual([{ t: 'read', ids: ['unread'] }])
      passive.client.close()

      const active = await connectApp({ home: g.home, env, intent: 'open' })
      const hello = server.messages.filter((message) => message.t === 'hello').at(-1)!
      // **环境随 hello 走**（三期）：工作连接在握手时就带——预热件此刻发车
      expect(hello).toHaveProperty('environment')
      active.client.send({ type: 'input.submit', text: '明确发起工作' })
      await waitFor(() => server.messages.some(message => message.t === 'cmd'))
      expect(server.messages.find(message => message.t === 'cmd')).toMatchObject({ environment: executionEnvironment(env) })
      // hello 上的环境＝同一份执行环境（三期：预热件发车即需要）；不多带（数据目录/Home 之外不私带）
      expect(hello.environment).toEqual(executionEnvironment(env))
      active.client.close()
    } finally { server.close(); g.close() }
  })
})

test('首次历史和target随后立即关闭，晚订阅仍完整读到事实；不抛异步异常', async () => {
  const g = cliGround()
  const server = fakeApp(g, (link) => {
    link.send(server.welcome)
    link.send({ t: 'target', gen: null, session: 'real-session' })
    for (const event of initialEvents()) link.send({ t: 'ev', gen: null, event })
    link.close()
  })
  try {
    const client = (await connectManager(g.discovery.socket))!
    await waitFor(() => client.closed)
    const targets: (string | null)[] = []
    const received: KernelEvent[] = []
    client.onTarget((session) => targets.push(session))
    client.onEvent((event) => received.push(event))
    await waitFor(() => received.length === 2)
    expect(targets).toEqual(['real-session'])
    expect(received).toEqual(initialEvents())
  } finally { server.close(); g.close() }
})

test('detached只核销executor；稳定连接仅明确reopen，新client接全部订阅并隔离旧消息，Shell草稿不变', async () => {
  const a = cliGround(), b = cliGround()
  const first = fakeApp(a), second = fakeApp(b)
  a.publish()
  let opens = 0
  try {
    const initial = await connectApp({ home: a.home, env: {} })
    const oldEvents: ((event: KernelEvent, gen: number | null) => void)[] = []
    const subscribe = initial.client.onEvent.bind(initial.client)
    initial.client.onEvent = (listener) => { oldEvents.push(listener); subscribe(listener) }
    const connection = terminalConnection(initial.client, async (session) => {
      opens++
      expect(session).toBe('real-session')
      return (await connectManager(b.discovery.socket, { session }))!
    })
    const options = (await terminalOptions({ client: connection.client, loaded: initial.loaded, magic: initial.magic, cwd: a.root, reopen: connection.reopen }))
    const shell = createShell(options.transport, { magicBase: '/test/.magic', detached: options.detached, reopen: options.reopen })
    options.onGone?.(() => shell.hostGone())
    const detaches: string[] = []
    connection.client.onDetached((why) => detaches.push(why))
    const received: KernelEvent[] = []
    connection.client.onEvent((event) => received.push(event))
    first.links[0]!.send({ t: 'target', gen: 1, session: 'real-session' })
    for (const event of initialEvents()) first.links[0]!.send({ t: 'ev', gen: 1, event })
    await waitFor(() => shell.getView().sessionId === 'real-session')
    shell.key({ kind: 'paste', text: '保留草稿' })
    first.links[0]!.send({ t: 'detached', why: '本代已核销' })
    await waitFor(() => detaches.length === 1)
    expect(connection.client.gen()).toBeNull()
    expect(connection.client.closed).toBe(false)
    expect(shell.getView().sessionId).toBe('real-session')
    expect(shell.getView().draft).toBe('保留草稿')
    expect(opens).toBe(0)
    first.close()
    await waitFor(() => connection.client.closed)
    await Bun.sleep(5)
    expect(opens).toBe(0) // onGone/被动状态读取都没有触发 App。
    shell.key({ kind: 'ctrl+r' })
    await waitFor(() => opens === 1 && !connection.client.closed)
    expect(shell.getView().draft).toBe('保留草稿')
    expect(second.messages.find((message) => message.t === 'hello')).toMatchObject({ session: 'real-session' })
    const before = received.length
    for (const listener of oldEvents) listener(initialEvents()[0]!, 1)
    expect(received).toHaveLength(before)
    second.links[0]!.send({ t: 'ev', gen: null, event: initialEvents()[1]! })
    await waitFor(() => received.length === before + 1)
    expect(shell.getView().draft).toBe('保留草稿')
    shell.dispose()
    connection.client.close()
  } finally { first.close(); second.close(); a.close(); b.close() }
})

test('显式重连在途关闭终端，会关闭迟到新client；不会留下新订阅或假成功', async () => {
  const a = cliGround(), b = cliGround()
  const first = fakeApp(a), second = fakeApp(b)
  try {
    const initial = (await connectManager(a.discovery.socket))!
    const next = (await connectManager(b.discovery.socket))!
    initial.close()
    let release: (() => void) | undefined
    const ready = new Promise<void>((resolve) => { release = resolve })
    const connection = terminalConnection(initial, async () => { await ready; return next })
    const reopening = connection.reopen()
    connection.client.close()
    release!()
    await expect(reopening).rejects.toThrow('终端已经关闭')
    expect(next.closed).toBe(true)
    await expect(connection.reopen()).rejects.toThrow('终端已经关闭')
  } finally { first.close(); second.close(); a.close(); b.close() }
})

test('同gen真实target认领保留快照缓存、Shell历史与草稿；客户端不从任意事件猜目标', async () => {
  const g = cliGround()
  const server = fakeApp(g)
  const client = (await connectManager(g.discovery.socket))!
  const targets: (string | null)[] = []
  const snapshot: RunSnapshot = { watermark: 10, turnOpen: true, text: '正在输出的正文', tools: [] }
  const shell = createShell(clientTransport(client), { magicBase: '/test/.magic', resumed: { subscribe: (listener) => client.onResumed(listener) } })
  client.onTarget((session) => targets.push(session))
  try {
    const link = server.links[0]!
    link.send({ t: 'target', gen: 1, session: null })
    for (const event of initialEvents()) link.send({ t: 'ev', gen: 1, event })
    link.send({ t: 'resumed', gen: 1, snapshot })
    await waitFor(() => JSON.stringify(shell.getView()).includes(snapshot.text!))
    expect(targets).toEqual([null]) // session.state 可呈现，但不能代替管理者 target。
    shell.key({ kind: 'paste', text: '同代认领不丢的草稿' })
    const before = shell.getView()
    link.send({ t: 'target', gen: 1, session: 'real-session' })
    await waitFor(() => targets.at(-1) === 'real-session')
    expect(client.gen()).toBe(1)
    expect(shell.getView()).toBe(before)
    expect(shell.getView().draft).toBe('同代认领不丢的草稿')
    expect(JSON.stringify(shell.getView())).toContain('初次历史内容不会丢失')
    const late: RunSnapshot[] = []
    client.onResumed((_gen, value) => late.push(value))
    await waitFor(() => late.length === 1)
    expect(late).toEqual([snapshot])
    // 历史重建收尾会单独取一次当前计划（2026-11-24：计划不再搭历史帧）——history.read 之外多一条 plan.read（带随机 requestId）
    const cmds = server.messages.filter((message) => message.t === 'cmd').map(message=>message.cmd)
    expect(cmds).toHaveLength(2)
    expect(cmds[0]).toEqual({ type: 'history.read', session: 'real-session' })
    expect(cmds[1]).toMatchObject({ type: 'plan.read', session: 'real-session' })
    expect(server.messages.some((message) => message.t === 'read')).toBe(false)
  } finally { shell.dispose(); client.close(); server.close(); g.close() }
})


test('原终端重绑显式携 reattach；在线刷新仅读目录与历史，不隐式 session.open', async () => {
  const g = cliGround(), server = fakeApp(g)
  try {
    const client = (await connectManager(g.discovery.socket, { session: 'archived', reattach: true }))!
    expect(server.messages.find(message => message.t === 'hello')).toMatchObject({ session: 'archived', reattach: true })
    const connection = terminalConnection(client, async () => { throw new Error('在线无需另连') }, 'archived')
    await connection.reopen()
    await waitFor(() => server.messages.filter(message => message.t === 'cmd').length === 2)
    expect(server.messages.filter(message => message.t === 'cmd').map(message => message.cmd)).toEqual([
      { type: 'session.list' }, { type: 'history.read', session: 'archived' },
    ])
    connection.client.close()
  } finally { server.close(); g.close() }
})

test('welcome.resume 暴露解析结果；missing/ambiguous 时 openingSession 归零且重连不重传无效串', async () => {
  const g = cliGround()
  const server = fakeApp(g, (link, hello) => {
    const q = hello.session
    if (q === '44c5') {
      link.send({
        ...server.welcome,
        resume: { status: 'matched', query: '44c5', session: '44c5e3f4-0000-0000-0000-000000000001', title: '前缀命中', archived: false },
      })
      link.send({ t: 'target', gen: null, session: '44c5e3f4-0000-0000-0000-000000000001' })
      return
    }
    link.send({
      ...server.welcome,
      resume: { status: 'missing', query: q ?? 's-typo' },
    })
    link.send({ t: 'target', gen: null, session: null })
    link.send({ t: 'line', text: `没有这条会话：${q ?? 's-typo'} —— 已为你开启全新会话（未复用该输入作为会话 ID），可直接开始对话或使用 /resume 选取历史会话。` })
  })
  g.publish()
  try {
    const matched = await connectApp({ home: g.home, env: {}, connect: { session: '44c5' } })
    expect(matched.client.resume).toMatchObject({ status: 'matched', session: '44c5e3f4-0000-0000-0000-000000000001' })
    expect(effectiveResumeSession(matched.client.resume, '44c5')).toBe('44c5e3f4-0000-0000-0000-000000000001')
    const matchedOpts = await terminalOptions({ client: matched.client, loaded: matched.loaded, magic: matched.magic, cwd: g.root, session: '44c5e3f4-0000-0000-0000-000000000001' })
    expect(matchedOpts.openingSession).toBe('44c5e3f4-0000-0000-0000-000000000001')
    expect(matchedOpts.startupNotes?.[0]).toMatchObject({ tone: 'info', text: expect.stringContaining('已按前缀 44c5 匹配并接回会话 44c5e3f4') })
    matched.client.close()

    const missing = await connectApp({ home: g.home, env: {}, connect: { session: 's-typo' } })
    expect(missing.client.resume).toEqual({ status: 'missing', query: 's-typo' })
    expect(effectiveResumeSession(missing.client.resume, 's-typo')).toBeUndefined()
    let reconnectArg: string | undefined = 'should-be-cleared'
    const conn = terminalConnection(missing.client, async (session) => {
      reconnectArg = session
      return (await connectManager(g.discovery.socket))!
    }, 's-typo')
    const missingOpts = await terminalOptions({ client: conn.client, loaded: missing.loaded, magic: missing.magic, cwd: g.root, session: effectiveResumeSession(missing.client.resume, 's-typo') })
    expect(missingOpts.openingSession).toBeUndefined()
    expect(missingOpts.startupNotes?.[0]).toMatchObject({ tone: 'warn', text: expect.stringContaining('没有这条会话：s-typo') })
    // 验证握手下发的同义 line 已被 terminalOptions 订阅拦截，不重复冒泡
    const lines: string[] = []
    missingOpts.lines?.((text) => lines.push(text))
    await Bun.sleep(10)
    expect(lines).toEqual([])
    // 断线后重连不携带无效 's-typo'
    missing.client.close()
    await waitFor(() => conn.client.closed)
    await conn.reopen()
    expect(reconnectArg).toBeUndefined()
    conn.client.close()
  } finally { server.close(); g.close() }
})
