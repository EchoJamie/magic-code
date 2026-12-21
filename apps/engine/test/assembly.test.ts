import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EventDataOf, EventKind, KernelEvent, ModelMessage, UserMessageContent } from '@magic/protocol'
import { ConfigError, createStamper, type Assembly } from '@magic/engine'
import { attachShell, createFauxGateway, type FauxTurn } from '@magic/faux'
import { eventsOfKind, makeStage, readDatabase, removeDir, tempDir } from './support/stage.ts'

describe('信封铸造器与装配工作区边界', () => {
  test('createStamper 铸造顺序 id、会话/轮号隔离与按 kind 类型收窄', () => {
    let issued = 100
    const ats = [1_700_000_000_000, 1_700_000_000_001, 1_700_000_000_002]
    let clock = 0
    const stamper = createStamper({ records: { nextId: () => (issued += 1) }, session: 's-1', now: () => ats[clock++] ?? 0 })

    const first = stamper.stamp('turn.start', {})
    stamper.beginTurn(7)
    const second = stamper.stamp('agent.state', { state: 'resumed' })
    stamper.beginTurn(undefined)
    const third = stamper.stamp('agent.end', {})

    expect([first.id, second.id, third.id]).toEqual([101, 102, 103])
    expect([first.at, second.at, third.at]).toEqual(ats)
    expect([first.session, second.session, third.session]).toEqual(['s-1', 's-1', 's-1'])
    expect([first.turn, second.turn, third.turn]).toEqual([null, 7, null])

    const a = createStamper({ records: { nextId: () => 1 }, session: 'a', now: () => 0 })
    const b = createStamper({ records: { nextId: () => 1 }, session: 'b', now: () => 0 })
    a.beginTurn(1)
    expect((a.stamp('turn.start', {}) as KernelEvent).turn).toBe(1)
    expect((b.stamp('turn.start', {}) as KernelEvent).turn).toBeNull()

    const decision = stamper.stamp('tool.decision', { call: 14, decision: 'approve', decider: 'user', elapsedMs: 3 })
    if (decision.kind !== 'tool.decision') throw new Error('kind 收窄失败')
    const data: EventDataOf['tool.decision'] = decision.data
    const kind: EventKind = decision.kind
    expect(kind).toBe('tool.decision')
    expect(data.decision).toBe('approve')
    expect(data.call).toBe(14)
  })

  test('workspaceRoots 缺省回落启动目录、显式配置整组接管并保持声明序', () => {
    const defStage = makeStage()
    try {
      const assembly = defStage.assemble()
      expect(assembly.workspaceRoots).toEqual([realpathSync(defStage.workspace)])
      assembly.close()
    } finally {
      defStage.dispose()
    }

    const extra = tempDir('magic-extra-')
    try {
      const stage = makeStage({ config: { workspaceRoots: [extra] } })
      try {
        const assembly = stage.assemble()
        expect(assembly.workspaceRoots).toEqual([realpathSync(extra)])
        expect(assembly.workspaceRoots).not.toContain(realpathSync(stage.workspace))
        assembly.close()
      } finally {
        stage.dispose()
      }
    } finally {
      removeDir(extra)
    }

    const [first, second] = [tempDir('magic-a-'), tempDir('magic-b-')]
    try {
      const stage = makeStage({ config: { workspaceRoots: [first, second] } })
      try {
        const assembly = stage.assemble()
        expect(assembly.workspaceRoots).toEqual([realpathSync(first), realpathSync(second)])
        assembly.close()
      } finally {
        stage.dispose()
      }
    } finally {
      removeDir(first)
      removeDir(second)
    }
  })

  test('非规范声明原形路径可直通沙箱读取；非法根在装配期抛 ConfigError', async () => {
    const real = tempDir('magic-real-')
    const choice = join(tempDir('magic-choice-'), 'proj')
    symlinkSync(real, choice)
    mkdirSync(join(real, 'sub'))
    writeFileSync(join(real, 'sub', 'note.txt'), 'non-canonical-ok\n')
    try {
      const stage = makeStage({ config: { workspaceRoots: [choice] } })
      try {
        const assembly = stage.assemble({
          turns: [{ toolCalls: [{ name: 'read', args: { path: join(choice, 'sub', 'note.txt') } }] }, { text: '读到了' }],
        })
        const shell = attachShell(assembly.shell)
        await shell.submit('读一下那儿的东西')
        shell.dispose()
        assembly.close()

        const result = eventsOfKind(shell.events, 'tool.result')[0]
        expect(result?.data.ok).toBe(true)
        expect((result?.data.output as { text: string }).text).toContain('non-canonical-ok')
      } finally {
        stage.dispose()
      }
    } finally {
      removeDir(real)
      removeDir(choice)
    }

    for (const workspaceRoots of [['relative/nope'], ['/definitely/not/here'], []] as const) {
      const stage = makeStage({ config: { workspaceRoots } })
      try {
        expect(() => stage.assemble()).toThrow(ConfigError)
      } finally {
        stage.dispose()
      }
    }
  })

  test('无 session 空装配不写会话行、不登记身份（boot 后仍为零）', async () => {
    const stage = makeStage()
    try {
      const assembly = stage.assemble()
      expect(assembly.session).toBeUndefined()
      expect(await assembly.records.listSessions()).toEqual([])
      await assembly.boot()
      expect(await assembly.records.listSessions()).toEqual([])
      assembly.close()
    } finally {
      stage.dispose()
    }
  })

  test('内核拒绝路径不执行命令并回填 ok:false；plan 与 read 判轻自动放行', async () => {
    const stage = makeStage()
    try {
      const assembly = stage.assemble({
        turns: [
          {
            toolCalls: [
              { name: 'plan', args: {} },
              { name: 'read', args: { path: 'src/missing.ts' } },
              { name: 'exec', args: { description: '测试命令', command: 'rm -rf build' } },
            ],
          },
          { text: '跑完了' },
        ],
      })
      const shell = attachShell(assembly.shell)
      await shell.submit('清一下构建目录')
      shell.dispose()
      assembly.close()

      expect(eventsOfKind(shell.events, 'tool.decision').map((event) => [event.data.decider, event.data.decision])).toEqual([
        ['auto', 'approve'],
        ['auto', 'approve'],
        ['kernel', 'reject'],
      ])
      expect(eventsOfKind(shell.events, 'tool.result')).toHaveLength(3)

      const raw = readDatabase(assembly.paths.database)
      try {
        expect(raw.entries.map((row) => row.kind)).toContain('tool-result')
        const refusedResult = raw.entries.filter((row) => row.kind === 'tool-result').at(-1)
        const payload = JSON.parse(refusedResult?.payload ?? '{}') as { ok: boolean }
        expect(payload.ok).toBe(false)
      } finally {
        raw.close()
      }
    } finally {
      stage.dispose()
    }
  })

  test('真实写入后模型失败，重开保留执行事实与工作笔记，明确接续不重放副作用', async () => {
    const textOfContent = (content: UserMessageContent) =>
      typeof content === 'string' ? content : content.map((part) => (part.type === 'text' ? part.text : '〔图片〕')).join('')
    const textOf = (message: ModelMessage) => ('content' in message ? textOfContent(message.content) : `${message.name}: ${message.output}`)
    const stage = makeStage()
    let first!: Assembly
    let calls = 0
    first = stage.assemble({
      modelGateway: (stamper) => ({
        stream(request, options) {
          calls += 1
          const turn: FauxTurn =
            calls === 1
              ? {
                  toolCalls: [
                    { name: 'write', args: { path: join(stage.dataDir, 'notes', first.session!, 'MEMORY.md'), content: '写入完成后仍需核对结果，不能重做已执行动作' } },
                    { name: 'write', args: { path: 'result.txt', content: '已执行一次' } },
                  ],
                }
              : { error: { tier: 'terminal', message: '工具完成后受控断流' } }
          return createFauxGateway({ stamper, turns: [turn] }).stream(request, options)
        },
      }),
    })
    const shell = attachShell(first.shell)
    try {
      await shell.submit('只执行一次写入，再核对结果')
      const path = join(stage.workspace, 'result.txt')
      expect(readFileSync(path, 'utf8')).toBe('已执行一次')
      const session = first.session!
      shell.dispose()
      first.close()
      writeFileSync(path, '用户后续改动必须保留')

      const resumed = stage.assemble({ session, turns: [{ text: '先核对当前实际结果' }] })
      const again = attachShell(resumed.shell)
      try {
        await resumed.boot()
        expect(stage.models.at(-1)!.requests).toHaveLength(0)
        expect(readFileSync(path, 'utf8')).toBe('用户后续改动必须保留')
        expect(readFileSync(join(stage.dataDir, 'notes', session, 'MEMORY.md'), 'utf8')).toContain('不能重做已执行动作')
        await again.submit('明确继续核对')
        const messages = stage.models.at(-1)!.requests.at(-1)!.messages
        expect(messages.map(textOf).join('\n')).not.toContain('不能重做已执行动作')
        expect(JSON.stringify(messages)).toContain('不能重做已执行动作')
        expect(messages.some((message) => message.role === 'tool' && message.name === 'write' && message.ok)).toBe(true)
        expect(eventsOfKind(again.events, 'tool.call')).toHaveLength(0)
        expect(readFileSync(path, 'utf8')).toBe('用户后续改动必须保留')
      } finally {
        again.dispose()
        resumed.close()
      }
    } finally {
      shell.dispose()
      first.close()
      stage.dispose()
    }
  })

  test('web_search / web_fetch 仅在配置有效网页服务时进入工具表，悬空引用回退隐藏且保留 exec', async () => {
    const toolNamesOf = async (config?: Record<string, unknown>) => {
      const s = makeStage(config === undefined ? undefined : { config })
      const a = s.assemble({ turns: [{ text: '好' }] })
      const sh = attachShell(a.shell, { timeoutMs: 10_000 })
      try {
        await sh.submit('随便说一句')
        return (s.models.at(-1)?.requests[0]?.tools ?? []).map((t) => t.name)
      } finally {
        sh.dispose()
        a.close()
        s.dispose()
      }
    }

    const withoutWeb = await toolNamesOf()
    expect(withoutWeb).not.toContain('web_search')
    expect(withoutWeb).not.toContain('web_fetch')
    expect(withoutWeb.length).toBeGreaterThan(0)

    const webConfig = {
      providers: {
        local: { protocol: 'chat-completions', baseURL: 'https://example.invalid/v1', apiKey: 'FAKE_LOCAL' },
        web: { vendor: 'deepseek', apiKey: 'FAKE_WEB' },
      },
      models: {
        default: { provider: 'local', model: 'entry' },
        cantrip: { provider: 'local', model: 'distill' },
        spell: { provider: 'local', model: 'entry' },
        arcane: { provider: 'local', model: 'entry' },
      },
      web: { provider: 'web' },
    }
    const withWeb = await toolNamesOf(webConfig)
    expect(withWeb).toContain('web_fetch')
    expect(withWeb).toContain('web_search')

    const dangling = await toolNamesOf({ ...webConfig, web: { provider: 'ghost' } })
    expect(dangling).not.toContain('web_fetch')
    expect(dangling).not.toContain('web_search')
    expect(dangling).toContain('exec')
  })

  test('assemble 初始化抛错时触发清理且不关闭调用方传入的共享资源', async () => {
    const stage = makeStage()
    try {
      let recordsClosed = 0
      const borrowedRecords = stage.assemble().records
      const wrappedRecords = {
        ...borrowedRecords,
        forWorkspace: () => wrappedRecords,
        close: () => { recordsClosed += 1 },
      }
      expect(() => stage.assemble({
        records: wrappedRecords as unknown as Assembly['records'],
        coding: {
          createWorkspaceIsolation: () => {
            throw new Error('init-boom')
          },
        },
      })).toThrow('init-boom')
      expect(recordsClosed).toBe(0)
      borrowedRecords.close()
    } finally {
      stage.dispose()
    }
  })

  test('shutdown 会等待异步图片物化 onInput 完成，避免 close 后写库崩溃', async () => {
    const stage = makeStage()
    const base = stage.assemble()
    const baseRecords = base.records
    let releasePut!: () => void
    const putGate = new Promise<void>(resolve => { releasePut = resolve })
    let putStarted!: () => void
    const putInFlight = new Promise<void>(resolve => { putStarted = resolve })
    let putFinished = false
    const wrappedRecords = {
      ...baseRecords,
      forWorkspace: () => wrappedRecords,
      blobs: {
        ...baseRecords.blobs,
        put: async (data: Uint8Array | string) => {
          putStarted()
          await putGate
          const ref = await baseRecords.blobs.put(data)
          putFinished = true
          return ref
        },
      },
    }
    const assembly = stage.assemble({
      turns: [{ text: '收到了图' }],
      records: wrappedRecords as unknown as Assembly['records'],
    })
    try {
      const shell = attachShell(assembly.shell)
      assembly.shell.send({
        type: 'input.submit',
        text: '看图 Image#1',
        ref: 'img-1',
        refs: [{
          kind: 'image',
          at: 3,
          marker: 'Image#1',
          source: 'a.png',
          label: 'a.png',
          name: 'a.png',
          mime: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        }],
      })
      await putInFlight
      let shutdownDone = false
      const shutting = assembly.shutdown().then(() => { shutdownDone = true })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(shutdownDone).toBe(false)
      expect(putFinished).toBe(false)

      releasePut()
      await shutting
      expect(putFinished).toBe(true)
      shell.dispose()
      assembly.close()
    } finally {
      baseRecords.close()
      stage.dispose()
    }
  })
})
