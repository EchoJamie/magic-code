/**
 * 工作协调（Board @mention 唤起、关窗常驻、成员输入与切模型、宿注重开、v10→v11 复活、
 * 队列防撤回、执行记录保留、会话目标切换与 WorkEnvironment HTTP/代理隔离）系统边界测试。
 */

import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { createServer, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { Duplex } from 'node:stream'
import { join } from 'node:path'
import type { ExecutorToManager, KernelEvent, ManagerToExecutor } from '@magic/protocol'
import {
  SCHEMA_VERSION,
  STORED_RUNS_LIMIT,
  createRecordsStore,
  createWorkEnvironment,
  readRuns,
  reconcile,
  runExecutor,
  runPathsOf,
  startManager,
  type ExecutorSpawn,
  type Manager,
} from '../src/index.ts'
import {
  collaborationEngineRuntime,
  connectManager,
  localLinks,
  waitUntil,
  type ManagerClient,
} from './support/runtime.ts'
import { magicAt } from './support/faux-stage.ts'
import { connectRawObserver, runCleanups, type CleanupStack } from './support/cluster.ts'

const requestText = (call: { readonly body: Record<string, unknown> } | undefined) => JSON.stringify(call?.body['messages'])

const SPAWN_MEMBER = {
  tool: 'agent',
  args: { action: 'spawn', name: 'worker-a', brief: '核对回调兼容；完成后请通过 board post @coordinator 汇报结论。', model: { choice: 'spell' } },
}

describe('协作 Host 唤起、关窗常驻、成员输入隔离与模型切换', () => {
  test('伴侣排队的监督输入经终端改文、停止和明确继续后，以消费正文启动监督', async () => {
    const held = Promise.withResolvers<void>()
    const f = await collaborationEngineRuntime('companion-goal', async call => {
      if (call.index === 0) await held.promise
      return { text: '本次处理结束' }
    })
    const cleanups: CleanupStack = [f.close]
    try {
      f.client.send({ type: 'input.submit', text: '先处理上一项' })
      await f.wait('首轮在途', () => f.requests().length === 1)
      const session = f.session()!
      const inputs = f.store.serviceFor(session).inputs
      const observer = await connectRawObserver(cleanups, f.manager, f.dataDir)
      observer.send({ t: 'companion.session.submit', session, request: 'queued', input: { text: '原目标', goal: true } })
      const row = await waitUntil(() => inputs.list().find(one => one.state === 'pending'), '监督输入排队')
      f.client.send({ type: 'input.manage', action: 'edit', ref: row.ref, revision: row.revision, input: { text: '最终目标' } })
      await f.wait('修改生效', () => inputs.get(row.ref)?.input.text === '最终目标')
      f.client.send({ type: 'turn.interrupt' })
      await f.wait('挂起待办', () => !!inputs.get(row.ref)?.reason && f.manager.runs().some(run => run.state === 'idle'))
      expect(f.store.goal.getGoal(session)).toBeNull()
      held.resolve()
      f.client.send({ type: 'input.manage', action: 'consume', ref: row.ref, revision: inputs.get(row.ref)!.revision })
      await f.wait('终端收到修改后的目标', () => f.events.some(e => e.kind === 'goal.changed' && e.data.goal?.text === '最终目标'))
      expect(f.store.goal.getGoal(session)?.text).toBe('最终目标')
    } finally {
      held.resolve()
      await runCleanups(cleanups)
    }
  })

  test('整组停止后，伴侣接续入口只恢复协调者', async () => {
    const f = await collaborationEngineRuntime('companion-resume', call =>
      call.model === 'entry-model' && call.index === 0 ? SPAWN_MEMBER : { text: '本次处理结束' })
    const cleanups: CleanupStack = [f.close]
    try {
      f.client.send({ type: 'input.submit', text: '分出一项检查。' })
      await f.wait('成员完成', () => f.members().length === 2 && f.manager.runs().every(run => run.state === 'idle'))
      const session = f.collaboration()!.collabId
      f.client.send({ type: 'collaboration.stop' })
      await f.wait('整组停止', () => !f.manager.executors().length && f.members().every(m => m.state === 'stopped'))
      const observer = await connectRawObserver(cleanups, f.manager, f.dataDir)
      observer.send({ t: 'companion.session.submit', session, request: 'resume', input: { text: '继续核对收尾。' } })
      const reply = await waitUntil(() => observer.received.find(m => m.t === 'companion.result' && m.request === 'resume'), '接续回执')
      expect(reply).not.toHaveProperty('error')
      await f.wait('协调者接续', () => requestText(f.requests().at(-1)).includes('继续核对收尾'))
      expect(f.members().find(m => m.name === 'worker-a')?.state).toBe('stopped')
    } finally { await runCleanups(cleanups) }
  })

  test('整组停止后，终端继续伴侣挂起的待办只恢复协调者和指定输入', async () => {
    const held = Promise.withResolvers<void>()
    const f = await collaborationEngineRuntime('consume-stopped', async call => {
      if (call.model === 'entry-model' && call.index === 0) return SPAWN_MEMBER
      if (call.model === 'entry-model' && call.index === 2) await held.promise
      return { text: '本次处理结束' }
    })
    const cleanups: CleanupStack = [f.close]
    try {
      f.client.send({ type: 'input.submit', text: '分出一项检查。' })
      await f.wait('成员完成', () => f.members().length === 2 && f.manager.runs().every(run => run.state === 'idle'))
      const session = f.collaboration()!.collabId
      const inputs = f.store.serviceFor(session).inputs
      f.client.send({ type: 'input.submit', text: '先处理上一项' })
      await f.wait('协调者在途', () => f.requests().length === 3)
      const observer = await connectRawObserver(cleanups, f.manager, f.dataDir)
      for (const text of ['暂不继续', '继续核对收尾']) {
        observer.send({ t: 'companion.session.submit', session, request: text, input: { text } })
      }
      await f.wait('两条输入排队', () => inputs.list().filter(row => row.state === 'pending').length === 2)
      f.client.send({ type: 'turn.interrupt' })
      await f.wait('两条待办挂起', () => inputs.list().filter(row => row.state === 'pending' && row.reason).length === 2 &&
        f.manager.runs().every(run => run.state === 'idle'))
      held.resolve()
      f.client.send({ type: 'collaboration.stop' })
      await f.wait('整组停止', () => !f.manager.executors().length && f.members().every(m => m.state === 'stopped'))
      const row = inputs.list().find(one => one.input.text === '继续核对收尾')!
      f.client.send({ type: 'input.manage', action: 'consume', ref: row.ref, revision: row.revision })
      await f.wait('协调者消费指定的待办', () => requestText(f.requests().at(-1)).includes('继续核对收尾'))
      expect(inputs.list().find(one => one.input.text === '暂不继续')?.state).toBe('pending')
      expect(f.members().find(m => m.name === 'worker-a')?.state).toBe('stopped')
    } finally {
      held.resolve()
      await runCleanups(cleanups)
    }
  })

  test('整组停止后，终端定向重试只恢复指定成员', async () => {
    const f = await collaborationEngineRuntime('retry-stopped', call =>
      call.model === 'entry-model' && call.index === 0 ? SPAWN_MEMBER : { text: '本次处理结束' })
    try {
      f.client.send({ type: 'input.submit', text: '分出一项检查。' })
      await f.wait('成员完成', () => f.members().length === 2 && f.manager.runs().every(run => run.state === 'idle'))
      const session = f.collaboration()!.collabId
      const member = f.members().find(m => m.name === 'worker-a')!
      const inputs = f.store.serviceFor(member.sessionId).inputs
      const row = inputs.reject({ ref: 'retry', text: '仅由成员重试' }, '待办已满', Date.now(), 'capacity')
      f.client.send({ type: 'collaboration.stop' })
      await f.wait('整组停止', () => !f.manager.executors().length && f.members().every(m => m.state === 'stopped'))
      f.client.send({ type: 'input.manage', action: 'retry', member: member.name, ref: row.ref, revision: row.revision })
      await f.wait('成员收到重试', () => requestText(f.requests('member-model').at(-1)).includes('仅由成员重试'))
      expect(f.members().find(m => m.name === 'coordinator')?.state).toBe('stopped')
      expect(f.session()).toBe(session)
    } finally { await f.close() }
  })

  for (const kind of ['checkpoint', 'done', 'unmentioned'] as const) {
    test(`入口让出后成员发帖 ${kind} 的 @mention 唤起语义`, async () => {
      const memberReply = Promise.withResolvers<void>()
      const content =
        kind === 'unmentioned' ? '阶段性内部日志：暂不打扰协调者。' : `@coordinator [${kind}] MEMBER_${kind}_MSG`
      const f = await collaborationEngineRuntime(`yield-${kind}`, async (call) => {
        if (call.model === 'entry-model') {
          if (call.index === 0) return SPAWN_MEMBER
          return { text: `入口已让出，等待成员 ${kind}` }
        }
        if (call.index === 0) {
          await memberReply.promise
          return { tool: 'board', args: { action: 'post', content } }
        }
        return { text: `成员已发布 ${kind}` }
      })
      try {
        f.client.send({ type: 'input.submit', text: '展开回调兼容检查，等待成员 Board 回报。' })
        await f.wait(
          '入口让出',
          () => f.requests().length === 2 && f.manager.runs().find((one) => one.session === f.session())?.state === 'idle',
        )
        const procs = f.manager.executors()
        expect(procs).toHaveLength(2)
        expect(new Set(procs.map((p) => p.gen)).size).toBe(2)

        memberReply.resolve()
        await f.wait(
          '成员发帖落库',
          () => f.store.collaboration.readMessages(f.collaboration()!.collabId).some((m) => m.sender === 'worker-a' && m.content === content),
        )
        if (kind === 'unmentioned') {
          await f.wait(
            '成员空闲',
            () => f.manager.runs().find((one) => one.session === f.members().find((m) => m.name !== 'coordinator')?.sessionId)?.state === 'idle',
          )
          await new Promise((r) => setTimeout(r, 120))
          expect(f.requests()).toHaveLength(2)
        } else {
          await f.wait('入口被唤醒', () => f.requests().length >= 3)
          expect(requestText(f.requests()[2])).toContain(`MEMBER_${kind}_MSG`)
          await f.wait('入口处理结束', () => f.manager.runs().find((one) => one.session === f.session())?.state === 'idle')
          expect(f.requests()).toHaveLength(3)
        }
        expect(f.errors).toEqual([])
      } finally {
        memberReply.resolve()
        await f.close()
      }
    }, 20_000)
  }

  test('关窗断连后常驻入口同代承接成员 @coordinator 回报并按宽限回收', async () => {
    const informReply = Promise.withResolvers<void>()
    const closingReply = Promise.withResolvers<void>()
    const memberReply = Promise.withResolvers<void>()
    const resumedReply = Promise.withResolvers<void>()
    const finalText = '关窗后的常驻入口已处理成员汇报。'
    const f = await collaborationEngineRuntime('hangup', async (call) => {
      if (call.model === 'entry-model') {
        if (call.index === 0) return SPAWN_MEMBER
        if (call.index === 1) return { text: '已派出，等成员汇报后继续。' }
        if (call.index === 2) {
          await closingReply.promise
          return { text: '已阅进展，等待最终结果。' }
        }
        await resumedReply.promise
        return { text: finalText }
      }
      if (call.index === 0) {
        await informReply.promise
        return { tool: 'board', args: { action: 'post', content: '@coordinator [checkpoint] HANGUP_INFORM' } }
      }
      if (call.index === 1) {
        await memberReply.promise
        return { tool: 'board', args: { action: 'post', content: '@coordinator [done] HANGUP_DONE' } }
      }
      return { text: '成员已完成汇报。' }
    })
    try {
      f.client.send({ type: 'input.submit', text: '分出检查并离开界面。' })
      await f.wait(
        '入口让出',
        () => f.requests().length === 2 && f.manager.runs().find((one) => one.session === f.session())?.state === 'idle',
      )
      const collab = f.collaboration()!
      informReply.resolve()
      await f.wait('checkpoint 唤醒', () => f.requests().length === 3 && f.requests('member-model').length === 2)
      const original = f.manager.executors().find((one) => one.session === collab.collabId)!
      f.client.close()
      closingReply.resolve()
      await f.wait(
        'clients 归零但入口存活',
        () => f.manager.clients() === 0 && f.manager.executors().some((one) => one.session === collab.collabId && one.gen === original.gen),
      )
      memberReply.resolve()
      await f.wait('done 由同代常驻入口承接', () => f.requests().length >= 4 && requestText(f.requests()[3]).includes('HANGUP_DONE'))
      const resumed = f.manager.executors().find((one) => one.session === collab.collabId)!
      expect(resumed.gen).toBe(original.gen)
      resumedReply.resolve()
      await f.wait(
        '收束落库与宽限回收',
        async () =>
          !f.manager.executors().some((one) => one.session === collab.collabId) &&
          (await Array.fromAsync(f.store.readEntries(collab.collabId))).some(
            (e) => e.kind === 'assistant' && 'text' in e.content && e.content.text === finalText,
          ),
      )
      expect(f.errors).toEqual([])
    } finally {
      informReply.resolve()
      closingReply.resolve()
      memberReply.resolve()
      resumedReply.resolve()
      await f.close()
    }
  }, 25_000)

  test('成员输入附件送达、在途切模型隔离与长历史不污染协作视图', async () => {
    {
      const f = await collaborationEngineRuntime('member-refs', (call) => {
        if (call.model === 'entry-model' && call.index === 0) return SPAWN_MEMBER
        if (call.model === 'member-model' && call.index === 0) return { text: '成员待命。' }
        return { text: '已核对当前要求。' }
      })
      const path = join(f.workspace, 'shared.txt')
      writeFileSync(path, 'SHARED_CURRENT_MATERIAL')
      try {
        const imageBytes = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF9kAAAAASUVORK5CYII=',
          'base64',
        )
        const image = await f.store.blobs.put(imageBytes)
        f.client.send({ type: 'input.submit', text: '展开并核对回调。' })
        await f.wait(
          '成员空闲',
          () => f.members().some((m) => m.name !== 'coordinator') && f.manager.runs().every((one) => one.state === 'idle'),
        )
        const member = f.members().find((m) => m.name !== 'coordinator')!
        const beforeCount = f.requests('member-model').length
        const text = '先读 @shared.txt，对照 Image#1，再保持兼容。'
        f.client.send({
          type: 'collaboration.input',
          member: member.sessionId,
          input: {
            text,
            ref: 'member-input-ref',
            refs: [
              { kind: 'file', at: text.indexOf('@'), marker: '@shared.txt', source: path },
              {
                kind: 'image',
                at: text.indexOf('Image#1'),
                marker: 'Image#1',
                source: join(f.workspace, 'saved.png'),
                label: '用户选定图片',
                name: 'saved.png',
                mime: 'image/png',
                blob: image,
              },
            ],
          },
        })
        await f.wait('成员新 HTTP 请求', () => f.requests('member-model').length > beforeCount)
        const req = f.requests('member-model')[beforeCount]!
        expect(requestText(req)).toContain(`data:image/png;base64,${imageBytes.toString('base64')}`)
        expect(requestText(req)).toContain('@shared.txt')
      } finally {
        await f.close()
      }
    }

    {
      const held = Promise.withResolvers<void>()
      const f = await collaborationEngineRuntime('inflight-switch', async (call) => {
        if (call.model === 'entry-model') return call.index === 0 ? SPAWN_MEMBER : { text: '入口独立完成' }
        if (call.model === 'member-model') {
          await held.promise
          return { text: '旧成员请求正常结束' }
        }
        return { text: '新档位处理剩余输入' }
      })
      try {
        f.client.send({ type: 'input.submit', text: '明确委派给 Spell 成员。' })
        await f.wait(
          '成员在途',
          () => f.requests('member-model').length === 1 && f.members().some((m) => m.name !== 'coordinator'),
        )
        const member = f.members().find((m) => m.name !== 'coordinator')!
        const oldBody = JSON.stringify(f.requests('member-model')[0]!.body)
        f.client.send({ type: 'collaboration.configure', member: member.sessionId, model: { choice: 'arcane' } })
        await f.wait(
          '成员配置落库',
          () => f.store.collaboration.getMember(f.collaboration()!.collabId, member.name)?.model?.choice === 'arcane',
        )
        expect(JSON.stringify(f.requests('member-model')[0]!.body)).toBe(oldBody)
        expect(f.requests('descendant-model')).toHaveLength(0)
        held.resolve()
        await f.wait('成员空闲', () => f.manager.runs().find((one) => one.session === member.sessionId)?.state === 'idle')
        f.client.send({ type: 'collaboration.input', member: member.sessionId, input: { text: '继续剩余范围。' } })
        await f.wait('新请求用 Arcane', () => f.requests('descendant-model').length === 1)
        f.client.send({ type: 'collaboration.stop', member: member.sessionId })
        await f.wait('成员执行者退出', () => !f.manager.executors().some(one => one.session === member.sessionId))
        f.client.send({ type: 'session.open', session: member.sessionId })
        await f.wait('选中已停止的成员', () => f.session() === member.sessionId)
        f.client.send({ type: 'model.switch', choice: 'spell' })
        await f.wait('成员切回 Spell', () => f.store.collaboration.getMemberBySession(member.sessionId)?.model?.choice === 'spell')
        f.client.send({ type: 'model.list' })
        await f.wait('读取成员模型', () => f.events.some(e => e.kind === 'model.catalog' && e.session === member.sessionId))
        expect(f.events.findLast(e => e.kind === 'model.catalog' && e.session === member.sessionId))
          .toMatchObject({ data: { current: { choice: 'spell', model: 'member-model' } } })
        expect(f.store.collaboration.getMember(f.collaboration()!.collabId, 'coordinator')?.model?.choice).toBe('cantrip')
        expect(f.errors).toEqual([])
      } finally {
        held.resolve()
        await f.close()
      }
    }

    {
      const huge = 'LARGE_BODY_'.repeat(120_000)
      const f = await collaborationEngineRuntime('large-view', (call) => {
        if (call.model === 'entry-model') return call.index === 0 ? SPAWN_MEMBER : { text: '入口本轮结束。' }
        return { text: huge }
      })
      try {
        f.client.send({ type: 'input.submit', text: '分出检查，成员产生长正文。' })
        await f.wait(
          '成员完成且空闲',
          () => f.members().some((m) => m.name !== 'coordinator') && f.requests('member-model').length >= 1 && f.manager.runs().every((one) => one.state === 'idle'),
        )
        const start = f.events.length
        f.client.send({ type: 'collaboration.read' })
        await f.wait('收到协作视图', () => f.events.slice(start).some((e) => e.kind === 'collaboration.view'))
        const views = f.events.slice(start).flatMap((e) => (e.kind === 'collaboration.view' ? [e.data] : []))
        for (const view of views) {
          expect(view.entries).toBeUndefined()
          expect(JSON.stringify(view)).not.toContain('LARGE_BODY_')
          expect(JSON.stringify(view).length).toBeLessThan(200_000)
        }
      } finally {
        await f.close()
      }
    }
  }, 25_000)
})

