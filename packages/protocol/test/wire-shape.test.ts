/**
 * 帧协议契约测试——锁帧形状与新协作域请求结构。
 */
import { expect, test } from 'bun:test'
import {
  NATIVE_PROTOCOL,
  TRANSIENT_EVENT_KINDS,
  WIRE_IMAGE_MESSAGE_BUDGET_BYTES,
  WIRE_MESSAGE_BUDGET_BYTES,
  messageBudgetOf,
} from '../src/index.ts'
import type { ClientToManager, ExecutorToManager, ManagerToExecutor } from '../src/scheduling/run-wire.ts'

test('collaboration.input 帧仅携带唤醒信号：无正文也不带 legacy shared 字段', () => {
  const signal: ManagerToExecutor = { t: 'collaboration.input' }
  expect('input' in signal).toBe(false)
  expect('shared' in signal).toBe(false)
})

test('heartbeat 帧存在；watermark/settled 可缺省（缺省＝没有这一件，不拿 0 冒充）', () => {
  const bare: ExecutorToManager = { t: 'heartbeat' }
  const full: ExecutorToManager = { t: 'heartbeat', watermark: 42, settled: 7 }
  expect('watermark' in bare).toBe(false)
  expect('settled' in bare).toBe(false)
  expect('watermark' in full).toBe(true)
  expect('settled' in full).toBe(true)
})

test('输入动作表：retry/consume 已入契约', () => {
  const retry: import('../src/conversation/input.ts').InputManage = { type: 'input.manage', action: 'retry', ref: 'r', revision: 1 }
  const consume: import('../src/conversation/input.ts').InputManage = { type: 'input.manage', action: 'consume', ref: 'r', revision: 1 }
  expect(retry.action).toBe('retry')
  expect(consume.action).toBe('consume')
})

test('协作工具协议：仅保留 agent 与 board 两个正交域', () => {
  const spawn: import('../src/conversation/work-coordination-control.ts').CollaborationRequest = {
    domain: 'agent', action: 'spawn', name: 'parser', brief: 'Inspect lexer', workspace: 'worktree', readonly: true,
  }
  const post: import('../src/conversation/work-coordination-control.ts').CollaborationRequest = {
    domain: 'board', action: 'post', content: '@coordinator [done] #1 ok',
  }
  expect(spawn.domain).toBe('agent')
  expect(post.domain).toBe('board')
})

test('input.rejected 帧：执行者拒收显式回执带 (session,ref,kind)', () => {
  const rejected: ExecutorToManager = { t: 'input.rejected', session: 's-1', ref: 'r-1', reason: '会话已归档', kind: 'archived' }
  expect(rejected.t).toBe('input.rejected')
  expect(rejected.ref).toBe('r-1')
  expect(rejected.kind).toBe('archived')
})

test('RunWire 在线启动可选字段与已退役字段清理校验', () => {
  const hello: import('../src/scheduling/run-wire.ts').ClientToManager = {
    t: 'hello',
    role: 'client',
    protocol: NATIVE_PROTOCOL,
    version: '0.2.0',
    source: '/helper',
    cwd: '/tmp/proj',
    diagnostics: { debugMode: true, logLevel: 'debug' },
  }
  expect(hello.diagnostics).toEqual({ debugMode: true, logLevel: 'debug' })

  const snapshot: import('../src/scheduling/run-wire.ts').WorkContextSnapshot = {
    origin: { nodeName: 'local', dataLocation: '/tmp/.magic', serviceInstance: 'svc', isRemote: false },
    workspace: ['/tmp/proj'],
    projectRules: [],
    brokenProjectRules: 2,
    model: { choice: 'cantrip', provider: 'p1', model: 'm1', contextWindow: 128000 },
  }
  expect(snapshot.brokenProjectRules).toBe(2)
  expect(snapshot.model?.contextWindow).toBe(128000)

  const input: import('../src/conversation/control.ts').UserInput = { text: 'hello' }
  expect('skills' in input).toBe(false)
})

