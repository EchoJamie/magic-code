import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { decodeNativeMessage, diagnosticsOf, settingsAction, type ClusterProjection, type ExecutorToManager, type KernelEvent } from '@magic/protocol'
import type { EngineCodingExtension } from '@magic/agent-core'
import {
  assemble,
  blocksNewRun,
  canArchiveRun,
  configStamp,
  createSudoAuth,
  DiagnosticLog,
  linkOf,
  loadConfig,
  newRunRecord,
  noticesOf,
  readOfflineClusterProjection,
  reconcile,
  refresh,
  saveDiagnostics,
  storedRunOf,
  wireOf,
} from '../../src/index.ts'
import { magicAt, removeDir, tempDir } from '../support/faux-stage.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function diagSetup() {
  const root = tempDir('magic-diag-')
  const home = join(root, 'home')
  const base = join(home, '.magic')
  const path = join(base, 'config.json')
  mkdirSync(base, { recursive: true })
  writeFileSync(path, '{}')
  cleanups.push(() => removeDir(root))
  return { root, home, base, dataDir: base, magic: { base, home }, path }
}

describe('运行态事实恢复与慢原生观察者背压', () => {
  function idle() {
    const run = newRunRecord({ gen: 1, session: 'origin', startedAt: 1_000, explicit: true })
    run.ready = true
    run.connected = true
    run.everConnected = true
    refresh(run, 2_000)
    return run
  }

  test('中断恢复不冒充正常结束、保留结束事实与待回收资源', () => {
    for (const state of ['idle', 'stopped'] as const) {
      const recovered = reconcile({ ...storedRunOf(idle())!, state }, 3_000)
      expect(recovered.ended).toMatchObject({ at: 3_000, kind: 'crashed' })
      expect(recovered.state).toBe('stopped')
      expect(blocksNewRun(recovered.state)).toBe(false)
    }

    const normal = idle()
    normal.ended = { at: 2_000, why: '正常释放实例', kind: 'normal' }
    const storedNormal = storedRunOf(normal)!
    const recNormal = reconcile(storedNormal, 3_000)
    expect(recNormal.ended).toEqual(normal.ended)
    expect(recNormal.state).toBe('idle')
    expect(recNormal.since).toBe(storedNormal.since)

    const reclaim = idle()
    reclaim.ended = { at: 2_000, why: '实例结束，资源待收回', kind: 'normal' }
    reclaim.owned = [{ pgid: 123, startedAt: 1_000, kind: 'exec', what: '待核对的子进程' }]
    reclaim.reclaimPending = true
    refresh(reclaim, 2_000)
    const recReclaim = reconcile(storedRunOf(reclaim)!, 3_000)
    expect(recReclaim.ended).toEqual(reclaim.ended)
    expect(recReclaim.owned).toEqual(reclaim.owned)
    expect(recReclaim.state).toBe('stopping')
    expect(blocksNewRun(recReclaim.state)).toBe(true)
  })

  test('慢原生观察者合并中间完整投影，控制回执和已开始帧完整保留', () => {
    let writable = false
    const sent: Uint8Array[] = []
    let terminated = false
    const socket = {
      data: undefined as { drain(): void } | undefined,
      write(bytes: Uint8Array) { if (!writable) return 0; sent.push(bytes.slice()); return bytes.length },
      flush() {},
      end() {},
      terminate() { terminated = true },
    }
    const link = linkOf(socket as never)
    const projection = (revision: number) => ({ t: 'native.projection' as const, projection: { serviceInstance: 'service', revision, accepting: true, works: [] } })
    link.send(projection(1))
    for (let revision = 2; revision <= 1000; revision++) expect(link.send(projection(revision))).toBe(true)
    link.send({ t: 'native.stopped', request: 'one', session: 'work', phase: 'done' })
    writable = true
    socket.data!.drain()
    const messages = new TextDecoder().decode(Buffer.concat(sent)).trim().split('\n').map(line => JSON.parse(line))
    expect(messages).toEqual([projection(1), { t: 'native.stopped', request: 'one', session: 'work', phase: 'done' }, projection(1000)])
    expect(terminated).toBe(false)
  })
})