describe('会话首条选模型、宿主重开、路由竞态与 v10→v11 迁移复活', () => {
  test('无会话时首条 input.submit 自带模型选择生效；读取旧协作并发 session.new 不串图；宿注重开只读不重启执行者', async () => {
    {
      const root = realpathSync(mkdtempSync('/tmp/mw-choice-'))
      const magic = magicAt(root)
      mkdirSync(magic.base, { recursive: true })
      mkdirSync(join(root, 'workspace'), { recursive: true })
      const calls: string[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          if (req.method === 'GET') return Response.json({ data: [] })
          const body = (await req.json()) as Record<string, unknown>
          const model = String(body['model'])
          calls.push(model)
          return new Response(
            `data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: '收到' } }] })}\n\ndata: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
            { headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })
      writeFileSync(
        join(magic.base, 'config.json'),
        JSON.stringify({
          dataDir: magic.base,
          workspaceRoots: [join(root, 'workspace')],
          models: {
            default: { provider: 'controlled', model: 'entry-model' },
            cantrip: { provider: 'controlled', model: 'changed-model' },
          },
          providers: { controlled: { protocol: 'chat-completions', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'fake' } },
        }),
      )
      const paths = runPathsOf(magic, '/tmp')
      const started = await startManager({
        magic,
        paths,
        stopGraceMs: 10,
        stopKillMs: 10,
        launch: {
          spawn(request) {
            const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
            const abort = new AbortController()
            const exits: ((r: string) => void)[] = []
            void runExecutor({
              executionId: request.executionId,
              environment: request.environment,
              records: request.records,
              ledger: request.ledger,
              session: request.session,
              cwd: request.cwd,
              magic: request.magic,
              ...(request.explicitWorkspace === undefined ? {} : { explicitWorkspace: request.explicitWorkspace }),
              ...(request.switch === undefined ? {} : { switch: request.switch }),
              ...(request.activeWorktreeRoot === undefined ? {} : { activeWorktreeRoot: request.activeWorktreeRoot }),
              link: agentLink,
              signal: abort.signal,
            }).then(() => {
              for (const cb of exits) cb('done')
            })
            return { link: managerLink, onExit: (cb) => exits.push(cb), cancel: () => abort.abort() }
          },
        },
      })
      if (started.role !== 'manager') throw new Error('start failed')
      const client = (await connectManager(paths.socket, { cwd: join(root, 'workspace'), expectedIdentity: started.manager.identity, environment: process.env }))!
      try {
        client.send({ type: 'input.submit', text: '用换过的模型', model: { choice: 'cantrip' } })
        await waitUntil(() => calls.length >= 1, 'changed model first turn')
        expect(calls[0]).toBe('changed-model')
      } finally {
        client.close()
        started.manager.stop('done')
        await started.manager.waitUntilExit()
        server.stop(true)
        rmSync(paths.dir, { recursive: true, force: true })
        rmSync(root, { recursive: true, force: true })
      }
    }

    {
      const f = await collaborationEngineRuntime('clear-race', (call) => {
        if (call.model === 'entry-model') return call.index === 0 ? SPAWN_MEMBER : { text: '本轮交代已处理' }
        if (call.index === 0) return { tool: 'board', args: { action: 'post', content: '成员等待补充' } }
        return { text: '成员独立推进' }
      })
      try {
        f.client.send({ type: 'input.submit', text: 'OLD_WORK_ORIGIN', ref: 'old' })
        await f.wait(
          '协作就绪',
          () => f.members().some((m) => m.name !== 'coordinator') && f.requests().length === 2 && f.manager.runs().every((r) => r.state === 'idle'),
        )
        const oldSession = f.session()!
        const member = f.members().find((m) => m.name !== 'coordinator')!
        const targets: (string | null)[] = []
        const staleViews: string[] = []
        f.client.onTarget((s) => targets.push(s))
        targets.length = 0
        f.client.onEvent((e) => {
          if (targets.some((s) => s !== oldSession) && e.kind === 'collaboration.view' && e.data.originSession === oldSession) {
            staleViews.push(e.data.originSession)
          }
        })
        f.client.send({ type: 'collaboration.read', member: member.sessionId })
        f.client.send({ type: 'session.new' })
        await f.wait('已切换为 null', () => targets.at(-1) === null)
        expect(staleViews).toEqual([])

        f.client.send({ type: 'input.submit', text: 'NEW_WORK_ONLY', ref: 'new' })
        await f.wait('新会话首条请求', () => f.requests().length === 3 && f.session() !== null && f.session() !== oldSession)
        expect(requestText(f.requests()[2])).toContain('NEW_WORK_ONLY')
        expect(requestText(f.requests()[2])).not.toContain('OLD_WORK_ORIGIN')
        expect(f.store.collaboration.collabForSession(f.session()!)).toBeUndefined()
      } finally {
        await f.close()
      }
    }

    {
      const lateMember = Promise.withResolvers<void>()
      const resumedText = 'REOPEN_ROOT：明确接续，不重跑旧成员。'
      const f = await collaborationEngineRuntime('host-reopen', async (call) => {
        if (call.model === 'entry-model') {
          if (call.index === 0) return SPAWN_MEMBER
          if (call.index === 1) return { text: '已派出，等成员汇报。' }
          if (call.index === 2) return { text: '收到进度，继续等。' }
          await lateMember.promise
          return { text: resumedText }
        }
        if (call.index === 0) return { tool: 'board', args: { action: 'post', content: '@coordinator [checkpoint] 检查中' } }
        await lateMember.promise
        return { text: 'OLD_HTTP' }
      })
      let reopened: Manager | undefined
      try {
        f.client.send({ type: 'input.submit', text: '派出核对后等待。' })
        await f.wait(
          '成员汇报落库',
          () =>
            f.collaboration() !== undefined &&
            f.requests().length >= 2 &&
            f.requests('member-model').length === 2 &&
            f.store.collaboration.readMessages(f.collaboration()!.collabId).some((m) => m.sender === 'worker-a'),
        )
        const origin = f.session()!
        const collab = f.collaboration()!
        f.manager.stop('退出宿主')
        await f.manager.waitUntilExit()
        expect(f.manager.executors()).toEqual([])

        const started = await startManager({
          paths: runPathsOf(f.magic, '/tmp'),
          magic: f.magic,
          stopGraceMs: 200,
          stopKillMs: 200,
          launch: {
            spawn(request) {
              const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
              const abort = new AbortController()
              const exits: ((r: string) => void)[] = []
              void runExecutor({
                ...request,
                link: agentLink,
                signal: abort.signal,
                coding: {
                  codingSession: () => ({
                    tools: [],
                    gate: { decide: async () => 'approve' as const, answer: () => {}, cancelAll: () => {} },
                    toolExtension: {},
                    ownNoteCall: () => false,
                    promptSections: () => [],
                    formatRules: (b) => b,
                    tailBlocks: [],
                  }),
                },
              }).then(() => {
                for (const cb of exits) cb('done')
              })
              return { link: managerLink, onExit: (cb) => exits.push(cb), cancel: () => abort.abort() }
            },
          },
        })
        if (started.role !== 'manager') throw new Error('reopen failed')
        reopened = started.manager
        const client = (await connectManager(reopened.socketPath, { session: origin, expectedIdentity: reopened.identity, cwd: f.workspace }))!
        const events: KernelEvent[] = []
        client.onEvent((e) => events.push(e))
        lateMember.resolve()
        client.send({ type: 'history.read', session: origin })
        client.send({ type: 'collaboration.read' })
        await waitUntil(
          () =>
            events.some((e) => e.kind === 'session.history' && e.data.done) &&
            events.some((e) => e.kind === 'collaboration.view' && e.data.collabId === collab.collabId),
          'readonly history/collab',
        )
        expect(reopened.executors()).toEqual([])

        client.send({ type: 'input.submit', text: 'REOPEN_EXPLICIT_INPUT', ref: 'reopen-in' })
        await waitUntil(() => events.some((e) => e.kind === 'input.settled' && e.data.ref === 'reopen-in' && e.data.ok), 'reopen settled')
        await waitUntil(
          async () =>
            (await Array.fromAsync(f.store.readEntries(origin))).some(
              (entry) => entry.kind === 'assistant' && 'text' in entry.content && entry.content.text === resumedText,
            ),
          'reopen assistant persisted',
        )
        expect(f.requests('member-model')).toHaveLength(2)
        client.close()
      } finally {
        lateMember.resolve()
        reopened?.stop('done')
        if (reopened) await reopened.waitUntilExit()
        await f.close()
      }
    }

    {
      const root = realpathSync(mkdtempSync('/tmp/mw-revive-'))
      const magic = magicAt(root)
      mkdirSync(magic.base, { recursive: true })
      mkdirSync(join(root, 'workspace'), { recursive: true })
      const originSession = 'revive-root'
      const seeded = createRecordsStore({ dataDir: magic.base, workspace: [join(root, 'workspace')] })
      seeded.serviceFor(originSession).appendEntry({ kind: 'user', content: { text: '收尾前的旧交代' }, at: 1 })
      seeded.setSessionModel(originSession, 'entry-model', 'controlled')
      seeded.close()

      const downgrade = new Database(join(magic.base, 'records.db'))
      try {
        downgrade.exec('CREATE TABLE IF NOT EXISTS ledgers (id TEXT PRIMARY KEY, root_session TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL)')
        downgrade
          .query('INSERT INTO ledgers (id, root_session, data, updated_at) VALUES (?, ?, ?, ?)')
          .run(originSession, originSession, JSON.stringify({ collaborationId: originSession, state: 'closed' }), 2)
        downgrade.exec("ALTER TABLE sessions DROP COLUMN model_choice; ALTER TABLE inputs DROP COLUMN failed_at; ALTER TABLE schedule_runs DROP COLUMN final_entry_id")
        downgrade.query("UPDATE records_meta SET value = '10' WHERE key = 'schema_version'").run()
      } finally {
        downgrade.close()
      }

      const f = await collaborationEngineRuntime('revive-v11', async () => ({ text: '新一代已接手' }), { root })
      try {
        const snapshot = new Database(join(magic.base, 'records.db'), { readonly: true })
        try {
          expect(snapshot.query<{ value: string }, []>("SELECT value FROM records_meta WHERE key = 'schema_version'").get()?.value).toBe(
            SCHEMA_VERSION,
          )
          expect(snapshot.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='ledgers'").get()).toBeNull()
          expect(snapshot.query<{ n: number }, [string]>('SELECT count(*) AS n FROM entries WHERE session = ?').get(originSession)?.n).toBe(1)
        } finally {
          snapshot.close()
        }

        const entry = (await connectManager(f.manager.socketPath, {
          cwd: f.workspace,
          session: originSession,
          expectedIdentity: f.manager.identity,
          environment: process.env,
        }))!
        const evs: KernelEvent[] = []
        entry.onEvent((e) => evs.push(e))
        entry.send({ type: 'input.submit', text: '继续这项已收尾的工作' })
        await f.wait(
          'revived run settled',
          () =>
            evs.some((e) => e.kind === 'message.user' && e.session === originSession) &&
            evs.some((e) => e.kind === 'turn.end' && e.session === originSession),
        )
        expect(f.store.serviceFor(originSession).inputs.list().some((one) => one.state === 'rejected')).toBe(false)
        entry.close()
      } finally {
        await f.close()
      }
    }
  }, 30_000)

  test('持久执行记录在 STORED_RUNS_LIMIT+1 时仍保未核销 token；queued 输入撤回不消费且去重', async () => {
    {
      const root = mkdtempSync('/tmp/mw-rec-')
      const magic = magicAt(root)
      mkdirSync(magic.base, { recursive: true })
      const paths = runPathsOf(magic, '/tmp')
      const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
      const sessions = Array.from({ length: STORED_RUNS_LIMIT + 1 }, (_, i) => `work-${i}`)
      for (const s of sessions) store.setSessionTitle(s, s, Date.now())
      const launches: { readonly request: ExecutorSpawn }[] = []
      const started = await startManager({
        paths,
        magic,
        stopGraceMs: 10,
        stopKillMs: 10,
        launch: {
          spawn(request) {
            const [managerLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
            launches.push({ request })
            let exit = (_r: string) => {}
            return { link: managerLink, onExit: (cb) => { exit = cb }, cancel: () => exit('done') }
          },
        },
      })
      if (started.role !== 'manager') throw new Error('start failed')
      const clients: ManagerClient[] = []
      try {
        for (const session of sessions) {
          const c = (await connectManager(paths.socket, { session, expectedIdentity: started.manager.identity, cwd: root }))!
          clients.push(c)
          c.send({ type: 'input.submit', text: '登记独立责任' })
        }
        await waitUntil(() => launches.length === sessions.length, 'all launched')
        const persisted = readRuns(paths)
        expect(persisted).toHaveLength(sessions.length)
        for (const launch of launches) {
          const run = persisted.find((r) => r.session === launch.request.session)!
          expect(run.executionId).toBe(launch.request.executionId)
          expect(reconcile(run, Date.now()).executionId).toBe(launch.request.executionId)
        }
      } finally {
        for (const c of clients) c.close()
        started.manager.stop('done')
        await started.manager.waitUntilExit()
        store.close()
        rmSync(paths.dir, { recursive: true, force: true })
        rmSync(root, { recursive: true, force: true })
      }
    }

    {
      const entryGate = Promise.withResolvers<void>()
      const memberGate = Promise.withResolvers<void>()
      const f = await collaborationEngineRuntime('queue-withdraw', async (call) => {
        if (call.model === 'entry-model') {
          if (call.index === 0) return SPAWN_MEMBER
          if (call.index === 1) {
            await entryGate.promise
            return { text: '入口当前回合完成' }
          }
          return { text: '下一件已处理' }
        }
        await memberGate.promise
        return { tool: 'board', args: { action: 'post', content: '@coordinator [done] 完成检查' } }
      })
      try {
        f.client.send({ type: 'input.submit', text: '先分出前项' })
        await f.wait('入口正在收尾且成员已建', () => f.members().some((m) => m.name !== 'coordinator') && f.requests().length === 2)

        f.client.send({ type: 'input.submit', ref: 'withdraw-me', text: 'WITHDRAW_ITEM', purpose: 'next' })
        f.client.send({ type: 'input.submit', ref: 'keep-next', text: 'KEEP_NEXT_ITEM', purpose: 'next' })
        f.client.send({ type: 'input.submit', ref: 'keep-next', text: 'KEEP_NEXT_ITEM', purpose: 'next' })
        await f.wait(
          '两条进入 pending',
          () => f.store.serviceFor(f.session()!).inputs.list().filter((one) => one.state === 'pending').length === 2,
        )

        const withdrawRow = f.store.serviceFor(f.session()!).inputs.get('withdraw-me')!
        f.client.send({ type: 'input.manage', action: 'withdraw', ref: withdrawRow.ref, revision: withdrawRow.revision })
        await f.wait(
          'withdraw 已生效',
          () => f.store.serviceFor(f.session()!).inputs.list().find((one) => one.ref === 'withdraw-me')?.state === 'withdrawn',
        )

        entryGate.resolve()
        await f.wait(
          '只消费 keep-next',
          () => f.requests().some((call) => requestText(call).includes('KEEP_NEXT_ITEM')),
        )
        expect(f.requests().some((call) => requestText(call).includes('WITHDRAW_ITEM'))).toBe(false)
        expect(f.requests().filter((call) => requestText(call).includes('KEEP_NEXT_ITEM'))).toHaveLength(1)

        const ro = f.members().find((m) => m.name !== 'coordinator')!
        const roRow = f.store.serviceFor(ro.sessionId).inputs.accept({ ref: 'ro-pending', text: '只读待处理', purpose: 'next' }, Date.now())
        f.client.send({ type: 'input.manage', action: 'list', member: ro.sessionId })
        await f.wait(
          '成员待办列举回传',
          () => f.events.some((e) => e.kind === 'input.pending' && e.session === ro.sessionId && e.data.inputs.some((one) => one.ref === roRow.ref)),
        )
      } finally {
        entryGate.resolve()
        memberGate.resolve()
        await f.close()
      }
    }
  }, 25_000)

  test('WorkEnvironment：取消/断流立即终止流读取且每工作独立 HTTP 代理、小写优先与隔离环境', async () => {
    {
      let upstream: ServerResponse | undefined
      const server = createServer((_request, response) => {
        upstream = response
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('first')
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const work = createWorkEnvironment({})
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      try {
        for (const mode of ['cancel', 'disconnect']) {
          const controller = new AbortController()
          const response = await work.fetch(url, { signal: controller.signal })
          const reader = response.body!.getReader()
          expect(new TextDecoder().decode((await reader.read()).value)).toBe('first')
          const pending = reader.read()
          let timer: ReturnType<typeof setTimeout> | undefined
          const result = Promise.race([
            pending,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('读取未结束')), 1000)
            }),
          ])
          try {
            if (mode === 'cancel') controller.abort()
            else upstream!.destroy()
            await expect(result).rejects.toThrow(mode === 'cancel' ? 'aborted' : 'terminated')
          } finally {
            clearTimeout(timer)
            reader.releaseLock()
          }
        }
      } finally {
        server.closeAllConnections()
        await work.close()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }

    {
      const makeProxy = async () => {
        let hits = 0
        const sockets = new Set<Duplex>()
        const srv = createServer()
        srv.on('connect', (request, downstream, head) => {
          hits++
          const [host, port] = request.url!.split(':')
          const upstream = connect(Number(port), host!)
          sockets.add(upstream)
          sockets.add(downstream)
          upstream.on('error', () => downstream.destroy())
          downstream.on('error', () => upstream.destroy())
          upstream.on('connect', () => {
            downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
            if (head.length) upstream.write(head)
            upstream.pipe(downstream)
            downstream.pipe(upstream)
          })
        })
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
        return {
          url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
          hits: () => hits,
          async close() {
            for (const s of sockets) s.destroy()
            await new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())))
          },
        }
      }

      const [a, b] = await Promise.all([makeProxy(), makeProxy()])
      const received: string[] = []
      const endpoint = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          received.push(request.headers.get('authorization') ?? '')
          return new Response('ok')
        },
      })
      const first = createWorkEnvironment({ http_proxy: a.url, HTTP_PROXY: b.url, SECRET: 'first' })
      const second = createWorkEnvironment({ ALL_PROXY: b.url, SECRET: 'second' })
      const direct = createWorkEnvironment({})
      const excluded = createWorkEnvironment({ HTTP_PROXY: a.url, NO_PROXY: '127.0.0.1' })
      try {
        await Promise.all(
          [first, second].map(async (work) => {
            const response = await work.fetch(endpoint.url, { headers: { authorization: work.env['SECRET']! } })
            expect(await response.text()).toBe('ok')
          }),
        )
        expect(a.hits()).toBe(1)
        expect(b.hits()).toBe(1)
        expect(received.sort()).toEqual(['first', 'second'])
        for (const work of [direct, excluded]) expect(await (await work.fetch(endpoint.url)).text()).toBe('ok')
        expect(a.hits()).toBe(1)
        expect(b.hits()).toBe(1)
        expect(Object.isFrozen(first.env)).toBe(true)

        const child = Bun.spawn(
          [
            process.execPath,
            '-e',
            `import {createWorkEnvironment} from ${JSON.stringify(join(import.meta.dir, '../src/state/work-environment.ts'))};
             const work = createWorkEnvironment({});
             try { if (await (await work.fetch(Bun.argv[1])).text() !== 'ok') process.exitCode = 1 }
             finally { await work.close() }`,
            endpoint.url.toString(),
          ],
          { env: { ...process.env, http_proxy: 'http://127.0.0.1:1', no_proxy: '' }, stdout: 'ignore', stderr: 'pipe' },
        )
        expect(await child.exited).toBe(0)
      } finally {
        await Promise.all([first, second, direct, excluded].map((w) => w.close()))
        endpoint.stop(true)
        await Promise.all([a.close(), b.close()])
      }
    }
  })

  test('Swarm Worker 模型继承：主会话默认 spell，经 /model 或 companion.model.switch 切换后省略 model 的 spawn 实时继承，且显式/角色优先级正确', async () => {
    let phase = 0
    const f = await collaborationEngineRuntime('worker-model-inherit', (call) => {
      const text = JSON.stringify(call.body['messages'])
      if (text.includes('PHASE_1_INHERIT_ARCANE') && phase === 0) {
        phase = 1
        return { tool: 'agent', args: { action: 'spawn', name: 'w-arcane', brief: '继承主会话 arcane 模型' } }
      }
      if (text.includes('PHASE_2_ROLE_AND_EXPLICIT') && phase === 1) {
        phase = 2
        return {
          tools: [
            { tool: 'agent', args: { action: 'spawn', name: 'w-role', role: 'fast-reviewer', brief: '使用角色 cantrip 模型' } },
            { tool: 'agent', args: { action: 'spawn', name: 'w-explicit', role: 'fast-reviewer', model: { choice: 'spell' }, brief: '显式覆盖为 spell 模型' } },
          ],
        }
      }
      if (text.includes('PHASE_3_COMPANION_SWITCH') && phase === 2) {
        phase = 3
        return { tool: 'agent', args: { action: 'spawn', name: 'w-after-companion', brief: '继承伴侣切模后的 cantrip 模型' } }
      }
      return { text: '已处理' }
    }, { defaultTier: null })
    const cleanups: CleanupStack = [f.close]
    try {
      // 在 config.json 补充一个带 role.model=cantrip 的角色
      const cfgPath = join(f.magic.base, 'config.json')
      const rawCfg = JSON.parse(await Bun.file(cfgPath).text()) as Record<string, unknown>
      writeFileSync(cfgPath, JSON.stringify({
        ...rawCfg,
        agentRoles: {
          'fast-reviewer': {
            name: '快速审查',
            instructions: '只读审查',
            model: { choice: 'cantrip' },
          },
        },
      }))

      // 1. 未配 defaultTier → 主会话首轮默认落在统一兜底 spell (member-model)
      f.client.send({ type: 'input.submit', text: '先确认开局默认档位' })
      await f.wait('首轮在 spell 完成', () => f.requests('member-model').length === 1 && f.manager.runs().every(r => r.state === 'idle'))
      const session = f.session()!

      // 2. 通过 /model 切到 arcane (descendant-model) 后 spawn 省略 model → worker 继承 arcane
      f.client.send({ type: 'model.switch', choice: 'arcane' })
      await f.wait('切模事件', () => f.events.some(e => e.kind === 'model.switched' && e.data.ok && e.data.choice === 'arcane'))
      f.client.send({ type: 'input.submit', text: 'PHASE_1_INHERIT_ARCANE' })
      await f.wait('w-arcane 启动并完成', () =>
        f.members().some(m => m.name === 'w-arcane')
        && f.manager.runs().every(r => r.state === 'idle')
        && f.requests('descendant-model').length >= 3,
      )
      expect(f.members().find(m => m.name === 'coordinator')?.model).toMatchObject({ choice: 'arcane', model: 'descendant-model' })
      expect(f.members().find(m => m.name === 'w-arcane')?.model).toMatchObject({ choice: 'arcane', model: 'descendant-model' })

      // 3. 角色模型 (cantrip) > 协调者活模型 (arcane)，显式 spawn.model (spell) > 角色模型 (cantrip)
      f.client.send({ type: 'input.submit', text: 'PHASE_2_ROLE_AND_EXPLICIT' })
      await f.wait('w-role 与 w-explicit 注册完成', () =>
        f.members().some(m => m.name === 'w-role')
        && f.members().some(m => m.name === 'w-explicit')
        && f.manager.runs().every(r => r.state === 'idle'),
      )
      expect(f.members().find(m => m.name === 'w-role')?.model).toMatchObject({ choice: 'cantrip', model: 'entry-model' })
      expect(f.members().find(m => m.name === 'w-explicit')?.model).toMatchObject({ choice: 'spell', model: 'member-model' })

      // 4. 通过 companion.model.switch 切主会话到 cantrip 后 spawn 省略 model → worker 继承最新 cantrip
      const observer = await connectRawObserver(cleanups, f.manager, f.dataDir)
      observer.send({ t: 'companion.model.switch', request: 'sw-cantrip', session, model: { choice: 'cantrip' } })
      const switched = await waitUntil(() => observer.received.find(m => m.t === 'companion.result' && m.request === 'sw-cantrip'), '伴侣切模完成')
      expect(switched).not.toHaveProperty('error')

      f.client.send({ type: 'input.submit', text: 'PHASE_3_COMPANION_SWITCH' })
      await f.wait('w-after-companion 注册并空闲', () =>
        f.members().some(m => m.name === 'w-after-companion')
        && f.manager.runs().every(r => r.state === 'idle'),
      )
      expect(f.members().find(m => m.name === 'coordinator')?.model).toMatchObject({ choice: 'cantrip', model: 'entry-model' })
      expect(f.members().find(m => m.name === 'w-after-companion')?.model).toMatchObject({ choice: 'cantrip', model: 'entry-model' })

      // 5. 修改 config.json 的 cantrip 映射后，companion.model.switch 仅调 reasoning 保持运行中会话原锁定模型不漂移
      const updatedCfg = JSON.parse(await Bun.file(cfgPath).text()) as { models: Record<string, unknown> }
      writeFileSync(cfgPath, JSON.stringify({
        ...updatedCfg,
        models: { ...updatedCfg.models, cantrip: { provider: 'controlled', model: 'changed-model' } },
      }))
      observer.send({ t: 'companion.model.switch', request: 'sw-reason-only', session, model: { reasoning: { mode: 'off' } } })
      const switchedReason = await waitUntil(
        () => observer.received.find(m => m.t === 'companion.result' && m.request === 'sw-reason-only'),
        '伴侣仅切思考完成',
      )
      expect(switchedReason).not.toHaveProperty('error')
      expect(f.members().find(m => m.name === 'coordinator')?.model).toMatchObject({
        choice: 'cantrip',
        model: 'entry-model',
        reasoning: { mode: 'off' },
      })
      expect(f.errors).toEqual([])
    } finally {
      await runCleanups(cleanups)
    }
  }, 25_000)

  test('未用预热件遇到首条 input.submit 携带不可用 model 时让位并 fail-closed，绝不静默跑在默认模型上', async () => {
    const f = await collaborationEngineRuntime('prewarm-invalid-model', () => ({ text: 'SHOULD_NOT_RUN' }), {
      defaultTier: null,
    })
    try {
      // 等待客户端连上后的空白预热执行者就绪，再从配置中移除 arcane 映射
      await f.wait('预热执行者就绪', () => f.manager.executors().some(e => e.session === null))
      const cfgPath = join(f.magic.base, 'config.json')
      const rawCfg = JSON.parse(await Bun.file(cfgPath).text()) as { models: Record<string, unknown> }
      delete rawCfg.models['default']
      delete rawCfg.models['arcane']
      writeFileSync(cfgPath, JSON.stringify(rawCfg))

      f.client.send({ type: 'input.submit', text: '应当因 arcane 未配置而失败', model: { choice: 'arcane' } })
      await f.wait('新执行者 fail-closed 退出', () =>
        f.manager.runs().some(r => r.reason?.includes('Arcane 尚未配置') === true)
        || f.lines.some(line => line.includes('Arcane 尚未配置')),
      )
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(f.calls).toEqual([])
      expect(f.manager.runs().some(r => r.reason?.includes('Arcane 尚未配置') === true) || f.lines.some(line => line.includes('Arcane 尚未配置'))).toBe(true)
    } finally {
      await f.close()
    }
  }, 20_000)
})
