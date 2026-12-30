import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NATIVE_PROTOCOL,
  PREFERENCES_FILE_NAME,
  SOFTWARE_VERSION,
  resolveMagicHome,
  type ClusterProjection,
  type WorkContextSnapshot,
} from '@magic/protocol'
import { softwareSource, type ManagerClient } from '@magic/tui'
import { parseArgs, resolveCliNodeTarget, runDoctor, runInsights } from '../src/cli.ts'
import {
  clientTargetPort,
  effectiveResumeSession,
  startupResumeNotes,
  terminalConnection,
  terminalOptions,
} from '../src/run/terminal.ts'
import { sweepStaleTempDirs } from './tmp.ts'

const NODE_A = '1'.repeat(64)
const NODE_B = '2'.repeat(64)
const NODE_C = '3'.repeat(64)

function stubClient(overrides: Partial<ManagerClient> = {}): ManagerClient {
  const ctx: WorkContextSnapshot = {
    origin: { nodeId: NODE_A, nodeName: 'local-mbp', dataLocation: '/tmp/.magic', serviceInstance: 'inst-a', isRemote: false },
    workspace: ['/tmp/work'],
    projectRules: [],
  }
  return {
    conn: 1,
    base: '/tmp/.magic',
    identity: {
      protocol: NATIVE_PROTOCOL,
      version: SOFTWARE_VERSION,
      source: softwareSource(),
      base: '/tmp/.magic',
      serviceInstance: 'inst-a',
    },
    mcp: [],
    evidencePaths: [],
    resume: undefined,
    workContext: ctx,
    targetStatus: undefined,
    onWorkContext: () => () => {},
    onTargetStatus: () => () => {},
    switchTarget: async () => ({ ok: true, context: ctx }),
    listWorkspaces: async () => ({ ok: true, workspaces: [] }),
    validateWorkspace: async (path) => ({ ok: true, resolvedPath: path }),
    gen: () => null,
    runs: () => [],
    onRuns: () => {},
    onResumed: () => {},
    onTarget: () => {},
    onDetached: () => {},
    onEvent: () => {},
    stop: () => {},
    confirmStop: () => {},
    onStopped: () => {},
    unread: [],
    onNotice: () => {},
    onLine: () => {},
    onQuestion: () => {},
    answerQuestion: () => {},
    onClose: () => {},
    readCluster: () => {},
    clusterAction: () => 'req-1',
    onClusterState: () => () => {},
    onClusterResult: () => () => {},
    send: () => {},
    markRead: () => {},
    closed: false,
    close: () => {},
    ...overrides,
  }
}

