import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { KernelEvent } from '@magic/protocol'
import { attachShell } from '@magic/faux'
import { makeEngineStage, readDatabase } from '../support/faux-stage.ts'

const PNG_1X1 = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
)

describe('MAGIC-53 · 只读查询、配置写入、命令报错与空草稿不隐式创建持久化会话', () => {
  test('无活跃会话执行全部目录/配置/识别/切模与错误命令：发 session="" 瞬时信封且数据库零会话零事件', async () => {
    const stage = makeEngineStage({
      config: {
        providers: {
          ds: { vendor: 'deepseek', apiKey: 'fake-key' },
        },
        models: {
          cantrip: { provider: 'ds', model: 'deepseek-chat' },
          spell: { provider: 'ds', model: 'deepseek-reasoner' },
        },
      },
    })
    const picPath = join(stage.workspace, 'pic.png')
    writeFileSync(picPath, PNG_1X1)
    writeFileSync(join(stage.workspace, 'readme.md'), '# hello\n')

    const stubFetch = async () => Response.json({ object: 'list', data: [] })
    const assembly = stage.assemble({
      modelGateway: undefined,
      modelFetch: stubFetch,
      coding: {
        materialsProvider: {
          create: () => ({
            candidates: async () => ({ rows: [{ path: join(stage.workspace, 'readme.md'), display: 'readme.md', kind: 'file', external: false }] }),
            load: async (requests) => ({
              ok: true,
              materials: requests.map((req) => ({
                kind: 'image' as const,
                path: req.source,
                label: 'pic.png',
                name: 'pic.png',
                mime: 'image/png',
                bytes: PNG_1X1,
              })),
            }),
          }),
        },
      },
    })
    const shell = attachShell(assembly.shell, { timeoutMs: 5_000 })
    try {
      const waitEvent = <K extends KernelEvent['kind']>(kind: K): Promise<Extract<KernelEvent, { kind: K }>> =>
        shell.until((event) => event.kind === kind) as Promise<Extract<KernelEvent, { kind: K }>>

      const modelListP = waitEvent('model.catalog')
      shell.send({ type: 'model.list' })
      expect((await modelListP).session).toBe('')

      const providerListP = waitEvent('provider.catalog')
      shell.send({ type: 'provider.list' })
      expect((await providerListP).session).toBe('')

      const webListP = waitEvent('web.state')
      shell.send({ type: 'web.list' })
      expect((await webListP).session).toBe('')

      const webCfgP = waitEvent('web.state')
      shell.send({ type: 'web.configure', provider: 'ds' })
      const webCfg = await webCfgP
      expect(webCfg.session).toBe('')
      expect(webCfg.data.saved).toBe(true)

      const mcpListP = waitEvent('mcp.catalog')
      shell.send({ type: 'mcp.list' })
      expect((await mcpListP).session).toBe('')

      const skillsListP = waitEvent('skills.catalog')
      shell.send({ type: 'skills.list' })
      expect((await skillsListP).session).toBe('')

      const pathsListP = waitEvent('paths.catalog')
      shell.send({ type: 'paths.list', query: 'readme' })
      expect((await pathsListP).session).toBe('')

      const identifyImgP = waitEvent('paths.identified')
      shell.send({ type: 'paths.identify', path: picPath })
      const identified = await identifyImgP
      expect(identified.session).toBe('')
      expect(identified.data.image?.mime).toBe('image/png')

      const sessionListP = waitEvent('session.state')
      shell.send({ type: 'session.list' })
      const listed = await sessionListP
      expect(listed.session).toBe('')
      expect(listed.data.active).toBe('')
      expect(listed.data.sessions).toEqual([])

      const switchP = waitEvent('model.switched')
      shell.send({ type: 'model.switch', choice: 'spell' })
      const switched = await switchP
      expect(switched.session).toBe('')
      expect(switched.data.ok).toBe(true)

      // 命令错误兜底（models.search 在直连控制面抛错）应发出无会话 error 信封，不崩且不建会话。
      const errP = waitEvent('error')
      shell.send({ type: 'models.search', query: 'deepseek' })
      const err = await errP
      expect(err.session).toBe('')
      expect(err.data.message).toContain('控制操作失败')

      expect(assembly.session).toBeUndefined()
      expect(await assembly.records.listSessions()).toEqual([])

      const raw = readDatabase(assembly.paths.database)
      try {
        expect(raw.sessions).toEqual([])
        expect(raw.events).toEqual([])
        expect(raw.entries).toEqual([])
      } finally {
        raw.close()
      }
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })

  test('session.new 空草稿期间切模/本地命令/目录查询/报错零落库，首次正式提交后立即持久建行', async () => {
    const stage = makeEngineStage({
      config: {
        providers: {
          ds: { vendor: 'deepseek', apiKey: 'fake-key' },
        },
        models: {
          cantrip: { provider: 'ds', model: 'deepseek-chat' },
          spell: { provider: 'ds', model: 'deepseek-reasoner' },
        },
      },
    })
    const assembly = stage.assemble({
      turns: [{ text: '已收到正式提交' }],
      modelFetch: async () => Response.json({ object: 'list', data: [] }),
    })
    const shell = attachShell(assembly.shell, { timeoutMs: 5_000 })
    try {
      const createdP = shell.until(event => event.kind === 'session.state')
      shell.send({ type: 'session.new' })
      const created = await createdP
      expect(created.kind === 'session.state' && created.data.active !== '').toBe(true)
      expect(created.kind === 'session.state' ? created.data.sessions : []).toEqual([])

      // 在未提交空草稿上触发本地输入、切模、目录查询与命令报错，均不得向 sessions 落幽灵行。
      shell.send({ type: 'input.submit', text: '/clear', local: true, ref: 'local-1' })
      const switchP = shell.until(event => event.kind === 'model.switched')
      shell.send({ type: 'model.switch', choice: 'spell' })
      await switchP
      const errP = shell.until(event => event.kind === 'error')
      shell.send({ type: 'models.search', query: 'x' })
      await errP
      const listedP = shell.until(event => event.kind === 'session.state')
      shell.send({ type: 'session.list' })
      const listed = await listedP
      expect(listed.kind === 'session.state' ? listed.data.sessions : ['bad']).toEqual([])

      expect(await assembly.records.listSessions()).toEqual([])
      const rawBefore = readDatabase(assembly.paths.database)
      try {
        expect(rawBefore.sessions).toEqual([])
        expect(rawBefore.events).toEqual([])
      } finally {
        rawBefore.close()
      }

      // 正式提交用户消息后会话立即落库并进入目录。
      await shell.submit('第一条正式消息')
      const persisted = await assembly.records.listSessions()
      expect(persisted).toHaveLength(1)
      expect(assembly.records.sessionKind(persisted[0]!.id)).toBe('user')
      const afterListP = shell.until(event => event.kind === 'session.state')
      shell.send({ type: 'session.list' })
      const afterList = await afterListP
      expect(afterList.kind === 'session.state' ? afterList.data.sessions.map(s => s.id) : []).toEqual([persisted[0]!.id])
    } finally {
      shell.dispose()
      await assembly.shutdown()
      assembly.close()
      stage.dispose()
    }
  })
})