describe('诊断配置、协议与文件日志', () => {
  test('诊断保存只改配置且保留无关字段，拒绝坏入参或旧修改戳', async () => {
    const g = diagSetup()
    expect(await saveDiagnostics(g.magic, { debugMode: true, logLevel: 'trace' }, configStamp(g.path))).toEqual({ debugMode: true, logLevel: 'trace' })
    expect(diagnosticsOf(loadConfig({ magic: g.magic }).config)).toEqual({ debugMode: true, logLevel: 'trace' })
    expect(await saveDiagnostics(g.magic, { debugMode: false }, configStamp(g.path))).toEqual({ debugMode: false, logLevel: 'trace' })
    expect(diagnosticsOf(loadConfig({ magic: g.magic }).config)).toEqual({ debugMode: false, logLevel: 'trace' })
    expect(existsSync(join(g.magic.base, 'records.db'))).toBe(false)

    writeFileSync(g.path, JSON.stringify({ dataDir: g.dataDir, untouched: 'keep', providers: { ds: { vendor: 'deepseek', apiKey: 'PRIVATE_SENTINEL' } } }))
    await saveDiagnostics(g.magic, { debugMode: true, logLevel: 'trace' }, configStamp(g.path))
    await saveDiagnostics(g.magic, { debugMode: false }, configStamp(g.path))
    expect(JSON.parse(readFileSync(g.path, 'utf8'))).toMatchObject({ untouched: 'keep', dataDir: g.dataDir, providers: { ds: { apiKey: 'PRIVATE_SENTINEL' } } })
    expect(statSync(g.path).mode & 0o777).toBe(0o600)
    expect(readdirSync(g.dataDir).sort()).toEqual(['config.json', 'state-revision.json'])

    const saved = readFileSync(g.path, 'utf8')
    await expect(saveDiagnostics(g.magic, { debugMode: true }, 'stale')).rejects.toThrow('配置已被修改')
    await expect(saveDiagnostics(g.magic, { debugMode: true, logLevel: 'bad' as never }, configStamp(g.path))).rejects.toThrow('logLevel')
    expect(readFileSync(g.path, 'utf8')).toBe(saved)

    expect(settingsAction({ type: 'diagnostics.set' })).toBe(false)
    expect(settingsAction({ type: 'diagnostics.set', logLevel: 'verbose' })).toBe(false)
    expect(settingsAction({ type: 'diagnostics.set', debugMode: false, logLevel: 'trace' })).toBe(true)
    const msg = { t: 'host.diagnostics', request: 'one', value: { debugMode: true, logLevel: 'debug' }, base: '/instance' } as const
    expect(decodeNativeMessage(msg)).toBeUndefined()
    expect(decodeNativeMessage({ ...msg, value: { debugMode: 'true', logLevel: 'debug' } })).toBeUndefined()
  })

  test('文件日志动态阈值、脱敏、轮转上限、故障容错与拥塞优先保错误', async () => {
    {
      const g = diagSetup()
      const log = new DiagnosticLog('manager', g.dataDir, 'warn')
      log.write('debug', 'not.recorded')
      log.write('error', 'host.failed')
      log.setLevel('trace')
      log.write('trace', 'native.received', { request: 'req-one', userText: 'PRIVATE_SENTINEL' } as never)
      log.write('error', 'Authorization: Bearer PRIVATE_SENTINEL')
      await log.close()
      const names = readdirSync(log.directory)
      expect(names).toHaveLength(1)
      expect(names[0]).not.toContain('.active')
      const file = join(log.directory, names[0]!)
      const text = readFileSync(file, 'utf8')
      const records = text.trim().split('\n').map(s => JSON.parse(s))
      expect(records.map(r => r.event)).toEqual(['host.failed', 'native.received'])
      expect(records[1]).toMatchObject({ request: 'req-one', level: 'trace', component: 'manager', pid: process.pid })
      expect(text).not.toContain('PRIVATE_SENTINEL')
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(log.directory).mode & 0o777).toBe(0o700)
    }

    {
      const g = diagSetup()
      const log = new DiagnosticLog('executor', g.dataDir, 'trace', { file: 500, total: 2000, queue: 100 })
      for (let i = 0; i < 20; i++) { log.write('debug', 'event.test', { count: i }); await log.flush() }
      const active = join(log.directory, readdirSync(log.directory).find(n => n.endsWith('.active.jsonl'))!)
      expect(existsSync(active)).toBe(true)
      await log.close()
      expect(readdirSync(log.directory).reduce((sum, name) => sum + statSync(join(log.directory, name)).size, 0)).toBeLessThanOrEqual(2000)

      const bad = join(g.root, 'not-directory')
      writeFileSync(bad, '')
      const broken = new DiagnosticLog('manager', bad, 'info')
      broken.write('info', 'startup')
      await broken.flush()
      expect(broken.problem).toContain('日志写入失败')
      await broken.close()
    }

    {
      const g = diagSetup()
      const log = new DiagnosticLog('manager', g.dataDir, 'trace', { file: 10000, total: 20000, queue: 3 })
      for (let i = 0; i < 100; i++) log.write('trace', 'event.trace', { count: i })
      log.write('error', 'host.failed')
      await log.close()
      const text = readdirSync(log.directory).map(name => readFileSync(join(log.directory, name), 'utf8')).join('')
      const rows = text.trim().split('\n').map(line => JSON.parse(line))
      expect(rows).toHaveLength(4)
      expect(rows.some(row => row.event === 'host.failed')).toBe(true)
      expect(rows.find(row => row.event === 'log.dropped').count).toBe(98)
    }
  })
})

