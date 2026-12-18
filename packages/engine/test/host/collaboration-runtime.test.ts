/**
 * 协作边界运行态确定性测试：看板唤醒、stopped 不重启、用量汇总与失败补投不重放。
 */

import { expect, test } from 'bun:test'
import { createConversationSession, type ConversationSession } from '@magic/agent-core'
import { createFauxGateway, makeFauxSink, makeFauxToolRuntime, makeTestStamper, type FauxToolHandler, type FauxTurn } from '@magic/faux'
import { createCollaborationBoundary, createManagedCollaboration, createRecordsStore } from '../../src/index.ts'
import { removeDir, tempDir } from '../support/faux-stage.ts'

function fixture() {
  const dir = tempDir('magic-collaboration-runtime-')
  const store = createRecordsStore({ dataDir: dir, workspace: [dir] })
  const records = store.collaboration
  store.serviceFor('origin').appendEntry({ kind: 'user', content: { text: '同一件工作' }, at: 1 })
  const model = {
    protocol: 'chat-completions' as const,
    endpoint: 'https://models.example/v1',
    choice: 'cantrip' as const,
    provider: 'controlled',
    model: 'test',
  }
  const coordinator = records.ensureCoordinator({ collabId: 'origin', sessionId: 'origin', model, at: 2 })
  return {
    dir,
    store,
    records,
    coordinator,
    spawn(sessionId: string, name: string) {
      return records.registerWorker({ collabId: coordinator.collabId, name, sessionId, model, at: 4 })
    },
    close() {
      store.close()
      removeDir(dir)
    },
  }
}

function makeStage(input: { turns: readonly FauxTurn[]; handlers: Readonly<Record<string, FauxToolHandler>> }) {
  const stamper = makeTestStamper()
  const sink = makeFauxSink()
  const gateway = createFauxGateway({ stamper, turns: input.turns })
  const toolDomain = makeFauxToolRuntime({
    handlers: input.handlers,
    definitions: Object.keys(input.handlers).map((name) => ({ name, summary: '测试动作', parameters: {}, danger: { level: 'light' } })),
  })
  return { stamper, sink, gateway, toolDomain, promptVars: { cwd: '/test', shell: '/bin/sh', platform: 'test', date: '2026-09-26' } }
}

async function waitUntilIdle() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('入口正文让出后：成员 @coordinator 发帖直接唤起入口并带入内容', async () => {
  const f = fixture()
  let requests = 0
  f.spawn('child', 'impl')
  let root: ConversationSession
  const managed = createManagedCollaboration({
    store: f.store,
    loadConfig: async () => ({ dataDir: f.dir, workspaceRoots: [f.dir], providers: {} }),
    newSession: async () => 'unused',
    resolveModel: async () => f.coordinator.model!,
    primaryRootOf: () => f.dir,
    memberRun: () => undefined,
    accepting: () => true,
    now: Date.now,
    start: () => undefined,
    wake: (session) => {
      if (session === 'origin') root.wake()
    },
    input: () => undefined,
    configureExecutor: async (_s, next) => next,
    stopExecutor: async () => undefined,
    notify: () => undefined,
    changed: () => undefined,
  })
  const stage = makeStage({ turns: [{ text: '派好后让出' }, { text: '处理成员汇报' }], handlers: {} })
  const boundary = createCollaborationBoundary({
    records: f.records,
    session: 'origin',
    now: Date.now,
    changed: managed.changed,
  }).boundary
  root = createConversationSession({
    session: 'origin',
    prompt: stage.promptVars,
    gateway: {
      stream(req, opts) {
        requests++
        return stage.gateway.stream(req, opts)
      },
    },
    tools: stage.toolDomain,
    records: f.store.serviceFor('origin'),
    sink: stage.sink,
    stamper: stage.stamper,
    collaboration: boundary,
  })
  try {
    root.submit({ text: '派好后等待' })
    await waitUntilIdle()
    expect(requests).toBe(1)

    await managed.request('child', {
      domain: 'board',
      action: 'post',
      content: '@coordinator [done] 需要入口处置的事实',
    })
    await waitUntilIdle()
    expect(requests).toBe(2)
    expect(JSON.stringify(stage.gateway.requests[1])).toContain('需要入口处置的事实')
    root.wake()
    await waitUntilIdle()
    expect(requests).toBe(2)
  } finally {
    managed.shutdown('测试清理')
    f.close()
  }
})

