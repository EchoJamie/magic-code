/**
 * 会话崩溃现场恢复、上下文重放约束、轮号接续及无人值守脚本 boot 时序确定性测试。
 */

import { describe, expect, test } from 'bun:test'
import type { KernelEvent, ModelMessage, SessionId, UserMessageContent } from '@magic/protocol'
import { attachShell, runShellScript, type ShellHandle } from '@magic/faux'
import type { Assembly } from '../../src/index.ts'
import { eventsOfKind, makeEngineStage, readDatabase, type EngineStage } from '../support/faux-stage.ts'

const PLAIN: readonly { readonly text: string }[] = [{ text: '好' }]
const T0 = 1_700_000_000_000
const WORKSPACE_CALL = { name: 'exec', args: { description: '测试命令', command: 'mkdir -p src/new' } }

function textOfContent(content: UserMessageContent): string {
  return typeof content === 'string'
    ? content
    : content.map((part) => (part.type === 'text' ? part.text : '〔图片〕')).join('')
}

function textOf(message: ModelMessage): string {
  return 'content' in message ? textOfContent(message.content) : `${message.name}: ${message.output}`
}

function writeCrashSite(
  assembly: Assembly,
  session: SessionId,
  call: { readonly name: string; readonly args: Readonly<Record<string, unknown>> },
  turn = 2,
): void {
  const records = assembly.records.serviceFor(session)
  const event = (kind: string, data: unknown): number => {
    const id = records.nextId()
    records.appendEvent({ id, session, turn, at: T0, kind, data } as KernelEvent)
    return id
  }
  records.appendEntry({
    kind: 'tool-call',
    content: { text: '' },
    payload: { id: 'call-fixture-1', name: call.name, args: call.args },
    at: T0,
  })
  event('turn.start', {})
  const callRef = event('tool.call', { name: call.name, args: call.args })
  event('tool.decision', { call: callRef, decision: 'approve', decider: 'auto', elapsedMs: 120 })
}

async function seedSession(stage: EngineStage, text: string): Promise<SessionId> {
  const assembly = stage.assemble({ turns: PLAIN })
  const handle: ShellHandle = attachShell(assembly.shell)
  await handle.submit(text)
  const session = assembly.session
  if (session === undefined) throw new Error('首条消息之后该有会话了')
  handle.dispose()
  assembly.close()
  return session
}

describe('崩溃现场接续：装载、恢复与轮号延续', () => {
  test('崩溃现场重起接续：补记未重跑结果与中止，一次都不重放；写入真实落库', async () => {
    const stage = makeEngineStage()
    try {
      const session = await seedSession(stage, '起个头')
      const resumed = stage.assemble({ turns: PLAIN, session })
      expect(resumed.session).toBe(session)
      writeCrashSite(resumed, session, WORKSPACE_CALL)

      const handle = attachShell(resumed.shell)
      await resumed.boot()

      const results = eventsOfKind(handle.events, 'tool.result')
      expect(results).toHaveLength(1)
      expect(results[0]?.data.ok).toBe(false)
      expect(JSON.stringify(results[0])).toContain('未重跑')

      const aborted = eventsOfKind(handle.events, 'turn.end').filter((event) => event.data.reason === 'aborted')
      expect(aborted).toHaveLength(1)
      expect(aborted[0]?.turn).toBe(2)
      expect(eventsOfKind(handle.events, 'session.state').at(-1)?.data.active).toBe(session)

      const raw = readDatabase(resumed.paths.database)
      try {
        expect(raw.entries.filter((row) => row.session === session).map((row) => row.kind)).toEqual([
          'user',
          'assistant',
          'tool-call',
          'tool-result',
        ])
        const toolResultRow = raw.entries.find((row) => row.session === session && row.kind === 'tool-result')
        expect(JSON.parse(toolResultRow?.payload ?? '{}')).toMatchObject({ ok: false, call: 'call-fixture-1' })
        expect(raw.events.filter((row) => row.kind === 'tool.result')).toHaveLength(1)
      } finally {
        raw.close()
      }

      handle.dispose()
      resumed.close()
    } finally {
      stage.dispose()
    }
  })

  test('恢复后模型消息序列合法（助手 toolCalls 必有 tool 回填）且轮号从记录最大值递增', async () => {
    const stage = makeEngineStage()
    try {
      const session = await seedSession(stage, '头一句')
      const resumed = stage.assemble({ turns: PLAIN, session })
      writeCrashSite(resumed, session, { name: 'exec', args: { description: '测试命令', command: 'ls' } }, 7)
      const handle = attachShell(resumed.shell)
      await resumed.boot()
      await handle.submit('接着干')

      const messages = stage.models.at(-1)?.requests.at(-1)?.messages ?? []
      const roles = messages.map((message) => message.role)
      expect(roles[0]).toBe('system')
      expect(roles).toContain('tool')
      expect(roles.indexOf('tool')).toBeGreaterThan(roles.indexOf('assistant'))
      expect(messages.find((message) => message.role === 'tool')).toMatchObject({ name: 'exec', ok: false })
      expect(messages.map(textOf).join('\n')).toContain('未重跑')

      const turns = eventsOfKind(handle.events, 'turn.start').map((event) => event.turn)
      expect(turns.at(-1)).toBe(8)

      handle.dispose()
      resumed.close()
    } finally {
      stage.dispose()
    }
  })
})

describe('干净会话、空会话与无人值守 boot 纪律', () => {
  test('干净会话只广播 session.state 不补记；空会话 boot 为空操作；脚本执行与真外壳同跑 boot', async () => {
    const stage = makeEngineStage()
    try {
      const session = await seedSession(stage, '先来的那句')

      const clean = stage.assemble({ turns: PLAIN, session })
      const cleanHandle = attachShell(clean.shell)
      await clean.boot()
      expect(eventsOfKind(cleanHandle.events, 'tool.result')).toEqual([])
      expect(eventsOfKind(cleanHandle.events, 'turn.end')).toEqual([])
      expect(eventsOfKind(cleanHandle.events, 'session.state').at(-1)?.data.active).toBe(session)
      cleanHandle.dispose()
      clean.close()

      const fresh = stage.assemble({ turns: PLAIN })
      const freshHandle = attachShell(fresh.shell)
      await fresh.boot()
      expect(fresh.session).toBeUndefined()
      expect(freshHandle.events).toEqual([])
      freshHandle.dispose()
      fresh.close()

      const crashSession = await seedSession(stage, '起个头')
      const scripted = stage.assemble({ turns: PLAIN, session: crashSession })
      writeCrashSite(scripted, crashSession, WORKSPACE_CALL)
      const scriptHandle = await runShellScript(
        scripted.shell,
        { inputs: [] },
        { onEvent: () => undefined, boot: () => scripted.boot() },
      )
      const results = eventsOfKind(scriptHandle.events, 'tool.result')
      expect(results).toHaveLength(1)
      expect(JSON.stringify(results[0])).toContain('未重跑')
      scriptHandle.dispose()
      scripted.close()
    } finally {
      stage.dispose()
    }
  })
})
