/**
 * Native 观察端（macOS Swift / UDS 桥接）系统边界：
 * Swift 记忆与来源分页、大记录裁剪、needs-you/notice 协调、并发治理同步、会话在场态与读写安全。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createWorkingNotes, PREVIEW_LIMIT } from '@magic/agent-core'
import {
  CONTROL_FRAME_BUDGET_BYTES,
  NATIVE_PROTOCOL,
  SOFTWARE_VERSION,
  WIRE_MESSAGE_BUDGET_BYTES,
  resolveMagicHome,
  type EventDataOf,
  type EventKind,
  type ExecutorToManager,
  type KernelEvent,
  type ManagerToExecutor,
  type NativeRequest,
  type NativeResponse,
  type NativeWork,
  type QuestionRequest,
  type StopPhase,
  type Wire,
} from '@magic/protocol'
import {
  connectClusterObserver,
  createNativeServer,
  createRecordsStore,
  linkOf,
  readNativeHistory,
  runPathsOf,
  socketHandlers,
  softwareSource,
  startManager,
  type ExecutorSpawn,
  type Link,
  type Manager,
} from '../src/index.ts'
import { defaultClusterNetworkFile, networkFilePathOf } from '../src/state/index.ts'
import { legacyEd25519 } from './support/legacy-node.ts'
import { createControllableLauncher, createTempMagic, runCleanups, type CleanupStack } from './support/cluster.ts'
import { connectManager, localLinks, reservePort, waitUntil, type ManagerClient } from './support/runtime.ts'

async function compileHarness(root: string) {
  const repository = resolve(import.meta.dir, '../../..')
  const apple = join(repository, 'apps/apple')
  const scratch = join(repository, '.artifacts/macos/MemoryHarness')
  // 通过 SwiftPM 链接 App 使用的 MagicKit 和 TLS 依赖。
  symlinkSync(join(apple, 'MagicCodeTests/MemoryHarness.swift'), join(root, 'MemoryHarness.swift'))
  symlinkSync(join(apple, 'MagicMobile/Composer/MobileDraft.swift'), join(root, 'MobileDraft.swift'))
  writeFileSync(join(root, 'Package.swift'), `// swift-tools-version: 6.2
import PackageDescription
let package = Package(
    name: "MemoryHarness", platforms: [.macOS(.v26)],
    dependencies: [.package(path: ${JSON.stringify(join(apple, 'MagicKit'))})],
    targets: [.executableTarget(name: "MemoryHarness", dependencies: ["MagicKit"], path: ".")]
)
`)
  const build = Bun.spawn(
    ['/usr/bin/xcrun', 'swift', 'build', '--package-path', root, '--scratch-path', scratch],
    {
      cwd: repository,
      env: { ...process.env, DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' },
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )
  const timer = setTimeout(() => build.kill(), 270_000)
  try {
    const [code, error] = await Promise.all([build.exited, new Response(build.stderr).text()])
    if (code !== 0) throw new Error(`原生联调编译失败：${error}`)
    return join(scratch, 'debug/MemoryHarness')
  } finally {
    clearTimeout(timer)
  }
}

describe('Swift 伴侣传输', () => {
  let root: string
  let binary: string
  beforeAll(async () => {
    root = mkdtempSync('/tmp/magic-swift-')
    binary = await compileHarness(root)
  }, 300_000)
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('Swift 编译联调：真实 Manager + UDS 读取工作笔记与原文分页且不触发 Agent', async () => {
    const root = mkdtempSync('/tmp/magic-mn-')
    const home = join(root, 'home')
    const base = join(root, 'data')
    const workspace = join(root, 'project')
    for (const dir of [home, base, workspace]) mkdirSync(dir)
    writeFileSync(join(base, 'config.json'), JSON.stringify({ workspaces: [workspace] }))
    const paths = runPathsOf({ home, base }, '/tmp')
    let manager: Manager | undefined
    let child: ReturnType<typeof Bun.spawn> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let store: ReturnType<typeof createRecordsStore> | undefined
    let launches = 0

    try {
      store = createRecordsStore({ dataDir: base, workspace: [workspace] })
      const records = store.serviceFor('native-memory')
      const original = '中文来源与逐页边界。'.repeat(2000) + '原文末尾'
      const entry = records.appendEntry({ kind: 'user', content: { text: original }, at: 1 })
      const source = { session: 'native-memory', entry }
      const notes = createWorkingNotes(base, 'native-memory')
      mkdirSync(notes.directory, { recursive: true })
      writeFileSync(join(notes.directory, 'MEMORY.md'), `# 工作笔记\n保留原始要求。\n[原文](native-memory#${entry})`)
      const before = await notes.read()
      const entries = await Array.fromAsync(records.readEntries('native-memory'))
      store.close()
      store = undefined

      const started = await startManager({
        magic: { home, base },
        paths,
        launch: {
          spawn() {
            launches++
            throw new Error('只读原生桥不得启动 Agent')
          },
        },
      })
      if (started.role !== 'manager') throw new Error(`隔离 Engine 未启动：${JSON.stringify(started)}`)
      manager = started.manager
      const native = Bun.spawn([binary], {
        stdin: new Blob([
          JSON.stringify({
            record: { ...manager.identity, socket: paths.socket, state: 'ready', lifecycle: manager.identity.serviceInstance },
            session: 'native-memory', path: 'MEMORY.md',
          }),
        ]),
        stdout: 'pipe',
        stderr: 'pipe',
        env: { HOME: home },
      })
      child = native
      timer = setTimeout(() => native.kill(), 20_000)
      const errors = new Response(native.stderr).text()
      const reader = native.stdout.getReader()
      const decoder = new TextDecoder()
      let output = ''
      while (!output.includes('\n')) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error(`Swift 未返回记忆结果：${await errors}`)
        output += decoder.decode(chunk.value, { stream: true })
      }
      const decoded = JSON.parse(output.trim()) as { responses: NativeResponse[] }
      const responses = decoded.responses.map((response) => {
        if (response.t !== 'native.memory.result') throw new Error('Swift 返回了错误响应类型')
        expect(response.error).toBeUndefined()
        expect(response.serviceInstance).toBe(manager!.identity.serviceInstance)
        expect(response.session).toBe('native-memory')
        return response
      })
      expect(responses[0]?.notes).toEqual(before)
      const pages = responses.slice(1).map((response) => response.material!)
      expect(pages.length).toBeGreaterThan(1)
      expect(pages.map((page) => page.text).join('')).toBe(original)
      let offset = 0
      for (const [index, page] of pages.entries()) {
        expect(page.source).toEqual({ ...source, offset })
        expect(page.total).toBe(original.length)
        expect(page.kind).toBe('user')
        offset += page.text.length
        expect(page.complete).toBe(index === pages.length - 1)
        expect(page.next).toBe(index === pages.length - 1 ? undefined : offset)
      }
      expect(launches).toBe(0)
      expect(manager.executors()).toEqual([])
      expect(manager.runs()).toEqual([])
      manager.stop('原生记忆桥测试完成')
      await manager.waitUntilExit()
      manager = undefined
      expect(existsSync(paths.socket)).toBe(false)
      while (!(await reader.read()).done) { /* wait EOF */ }
      expect(await native.exited).toBe(0)
      expect(await errors).toBe('')
      clearTimeout(timer)
      timer = undefined
      child = undefined

      store = createRecordsStore({ dataDir: base, workspace: [workspace] })
      expect(await createWorkingNotes(base, 'native-memory').read()).toEqual(before)
      expect(await Array.fromAsync(store.readEntries('native-memory'))).toEqual(entries)
      expect(await store.listSessions()).toHaveLength(1)
    } finally {
      if (timer) clearTimeout(timer)
      if (child) {
        child.kill()
        await child.exited
      }
      if (manager) {
        manager.stop('原生测试清场')
        await manager.waitUntilExit()
      }
      store?.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 80_000)

  test.each(['P-256', 'Ed25519'])('Swift WSS %s 钉扎直连读取节点设置，移动端选取远端文件与技能、新建多轮对话并回复战报', async (algorithm) => {
    const cleanups: CleanupStack = []
    try {
      const magic = createTempMagic(cleanups, 'swift', 'wss')
      const workspace = join(realpathSync(magic.home), 'app')
      const skill = join(workspace, '.magic/skills/review')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), '---\nname: review\ndescription: Review changes\n---\nReview the changes.')
      writeFileSync(join(workspace, 'guard.ts'), 'const ok = true')
      const store = createRecordsStore({ dataDir: magic.base, workspace: [workspace] })
      cleanups.push(() => store.close())
      writeFileSync(join(magic.base, 'config.json'), JSON.stringify({ workspaceRoots: [workspace] }))
      if (algorithm === 'Ed25519') {
        const { publicKey, privateKey, certificate } = legacyEd25519
        writeFileSync(networkFilePathOf(magic), JSON.stringify({
          ...defaultClusterNetworkFile(),
          identity: { publicKey, privateKey, certificate, accessKey: Buffer.alloc(32, 1).toString('base64url') },
        }))
      }
      store.createSession('report', 1)
      store.anchorSessionWorkspace('report', [workspace])
      store.setSessionModel('report', 'test-model', 'local', 'arcane')
      store.schedules.create({ id: 'daily', title: '日报', workspace, prompt: 'p', now: 1, status: 'paused', trigger: { kind: 'interval', everyMs: 86400000 }, nextRunAt: null })
      store.schedules.recordTerminalRun({ id: 'run', scheduleId: 'daily', sessionId: 'report', scheduledFor: 1, at: 2, outcome: 'succeeded', summary: '完成' })
      store.schedules.create({ id: 'hourly', title: '巡检', workspace, prompt: 'p', now: 3, status: 'paused', trigger: { kind: 'interval', everyMs: 3600000 }, nextRunAt: null })
      for (let n = 0; n < 201; n++) {
        store.schedules.recordTerminalRun({ id: 'hour-' + n, scheduleId: 'hourly', sessionId: 'check-' + n,
          scheduledFor: 3 + n, at: 4 + n, outcome: 'succeeded', inboxStatus: 'archived' })
      }
      const port = reservePort()
      const { launcher, spawns } = createControllableLauncher({
        consume: (session, ref, text) => store.serviceFor(session).inputs.consume(ref, 0, { kind: 'user', at: Date.now(), content: { text } })!,
      })
      const paths = runPathsOf(magic, tmpdir())
      cleanups.push(() => rmSync(paths.dir, { recursive: true, force: true }))
      const started = await startManager({
        magic, paths, launch: launcher, nodeName: 'mini',
        coding: { materialsProvider: { create: ({ workspace }) => ({
          async candidates(query) {
            const path = join(workspace.roots()[0]!, 'guard.ts')
            return { rows: existsSync(path) && 'guard.ts'.includes(query) ? [{ path, display: 'guard.ts', kind: 'file', external: false }] : [] }
          },
          async load() { throw new Error('候选检索不应读取附件正文') },
        }) } },
      })
      if (started.role !== 'manager') throw new Error('隔离 Engine 未启动')
      cleanups.push(async () => { started.manager.stop('test-done'); await started.manager.waitUntilExit() })
      const observer = await connectClusterObserver(magic)
      if (!observer) throw new Error('未接入本机控制面')
      cleanups.push(() => observer.close())
      await observer.applyAction({ type: 'listen.set', enabled: true, host: '127.0.0.1', port })
      const host = algorithm === 'Ed25519' ? 'localhost' : '127.0.0.1'
      const result = await observer.applyAction({ type: 'companion.issue', name: 'Mac', endpoint: `${host}:${port}` })
      if (!result.encodedInvite) throw new Error('设备配对失败')
      if (algorithm === 'Ed25519') expect(JSON.parse(result.encodedInvite).nodeId).toBe(legacyEd25519.nodeId)
      const child = Bun.spawn([binary, 'wss'], {
        env: { HOME: magic.home }, stdin: new Blob([result.encodedInvite]), stdout: 'pipe', stderr: 'pipe',
        timeout: 20_000,
      })
      const [code, output, error] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(code, error).toBe(0)
      expect(JSON.parse(output).snapshot.base).toBe(magic.base)
      const created = spawns.find(s => s.request.session !== 'report')!
      expect(store.readSessionSummary(created.session!)?.workspace).toEqual([workspace])
      const inputs = created.received.flatMap(m => m.t === 'cmd' && m.cmd.type === 'input.submit' ? [m.cmd] : [])
      expect(inputs).toMatchObject([
        { annotations: [{ kind: 'capability', label: '目标监督', at: '@guard.ts\n/review\n'.length, length: 0 }], refs: [{ kind: 'file', source: join(workspace, 'guard.ts') }, { kind: 'skill', source: skill, name: 'review' }] },
        { text: '补充校验', insert: true },
      ])
      expect(store.goal.getGoal(created.session!)?.text).toContain('检查变更')
      expect(store.schedules.getRun('run')?.inboxStatus).toBe('promoted')
      expect(spawns.find(s => s.request.session === 'report')?.received).toContainEqual(
        expect.objectContaining({ t: 'cmd', cmd: expect.objectContaining({ type: 'input.submit', text: '展开细节' }) }),
      )
    } finally {
      await runCleanups(cleanups)
    }
  }, 80_000)
})