test('全员 stopped 时迟到 board post 不启动执行者；未 @coordinator 不唤起空闲入口', async () => {
  const f = fixture()
  const child = f.spawn('late-child', 'late-w')
  const peer = f.spawn('late-peer', 'peer-w')
  f.records.updateMemberState('origin', { state: 'stopped', at: 10 })
  f.records.updateMemberState(child.sessionId, { state: 'stopped', at: 10 })
  f.records.updateMemberState(peer.sessionId, { state: 'stopped', at: 10 })

  let starts = 0
  let wakes = 0
  const managed = createManagedCollaboration({
    store: f.store,
    loadConfig: async () => ({ dataDir: f.dir, workspaceRoots: [f.dir], providers: {} }),
    newSession: async () => 'unused',
    resolveModel: async () => f.coordinator.model!,
    primaryRootOf: () => f.dir,
    memberRun: () => undefined,
    accepting: () => true,
    now: Date.now,
    start: () => {
      starts++
    },
    wake: () => {
      wakes++
    },
    input: () => undefined,
    configureExecutor: async (_s, next) => next,
    stopExecutor: async () => undefined,
    notify: () => undefined,
    changed: () => undefined,
  })
  try {
    const lateReply = await managed.request('late-child', {
      domain: 'board',
      action: 'post',
      content: '@peer-w 迟到的交代',
    })
    expect(lateReply.ok).toBe(true)
    expect(starts).toBe(0)

    f.records.updateMemberState('origin', { state: 'waiting', at: 11 })
    const quietReply = await managed.request('late-child', {
      domain: 'board',
      action: 'post',
      content: '仅记录过程日志，不打扰协调者',
    })
    expect(quietReply.ok).toBe(true)
    expect(wakes).toBe(0)
  } finally {
    managed.shutdown('测试清理')
    f.close()
  }
})

test('协作汇总实际模型用量；failed/executorExited 仅写入 lastError，不污染看板', async () => {
  const f = fixture()
  const child = f.spawn('usage-child', 'worker-u')
  const stamper = makeTestStamper()
  f.store.appendEvent({ ...stamper.stamp('model.call.start', { choice: 'cantrip', model: 'entry-model' }), session: 'origin' })
  f.store.appendEvent({ ...stamper.stamp('model.usage', { inputTokens: 12, outputTokens: 4, totalTokens: 16 }), session: 'origin' })
  f.store.appendEvent({ ...stamper.stamp('model.call.start', { choice: 'cantrip', model: 'member-model' }), session: child.sessionId })

  const notices: { session: string; kind: string; detail?: string }[] = []
  const managed = createManagedCollaboration({
    store: f.store,
    loadConfig: async () => ({ dataDir: f.dir, workspaceRoots: [f.dir], providers: {} }),
    newSession: async () => 'unused',
    resolveModel: async () => f.coordinator.model!,
    primaryRootOf: () => f.dir,
    memberRun: () => undefined,
    accepting: () => true,
    now: Date.now,
    start: () => undefined,
    wake: () => undefined,
    input: () => undefined,
    configureExecutor: async (_s, next) => next,
    stopExecutor: async () => undefined,
    notify: (session, kind, _group, detail) => {
      notices.push({ session, kind, detail })
    },
    changed: () => undefined,
  })
  try {
    const view = await managed.view('origin')
    expect(view.members.find((m) => m.member.name === 'coordinator')?.usage).toMatchObject({
      calls: 1,
      inputTokens: 12,
      outputTokens: 4,
    })
    expect(view.usage).toEqual({ calls: 2, reportedCalls: 1 })

    await managed.failed(child.sessionId, '上游配额耗尽 429')
    expect(f.records.getMember('origin', 'worker-u')?.lastError).toBe('上游配额耗尽 429')
    expect(f.records.readMessages('origin')).toEqual([])
    expect(notices.some((n) => n.kind === 'failed' && n.detail?.includes('429'))).toBe(true)

    await managed.executorExited(child.sessionId, 'run-1', '异常退出')
    expect(f.records.getMember('origin', 'worker-u')?.state).toBe('stopped')
    expect(f.records.readMessages('origin')).toEqual([])
  } finally {
    managed.shutdown('测试清理')
    f.close()
  }
})

test('已投递消息在请求发出前失败：显式再唤起可补取，成功带入后不重放', async () => {
  const f = fixture()
  const child = f.spawn('retry-child', 'worker-r')
  f.records.postMessage({ collabId: 'origin', sender: child.name, content: '@coordinator PENDING_RETRY_FACT', at: 5 })
  const stage = makeStage({ turns: [{ text: '已处理此前未能发出的事实' }], handlers: {} })
  let attempts = 0
  const build = () =>
    createConversationSession({
      session: 'origin',
      prompt: stage.promptVars,
      gateway: {
        stream(request, options) {
          if (++attempts === 1) throw new Error('HTTP前的本地配置失败')
          return stage.gateway.stream(request, options)
        },
      },
      tools: stage.toolDomain,
      records: f.store.serviceFor('origin'),
      sink: stage.sink,
      stamper: stage.stamper,
      collaboration: createCollaborationBoundary({
        records: f.records,
        session: 'origin',
        now: Date.now,
        changed: () => undefined,
      }).boundary,
    })
  try {
    build().wake()
    await waitUntilIdle()
    expect(attempts).toBe(1)
    expect(stage.gateway.requests).toHaveLength(0)

    const resumed = build()
    resumed.wake()
    await waitUntilIdle()
    expect(attempts).toBe(2)
    expect(JSON.stringify(stage.gateway.requests[0])).toContain('PENDING_RETRY_FACT')
    resumed.wake()
    await waitUntilIdle()
    expect(attempts).toBe(2)
  } finally {
    f.close()
  }
})