describe('sudo 认证端口（question secret-auth 分支）', () => {
  function harness(validate?: Parameters<typeof createSudoAuth>[0]['validate']) {
    const sent: ExecutorToManager[] = []
    const port = createSudoAuth({
      link: { send: message => { sent.push(message); return true } },
      cwd: '/work/proj',
      env: { PATH: '/usr/bin:/bin' },
      ...(validate === undefined ? {} : { validate }),
    })
    const request = (): Extract<ExecutorToManager, { t: 'question.request' }> => {
      const found = sent.find(one => one.t === 'question.request')
      if (found === undefined || found.t !== 'question.request') throw new Error('没有发出 question.request')
      return found
    }
    return { port, sent, request }
  }

  test('密码只经由答复传递给校验函数，取消、断联取消与迟到忽略语义完整', async () => {
    {
      const { port, request } = harness(async () => ({ ok: true }))
      const answer = port.auth.authenticate({ command: 'sudo ls /root' })
      expect(request()).toMatchObject({ t: 'question.request', question: { kind: 'secret-auth', command: 'sudo ls /root' } })
      expect(JSON.stringify(request())).not.toContain('password')
      port.answer({ t: 'question.answer', answer: { kind: 'secret-auth', requestId: request().question.requestId, secret: 'my-sudo-pass-123' } })
      const resolved = await answer
      expect(resolved.ok).toBe(true)
      if (!resolved.ok) throw new Error('expected sudo auth ok')
      const askpassPath = resolved.env?.['SUDO_ASKPASS']
      expect(typeof askpassPath).toBe('string')
      expect(typeof resolved.dispose).toBe('function')
      expect(askpassPath).not.toContain('my-sudo-pass-123')
      expect(existsSync(askpassPath!)).toBe(true)
      resolved.dispose!()
      expect(existsSync(dirname(askpassPath!))).toBe(false)
    }

    {
      const seen: { password: string; cwd: string | undefined; env?: Readonly<Record<string, string>> }[] = []
      const { port, request, sent } = harness(async (password, input) => {
        seen.push({ password, cwd: input.cwd, ...(input.env === undefined ? {} : { env: input.env }) })
        return { ok: false, detail: 'Sorry, try again.' }
      })
      const answer = port.auth.authenticate({ command: 'sudo ls' })
      port.answer({ t: 'question.answer', answer: { kind: 'secret-auth', requestId: request().question.requestId, secret: 'wrong' } })
      expect(await answer).toEqual({ ok: false, reason: 'failed', detail: 'Sorry, try again.' })
      expect(seen).toEqual([{ password: 'wrong', cwd: '/work/proj', env: { PATH: '/usr/bin:/bin' } }])
      expect(sent.some(message => JSON.stringify(message).includes('wrong'))).toBe(false)
    }

    {
      let called = 0
      const { port, request } = harness(async () => { called += 1; return { ok: true } })
      const answer = port.auth.authenticate({ command: 'sudo ls' })
      port.answer({ t: 'question.answer', answer: { kind: 'secret-auth', requestId: request().question.requestId, cancelled: true } })
      expect(await answer).toEqual({ ok: false, reason: 'cancelled' })
      expect(called).toBe(0)
    }

    {
      const { port, request, sent } = harness(async () => ({ ok: true }))
      const answer = port.auth.authenticate({ command: 'sudo ls' })
      port.cancelAll()
      expect(await answer).toEqual({ ok: false, reason: 'cancelled' })
      expect(sent.some(message => message.t === 'question.cancel' && message.requestId === request().question.requestId)).toBe(true)
      port.answer({ t: 'question.answer', answer: { kind: 'secret-auth', requestId: 'not-a-request', secret: 'x' } })
    }
  })
})