describe('CLI 层 1：参数解析、退役入口与 doctor 参数校验', () => {
  test('parseArgs 解析 help/version/resume/model/node/workspace/diagnostics 合法组合', () => {
    expect(parseArgs(['--help'])).toEqual({ help: true })
    expect(parseArgs(['-h'])).toEqual({ help: true })
    expect(parseArgs(['help'])).toEqual({ help: true })
    expect(parseArgs(['--version'])).toEqual({ help: false, version: true, versionJson: false })
    expect(parseArgs(['-v', '--json'])).toEqual({ help: false, version: true, versionJson: true })

    const parsed = parseArgs([
      '--node', 'mac-mini',
      '--workspace', '/Users/mini/app',
      '--debug',
      '--log-level', 'trace',
      'resume', "会话 ' 中文",
      '--model', 'spell',
    ])
    expect(parsed).toEqual({
      help: false,
      node: 'mac-mini',
      workspace: '/Users/mini/app',
      session: "会话 ' 中文",
      switch: { choice: 'spell' },
      diagnostics: { debugMode: true, logLevel: 'trace' },
    })

    expect(parseArgs(['--no-debug', '--model', 'arcane', 'resume', 's-one'])).toEqual({
      help: false,
      session: 's-one',
      switch: { choice: 'arcane' },
      diagnostics: { debugMode: false },
    })
  })

  test('parseArgs 拒绝全部已退役参数、缺失值与非法组合', () => {
    for (const argv of [
      ['--check'],
      ['--script', 'steps.json'],
      ['--settings'],
      ['--open-request', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
      ['--session', 's-old'],
      ['--allow-all'],
      ['--provider', 'alpha'],
      ['--model'],
      ['--model', '--debug'],
      ['--model', 'betta'],
      ['--node'],
      ['--node', '   '],
      ['--node', '--workspace'],
      ['--workspace'],
      ['--workspace', ''],
      ['--log-level'],
      ['--log-level', 'invalid-level'],
      ['resume'],
      ['resume', ''],
      ['resume', '   '],
      ['resume', '-v'],
      ['resume', '--model', 'spell'],
      ['resume', 'one', 'resume', 'two'],
      ['resume', 'one', 'two'],
    ]) {
      expect(() => parseArgs(argv), `should reject: ${argv.join(' ')}`).toThrow()
    }
  })

  test('runDoctor 参数解析：--help 返回 0，非法或缺失参数明确拒绝且不拉起子进程', async () => {
    expect(await runDoctor(['--help'])).toBe(0)
    expect(await runDoctor(['-h'])).toBe(0)

    for (const bad of [
      ['--workspace'],
      ['--workspace', '   '],
      ['--workspace', '--json'],
      ['--workspace', '/a', '--workspace', '/b'],
      ['--unknown'],
      ['positional'],
    ]) {
      await expect(runDoctor(bad)).rejects.toThrow()
    }
  })

  test('runInsights 参数解析：无参与 --help 返回 0，非法/重复/多会话参数明确拒绝且不拉起子进程', async () => {
    expect(await runInsights([])).toBe(0)
    expect(await runInsights(['--help'])).toBe(0)
    expect(await runInsights(['-h'])).toBe(0)
    expect(await runInsights(['overview', '--help'])).toBe(0)

    for (const bad of [
      ['unknown'],
      ['overview', '--days', '-1'],
      ['overview', '--days', 'abc'],
      ['overview', '--limit', '0'],
      ['overview', '--offset', '-2'],
      ['overview', '--workspace'],
      ['overview', '--days', '7', '--days', '14'],
      ['overview', '--json'],
      ['trace'],
      ['trace', '--session', 's1,s2'],
      ['trace', '--session', 's1', '--session', 's2'],
      ['trace', '--session', 's1', '--after-turn', '-1'],
      ['entry', '--session', 's1'],
      ['entry', '--session', 's1', '--entry', '0'],
      ['entry', '--session', 's1,s2', '--entry', '1'],
      ['entry', '--session', 's1', '--entry', '2', '--offset', 'xyz'],
    ]) {
      await expect(runInsights(bad), `should reject: ${bad.join(' ')}`).rejects.toThrow()
    }
  })
})

describe('CLI 层 1：resolveCliNodeTarget 与接续摘要', () => {
  test('resolveCliNodeTarget 支持本机、ID、名称、前缀、歧义、暂停及在线校验', () => {
    const projection: ClusterProjection = {
      nodeId: NODE_A,
      listen: { enabled: true, host: '127.0.0.1', port: 47471 },
      listening: true,
      peers: [
        {
          nodeId: NODE_B,
          name: 'mac-mini',
          paired: true,
          enabled: true,
          state: 'online',
          label: 'Home Mini',
          summary: { nodeId: NODE_B, name: 'mac-mini', dataLocation: '/m', softwareVersion: SOFTWARE_VERSION, clusterProtocol: 'magic-cluster.v1' },
        },
        {
          nodeId: NODE_C,
          name: 'mac-studio',
          paired: true,
          enabled: true,
          state: 'offline',
          summary: { nodeId: NODE_C, name: 'mac-studio', dataLocation: '/s', softwareVersion: SOFTWARE_VERSION, clusterProtocol: 'magic-cluster.v1' },
        },
        {
          nodeId: '4'.repeat(64),
          name: 'paused-box',
          paired: true,
          enabled: false,
          state: 'offline',
        },
        {
          nodeId: '5'.repeat(64),
          name: 'inbound-mini',
          paired: true,
          enabled: false,
          state: 'online',
          direction: 'inbound',
          summary: { nodeId: '5'.repeat(64), name: 'inbound-mini', dataLocation: '/in', softwareVersion: SOFTWARE_VERSION, clusterProtocol: 'magic-cluster.v1' },
        },
      ],
    }

    expect(resolveCliNodeTarget('local', projection)).toEqual({ ok: true })
    expect(resolveCliNodeTarget('本机', projection)).toEqual({ ok: true })
    expect(resolveCliNodeTarget(NODE_A, projection)).toEqual({ ok: true })
    expect(resolveCliNodeTarget(NODE_B, projection)).toEqual({ ok: true, nodeId: NODE_B })
    expect(resolveCliNodeTarget('home mini', projection)).toEqual({ ok: true, nodeId: NODE_B })
    expect(resolveCliNodeTarget('mac-mi', projection)).toEqual({ ok: true, nodeId: NODE_B })
    expect(resolveCliNodeTarget('mac-stu', projection, { requireOnline: false })).toEqual({ ok: true, nodeId: NODE_C })
    expect(resolveCliNodeTarget('mac-stu', projection, { requireOnline: true }).ok).toBe(false)
    expect(resolveCliNodeTarget('inbound-mini', projection, { requireOnline: true })).toEqual({ ok: true, nodeId: '5'.repeat(64) })

    const ambiguous = resolveCliNodeTarget('mac-', projection)
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) expect(ambiguous.error).toContain('匹配多个对端')

    const paused = resolveCliNodeTarget('paused-box', projection)
    expect(paused.ok).toBe(false)
    if (!paused.ok) expect(paused.error).toContain('暂停')

    expect(resolveCliNodeTarget('non-existent', projection).ok).toBe(false)
    expect(resolveCliNodeTarget('   ', projection).ok).toBe(false)
    expect(resolveCliNodeTarget('mac-mini', undefined).ok).toBe(false)
  })

  test('startupResumeNotes 与 effectiveResumeSession 处理匹配、远端标记、歧义与缺失', () => {
    expect(effectiveResumeSession(undefined, 'raw')).toBe('raw')
    expect(effectiveResumeSession({ status: 'matched', query: 'ab', session: 'abc12345', archived: false }, 'ab')).toBe('abc12345')
    expect(effectiveResumeSession({ status: 'missing', query: 'nope' }, 'nope')).toBeUndefined()

    const remoteMatched = startupResumeNotes({
      status: 'matched',
      query: 'abc12345',
      session: 'abc12345',
      title: '远端任务',
      archived: false,
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/m', serviceInstance: 'i-b', isRemote: true },
    })
    expect(remoteMatched).toHaveLength(1)
    expect(remoteMatched[0]!.text).toContain('[mac-mini]')

    const ambiguous = startupResumeNotes({
      status: 'ambiguous',
      query: 'abc',
      candidates: [
        { id: 'abc11111', at: 1_700_000_000_000, archived: false, title: '本地会话' },
        {
          id: 'abc22222',
          at: 1_700_000_000_001,
          archived: false,
          title: '远端会话',
          origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/m', serviceInstance: 'i-b', isRemote: true },
        },
      ],
    })
    expect(ambiguous.some((n) => n.text.includes('abc22222') && n.text.includes('[mac-mini]'))).toBe(true)
    expect(ambiguous.some((n) => n.text.includes('abc11111') && !n.text.includes('[mac-mini]'))).toBe(true)
  })
})