test('后台运行/终态/变化载荷兼容旧 command 与 async tool（kind/tool 可选且 tool 不带 cwd）', () => {
  const legacyRunning: import('../src/shared/wire-types.ts').BackgroundRunning = {
    id: 'bg-1',
    command: 'sleep 10',
    outputPath: '/tmp/bg-1.log',
    cwd: '/repo',
  }
  const toolRunning: import('../src/shared/wire-types.ts').BackgroundRunning = {
    kind: 'tool',
    tool: 'web_fetch',
    id: 'bg-2',
    command: 'https://example.com',
    outputPath: '/tmp/bg-2.log',
    state: 'running',
  }
  const legacyFinish: import('../src/shared/wire-types.ts').BackgroundFinish = {
    id: 'bg-1',
    command: 'sleep 10',
    outputPath: '/tmp/bg-1.log',
    ok: true,
    exit: 0,
  }
  const toolFinish: import('../src/shared/wire-types.ts').BackgroundFinish = {
    kind: 'tool',
    tool: 'web_fetch',
    id: 'bg-2',
    command: 'https://example.com',
    outputPath: '/tmp/bg-2.log',
    ok: true,
    exit: null,
  }
  const toolChangeFinish: import('../src/conversation/background.ts').BackgroundChange = toolFinish
  const toolChangeUnconfirmed: import('../src/conversation/background.ts').BackgroundChange = {
    kind: 'tool',
    tool: 'web_fetch',
    id: 'bg-2',
    command: 'https://example.com',
    outputPath: '/tmp/bg-2.log',
    state: 'unconfirmed',
    reason: '超时未确认',
    stoppedBy: 'user',
  }
  const doneEvent: import('../src/conversation/events.ts').EventDataOf['exec.background.done'] = toolFinish

  expect('kind' in legacyRunning).toBe(false)
  expect(toolRunning.kind).toBe('tool')
  expect(toolRunning.tool).toBe('web_fetch')
  expect('cwd' in toolRunning).toBe(false)
  expect('kind' in legacyFinish).toBe(false)
  expect(toolChangeFinish.kind).toBe('tool')
  expect('state' in toolChangeUnconfirmed && toolChangeUnconfirmed.state).toBe('unconfirmed')
  expect(doneEvent.exit).toBeNull()
})

test('btw.state 列入瞬时事件且携带内联图片 base64 的 btw.ask 在客户端与执行者双跳放宽帧预算', () => {
  expect(TRANSIENT_EVENT_KINDS).toContain('btw.state')

  const bigBase64 = 'A'.repeat(2 * 1024 * 1024)
  const imageRef = {
    kind: 'image' as const,
    at: 3,
    marker: 'Image#1',
    source: 'clipboard:1',
    label: '剪贴板图片',
    name: 'Image#1.png',
    mime: 'image/png',
    data: bigBase64,
  }

  const clientAsk: ClientToManager = {
    t: 'cmd',
    gen: 1,
    cmd: {
      type: 'btw.ask',
      forkId: 'fork-1',
      requestId: 'req-1',
      session: 's-1',
      text: '看图 Image#1',
      refs: [imageRef],
    },
  }
  const execAsk: ManagerToExecutor = {
    t: 'btw.ask',
    session: 's-1',
    forkId: 'fork-1',
    requestId: 'req-1',
    text: '看图 Image#1',
    refs: [imageRef],
  }
  const plainAsk: ClientToManager = {
    t: 'cmd',
    gen: 1,
    cmd: {
      type: 'btw.ask',
      forkId: 'fork-1',
      requestId: 'req-2',
      session: 's-1',
      text: '纯文本快问',
    },
  }

  expect(messageBudgetOf(clientAsk)).toBeGreaterThan(WIRE_MESSAGE_BUDGET_BYTES)
  expect(messageBudgetOf(clientAsk)).toBeLessThanOrEqual(WIRE_IMAGE_MESSAGE_BUDGET_BYTES)
  expect(messageBudgetOf(execAsk)).toBe(messageBudgetOf(clientAsk))
  expect(messageBudgetOf(plainAsk)).toBe(WIRE_MESSAGE_BUDGET_BYTES)
})
