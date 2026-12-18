/**
 * 帧协议契约测试——锁帧形状与新协作域请求结构。
 */
import { expect, test } from 'bun:test'
import type { ExecutorToManager, ManagerToExecutor } from '../src/scheduling/run-wire.ts'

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
    protocol: 4,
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