describe('集群线协议、离线投影容错、无头注入与依赖守卫', () => {
  test('wireOf 严格编解码 cluster.* 帧且 readOfflineClusterProjection 暴露损坏 network.json', () => {
    const validProjection: ClusterProjection = {
      nodeId: 'a'.repeat(64),
      listen: { enabled: true, host: '127.0.0.1', port: 47471 },
      listening: true,
      peers: [],
    }
    expect(wireOf(JSON.stringify({ t: 'cluster.read' }))).toEqual({ t: 'cluster.read' })
    expect(wireOf(JSON.stringify({ t: 'cluster.read', extra: 1 }))).toBeUndefined()
    expect(
      wireOf(JSON.stringify({ t: 'cluster.action', requestId: 'r1', action: { type: 'listen.set', enabled: true, port: 47471 } })),
    ).toBeDefined()
    expect(
      wireOf(JSON.stringify({ t: 'cluster.action', requestId: 'r1', action: { type: 'peer.remove', nodeId: 'bad' } })),
    ).toBeUndefined()
    expect(wireOf(JSON.stringify({ t: 'cluster.state', cluster: validProjection }))).toBeDefined()
    expect(
      wireOf(
        JSON.stringify({
          t: 'cluster.result',
          requestId: 'r1',
          ok: true,
          projection: validProjection,
          nodeId: 'b'.repeat(64),
        }),
      ),
    ).toBeDefined()

    const { root } = diagSetup()
    const magic = magicAt(root)
    mkdirSync(magic.base, { recursive: true })
    writeFileSync(join(magic.base, 'network.json'), '{not-valid-json')
    const res = readOfflineClusterProjection(magic)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.projection.listenError).toBe(res.error)
      expect(res.error).toContain('JSON')
    }
  })

  test('无 coding 注入可无头装配；显式注入 rules 生效且静态守卫阻断违规导入与强转', async () => {
    const { root, magic } = diagSetup()
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const events: KernelEvent[] = []
    const codingCalls: string[] = []
    const fakeExtension: EngineCodingExtension = {
      workspace: {
        create: ({ roots }) => ({
          roots: () => [...roots],
          declaredRoots: () => [...roots],
          defaultRoot: () => roots[0]!,
          resolve: (target) => ({ kind: 'file', path: target, raw: target, absolute: target, exists: false, outsideWorkspace: false }),
        }),
      },
      git: { readContext: () => null },
      rules: {
        create: () => {
          codingCalls.push('rules')
          return { load: async () => ({ documents: [], problems: [], truncated: false }) }
        },
      },
      materials: {
        create: () => ({ candidates: async () => ({ rows: [] }), load: async () => ({ ok: true, materials: [] }) }),
      },
      createSession: () => ({
        tools: [],
        gate: { decide: async () => 'reject', answer: () => {}, cancelAll: () => {} },
        toolExtension: {},
        ownNoteCall: () => false,
        promptSections: () => [],
        formatRules: (base) => base,
        tailBlocks: [],
      }),
    }

    const headless = assemble({ magic, cwd: workspace })
    const unsub = headless.shell.subscribe((e: KernelEvent) => events.push(e))
    try {
      expect(headless.workspaceRoots.length).toBe(1)
      expect(await headless.notices()).toEqual([])
    } finally {
      unsub()
      await headless.shutdown()
    }

    const withCoding = assemble({ magic, cwd: workspace, coding: fakeExtension })
    try {
      await withCoding.readRules()
      expect(codingCalls).toEqual(['rules'])
      expect(noticesOf([{ kind: 'error', path: '/w/bad.md', message: 'broken' }], [])).toEqual([
        '项目规约里有 1 条没能加载（`magic doctor` 看缘由）',
      ])
    } finally {
      await withCoding.shutdown()
    }

    const pkgDir = join(import.meta.dir, '../..')
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    expect(Object.keys(pkgJson.dependencies ?? {}).sort()).toEqual([
      '@dagrejs/dagre', '@magic/agent-core', '@magic/content', '@magic/protocol', 'mermaid-glyph', 'undici',
    ])

    const walkTs = (dir: string): string[] => {
      const files: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) files.push(...walkTs(full))
        else if (entry.name.endsWith('.ts')) files.push(full)
      }
      return files
    }
    const forbiddenImports =
      /from\s+['"]@magic\/(coding|contracts|data|state|host|assembly|transport|resources|conversation|model|tools|mcp|runtime|client)['"]/
    for (const file of walkTs(join(pkgDir, 'src'))) {
      const text = readFileSync(file, 'utf8')
      expect(forbiddenImports.test(text)).toBe(false)
      if (file.includes('/host/manager.ts') || file.includes('/host/manager/')) {
        expect(/\{\}\s+as\s+/.test(text)).toBe(false)
      }
    }
  })

  test('canArchiveRun 仅允许彻底停稳、无回收负债且无在途轮次/后台任务的运行实例归档', () => {
    const clean = newRunRecord({ gen: 1, session: 'arch', startedAt: 1_000, explicit: true })
    clean.ready = true
    clean.connected = true
    clean.everConnected = true
    refresh(clean, 2_000)
    expect(canArchiveRun(clean)).toBe(true)

    for (const mutate of [
      (r: typeof clean) => { r.busy = true },
      (r: typeof clean) => { r.turnActive = true },
      (r: typeof clean) => { r.stopping = true },
      (r: typeof clean) => { r.reclaimPending = true },
      (r: typeof clean) => { r.reclaimNote = '等待回收' },
      (r: typeof clean) => { r.owned = [{ pgid: 42, startedAt: 1_000, kind: 'exec', what: 'bg' }] },
      (r: typeof clean) => { r.ready = false },
      (r: typeof clean) => { r.connected = false },
    ]) {
      const blocked = structuredClone(clean)
      mutate(blocked)
      expect(canArchiveRun(blocked)).toBe(false)
    }

    const stopped = structuredClone(clean)
    stopped.ended = { at: 2_000, why: '退出', kind: 'normal' }
    stopped.state = 'stopped'
    expect(canArchiveRun(stopped)).toBe(true)

    const stoppingEnded = structuredClone(stopped)
    stoppingEnded.state = 'stopping'
    expect(canArchiveRun(stoppingEnded)).toBe(false)
  })
})