describe('Native 记忆读取、分页与大历史传输预算', () => {
  test('只读记忆查询及跨会话错投拒收均不拉起执行者，大历史与 plan.read 按协议分批或全量交付', async () => {
    {
      const root = mkdtempSync(join(tmpdir(), 'magic-mem-ro-'))
      const magic = resolveMagicHome({}, root)
      const paths = runPathsOf(magic, tmpdir())
      const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
      const service = store.serviceFor('session')
      const original = '必须保持这一条原始要求。'.repeat(900) + '末尾'
      const entry = service.appendEntry({ kind: 'user', content: { text: original }, at: 1 })
      store.serviceFor('other').appendEntry({ kind: 'user', content: { text: '另一会话' }, at: 2 })
      mkdirSync(join(magic.base, 'notes', 'session'), { recursive: true })
      writeFileSync(join(magic.base, 'notes', 'session', 'MEMORY.md'), `长期要求 [原文](session#${entry})`)
      let launched = 0
      const started = await startManager({
        magic,
        paths,
        stopGraceMs: 10,
        stopKillMs: 10,
        launch: {
          spawn() {
            launched++
            throw new Error('只读操作不得启动执行者')
          },
        },
      })
      if (started.role !== 'manager') throw new Error('Engine 未启动')
      const observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
      const nativeMsgs: NativeResponse[] = []
      observer.onMessage((m) => nativeMsgs.push(m))
      observer.send({ t: 'hello', role: 'observer', ...started.manager.identity })
      const client = (await connectManager(paths.socket, { session: 'other', cwd: root }))!
      const events: KernelEvent[] = []
      client.onEvent((e) => events.push(e))
      try {
        await waitUntil(() => nativeMsgs.some((m) => m.t === 'native.welcome'), 'welcome')
        let full = ''
        let nextOffset = 0
        for (;;) {
          const reqId = `src-${nextOffset}`
          observer.send({ t: 'native.memory.source', request: reqId, session: 'session', path: 'MEMORY.md', source: { session: 'session', entry, offset: nextOffset } })
          const res = await waitUntil(
            () => nativeMsgs.find((m) => m.t === 'native.memory.result' && m.request === reqId),
            'memory source page',
          )
          if (res.t !== 'native.memory.result' || !res.material) throw new Error('missing material')
          full += res.material.text
          if (res.material.next === undefined) break
          nextOffset = res.material.next
        }
        expect(full).toBe(original)

        client.send({
          type: 'input.submit',
          ref: 'wrong-correction-target',
          text: '纠正旧事项',
          refs: [{ kind: 'note', source: 'MEMORY.md', session: 'session', at: 0, marker: '纠正旧事项' }],
        })
        const settled = await waitUntil(
          () => events.find((e) => e.kind === 'input.settled' && e.data.ref === 'wrong-correction-target'),
          'settled reject',
        )
        expect(settled.kind === 'input.settled' && !settled.data.ok && settled.data.reason).toContain('发送目标不一致')
        expect(launched).toBe(0)
        expect(started.manager.executors()).toHaveLength(0)
      } finally {
        client.close()
        observer.close()
        started.manager.stop('清理')
        await started.manager.waitUntilExit()
        store.close()
        rmSync(root, { recursive: true, force: true })
      }
    }

    {
      const root = mkdtempSync(join(tmpdir(), 'native-hist-budget-'))
      const magic = resolveMagicHome({}, root)
      const paths = runPathsOf(magic, tmpdir())
      const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
      const huge = 'x'.repeat(9 * 1024 * 1024)
      const editOutput = { text: '已编辑'.repeat(10_000) }
      for (const session of ['big-native', 'meta', 'plan'] as const) {
        store.setSessionTitle(session, session, 1)
        const svc = store.serviceFor(session)
        if (session === 'big-native') {
          svc.appendEntry({ kind: 'user', content: { text: '开始' }, at: 1 })
          svc.appendEntry({ kind: 'tool-result', content: { text: huge }, payload: { ok: true, output: { text: huge } }, at: 2 })
          svc.appendEntry({ kind: 'assistant', content: { text: '完成' }, at: 3 })
        } else if (session === 'meta') {
          svc.appendEntry({ kind: 'user', content: { text: '开始' }, at: 1 })
          svc.appendEvent({
            id: svc.nextId(),
            session,
            turn: null,
            at: 2,
            kind: 'input.local',
            data: { text: 'x'.repeat(5 * 1024 * 1024), refs: [], ref: 'big-local' },
          })
          svc.appendEntry({ kind: 'tool-result', at: 2, content: { text: '已编辑' },
            payload: { call: 'edit', ok: true, output: editOutput, editPatch: huge.slice(0, CONTROL_FRAME_BUDGET_BYTES) } })
          svc.appendEntry({ kind: 'assistant', content: { text: '完成' }, at: 3 })
        } else {
          const plan = {
            goal: '验证计划全文下发',
            steps: Array.from({ length: 12 }, (_, index) => ({
              text: `第${index + 1}步：长度足够跨越旧均分预算。`.repeat(8),
              status: 'pending' as const,
            })),
            notes: '约束 · 回查线索：完整保留',
          }
          const entry = svc.appendEntry({
            kind: 'tool-result',
            at: 1,
            content: { text: '已更新' },
            payload: { ok: true, output: { text: '已更新' }, plan },
          })
          store.writePlan(session, { entry, plan })
        }
      }

      const started = await startManager({
        magic,
        paths,
        stopGraceMs: 10,
        stopKillMs: 10,
        launch: {
          spawn() {
            throw new Error('读历史不能起执行者')
          },
        },
      })
      if (started.role !== 'manager') throw new Error('隔离 Engine 未启动')
      const observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
      const responses: NativeResponse[] = []
      observer.onMessage((m) => responses.push(m))
      observer.send({ t: 'hello', role: 'observer', ...started.manager.identity })
      try {
        await waitUntil(() => responses.some((m) => m.t === 'native.welcome'), 'welcome')
        observer.send({ t: 'native.history', request: 'big-history', session: 'big-native' })
        const natRes = await waitUntil(
          () => responses.find((m) => m.t === 'native.history.result' && m.request === 'big-history'),
          'native.history.result',
          20_000,
        )
        expect(observer.closed).toBe(false)
        if (natRes.t !== 'native.history.result') throw new Error('bad type')
        expect(natRes.done).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(natRes), 'utf8')).toBeLessThan(CONTROL_FRAME_BUDGET_BYTES + 4096)

        for (const [session, check] of [
          [
            'big-native',
            (events: readonly KernelEvent[]) => {
              const state = events.find((e): e is Extract<KernelEvent, { kind: 'session.state' }> => e.kind === 'session.state')!
              expect(state.data.sessions.find((one) => one.id === 'big-native')?.recentProgress?.length).toBeLessThanOrEqual(
                PREVIEW_LIMIT + 1,
              )
              const blocks = events.filter((e): e is Extract<KernelEvent, { kind: 'session.history' }> => e.kind === 'session.history')
              expect(blocks.length).toBeGreaterThan(1)
              for (const block of blocks) {
                expect(new TextEncoder().encode(JSON.stringify({ t: 'ev', gen: null, event: block })).byteLength).toBeLessThan(
                  WIRE_MESSAGE_BUDGET_BYTES,
                )
              }
              expect(blocks.flatMap((b) => b.data.entries)).toHaveLength(3)
            },
          ],
          [
            'meta',
            (events: readonly KernelEvent[]) => {
              const done = events.findLast(
                (e): e is Extract<KernelEvent, { kind: 'session.history' }> => e.kind === 'session.history' && e.data.done,
              )!
              expect('inputs' in done.data).toBe(false)
              const entries = events.flatMap((e) => (e.kind === 'session.history' ? e.data.entries : []))
              expect(entries).toHaveLength(4)
              const local = entries.find((e) => e.kind === 'user' && (e.payload as { local?: boolean } | undefined)?.local)
              expect(local?.content).toMatchObject({ text: expect.stringContaining('记录过大，显示已截断') })
              // 原生 Diff 不参与终端历史的字节预算，工具输出仍须完整下发。
              const result = entries.find(e => e.kind === 'tool-result')
              expect(result?.payload).not.toHaveProperty('editPatch')
              expect(result?.payload).toEqual({ call: 'edit', ok: true, output: editOutput })
            },
          ],
        ] as const) {
          const client = (await connectManager(paths.socket, { session }))!
          const evs: KernelEvent[] = []
          client.onEvent((e) => evs.push(e))
          await waitUntil(() => evs.some((e) => e.kind === 'session.history' && e.data.done), `history ${session}`, 20_000)
          expect(client.closed).toBe(false)
          check(evs)
          client.close()
        }

        const planClient = (await connectManager(paths.socket, { session: 'plan' }))!
        const planEvs: KernelEvent[] = []
        planClient.onEvent((e) => planEvs.push(e))
        await waitUntil(() => planEvs.some((e) => e.kind === 'session.history' && e.data.done), 'plan history', 20_000)
        planClient.send({ type: 'plan.read', requestId: 'probe' })
        const answer = await waitUntil(
          () => planEvs.findLast((e): e is Extract<KernelEvent, { kind: 'plan.changed' }> => e.kind === 'plan.changed' && e.data.requestId === 'probe'),
          'plan.read',
        )
        expect(answer.data.plan?.steps).toHaveLength(12)
        expect(JSON.stringify(answer.data.plan)).not.toContain('记录过大，显示已截断')
        expect(answer.data.plan?.notes).toContain('回查线索')
        planClient.close()
      } finally {
        observer.close()
        started.manager.stop('测试收尾')
        await started.manager.waitUntilExit()
        store.close()
        rmSync(root, { recursive: true, force: true })
      }
    }

    {
      const root = mkdtempSync(join(tmpdir(), 'native-hist-edge-'))
      const magic = resolveMagicHome({}, root)
      const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
      try {
        store.createSession('hist-edge-a', 1000)
        const svcA = store.serviceFor('hist-edge-a')
        for (let i = 0; i < 4; i += 1) {
          svcA.appendEntry({ kind: 'assistant', at: 1001 + i, content: { text: `P${i}-` + 'A'.repeat(235 * 1024) } })
        }
        const intact25k = 'INTACT-TAIL-' + 'N'.repeat(25 * 1024)
        svcA.appendEntry({ kind: 'assistant', at: 1010, content: { text: intact25k } })

        const page1 = await readNativeHistory(store, 'svc-1', {
          t: 'native.history',
          request: 'r1',
          session: 'hist-edge-a',
        })
        expect(page1.done).toBe(false)
        expect(page1.truncated).toBe(true)
        expect(page1.entries?.length).toBe(4)
        expect(page1.next).toBeDefined()
        const p1Bytes = Buffer.byteLength(
          JSON.stringify({ t: 'native.history.result', request: 'r1', serviceInstance: 'svc-1', session: 'hist-edge-a', ...page1 }),
          'utf8',
        )
        expect(p1Bytes).toBeLessThanOrEqual(CONTROL_FRAME_BUDGET_BYTES)

        const page2 = await readNativeHistory(store, 'svc-1', {
          t: 'native.history',
          request: 'r2',
          session: 'hist-edge-a',
          after: page1.next,
        })
        expect(page2.done).toBe(true)
        expect(page2.entries?.length).toBe(1)
        const text2 = page2.entries?.[0]?.content && 'text' in page2.entries[0].content ? page2.entries[0].content.text : ''
        expect(text2).toBe(intact25k)
        expect(text2).not.toContain('记录过大')

        store.createSession('hist-edge-b', 2000)
        const svcB = store.serviceFor('hist-edge-b')
        const hugeEventId = svcB.nextId()
        svcB.appendEvent({
          id: hugeEventId,
          session: 'hist-edge-b',
          turn: null,
          at: 2001,
          kind: 'error',
          data: { message: 'H'.repeat(1_500_000) },
        })
        svcB.appendEntry({ kind: 'assistant', at: 2002, content: { text: 'M1-' + 'B'.repeat(300 * 1024) } })
        svcB.appendEntry({ kind: 'assistant', at: 2003, content: { text: 'M2-' + 'C'.repeat(300 * 1024) } })

        const pageB = await readNativeHistory(store, 'svc-1', {
          t: 'native.history',
          request: 'r3',
          session: 'hist-edge-b',
          source: { session: 'hist-edge-b', event: hugeEventId },
        })
        expect(pageB.events?.length).toBe(1)
        expect(pageB.entries?.length ?? 0).toBeGreaterThanOrEqual(1)
        if (!pageB.done) expect(pageB.next).toBeDefined()
        const pBBytes = Buffer.byteLength(
          JSON.stringify({ t: 'native.history.result', request: 'r3', serviceInstance: 'svc-1', session: 'hist-edge-b', ...pageB }),
          'utf8',
        )
        expect(pBBytes).toBeLessThanOrEqual(CONTROL_FRAME_BUDGET_BYTES)
      } finally {
        store.close()
        rmSync(root, { recursive: true, force: true })
      }
    }
  }, 30_000)
})