describe('CLI 层 1：terminalOptions 与 terminalConnection 消费契约', () => {
  test('terminalOptions 直接读取本机 preferences.json 并在损坏时降级且给出显性警告', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-cli-unit-'))
    const magic = resolveMagicHome({ MAGIC_HOME: root }, root)
    try {
      mkdirSync(magic.base, { recursive: true })
      writeFileSync(
        join(magic.base, PREFERENCES_FILE_NAME),
        JSON.stringify({
          inputMode: 'insert',
          motion: { style: 'off' },
          statusLine: { cells: [], color: false },
          theme: { preset: 'deep-ink', mode: 'dark' },
          turnDuration: 'active',
          experimental: { voice: true },
          voice: { backend: 'openai', openai: { baseURL: 'http://localhost:8060/v1', model: 'test', apiKey: 'voice-secret' } },
        }),
      )
      const client = stubClient({
        evidencePaths: [join(magic.base, 'logs', 'manager.log')],
        workContext: {
          origin: { nodeId: NODE_A, nodeName: 'local-mbp', dataLocation: magic.base, serviceInstance: 'inst-a', isRemote: false },
          workspace: [root],
          projectRules: [],
          brokenProjectRules: 2,
          model: { choice: 'spell', provider: 'alpha', model: 'alpha-1', contextWindow: 128_000 },
        },
      })

      const opts = await terminalOptions({ client, magic })
      expect(opts.preferences?.path).toBe(join(magic.base, PREFERENCES_FILE_NAME))
      expect(opts.inputMode).toBe('insert')
      expect(opts.spinnerStyle).toBe('off')
      expect(opts.statusLine).toEqual({ cells: [], color: false })
      expect(opts.themePreset).toBe('deep-ink')
      expect(opts.themeMode).toBe('dark')
      expect(opts.turnDuration).toBe('active')
      expect(opts.voiceEnabled).toBe(true)
      expect(opts.voiceConfig).toEqual({ backend: 'openai', openai: {
        baseURL: 'http://localhost:8060/v1', model: 'test', keyConfigured: true, keySource: 'config',
      } })
      expect(opts.contextWindow).toBe(128_000)
      expect(opts.modelChoice).toBe('spell')
      expect(opts.receipts?.join('\n')).toContain('项目规约里有 2 条没能加载')

      const overridden = await terminalOptions({
        client,
        magic,
        preferences: { inputMode: 'queue', motion: { style: 'dots' }, experimental: { voice: false } },
      })
      expect(overridden.inputMode).toBe('queue')
      expect(overridden.spinnerStyle).toBe('dots')
      expect(overridden.voiceEnabled).toBe(false)

      const customStore = {
        path: join(magic.base, 'custom-prefs.json'),
        read: () => ({ ok: true as const, path: join(magic.base, 'custom-prefs.json'), preferences: { inputMode: 'insert' as const }, stamp: 'custom' }),
        update: async () => ({ ok: true as const, preferences: {}, stamp: 'custom', note: 'ok' }),
      }
      const bothPassed = await terminalOptions({
        client,
        magic,
        preferences: { inputMode: 'queue', motion: { style: 'breathe' } },
        preferencesStore: customStore,
      })
      expect(bothPassed.inputMode).toBe('queue')
      expect(bothPassed.spinnerStyle).toBe('breathe')
      expect(bothPassed.preferences).toBe(customStore)

      writeFileSync(join(magic.base, PREFERENCES_FILE_NAME), '{bad json')
      const degraded = await terminalOptions({ client, magic })
      expect(degraded.inputMode).toBe('queue')
      expect(degraded.spinnerStyle).toBe('starburst')
      expect(degraded.voiceEnabled).toBe(false)
      expect(degraded.startupNotes?.some((n) => n.tone === 'warn' && n.text.includes('偏好文件读取失败'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('terminalOptions 隔离远端 evidencePaths/noModelAdvice，terminalConnection 重连与 switched 元数据透传', async () => {
    const root = mkdtempSync(join(tmpdir(), 'magic-cli-remote-unit-'))
    const magic = resolveMagicHome({ MAGIC_HOME: root }, root)
    try {
      const remoteCtx: WorkContextSnapshot = {
        origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
        workspace: ['/Users/mini/work/app'],
        projectRules: [],
        brokenProjectRules: 3,
        noModelAdvice: '远端节点尚未配置供应商',
      }
      let rawListener: ((ctx: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) | undefined
      const clusterActions: unknown[] = []
      const sentCommands: unknown[] = []
      const remoteClient = stubClient({
        base: '/Users/mini/.magic',
        evidencePaths: ['/Users/mini/.magic/logs/manager.log'],
        workContext: remoteCtx,
        targetStatus: { nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端断开' },
        onWorkContext: (listener) => {
          rawListener = listener
          return () => { rawListener = undefined }
        },
        clusterAction: (action, reqId) => {
          clusterActions.push(action)
          return reqId ?? 'req-1'
        },
        send: (cmd) => { sentCommands.push(cmd) },
      })

      const opts = await terminalOptions({ client: remoteClient, magic })
      expect(opts.evidencePaths).toEqual([join(magic.base, 'logs')])
      const receipts = opts.receipts ?? []
      expect(receipts.some((line) => line.includes('远端节点尚未配置供应商'))).toBe(true)
      expect(receipts.some((line) => line.includes('项目规约里有'))).toBe(false)

      const conn = terminalConnection(remoteClient, async () => remoteClient, 'sess-1')
      await conn.reopen()
      expect(clusterActions).toEqual([{ type: 'reconnect', nodeId: NODE_B }])
      expect(sentCommands).toEqual([])

      const received: Array<{ readonly ctx: WorkContextSnapshot; readonly meta?: { readonly switched?: boolean } }> = []
      const port = clientTargetPort(conn.client)
      const unsub = port.subscribeContext((next, meta) => {
        received.push({ ctx: next, ...(meta === undefined ? {} : { meta }) })
      })
      rawListener?.(remoteCtx, { switched: true })
      expect(received).toEqual([{ ctx: remoteCtx, meta: { switched: true } }])
      unsub()

      const localSent: unknown[] = []
      const localClient = stubClient({
        send: (cmd) => { localSent.push(cmd) },
      })
      const localConn = terminalConnection(localClient, async () => localClient, 'sess-local')
      await localConn.reopen()
      expect(localSent).toEqual([{ type: 'session.list' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('sweepStaleTempDirs 清扫无活宿主的过期临时目录，忽略 stopped/failed 与失联 socket，保留新鲜目录与存活宿主', () => {
    const base = mkdtempSync(join(tmpdir(), 'magic-sweep-unit-'))
    const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000)
    try {
      const staleEmpty = join(base, 'magic-ui-stale-empty')
      const freshDir = join(base, 'magic-ui-fresh')
      const staleLiveHost = join(base, 'magic-ui-stale-live')
      const staleDeadHost = join(base, 'magic-ui-stale-dead')
      const staleStoppedLivePid = join(base, 'magic-ui-stale-stopped')
      const staleFailedLivePid = join(base, 'magic-ui-stale-failed')
      const staleMissingSocket = join(base, 'magic-ui-stale-missing-sock')
      const stalePidReused = join(base, 'magic-ui-stale-pid-reused')
      for (const dir of [
        staleEmpty,
        freshDir,
        staleLiveHost,
        staleDeadHost,
        staleStoppedLivePid,
        staleFailedLivePid,
        staleMissingSocket,
        stalePidReused,
      ]) {
        mkdirSync(dir, { recursive: true })
      }

      const writeHost = (dir: string, payload: Record<string, unknown>, createSocket = false): void => {
        const runtime = join(dir, 'home', 'Library/Application Support/Magic Code/runtime')
        mkdirSync(runtime, { recursive: true })
        const socketPath = join(runtime, 'host.sock')
        if (createSocket) writeFileSync(socketPath, '', 'utf8')
        writeFileSync(
          join(runtime, 'host.json'),
          JSON.stringify({ base: join(dir, 'home', '.magic'), socket: socketPath, ...payload }),
          'utf8',
        )
      }

      writeHost(staleLiveHost, { pid: process.pid, state: 'ready', startedAt: 100 }, true)
      writeHost(staleDeadHost, { pid: 999_999_999, state: 'ready' }, true)
      writeHost(staleStoppedLivePid, { pid: process.pid, state: 'stopped' }, true)
      writeHost(staleFailedLivePid, { pid: process.pid, state: 'failed' }, true)
      writeHost(staleMissingSocket, { pid: process.pid, state: 'ready' }, false)
      writeHost(stalePidReused, { pid: process.pid, state: 'ready', startedAt: 1 }, true)

      for (const dir of [
        staleEmpty,
        staleLiveHost,
        staleDeadHost,
        staleStoppedLivePid,
        staleFailedLivePid,
        staleMissingSocket,
        stalePidReused,
      ]) {
        utimesSync(dir, oldDate, oldDate)
      }

      sweepStaleTempDirs('magic-ui-', 24 * 60 * 60 * 1000, base)

      expect(existsSync(staleEmpty)).toBe(false)
      expect(existsSync(staleDeadHost)).toBe(false)
      expect(existsSync(staleStoppedLivePid)).toBe(false)
      expect(existsSync(staleFailedLivePid)).toBe(false)
      expect(existsSync(staleMissingSocket)).toBe(false)
      expect(existsSync(freshDir)).toBe(true)
      expect(existsSync(staleLiveHost)).toBe(true)
      expect(existsSync(stalePidReused)).toBe(true)

      // 注入 startedAt 核对回调时，可识别 PID 复用（startedAt 不匹配）并清扫
      sweepStaleTempDirs('magic-ui-', 24 * 60 * 60 * 1000, {
        baseDir: base,
        isHostAlive: (host) => host.startedAt === 100,
      })
      expect(existsSync(staleLiveHost)).toBe(true)
      expect(existsSync(stalePidReused)).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