describe('needs-you 兼容、并发治理同步与终端在场态', () => {
  async function setupSyncHarness() {
    const root = mkdtempSync(join(tmpdir(), 'magic-native-gov-sync-'))
    const magic = resolveMagicHome({}, root)
    const paths = runPathsOf(magic, tmpdir())
    const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
    writeFileSync(
      join(magic.base, 'config.json'),
      JSON.stringify({
        dataDir: magic.base,
        workspaceRoots: [root],
        defaultTier: 'cantrip',
        models: { cantrip: { provider: 'controlled', model: 'entry-model' } },
        providers: { controlled: { protocol: 'chat-completions', baseURL: 'https://models.example/v1', apiKey: 'fake-key' } },
      }),
    )
    const model = {
      protocol: 'chat-completions' as const,
      endpoint: 'https://models.example/v1',
      choice: 'cantrip' as const,
      provider: 'controlled',
      model: 'entry-model',
    }
    store.setSessionTitle('s-main', '主会话', 1)
    store.serviceFor('s-main').appendEntry({ kind: 'user', content: { text: '启动协作' }, at: 1 })
    const coord = store.collaboration.ensureCoordinator({ collabId: 's-main', sessionId: 's-main', model, at: 2 })

    const launches: {
      readonly request: ExecutorSpawn
      readonly link: Link<ManagerToExecutor>
      readonly received: ManagerToExecutor[]
    }[] = []
    const started = await startManager({
      magic,
      paths,
      stopGraceMs: 10,
      stopKillMs: 10,
      launch: {
        spawn(request) {
          const [managerLink, agentLink] = localLinks<ExecutorToManager, ManagerToExecutor>()
          const endings: ((reason: string) => void)[] = []
          const received: ManagerToExecutor[] = []
          agentLink.onMessage((message) => {
            received.push(message)
            if (message.t === 'snapshot') agentLink.send({ t: 'snapshot', seq: message.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } })
            if (message.t === 'bye') for (const end of endings) end(message.why)
          })
          launches.push({ request, link: agentLink, received })
          return {
            link: managerLink,
            onExit(end) {
              endings.push(end)
            },
            cancel() {
              for (const end of endings) end('停止')
            },
          }
        },
      },
    })
    if (started.role !== 'manager') throw new Error('Engine 未启动')
    const manager = started.manager
    const observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
    const responses: NativeResponse[] = []
    observer.onMessage((m) => responses.push(m))
    observer.send({ t: 'hello', role: 'observer', answersQuestions: true, ...manager.identity })
    await waitUntil(() => responses.some((m) => m.t === 'native.welcome'), 'native.welcome')

    const client = (await connectManager(paths.socket, { session: 's-main' }))!
    const terminalEvents: KernelEvent[] = []
    const terminalQuestions: ({ readonly kind: 'request'; readonly question: QuestionRequest } | { readonly kind: 'settled'; readonly requestId: string })[] = []
    client.onEvent((e) => terminalEvents.push(e))
    client.onQuestion((q) => terminalQuestions.push(q))
    client.send({ type: 'input.submit', text: '开始执行', ref: 'boot-sync-1' })
    await waitUntil(() => launches.length > 0, 'launch')
    const launch = launches[0]!
    launch.link.send({ t: 'assembled', session: 's-main', workspace: [root] })
    launch.link.send({ t: 'ready' })
    await waitUntil(() => responses.some((m) => m.t === 'native.projection'), 'native.projection')

    const latestWork = (): NativeWork | undefined => {
      for (let i = responses.length - 1; i >= 0; i--) {
        const r = responses[i]!
        if (r.t === 'native.projection' || r.t === 'native.welcome') {
          const w = r.projection.works.find((item) => item.session === 's-main')
          if (w) return w
        }
      }
      return undefined
    }
    const emit = <K extends EventKind>(kind: K, data: EventDataOf[K], turn: number | null = 1) => {
      const event = { id: store.serviceFor('s-main').nextId(), at: Date.now(), turn, session: 's-main', kind, data } as KernelEvent
      store.appendEvent(event)
      launch.link.send({ t: 'ev', event })
      return event
    }
    const inspectMain = async (): Promise<NativeWork | undefined> => {
      const request = `insp-${Math.random()}`
      observer.send({ t: 'native.inspect', request, session: 's-main' } as NativeRequest)
      const found = await waitUntil(
        () => responses.find((r) => r.t === 'native.inspected' && r.request === request),
        'inspectMain',
      )
      return found.t === 'native.inspected' ? found.work : undefined
    }
    return {
      store,
      coord,
      manager,
      launch,
      observer,
      client,
      responses,
      terminalEvents,
      terminalQuestions,
      latestWork,
      emit,
      inspectMain,
      async cleanup() {
        client.close()
        observer.close()
        manager.stop('清理')
        await manager.waitUntilExit()
        store.close()
        rmSync(root, { recursive: true, force: true })
      },
    }
  }

  test('仅在模型思考通道活跃时投影思考中，不广播增量正文', async () => {
    const f = await setupSyncHarness()
    try {
      const delta = (channel: 'thinking' | 'text') => f.launch.link.send({ t: 'ev', event: {
        id: f.store.serviceFor('s-main').nextId(), at: Date.now(), turn: 1, session: 's-main',
        kind: 'model.delta', data: { channel, text: 'transient-only' },
      } })
      f.emit('turn.start', {})
      for (const end of [
        () => delta('text'),
        () => f.emit('model.call.end', {}),
        () => f.emit('model.error', { tier: 'transient', message: 'retry' }),
        () => f.emit('turn.end', { reason: 'aborted' }),
      ]) {
        delta('thinking')
        await waitUntil(() => f.latestWork()?.thinking, '开始思考')
        end()
        await waitUntil(() => f.latestWork()?.thinking === false, '停止思考')
      }
      expect(JSON.stringify(f.responses)).not.toContain('transient-only')
    } finally {
      await f.cleanup()
    }
  })

  test('仅本机原生窗口在线时可答复认证，最后一个窗口断开即取消', async () => {
    const f = await setupSyncHarness()
    try {
      f.client.close()
      await waitUntil(() => f.manager.clients() === 0, '终端已离开')
      const ask = async (requestId: string) => {
        f.launch.link.send({ t: 'question.request', question: { kind: 'secret-auth', requestId, command: 'sudo echo ok' } })
        await waitUntil(() => f.latestWork()?.pendingQuestion?.requestId === requestId ||
          f.launch.received.some(m => m.t === 'question.answer' && m.answer.requestId === requestId), '认证请求已处理')
        expect(f.latestWork()?.pendingQuestion?.requestId).toBe(requestId)
      }
      await ask('desktop')
      f.observer.send({
        t: 'native.question.answer', request: 'answer', serviceInstance: f.manager.identity.serviceInstance,
        answer: { kind: 'secret-auth', requestId: 'desktop', secret: 'test-secret' },
      })
      await waitUntil(() => f.launch.received.some(m => m.t === 'question.answer' && m.answer.kind === 'secret-auth' &&
        m.answer.secret === 'test-secret'), '本机原生窗口答复')
      await ask('disconnect')
      f.observer.close()
      await waitUntil(() => f.launch.received.some(m => m.t === 'question.answer' && m.answer.kind === 'secret-auth' &&
        m.answer.requestId === 'disconnect' && m.answer.cancelled), '最后一个窗口断开取消待答认证')
    } finally {
      await f.cleanup()
    }
  })

  test('secret-auth 直答零泄漏与防重答、/goal 双向同步、needs-you 跨轮保持与 legacy reconcile', async () => {
    const f = await setupSyncHarness()
    const secret = 'ultra-secret-pass-999'
    try {
      f.launch.link.send({ t: 'question.request', question: { kind: 'secret-auth', requestId: 'sec-sync-1', command: 'sudo echo ok' } })
      await waitUntil(
        () =>
          f.terminalQuestions.some((q) => q.kind === 'request' && q.question.requestId === 'sec-sync-1') &&
          f.latestWork()?.pendingQuestion?.kind === 'secret-auth',
        'secret-auth question',
      )
      expect((await f.inspectMain())?.action).toBe('等待 sudo 认证')

      f.observer.send({
        t: 'native.question.answer',
        request: 'gov-sec-1',
        serviceInstance: f.manager.identity.serviceInstance,
        answer: { kind: 'secret-auth', requestId: 'sec-sync-1', secret },
      })
      const result = await waitUntil(
        () =>
          f.terminalQuestions.some((q) => q.kind === 'settled' && q.requestId === 'sec-sync-1')
            ? f.responses.find((r) => r.t === 'native.action.result' && r.request === 'gov-sec-1')
            : undefined,
        'secret answered',
      )
      expect(result.t === 'native.action.result' && result.ok).toBe(true)
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(f.launch.received.some((m) => m.t === 'question.answer' && m.answer.kind === 'secret-auth' && m.answer.secret === secret)).toBe(true)
      expect((await f.inspectMain())?.pendingQuestion).toBeUndefined()
      const entries = await Array.fromAsync(f.store.readEntries('s-main'))
      const events = await Array.fromAsync(f.store.readEvents('s-main'))
      expect(JSON.stringify(entries) + JSON.stringify(events)).not.toContain(secret)

      f.observer.send({
        t: 'native.question.answer',
        request: 'gov-sec-dup',
        serviceInstance: f.manager.identity.serviceInstance,
        answer: { kind: 'secret-auth', requestId: 'sec-sync-1', secret: 'another' },
      })
      const dup = await waitUntil(() => f.responses.find((r) => r.t === 'native.action.result' && r.request === 'gov-sec-dup'), 'dup')
      expect(dup.t === 'native.action.result' && dup.ok === false).toBe(true)

      for (const [req, action, check] of [
        ['gov-goal-set', 'set', () => f.terminalEvents.some((e) => e.kind === 'goal.changed' && e.data.goal?.text === '保持全量测试绿灯') && f.latestWork()?.goal?.text === '保持全量测试绿灯'],
        ['gov-goal-pause', 'pause', () => f.terminalEvents.some((e) => e.kind === 'goal.changed' && e.data.goal?.status === 'paused') && f.latestWork()?.goal?.status === 'paused'],
        ['gov-goal-resume', 'resume', () => f.terminalEvents.some((e) => e.kind === 'goal.changed' && e.data.goal?.status === 'active') && f.latestWork()?.goal?.status === 'active'],
        ['gov-goal-stop', 'stop', () => f.terminalEvents.some((e) => e.kind === 'goal.changed' && e.data.goal === null) && f.latestWork()?.goal === undefined],
      ] as const) {
        f.observer.send({
          t: 'native.goal.toggle',
          request: req,
          serviceInstance: f.manager.identity.serviceInstance,
          session: 's-main',
          action,
          ...(action === 'set' ? { text: '保持全量测试绿灯' } : {}),
        })
        await waitUntil(() => f.responses.some((r) => r.t === 'native.action.result' && r.request === req) && check(), req)
      }

      f.store.collaboration.mutateTasks(f.coord.collabId, { op: 'create', tasks: [{ id: 'n1', title: '拆分实现', dependsOn: [] }] }, 10)
      f.observer.send({ t: 'native.refresh' })
      await waitUntil(() => f.latestWork()?.board?.tasks.length === 1, 'board sync')
      expect((await f.inspectMain())?.board?.tasks[0]).toMatchObject({ id: 'n1', title: '拆分实现', status: 'pending' })

      f.store.attention.put({ id: 'legacy-n1', session: 's-main', kind: 'needs-you', fact: 'unknown-legacy', at: 5, unread: true, deliveredTo: [] })
      expect((await f.inspectMain())?.currentNotice).toBeUndefined()

      f.store.goal.setGoal('s-main', { text: '完成改造', setAt: 10 })
      f.emit('turn.start', {}, 1)
      f.emit(
        'goal.changed',
        {
          goal: { text: '完成改造', setAt: 10, status: 'active', elapsedMs: 0, activeSince: 10 },
          lastVerdict: { at: 20, verdict: 'end', cause: 'needs-you', reason: '需要你提供 API 密钥' },
        },
        1,
      )
      await waitUntil(() => f.store.attention.list({ sessions: ['s-main'] }).some((n) => n.fact.startsWith('goal:needs-you:')), 'goal needs-you')
      f.emit('turn.end', { reason: 'settled' }, 1)
      const duringWait = await f.inspectMain()
      expect(duringWait?.currentNotice?.kind).toBe('needs-you')
      expect(duringWait?.currentNotice?.detail).toContain('需要你提供 API 密钥')
      f.emit('turn.start', {}, 2)
      await waitUntil(() => f.store.attention.list({ sessions: ['s-main'] }).length === 0, 'cleared on turn.start')

      const errEv = { id: f.store.serviceFor('s-main').nextId(), at: Date.now(), turn: 2, session: 's-main', kind: 'turn.end' as const, data: { reason: 'error' as const } }
      f.store.appendEvent(errEv)
      f.store.attention.put({ id: 'no-source-err', session: 's-main', kind: 'failed', fact: String(errEv.id), at: errEv.at, unread: true, deliveredTo: ['macos:keep'] })
      const inspectedNoSrc = await f.inspectMain()
      expect(inspectedNoSrc?.currentNotice?.source).toEqual({ session: 's-main', event: errEv.id })
      expect(inspectedNoSrc?.currentNotice?.deliveredTo).toEqual(['macos:keep'])
    } finally {
      await f.cleanup()
    }
  })

  test('终端在场态 terminalOpen 按会话/成员组绑定、多客户端引用计数与宿主换代后未读保留', async () => {
    const root = mkdtempSync(join(tmpdir(), 'terminal-notices-'))
    const magic = resolveMagicHome({}, root)
    const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
    for (const session of ['a', 'b']) {
      store.setSessionTitle(session, session, 1)
      const event = { id: store.serviceFor(session).nextId(), session, turn: 1, at: 1, kind: 'turn.end' as const, data: { reason: 'settled' as const } }
      store.appendEvent(event)
      store.attention.put({
        source: { session, event: event.id },
        id: `${session}:done:1`,
        session,
        kind: 'done',
        at: 1,
        fact: '1',
        unread: true,
        deliveredTo: [],
      })
    }
    const paths = runPathsOf(magic, tmpdir())
    const options = {
      magic,
      paths,
      launch: {
        spawn() {
          throw new Error('查看完成会话不能起执行者')
        },
      },
    }
    const started = await startManager(options)
    if (started.role !== 'manager') throw new Error('没有启动受控管理者')
    let manager = started.manager
    let observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
    const responses: NativeResponse[] = []
    const subscribe = () => {
      observer.onMessage((message) => responses.push(message))
      observer.send({ t: 'hello', role: 'observer', answersQuestions: true, ...manager.identity })
    }
    subscribe()
    let request = 0
    async function inspect(session: string): Promise<NativeWork | undefined> {
      const id = String(++request)
      observer.send({ t: 'native.inspect', request: id, session })
      const result = await waitUntil(
        () => responses.find((message) => message.t === 'native.inspected' && message.request === id),
        `inspect ${session}`,
      )
      if (result.t !== 'native.inspected') throw new Error('读取失败')
      return result.work
    }
    const clients: ManagerClient[] = []
    async function connect(session?: string) {
      const client = await connectManager(paths.socket, { session })
      if (!client) throw new Error('终端连接失败')
      clients.push(client)
      return client
    }
    try {
      await waitUntil(() => responses.some((m) => m.t === 'native.welcome'), 'welcome')
      const first = await connect('a')
      const second = await connect('a')
      expect((await inspect('a'))?.terminalOpen).toBe(true)
      expect((await inspect('b'))?.terminalOpen ?? false).toBe(false)
      expect(manager.executors()).toHaveLength(0)
      expect(store.attention.list().every((item) => item.unread && item.deliveredTo.length === 0)).toBe(true)

      const targets: (string | null)[] = []
      first.onTarget((session) => targets.push(session))
      first.send({ type: 'session.open', session: 'b' })
      await waitUntil(() => targets.includes('b'), 'session.open b')
      expect((await inspect('a'))?.terminalOpen).toBe(true)
      expect((await inspect('b'))?.terminalOpen).toBe(true)
      second.close()
      await waitUntil(() => second.closed, 'second closed')
      await inspect('a')
      expect((await inspect('a'))?.terminalOpen ?? false).toBe(false)
      first.send({ type: 'session.new' })
      await waitUntil(() => targets.includes(null), 'session.new')
      expect((await inspect('b'))?.terminalOpen ?? false).toBe(false)
      expect(store.attention.list().every((item) => item.unread)).toBe(true)

      const bound = await connect('a')
      bound.markRead(['a:done:1'])
      await waitUntil(() => store.attention.list().find((item) => item.session === 'a')?.unread === false, 'markRead a')
      const oldIdentity = manager.identity.serviceInstance
      manager.stop('受控宿主重开')
      await manager.waitUntilExit()
      const reopened = await startManager(options)
      if (reopened.role !== 'manager') throw new Error('没有重开管理者')
      manager = reopened.manager
      expect(manager.identity.serviceInstance).not.toBe(oldIdentity)
      observer = linkOf<NativeResponse>(await Bun.connect({ unix: paths.socket, socket: socketHandlers() }) as never)
      subscribe()
      expect((await inspect('a'))?.terminalOpen ?? false).toBe(false)
      expect(store.attention.list({ sessions: ['a'] })[0]?.unread).toBe(false)
      await connect('b')
      expect((await inspect('b'))?.terminalOpen).toBe(true)

      const records = store.collaboration
      const model = {
        protocol: 'chat-completions' as const,
        endpoint: 'https://models.example/v1',
        choice: 'cantrip' as const,
        provider: 'test',
        model: 'test',
      }
      store.serviceFor('a').appendEntry({ kind: 'user', content: { text: '原工作' }, at: 2 })
      const coordinator = records.ensureCoordinator({ collabId: 'a', sessionId: 'a', model, at: 3 })
      for (const sessionId of ['c', 'd']) {
        records.registerWorker({ collabId: coordinator.collabId, name: sessionId, sessionId, model, at: 5 })
        store.setSessionTitle(sessionId, sessionId, 5)
        records.updateMemberState(sessionId, { state: 'stopped', at: 10 })
      }
      records.updateMemberState('a', { state: 'stopped', at: 11 })
      const history = await inspect('a')
      expect(history?.terminalOpen).toBe(false)
      expect(history?.members?.map(m => m.session)).toEqual(['a', 'c', 'd'])
      await connect('c')
      expect((await inspect('a'))?.terminalOpen).toBe(true)
    } finally {
      clients.forEach((c) => c.close())
      observer.close()
      manager.stop('测试结束')
      await manager.waitUntilExit()
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('本地 native.stop 携带 nodeId/targetServiceInstance 时幂等重试成功且实例不匹配返回 unconfirmed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-native-stop-local-'))
    const magic = resolveMagicHome({}, root)
    const store = createRecordsStore({ dataDir: magic.base, workspace: [root] })
    let stopInvocations = 0
    let finishStop: ((phase: StopPhase, note?: string) => void) | undefined
    const localNodeId = 'node-local-stop'
    const currentInstance = 'svc-current-stop'
    const identity = {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      serviceInstance: currentInstance,
      base: magic.base,
      nodeId: localNodeId,
    }
    const native = createNativeServer({
      identity,
      store,
      accepting: () => true,
      inspect: async () => undefined,
      works: async () => [],
      sessions: async () => ({ sessions: [] }),
      manage: (item) => ({ ok: true, session: item.session, action: item.action }),
      stop(_session, _gen, report) {
        stopInvocations += 1
        report('accepted')
        finishStop = report
      },
    })
    const [clientLink, serverLink] = localLinks<NativeResponse, Wire>()
    const received: NativeResponse[] = []
    clientLink.onMessage((m) => received.push(m))
    serverLink.onMessage((m) => { native.receive(serverLink, m) })
    try {
      clientLink.send({
        t: 'hello',
        role: 'observer',
        protocol: NATIVE_PROTOCOL,
        version: SOFTWARE_VERSION,
        source: identity.source,
        base: magic.base,
      } as unknown as Wire)
      await waitUntil(() => received.some((m) => m.t === 'native.welcome'), 'observer welcomed')

      clientLink.send({
        t: 'native.stop',
        request: 'stop-mismatch-with-node',
        serviceInstance: currentInstance,
        session: 's-local-1',
        gen: 1,
        nodeId: localNodeId,
        targetServiceInstance: 'svc-stale-old',
      } as unknown as Wire)
      clientLink.send({
        t: 'native.stop',
        request: 'stop-mismatch-no-node',
        serviceInstance: currentInstance,
        session: 's-local-1',
        gen: 1,
        targetServiceInstance: 'svc-stale-old',
      } as unknown as Wire)

      const r1 = await waitUntil(
        () => received.find((m) => m.t === 'native.stopped' && m.request === 'stop-mismatch-with-node'),
        'mismatch with local nodeId returns unconfirmed',
      )
      const r2 = await waitUntil(
        () => received.find((m) => m.t === 'native.stopped' && m.request === 'stop-mismatch-no-node'),
        'mismatch without nodeId returns unconfirmed',
      )
      expect(r1.t === 'native.stopped' && r1.phase).toBe('unconfirmed')
      expect(r2.t === 'native.stopped' && r2.phase).toBe('unconfirmed')
      expect(stopInvocations).toBe(0)

      received.length = 0
      const validStop = {
        t: 'native.stop',
        request: 'stop-local-idem',
        serviceInstance: currentInstance,
        session: 's-local-2',
        gen: 2,
        nodeId: localNodeId,
        targetServiceInstance: currentInstance,
      } as unknown as Wire
      clientLink.send(validStop)
      await waitUntil(
        () => received.filter((m) => m.t === 'native.stopped' && m.request === 'stop-local-idem' && m.phase === 'accepted').length === 1,
        'first accepted',
      )
      clientLink.send(validStop)
      await waitUntil(
        () => received.filter((m) => m.t === 'native.stopped' && m.request === 'stop-local-idem' && m.phase === 'accepted').length === 2,
        'idempotent retry replayed accepted',
      )
      expect(received.some((m) => m.t === 'native.error')).toBe(false)
      expect(stopInvocations).toBe(1)

      clientLink.send({
        t: 'native.stop',
        request: 'stop-local-idem',
        serviceInstance: currentInstance,
        session: 's-local-2',
        gen: 2,
        nodeId: localNodeId,
        targetServiceInstance: 'svc-other',
      } as unknown as Wire)
      const conflict = await waitUntil(
        () => received.find((m) => m.t === 'native.error'),
        'conflicting targetServiceInstance rejected',
      )
      expect(conflict.t).toBe('native.error')

      finishStop?.('done')
      await waitUntil(
        () => received.some((m) => m.t === 'native.stopped' && m.request === 'stop-local-idem' && m.phase === 'done'),
        'stop completed with done',
      )
    } finally {
      clientLink.close()
      native.close()
      store.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
