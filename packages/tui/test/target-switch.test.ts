import { describe, expect, test } from 'bun:test'
import { render } from 'ink'
import { createElement as h } from 'react'
import { PassThrough } from 'node:stream'
import type {
  ClusterAction,
  ClusterNodeId,
  ClusterProjection,
  Command,
  KernelEvent,
  RunRow,
  RunSnapshot,
  WorkContextSnapshot,
  WorkspaceCandidate,
} from '@magic/protocol'
import {
  AppView,
  createShell,
  createView,
  isTargetOffline,
  type ClusterPort,
  type ShellKey,
  type TargetPort,
  type TargetStatusView,
} from '../src/index.ts'
import { withFakeTimers } from './timers.ts'
import { createSessionTitleTab } from '../src/session-title-tab.ts'
import { resolveActiveOverlay } from '../src/store/overlaySlice.ts'
import { selectStatusSlice, statusSliceEqual } from '../src/store/statusSlice.ts'
import { statusRows } from '../src/shell-status.ts'
import { StatusBar } from '../src/ui/composer/StatusBar.tsx'
import { ActivityBar } from '../src/ui/composer/ActivityBar.tsx'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import { event } from './events.ts'

const ENTER: ShellKey = { kind: 'enter' }
const DOWN: ShellKey = { kind: 'down' }
const UP: ShellKey = { kind: 'up' }
const LEFT: ShellKey = { kind: 'left' }
const ESC: ShellKey = { kind: 'escape' }

const NODE_A = 'a'.repeat(64)
const NODE_B = 'b'.repeat(64)
const NODE_C = 'c'.repeat(64)
const NODE_D = 'd'.repeat(64)
const NODE_E = 'e'.repeat(64)

function stripAnsi(text: string): string {
  return text.replaceAll(/\u001b\[[0-9;]*[A-Za-z]/g, '')
}

function renderOnce(view: ReturnType<typeof createView>, columns = 100): string {
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & { columns: number; rows: number }
  stdout.columns = columns
  stdout.rows = 30
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  const inst = render(h(AppView, { view, columns, rows: 30 }), {
    stdout,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  inst.unmount()
  return stripAnsi(output)
}

function makeFakeClusterPort(initial: ClusterProjection): {
  readonly port: ClusterPort
  readonly actions: ClusterAction[]
  emit: (next: ClusterProjection) => void
} {
  let current = initial
  const listeners = new Set<(p: ClusterProjection) => void>()
  const actions: ClusterAction[] = []
  return {
    actions,
    emit(next) {
      current = next
      for (const l of [...listeners]) l(next)
    },
    port: {
      current: () => current,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      refresh: async () => current,
      applyAction: async (action) => {
        actions.push(action)
        return { ok: true, projection: current }
      },
      running: () => true,
    },
  }
}

function makeFakeTargetPort(initialContext: WorkContextSnapshot): {
  readonly port: TargetPort
  readonly switchCalls: Array<{ readonly nodeId?: ClusterNodeId; readonly workspace?: string; readonly mode?: 'new' | 'resume' }>
  readonly validateCalls: Array<{ readonly path: string; readonly nodeId?: ClusterNodeId }>
  emitContext: (next: WorkContextSnapshot) => void
  emitStatus: (next: TargetStatusView) => void
} {
  let ctx = initialContext
  let status: TargetStatusView | undefined
  const ctxListeners = new Set<(c: WorkContextSnapshot) => void>()
  const statusListeners = new Set<(s: TargetStatusView) => void>()
  const switchCalls: Array<{ readonly nodeId?: ClusterNodeId; readonly workspace?: string; readonly mode?: 'new' | 'resume' }> = []
  const validateCalls: Array<{ readonly path: string; readonly nodeId?: ClusterNodeId }> = []

  const workspaceMap = new Map<string, readonly WorkspaceCandidate[]>([
    ['local', [{ path: '/Users/mbp/local-repo', label: 'local-repo', source: 'recent', sessionCount: 2 }]],
    [NODE_B, [
      { path: '/Users/mini/work/magic', label: 'magic', source: 'recent', sessionCount: 5 },
      { path: '/Users/mini/work/api', label: 'api', source: 'configured' },
    ]],
  ])

  return {
    switchCalls,
    validateCalls,
    emitContext(next) {
      ctx = next
      for (const l of [...ctxListeners]) l(next)
    },
    emitStatus(next) {
      status = next
      for (const l of [...statusListeners]) l(next)
    },
    port: {
      currentContext: () => ctx,
      currentStatus: () => status,
      subscribeContext(listener) {
        ctxListeners.add(listener)
        return () => ctxListeners.delete(listener)
      },
      subscribeStatus(listener) {
        statusListeners.add(listener)
        return () => statusListeners.delete(listener)
      },
      listWorkspaces: async (nodeId) => ({
        ok: true,
        workspaces: workspaceMap.get(nodeId ?? 'local') ?? [],
      }),
      validateWorkspace: async (path, nodeId) => {
        validateCalls.push({ path, ...(nodeId === undefined ? {} : { nodeId }) })
        if (path.includes('bad')) return { ok: false, error: '远端目录不存在：' + path }
        return { ok: true, resolvedPath: path.startsWith('~/') ? `/Users/mini/${path.slice(2)}` : path }
      },
      switchTarget: async (input) => {
        switchCalls.push(input)
        const isRemote = input.nodeId !== undefined
        const next: WorkContextSnapshot = {
          origin: isRemote
            ? { nodeId: input.nodeId, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true }
            : { nodeId: NODE_A, nodeName: 'macbook-pro', dataLocation: '/Users/mbp/.magic', serviceInstance: 'inst-a', isRemote: false },
          workspace: [input.workspace ?? (isRemote ? '/Users/mini/work/magic' : '/Users/mbp/local-repo')],
          projectRules: [],
        }
        ctx = next
        return { ok: true, context: next }
      },
    },
  }
}

function sendText(shell: ReturnType<typeof createShell>, text: string): void {
  shell.key({ kind: 'paste', text })
  shell.key(ENTER)
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10))
}

describe('/target 跨节点工作区切换与远端状态展示', () => {
  const sampleProjection: ClusterProjection = {
    nodeId: NODE_A,
    listen: { enabled: true, host: '0.0.0.0', port: 47471 },
    listening: true,
    peers: [
      {
        nodeId: NODE_B,
        name: 'mac-mini',
        paired: true,
        enabled: true,
        state: 'online',
        endpoint: '192.168.1.20:47471',
        summary: {
          nodeId: NODE_B,
          name: 'mac-mini',
          dataLocation: '/Users/mini/.magic',
          softwareVersion: '0.3.0+202612210623',
          clusterProtocol: 'magic-cluster.v1',
        },
      },
      {
        nodeId: NODE_C,
        name: 'studio-offline',
        paired: true,
        enabled: true,
        state: 'offline',
        endpoint: '192.168.1.30:47471',
      },
    ],
  }

  const localContext: WorkContextSnapshot = {
    origin: { nodeId: NODE_A, nodeName: 'macbook-pro', dataLocation: '/Users/mbp/.magic', serviceInstance: 'inst-a', isRemote: false },
    workspace: ['/Users/mbp/local-repo'],
    projectRules: [],
  }

  test('交互式 /target 选择在线节点与近期工作区并刷新视图与 StatusBar', async () => {
    const sent: Command[] = []
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: (cmd) => { sent.push(cmd) }, subscribe: () => () => {} },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
      },
    )

    sendText(shell, '/target')
    await flushMicrotasks()
    const nodeOverlay = resolveActiveOverlay(shell.getView())
    expect(nodeOverlay?.kind).toBe('target')
    const nodeDock = shell.getView().dock
    expect(nodeDock.kind).toBe('picker')
    if (nodeDock.kind === 'picker') {
      expect(nodeDock.picker.source).toBe('target-node')
      expect(nodeDock.picker.rows.map((r) => r.value)).toEqual(['local', `peer:${NODE_B}`])
      expect(nodeDock.picker.hint).toContain('studio-offline')
    }

    // 选中 mac-mini 打开工作区列表
    shell.key(DOWN)
    shell.key(ENTER)
    await flushMicrotasks()
    const wsDock = shell.getView().dock
    expect(wsDock.kind).toBe('picker')
    if (wsDock.kind === 'picker') {
      expect(wsDock.picker.source).toBe('target-workspace')
      expect(wsDock.picker.rows.map((r) => r.value)).toEqual([
        'ws:/Users/mini/work/magic',
        'ws:/Users/mini/work/api',
        'custom',
      ])
    }

    // ← 返回上一层回到节点列表
    shell.key(LEFT)
    const backDock = shell.getView().dock
    expect(backDock.kind).toBe('picker')
    if (backDock.kind === 'picker') {
      expect(backDock.picker.source).toBe('target-node')
    }

    // 再次进入 mac-mini 并选择第二个工作区
    shell.key(ENTER)
    await flushMicrotasks()
    shell.key(DOWN)
    shell.key(ENTER)
    await flushMicrotasks()

    expect(fakeTarget.switchCalls).toHaveLength(1)
    expect(fakeTarget.switchCalls[0]).toEqual({ nodeId: NODE_B, workspace: '/Users/mini/work/api', mode: 'new' })
    const view = shell.getView()
    expect(view.dock.kind).toBe('input')
    expect(view.targetContext?.origin.isRemote).toBe(true)
    expect(view.targetContext?.origin.nodeName).toBe('mac-mini')
    expect(view.targetContext?.workspace).toEqual(['/Users/mini/work/api'])
    expect(view.workspace).toBe('api')
    expect(sent.some((c) => c.type === 'model.list')).toBe(true)

    const rendered = renderOnce(view, 120)
    expect(rendered).toContain('[mac-mini]')

    const status = statusRows(view, ['/Users/mbp/local-repo'])
    expect(status.find((r) => r.value === 'target')?.meta).toContain('mac-mini')
    expect(status.find((r) => r.value === 'workspace')?.meta).toBe('/Users/mini/work/api')

    shell.dispose()
  })

  test('选择「手动输入工作区路径…」校验失败不关弹窗，成功则切换', async () => {
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      { cluster: makeFakeClusterPort(sampleProjection).port, target: fakeTarget.port, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
    )

    sendText(shell, '/target mac-mini')
    await flushMicrotasks()
    const wsDock = shell.getView().dock
    expect(wsDock.kind).toBe('picker')
    if (wsDock.kind === 'picker') {
      expect(wsDock.picker.source).toBe('target-workspace')
    }

    // 移到最后一项 custom 并打开 prompt
    shell.key(DOWN)
    shell.key(DOWN)
    shell.key(ENTER)
    expect(shell.getView().dock.kind).toBe('prompt')

    // 非法路径保持 prompt 打开且提示错误
    sendText(shell, '/bad/path')
    await flushMicrotasks()
    expect(shell.getView().dock.kind).toBe('prompt')
    expect(shell.getView().toast?.message).toContain('远端目录不存在')

    // 清空错误输入并改为合法路径，校验通过后切换成功
    for (let i = 0; i < '/bad/path'.length; i += 1) shell.key({ kind: 'backspace' })
    sendText(shell, '~/repos/next')
    await flushMicrotasks()
    expect(fakeTarget.validateCalls.at(-1)).toEqual({ path: '~/repos/next', nodeId: NODE_B })
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().targetContext?.workspace).toEqual(['/Users/mini/repos/next'])

    shell.dispose()
  })

  test('直达语法 /target <node> <path>、/target status 与 /target local', async () => {
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      { cluster: makeFakeClusterPort(sampleProjection).port, target: fakeTarget.port, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
    )

    sendText(shell, '/target mac-mini /Users/mini/work/magic')
    await flushMicrotasks()
    expect(shell.getView().targetContext?.origin.isRemote).toBe(true)
    expect(shell.getView().targetContext?.workspace).toEqual(['/Users/mini/work/magic'])

    sendText(shell, '/target status')
    const outText = shell.getView().settled.filter((r) => r.kind === 'output').flatMap((r) => r.lines).join('\n')
    expect(outText).toContain('mac-mini')
    expect(outText).toContain('/Users/mini/work/magic')

    sendText(shell, '/target local')
    await flushMicrotasks()
    expect(shell.getView().targetContext?.origin.isRemote).toBe(false)
    expect(shell.getView().targetContext?.workspace).toEqual(['/Users/mbp/local-repo'])

    shell.dispose()
  })

  test('远端节点重连与离线状态不触发 hostGone，且在 StatusBar 正确渲染徽标', async () => {
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '心跳超时' })
    expect(shell.getView().status.state).toBe('idle')
    expect(shell.getView().targetStatus?.state).toBe('reconnecting')
    expect(renderOnce(shell.getView(), 120)).toContain('[mac-mini · 重连中]')

    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端已退出' })
    expect(shell.getView().status.state).toBe('idle')
    expect(shell.getView().toast?.message).toContain('可执行 /target 切换')
    expect(renderOnce(shell.getView(), 120)).toContain('[mac-mini · 离线]')

    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    expect(renderOnce(shell.getView(), 120)).toContain('[mac-mini]')
    expect(renderOnce(shell.getView(), 120)).not.toContain('重连中')

    shell.dispose()
  })

  test('P0-C1: 入站在线节点 (enabled=false, state=online) 可经 /target 切入，已暂停离线节点仍被拒', async () => {
    const projection: ClusterProjection = {
      ...sampleProjection,
      peers: [
        ...sampleProjection.peers,
        {
          nodeId: NODE_D,
          name: 'inbound-box',
          paired: true,
          enabled: false,
          state: 'online',
          direction: 'inbound',
        },
        {
          nodeId: NODE_E,
          name: 'paused-offline',
          paired: true,
          enabled: false,
          state: 'offline',
        },
      ],
    }
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      { cluster: makeFakeClusterPort(projection).port, target: fakeTarget.port, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
    )

    sendText(shell, '/target inbound-box /Users/inbound/repo')
    await flushMicrotasks()
    expect(fakeTarget.switchCalls).toHaveLength(1)
    expect(fakeTarget.switchCalls[0]).toEqual({ nodeId: NODE_D, workspace: '/Users/inbound/repo', mode: 'new' })

    sendText(shell, '/target paused-offline /Users/paused/repo')
    await flushMicrotasks()
    expect(fakeTarget.switchCalls).toHaveLength(1)
    expect(shell.getView().toast?.message).toContain('已暂停')

    shell.dispose()
  })

  test('P0-C2: 切换目标与 Engine 重连后重置 runRevisionSeen，不再丢弃更小版本号的 runs', async () => {
    let runListener: ((rows: readonly RunRow[], revision?: number) => void) | undefined
    let currentRuns: readonly RunRow[] = []
    const fakeTarget = makeFakeTargetPort(localContext)
    const targetPort: TargetPort = {
      ...fakeTarget.port,
      switchTarget: async (input) => {
        // 模拟真实 client.ts 在 target.switched 到达时清零旧目标 runRows
        currentRuns = []
        return fakeTarget.port.switchTarget(input)
      },
    }
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: targetPort,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
        reopen: async () => {},
        runs: {
          current: () => currentRuns,
          subscribe: (l) => { runListener = l },
        },
      },
    )

    // 先在原目标上推 revision=10
    const row1: RunRow = { session: 's-old', state: 'running', since: 1, startedAt: 1, workspace: ['/Users/mbp/local-repo'], holds: false }
    currentRuns = [row1]
    runListener?.([row1], 10)
    expect(shell.getView().runs).toEqual([row1])

    // 切到远端节点后，远端 revision 从 1 开始，必须被接受
    sendText(shell, '/target mac-mini /Users/mini/work/magic')
    await flushMicrotasks()
    expect(shell.getView().runs).toEqual([])
    const row2: RunRow = { session: 's-remote', state: 'running', since: 2, startedAt: 2, workspace: ['/Users/mini/work/magic'], holds: false }
    currentRuns = [row2]
    runListener?.([row2], 1)
    expect(shell.getView().runs).toEqual([row2])

    // 模拟 Engine 断连并 Ctrl+R 重连后 revision 归零（0）也必须被接受
    shell.disconnected('engine restarted')
    shell.key({ kind: 'ctrl+r' })
    await flushMicrotasks()
    const row3: RunRow = { session: 's-restarted', state: 'waiting', since: 3, startedAt: 3, workspace: ['/Users/mini/work/magic'], holds: false }
    currentRuns = [row3]
    runListener?.([row3], 0)
    expect(shell.getView().runs).toEqual([row3])

    shell.dispose()
  })

  test('P0-C3: 切换目标彻底清理旧节点/会话状态、同目标显式切换也重置、远端启动拉 model.list 并种子 modelChoice', async () => {
    const sent: Command[] = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
      },
    )

    // 污染本地会话与节点级状态
    emitEvent?.(event('session.state', {
      active: 'sess-local',
      sessions: [{ id: 'sess-local', title: '旧会话', at: 1, archived: false, workspace: ['/Users/mbp/local-repo'] }],
    }))
    emitEvent?.(event('model.catalog', {
      entries: [{ provider: 'local-p', cache: { snapshot: { provider: 'local-p', scope: 's', fetchedAt: 1, models: [{ id: 'm1', name: 'M1', limits: { maxInputTokens: 200_000 } }] } } }],
      configuredModels: { spell: { provider: 'local-p', model: 'm1' } },
      current: { choice: 'spell', provider: 'local-p', model: 'm1', protocol: 'chat-completions', endpoint: 'http://local' },
      currentInputBudget: 200_000,
    }))
    emitEvent?.(event('skills.catalog', { skills: [{ name: 'demo', description: 'd', path: '/a', label: 'demo' }], problems: [] } as never))
    emitEvent?.(event('mcp.catalog', { servers: [{ server: 's1', transport: 'stdio', state: { status: 'ready' }, tools: [], rejected: [] }] } as never))
    emitEvent?.(event('web.state', { provider: 'deepseek' } as never))
    emitEvent?.(event('goal.changed', { goal: { text: 'ship it', setAt: 1, status: 'active', elapsedMs: 0, activeSince: 1 } } as never))
    emitEvent?.(event('model.usage', { inputTokens: 12_345, outputTokens: 100 } as never))
    // 写入输入历史
    sendText(shell, '本地历史输入')
    expect(shell.getView().queued).toHaveLength(1)
    expect(shell.getView().sessionId).toBe('sess-local')

    sent.length = 0
    sendText(shell, '/target mac-mini /Users/mini/work/magic')
    await flushMicrotasks()

    const switched = shell.getView()
    expect(switched.sessionId).toBeNull()
    expect(switched.collaboration).toBeUndefined()
    expect(switched.inputMember).toBeUndefined()
    expect(switched.background).toBeUndefined()
    expect(switched.messages).toBeUndefined()
    expect(switched.queued).toEqual([])
    expect(switched.pendingInputs).toEqual([])
    expect(switched.goal).toBeNull()
    expect(switched.question).toBeNull()
    expect(switched.notice).toBeUndefined()
    expect(switched.escapes).toEqual([])
    expect(switched.skills).toBeNull()
    expect(switched.mcp).toBeNull()
    expect(switched.web).toBeNull()
    expect(switched.paths).toBeNull()
    expect(switched.models).toEqual([])
    expect(switched.vendors).toEqual([])
    expect(switched.modelCurrent).toBeNull()
    expect(switched.modelChoice).toBeNull()
    expect(switched.configuredModels).toEqual({})
    expect(switched.status.model).toBeNull()
    expect(switched.status.reasoning).toBeNull()
    expect(switched.status.window).toBeNull()
    expect(switched.status.usage).toBeNull()
    expect(switched.status.session).toBeNull()
    expect(switched.status.amount).toBeNull()
    expect(sent.some((c) => c.type === 'model.list')).toBe(true)
    expect(sent.some((c) => c.type === 'git.refresh')).toBe(true)

    // 历史记录也已清空：按 ↑ 不召回旧输入
    shell.key(UP)
    expect(shell.getView().draft).toBe('')

    // 同目标显式切换 (/target mac-mini /Users/mini/work/magic) 仍必须重置当前会话与页号
    emitEvent?.(event('session.state', {
      active: 'sess-remote-1',
      sessions: [{ id: 'sess-remote-1', title: '远端旧会话', at: 2, archived: false, workspace: ['/Users/mini/work/magic'] }],
    }))
    const pageBefore = shell.getView().page
    expect(shell.getView().sessionId).toBe('sess-remote-1')
    sendText(shell, '/target mac-mini /Users/mini/work/magic')
    await flushMicrotasks()
    expect(shell.getView().sessionId).toBeNull()
    expect(shell.getView().page).toBe(pageBefore + 1)
    shell.dispose()

    // 远端启动时主动发 model.list 并按 initialTargetContext.model.choice 种子 modelChoice 与状态栏模型
    const remoteSent: Command[] = []
    const remoteBootCtx: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
      model: { choice: 'spell', provider: 'p-remote', model: 'm-remote' },
    }
    const remoteShell = createShell(
      { send: (cmd) => { remoteSent.push(cmd) }, subscribe: () => () => {} },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: makeFakeTargetPort(remoteBootCtx).port,
        targetContext: remoteBootCtx,
        magicBase: '/tmp/mbp/.magic',
      },
    )
    expect(remoteSent.some((c) => c.type === 'model.list')).toBe(true)
    expect(remoteShell.getView().modelChoice).toEqual({ choice: 'spell' })
    expect(remoteShell.getView().status.model).toBe('Spell')
    remoteShell.dispose()
  })

  test('P0-C4: 自定义路径 prompt 在 switchTarget 失败时不僵尸、防双击 Enter、Esc 取消不误切', async () => {
    let resolveValidate: ((res: { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly error: string }) => void) | undefined
    let validateCount = 0
    let switchCount = 0
    let failSwitchOnce = true

    const customPort: TargetPort = {
      currentContext: () => localContext,
      currentStatus: () => undefined,
      subscribeContext: () => () => {},
      subscribeStatus: () => () => {},
      listWorkspaces: async () => ({ ok: true, workspaces: [{ path: '/Users/mini/work/magic', label: 'magic', source: 'recent' }] }),
      validateWorkspace: async () => {
        validateCount += 1
        return new Promise((resolve) => { resolveValidate = resolve })
      },
      switchTarget: async (input) => {
        switchCount += 1
        if (failSwitchOnce) {
          failSwitchOnce = false
          return { ok: false, error: '远端执行器繁忙' }
        }
        return {
          ok: true,
          context: {
            origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
            workspace: [input.workspace ?? '/Users/mini/work/retry'],
            projectRules: [],
          },
        }
      },
    }

    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      { cluster: makeFakeClusterPort(sampleProjection).port, target: customPort, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
    )

    sendText(shell, '/target mac-mini')
    await flushMicrotasks()
    shell.key(DOWN)
    shell.key(ENTER) // 打开自定义路径 prompt
    expect(shell.getView().dock.kind).toBe('prompt')

    // 1) 输入路径后连按两次 Enter，只发起一次 validateWorkspace
    shell.key({ kind: 'paste', text: '/Users/mini/first' })
    shell.key(ENTER)
    shell.key(ENTER)
    expect(validateCount).toBe(1)

    // 2) validate 在途时按 Esc 取消；随后 validate 返回时不得调用 switchTarget
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('picker')
    resolveValidate?.({ ok: true, resolvedPath: '/Users/mini/first' })
    await flushMicrotasks()
    expect(switchCount).toBe(0)

    // 3) 再次打开 custom prompt；validate 成功但 switchTarget 失败 -> prompt 保持打开且仍可编辑重试（不僵尸）
    shell.key(ENTER)
    expect(shell.getView().dock.kind).toBe('prompt')
    shell.key({ kind: 'paste', text: '/Users/mini/retry' })
    shell.key(ENTER)
    resolveValidate?.({ ok: true, resolvedPath: '/Users/mini/retry' })
    await flushMicrotasks()
    expect(switchCount).toBe(1)
    expect(shell.getView().dock.kind).toBe('prompt')
    expect(shell.getView().toast?.message).toContain('远端执行器繁忙')

    // 确认不是僵尸 prompt：可以继续编辑字符并再次回车成功切换
    shell.key({ kind: 'char', char: '2' })
    const promptDock = shell.getView().dock
    expect(promptDock.kind).toBe('prompt')
    if (promptDock.kind === 'prompt') {
      expect(promptDock.prompt.display).toBe('/Users/mini/retry2')
    }
    shell.key(ENTER)
    resolveValidate?.({ ok: true, resolvedPath: '/Users/mini/retry2' })
    await flushMicrotasks()
    expect(switchCount).toBe(2)
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().targetContext?.workspace).toEqual(['/Users/mini/retry2'])

    shell.dispose()
  })

  test('P0-C5: exitNote 远端会话省略 cd 且携带 --node，本机会话优先用切换后的工作区', async () => {
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/stale-initial'],
      },
    )

    // 切到远端会话
    sendText(shell, '/target mac-mini /Users/mini/work/magic')
    await flushMicrotasks()
    emitEvent?.(event('session.state', {
      active: 'sess-remote-99',
      sessions: [{ id: 'sess-remote-99', title: '远端会话', at: 1, archived: false, workspace: ['/Users/mini/work/magic'] }],
    }))
    const remoteNote = shell.exitNote()
    expect(remoteNote).not.toBeNull()
    expect(remoteNote).not.toContain('cd --')
    expect(remoteNote).toContain(`magic --node '${NODE_B}' resume 'sess-remote-99'`)

    // 切回本机的新工作区（与 stale-initial 不同），catalog 中无 workspace 时优先用 targetContext.workspace[0]
    sendText(shell, '/target local /Users/mbp/fresh-local')
    await flushMicrotasks()
    emitEvent?.(event('session.state', {
      active: 'sess-local-88',
      sessions: [{ id: 'sess-local-88', title: '本机会话', at: 2, archived: false }],
    }))
    const localNote = shell.exitNote()
    expect(localNote).toContain("cd -- '/Users/mbp/fresh-local' && ")
    expect(localNote).not.toContain('stale-initial')
    expect(localNote).not.toContain('--node')

    shell.dispose()
  })

  test('P0-C6: 远端离线时保留草稿不进队列、slash 快速失败不挂 Loading、Ctrl+R 触发节点重连、中途断线停转并恢复刷新', async () => {
    const sent: Command[] = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeCluster = makeFakeClusterPort(sampleProjection)
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: fakeCluster.port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        reopen: async () => {},
      },
    )

    // 先进入运行中轮次
    emitEvent?.(event('session.state', {
      active: 'sess-r1',
      sessions: [{ id: 'sess-r1', title: '远端任务', at: 1, archived: false, workspace: ['/Users/mini/work/magic'] }],
    }, { session: 'sess-r1' }))
    emitEvent?.(event('turn.start', { turn: 1 } as never, { session: 'sess-r1' }))
    emitEvent?.(event('agent.state', { state: 'thinking' } as never, { session: 'sess-r1' }))
    expect(shell.getView().round?.end).toBeNull()

    // 远端中途离线：停止活动态 spinner，ActivityBar 不再渲染旋转器而展示未确认态
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '心跳超时' })
    expect(isTargetOffline(shell.getView())).toBe(true)
    expect(shell.getView().status.state).toBe('idle')
    const actOut = (() => {
      const stdout = new PassThrough() as unknown as NodeJS.WriteStream & { columns: number; rows: number }
      stdout.columns = 100
      stdout.rows = 10
      let output = ''
      stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
      const inst = render(
        h(ThemeProvider, { theme: resolveTheme({ mode: 'dark' }), children: h(ActivityBar, { view: shell.getView(), columns: 100 }) }),
        { stdout, stdin: new PassThrough() as unknown as NodeJS.ReadStream, patchConsole: false },
      )
      inst.unmount()
      return stripAnsi(output)
    })()
    expect(actOut).toContain('turn status unconfirmed')
    expect(actOut).not.toContain('Thinking…')

    // 1) 普通输入：保留草稿、不入队、不发 input.submit、弹警告 toast
    sent.length = 0
    sendText(shell, '重要草稿内容')
    expect(shell.getView().draft).toBe('重要草稿内容')
    expect(shell.getView().queued).toEqual([])
    expect(sent).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')

    // 清空草稿以测试各远端 slash 命令在远端离线时快速失败、不卡 Loading…
    shell.key({ kind: 'ctrl+c' })
    for (const cmd of ['/model', '/resume', '/compact', '/mcp', '/skills', '/memory', '/wt', '/ps']) {
      sent.length = 0
      sendText(shell, cmd)
      expect(shell.getView().loading).toBeNull()
      expect(shell.getView().toast?.tone).toBe('warn')
      expect(shell.getView().draft).toBe(cmd)
      expect(sent).toEqual([])
      shell.key({ kind: 'ctrl+c' })
    }

    // /config 仍可在远端离线时立即打开并修改本机偏好，远端项提示离线且不发 RPC
    sent.length = 0
    sendText(shell, '/config')
    expect(shell.getView().loading).toBeNull()
    expect(shell.getView().draft).toBe('')
    const cfgDock = shell.getView().dock
    expect(cfgDock.kind).toBe('picker')
    if (cfgDock.kind === 'picker') {
      expect(cfgDock.picker.source).toBe('config')
    }
    expect(sent).toEqual([])
    const moveToConfigRow = (value: string) => {
      const dock = shell.getView().dock
      if (dock.kind !== 'picker') throw new Error('expected config picker')
      const idx = dock.picker.rows.findIndex((row) => row.value === value)
      expect(idx).toBeGreaterThan(-1)
      for (;;) {
        const cur = shell.getView().dock
        if (cur.kind !== 'picker' || cur.picker.selected === idx) break
        shell.key({ kind: 'down' })
      }
    }
    for (const remoteItem of ['model', 'mcp', 'web']) {
      sent.length = 0
      moveToConfigRow(remoteItem)
      shell.key({ kind: 'enter' })
      expect(shell.getView().toast?.tone).toBe('warn')
      const afterDock = shell.getView().dock
      expect(afterDock.kind).toBe('picker')
      if (afterDock.kind === 'picker') {
        expect(afterDock.picker.source).toBe('config')
      }
      expect(sent).toEqual([])
    }
    moveToConfigRow('inputMode')
    shell.key({ kind: 'enter' })
    await flushMicrotasks()
    expect(shell.getView().inputMode).toBe('insert')
    expect(sent).toEqual([])
    shell.key({ kind: 'escape' })

    // 2) Ctrl+R 触发 cluster.applyAction({ type: 'reconnect', nodeId }) 且不谎称 "Magic Code 已连接"
    fakeCluster.actions.length = 0
    shell.key({ kind: 'ctrl+r' })
    await flushMicrotasks()
    expect(fakeCluster.actions).toEqual([{ type: 'reconnect', nodeId: NODE_B }])
    expect(shell.getView().settled.some((r) => r.kind === 'receipt' && r.text.includes('Magic Code 已连接'))).toBe(false)
    expect(shell.getView().toast?.message).toContain('重连')

    // 3) 恢复在线时自动刷新 session.list / history.read / model.list / git.refresh
    sent.length = 0
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    expect(sent.some((c) => c.type === 'session.list')).toBe(true)
    expect(sent.some((c) => c.type === 'history.read')).toBe(true)
    expect(sent.some((c) => c.type === 'model.list')).toBe(true)
    expect(sent.some((c) => c.type === 'git.refresh')).toBe(true)

    shell.dispose()
  })

  test('P1: 60 列窄终端超长远端节点名 StatusBar 永不折行且按 16 列裁短', () => {
    const view = createView({
      workspace: 'very-long-workspace-name',
      targetContext: {
        origin: {
          nodeId: NODE_B,
          nodeName: 'super-long-remote-mac-studio-cluster-node',
          dataLocation: '/Users/mini/.magic',
          serviceInstance: 'inst-b',
          isRemote: true,
        },
        workspace: ['/Users/mini/very-long-workspace-name'],
        projectRules: [],
      },
      targetStatus: {
        nodeId: NODE_B,
        nodeName: 'super-long-remote-mac-studio-cluster-node',
        state: 'reconnecting',
      },
    })
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream & { columns: number; rows: number }
    stdout.columns = 60
    stdout.rows = 10
    let output = ''
    stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
    const inst = render(
      h(ThemeProvider, {
        theme: resolveTheme({ mode: 'dark' }),
        children: h(StatusBar, {
          status: { ...view.status, state: 'working', session: '很长很长的中文会话标题测试折行', model: 'Spell', reasoning: 'high', usage: 100_000, window: 200_000 },
          columns: 60,
          cells: ['session', 'branch', 'model', 'reasoning', 'context', 'workspace'],
          color: true,
          workspace: view.workspace,
          branch: 'feat/cross-node',
          targetContext: view.targetContext,
          targetStatus: view.targetStatus,
        }),
      }),
      { stdout, stdin: new PassThrough() as unknown as NodeJS.ReadStream, patchConsole: false },
    )
    inst.unmount()
    const nonEmpty = stripAnsi(output).split('\n').filter((line) => line.trim() !== '')
    expect(nonEmpty).toHaveLength(1)
    expect(nonEmpty[0]).toContain('…')
    expect(nonEmpty[0]).toContain('重连中')
    expect(nonEmpty[0]).not.toContain('super-long-remote-mac-studio-cluster-node')
  })

  test('P1: 含空格节点名解析、Entry 离线守卫保留草稿、节点列表实时刷新、TargetOverlay 详情与当前徽标', async () => {
    const spacedProjection: ClusterProjection = {
      ...sampleProjection,
      peers: [
        {
          nodeId: NODE_B,
          name: 'mac-mini',
          label: 'Home Mini',
          paired: true,
          enabled: true,
          state: 'online',
          endpoint: '192.168.1.20:47471',
          summary: { nodeId: NODE_B, name: 'mac-mini', dataLocation: '/m', softwareVersion: '0.3.0+202612210623', clusterProtocol: 'magic-cluster.v1' },
        },
      ],
    }
    const fakeCluster = makeFakeClusterPort(spacedProjection)
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      { cluster: fakeCluster.port, target: fakeTarget.port, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
    )

    // 1) 含空格节点名直达切换 + 前导空格命令
    sendText(shell, '  /target Home Mini /Users/mini/work/api')
    await flushMicrotasks()
    expect(fakeTarget.switchCalls.at(-1)).toEqual({ nodeId: NODE_B, workspace: '/Users/mini/work/api', mode: 'new' })

    // 2) 打开 /target 面板，验证渲染「当前」徽标和焦点详情，并通过 cluster.subscribe 实时刷新
    sendText(shell, '/target')
    await flushMicrotasks()
    const renderedOverlay = renderOnce(shell.getView(), 100)
    expect(renderedOverlay).toContain('当前')
    expect(renderedOverlay).toContain('本机节点')

    // 移动焦点到远端节点，验证焦点行详情（节点 ID / 接入地址 / 版本格式）显示
    shell.key(DOWN)
    const focusedOverlay = renderOnce(shell.getView(), 100)
    expect(focusedOverlay).toContain('192.168.1.20:47471')
    expect(focusedOverlay).toContain('v0.3.0 · 在线')
    expect(focusedOverlay).toContain('引擎版本：0.3.0 (202612210623)')

    // 集群推送新上线节点，打开中的 target-node 面板自动刷新
    fakeCluster.emit({
      ...spacedProjection,
      peers: [
        ...spacedProjection.peers,
        { nodeId: NODE_D, name: 'new-studio', paired: true, enabled: true, state: 'online', endpoint: '10.0.0.5:47471' },
      ],
    })
    const refreshedDock = shell.getView().dock
    expect(refreshedDock.kind).toBe('picker')
    if (refreshedDock.kind === 'picker') {
      expect(refreshedDock.picker.rows.map((r) => r.value)).toContain(`peer:${NODE_D}`)
    }
    shell.key(ESC)

    // 3) Entry 自身离线时执行 /target 不清草稿并给出提示
    shell.disconnected('entry gone')
    sendText(shell, '/target local')
    expect(shell.getView().draft).toBe('/target local')
    expect(shell.getView().toast?.message).toContain('Engine 未连接')

    shell.dispose()
  })

  test('P1: 动态工作区/远端 dataDir 隔离、页签前缀、/status 链路状态、statusSlice 同步、命令历史与归档屏 /target', async () => {
    const writes: string[] = []
    const titleTab = createSessionTitleTab({ write: (text) => writes.push(text) })
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        magicBase: '/Users/mbp/.magic',
        dataDir: '/Users/mbp/.magic',
        home: '/Users/mbp',
        workspaceRoots: ['/Users/mbp/local-repo'],
        evidencePaths: ['/Users/mbp/.magic/logs/manager.log'],
        sessionTitleTab: titleTab,
      },
    )

    // /target 与 /cluster 写入命令历史，可按 ↑ 召回
    sendText(shell, '/target status')
    shell.key(UP)
    expect(shell.getView().draft).toBe('/target status')
    shell.key(DOWN)
    expect(shell.getView().draft).toBe('')
    sendText(shell, '/cluster status')
    shell.key(UP)
    expect(shell.getView().draft).toBe('/cluster status')
    shell.key(DOWN)

    // 切到远端节点后验证页签 [mac-mini] 前缀、/status 链路状态、statusSlice 变化与 /config 隔离本机 dataDir/home/evidence
    const sliceBefore = selectStatusSlice(shell.getView())
    sendText(shell, '/target mac-mini /Users/mbp/same-name-remote-path')
    await flushMicrotasks()
    const sliceAfter = selectStatusSlice(shell.getView())
    expect(statusSliceEqual(sliceBefore, sliceAfter)).toBe(false)
    expect(writes.at(-1)).toContain('[mac-mini]')

    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '重连第 1 次' })
    const sliceReconnecting = selectStatusSlice(shell.getView())
    expect(statusSliceEqual(sliceAfter, sliceReconnecting)).toBe(false)

    const status = statusRows(shell.getView(), ['/Users/mbp/local-repo'])
    expect(status.find((r) => r.value === 'target-status')?.meta).toContain('断线重连中')

    // 恢复在线并打开 /config -> 验证远端路径不被 MBP 的 home 缩成 ~/，也不显示 MBP 本地 dataDir 与本地日志路径
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    sendText(shell, '/config')
    emitEvent?.(event('model.catalog', { entries: [], configuredModels: {} }))
    emitEvent?.(event('mcp.catalog', { servers: [] } as never))
    emitEvent?.(event('web.state', {} as never))
    const cfgDock = shell.getView().dock
    expect(cfgDock.kind).toBe('picker')
    if (cfgDock.kind === 'picker') {
      const pathsRow = cfgDock.picker.rows.find((r) => r.value === 'paths')
      expect(pathsRow?.meta).toContain('远端节点（mac-mini）')
      expect(pathsRow?.meta).not.toContain('~/same-name-remote-path')
      expect(pathsRow?.meta).toContain('/Users/mbp/same-name-remote-path')
      expect(pathsRow?.meta).not.toContain('/Users/mbp/.magic')
      // 进入 paths-info 确认不泄漏 MBP 本地 evidencePaths
      const pathsIdx = cfgDock.picker.rows.findIndex((r) => r.value === 'paths')
      for (let i = 0; i < pathsIdx; i += 1) shell.key(DOWN)
      shell.key(ENTER)
      const infoDock = shell.getView().dock
      expect(infoDock.kind).toBe('picker')
      if (infoDock.kind === 'picker') {
        const joined = (infoDock.picker.detail ?? []).join('\n')
        expect(joined).toContain('远端节点（mac-mini）')
        expect(joined).not.toContain('/Users/mbp/.magic/logs/manager.log')
      }
      shell.key(ESC)
      shell.key(ESC)
    }

    // 归档会话屏允许执行 /target 打开目标切换面板
    emitEvent?.(event('session.state', {
      active: 'sess-archived',
      sessions: [{ id: 'sess-archived', title: '已归档会话', at: 3, archived: true }],
    }))
    expect(shell.getView().archived).toBe(true)
    shell.key({ kind: 'char', char: '/target' })
    shell.key(ENTER)
    await flushMicrotasks()
    expect(resolveActiveOverlay(shell.getView())?.kind).toBe('target')

    shell.dispose()
  })

  test('C-P0-1: 远端会话管理中离线不锁死键盘；中途离线清除 ◆ Waiting、支持 Ctrl+C / /exit / 停止并退出 且 Esc 不发 stop', async () => {
    const sent: Command[] = []
    const stops: Array<{ readonly session: string; readonly scope: string }> = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    let runListener: ((rows: readonly RunRow[], revision?: number) => void) | undefined
    let questionListener: ((ev: Parameters<NonNullable<Parameters<typeof createShell>[1]['question']>['subscribe']>[0] extends (e: infer E) => void ? E : never) => void) | undefined

    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        runs: { current: () => [], subscribe: (l) => { runListener = l } },
        stop: (session, scope) => { stops.push({ session, scope }) },
        question: {
          subscribe: (l) => { questionListener = l },
          answer: () => {},
        },
      },
    )

    // 1) 发起会话改名使 managementPending='session.rename'、flash='正在保存…'
    emitEvent?.(event('session.state', {
      active: 'sess-r1',
      sessions: [{ id: 'sess-r1', title: '旧名', at: 1, archived: false, canArchive: true, workspace: ['/Users/mini/work/magic'] }],
    }, { session: 'sess-r1' }))
    sendText(shell, '/resume')
    emitEvent?.(event('session.state', {
      active: 'sess-r1',
      sessions: [{ id: 'sess-r1', title: '旧名', at: 1, archived: false, canArchive: true, workspace: ['/Users/mini/work/magic'] }],
    }, { session: 'sess-r1' }))
    shell.key({ kind: 'ctrl+g' }) // 打开 session-actions
    shell.key(DOWN) // 选中「改名」
    shell.key(ENTER) // 打开重命名 prompt
    expect(shell.getView().dock.kind).toBe('prompt')
    shell.key({ kind: 'char', char: '2' })
    shell.key(ENTER) // 置 managementPending='session.rename' & flash='正在保存…'
    expect(shell.getView().flash).toBe('正在保存…')
    // 此时输入被 managementPending 锁住
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('prompt')

    // 远端进入 reconnecting -> 必须清掉 managementPending 与 flash，键盘立刻恢复响应
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '心跳超时' })
    expect(shell.getView().flash).toBeNull()
    // 离线态再按 Enter 提交重命名应快速警告而不重新锁死
    sent.length = 0
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().flash).toBeNull()
    expect(shell.getView().toast?.tone).toBe('warn')
    // 按 Esc 能顺畅逐层关闭 prompt -> session-actions -> session -> input，随后可正常敲 /target
    shell.key(ESC)
    shell.key(ESC)
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')
    sendText(shell, '/target')
    await flushMicrotasks()
    expect(resolveActiveOverlay(shell.getView())?.kind).toBe('target')
    shell.key(ESC)

    // 2) 恢复在线并进入 ◆ Waiting（协作成员 pendingDecisions > 0 + choice-input question + 运行中工具）
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    emitEvent?.(event('turn.start', { turn: 1 } as never, { session: 'sess-r1' }))
    emitEvent?.(event('tool.call', { callId: 'c1', name: 'exec', args: { cmd: 'sleep 10' } } as never, { session: 'sess-r1' }))
    emitEvent?.(event('collaboration.view', {
      originSession: 'sess-r1',
      collabId: 'col-1',
      tasks: [],
      messages: [],
      members: [{
        member: {
          collabId: 'col-1',
          name: 'coordinator',
          sessionId: 'sess-r1',
          state: 'waiting',
          workspaceMode: 'inherit',
          readonly: false,
          readSeq: 0,
          lastPostSeq: 0,
          updatedAt: 0,
        },
        merged: { state: 'waiting' },
      }],
    }, { session: 'sess-r1' }))
    questionListener?.({
      kind: 'request',
      question: {
        kind: 'choice-input',
        requestId: 'q-1',
        session: 'sess-r1',
        title: '确认方案',
        summary: ['是否继续？'],
        approveLabel: '同意开始执行',
        feedbackLabel: '提出调整建议',
      },
    })
    runListener?.([{ session: 'sess-r1', state: 'waiting', since: 1, startedAt: 1, workspace: ['/Users/mini/work/magic'], holds: true }], 1)
    expect(shell.getView().question).not.toBeNull()
    expect(renderOnce(shell.getView(), 120)).toContain('Waiting')

    // 远端中途离线：必须清除 question、复位到 idle，StatusBar 不再卡在 ◆ Waiting
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端退出' })
    expect(shell.getView().status.state).toBe('idle')
    expect(shell.getView().question).toBeNull()
    const renderedStatus = renderOnce(shell.getView(), 120)
    expect(renderedStatus).not.toContain('Waiting')

    // Esc 不应向离线远端发送无用 stop 帧
    stops.length = 0
    shell.key(ESC)
    expect(stops).toEqual([])

    // Ctrl+C 两次应走空闲退出路径（exitArmed -> exit: true），不再打开三选菜单卡死
    expect(shell.key({ kind: 'ctrl+c' }).exit).toBe(false)
    expect(shell.getView().exitArmed).toBe(true)
    expect(shell.key({ kind: 'ctrl+c' }).exit).toBe(true)

    // /exit 应直接退出（exit: true），不再打开三选菜单
    shell.key({ kind: 'paste', text: '/exit' })
    expect(shell.key(ENTER).exit).toBe(true)

    // 3) 若用户已在断线前点击「停止并退出」（exitWait 挂起），远端中途断线时应立即 cleanly 退出（leaving: true）
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    emitEvent?.(event('agent.state', { state: 'thinking' } as never, { session: 'sess-r1' }))
    runListener?.([{ session: 'sess-r1', state: 'running', since: 2, startedAt: 2, workspace: ['/Users/mini/work/magic'], holds: true }], 2)
    shell.key({ kind: 'ctrl+c' }) // 打开三选菜单
    shell.key(DOWN)
    shell.key(DOWN)
    shell.key(ENTER) // 选「停止并退出」-> 挂 exitWait
    expect(shell.getView().leaving).toBe(false)
    expect(stops.length).toBeGreaterThanOrEqual(1)
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '对端崩溃' })
    expect(shell.getView().leaving).toBe(true)

    shell.dispose()

    // 4) 若三选菜单已在断线前打开，随后远端离线，此时选择「停止并退出」也应干净退出（不发 stop）
    const stops2: Array<{ readonly session: string; readonly scope: string }> = []
    let emitEvent2: ((ev: KernelEvent) => void) | undefined
    const fakeTarget2 = makeFakeTargetPort(remoteContext)
    const shell2 = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent2 = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget2.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        stop: (session, scope) => { stops2.push({ session, scope }) },
      },
    )
    emitEvent2?.(event('session.state', {
      active: 'sess-r2',
      sessions: [{ id: 'sess-r2', title: '任务二', at: 1, archived: false }],
    }, { session: 'sess-r2' }))
    emitEvent2?.(event('turn.start', { turn: 1 } as never, { session: 'sess-r2' }))
    emitEvent2?.(event('agent.state', { state: 'thinking' } as never, { session: 'sess-r2' }))
    shell2.key({ kind: 'ctrl+c' }) // 打开三选菜单
    fakeTarget2.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '断开' })
    shell2.key(DOWN)
    shell2.key(DOWN)
    shell2.key(ENTER) // 选「停止并退出」
    expect(stops2).toEqual([])
    expect(shell2.getView().leaving).toBe(true)
    shell2.dispose()
  })

  test('C-P0-2: 自定义路径 prompt 光标 ←/→ 不取消提交；switchTarget 提交后按 Esc/编辑仍同步收口 UI；切目标中再按 Enter 给提示；被动切目标清残留 overlay', async () => {
    let resolveValidate: ((res: { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false; readonly error: string }) => void) | undefined
    let resolveSwitch: ((res: { readonly ok: true; readonly context: WorkContextSnapshot } | { readonly ok: false; readonly error: string }) => void) | undefined
    let ctxListener: ((ctx: WorkContextSnapshot) => void) | undefined
    let validateCalls = 0
    let switchCalls = 0
    let currentCtx = localContext

    const controlledPort: TargetPort = {
      currentContext: () => currentCtx,
      currentStatus: () => undefined,
      subscribeContext: (l) => { ctxListener = l; return () => { ctxListener = undefined } },
      subscribeStatus: () => () => {},
      listWorkspaces: async () => ({ ok: true, workspaces: [{ path: '/Users/mini/work/magic', label: 'magic', source: 'recent' }] }),
      validateWorkspace: async () => {
        validateCalls += 1
        return new Promise((resolve) => { resolveValidate = resolve })
      },
      switchTarget: async () => {
        switchCalls += 1
        return new Promise((resolve) => { resolveSwitch = resolve })
      },
    }

    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      { cluster: makeFakeClusterPort(sampleProjection).port, target: controlledPort, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
    )

    // 1) 光标 ←/→ 移动不得触发 change 取消校验/提交
    sendText(shell, '/target mac-mini')
    await flushMicrotasks()
    shell.key(DOWN)
    shell.key(ENTER) // 打开 custom prompt
    shell.key({ kind: 'paste', text: '/Users/mini/cursor-ok' })
    shell.key(ENTER)
    expect(validateCalls).toBe(1)
    shell.key(LEFT)
    shell.key({ kind: 'right' })
    resolveValidate?.({ ok: true, resolvedPath: '/Users/mini/cursor-ok' })
    await flushMicrotasks()
    expect(switchCalls).toBe(1)

    // 2) switchTarget 在途（已提交至 Engine）时再按 Enter 应弹「正在切换工作目标，请稍候…」提示而非静默无反馈
    shell.key({ kind: 'char', char: 'x' }) // 即使编辑文本，switchInFlight 期间再按 Enter 仍应明确提示
    shell.key(ENTER)
    expect(shell.getView().toast).toMatchObject({ message: '正在切换工作目标，请稍候…', tone: 'info' })
    expect(validateCalls).toBe(1)

    // 3) switchTarget WAN RTT 期间用户按 Esc 退回 picker，随后 switchTarget 返回 { ok: true } 仍必须同步收口 UI，绝不前后端失步
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('picker')
    const committedCtx: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/cursor-ok'],
      projectRules: [],
    }
    currentCtx = committedCtx
    resolveSwitch?.({ ok: true, context: committedCtx })
    await flushMicrotasks()
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().targetContext).toEqual(committedCtx)
    expect(shell.getView().workspace).toBe('cursor-ok')

    // 4) 被动 subscribeContext 在 target-* / custom prompt 打开时到达：必须清掉残留 overlay，不能空 layers 卡在屏上
    sendText(shell, '/target mac-mini')
    await flushMicrotasks()
    shell.key(DOWN)
    shell.key(ENTER)
    expect(shell.getView().dock.kind).toBe('prompt')
    const passiveLocalCtx: WorkContextSnapshot = {
      origin: { nodeId: NODE_A, nodeName: 'macbook-pro', dataLocation: '/Users/mbp/.magic', serviceInstance: 'inst-a', isRemote: false },
      workspace: ['/Users/mbp/passive-target'],
      projectRules: [],
    }
    currentCtx = passiveLocalCtx
    ctxListener?.(passiveLocalCtx)
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().targetContext).toEqual(passiveLocalCtx)

    shell.dispose()
  })

  test('C-P1-1: 同目标 /target 切换不再将新目标刚到达的 view.runs 抹成 []', async () => {
    let runListener: ((rows: readonly RunRow[], revision?: number) => void) | undefined
    const activeRow: RunRow = { session: 's-active', state: 'running', since: 10, startedAt: 10, workspace: ['/Users/mbp/local-repo'], holds: true }
    let currentRuns: readonly RunRow[] = [activeRow]
    let ctxListener: ((ctx: WorkContextSnapshot) => void) | undefined

    const sameTargetPort: TargetPort = {
      currentContext: () => localContext,
      currentStatus: () => undefined,
      subscribeContext: (l) => { ctxListener = l; return () => { ctxListener = undefined } },
      subscribeStatus: () => () => {},
      listWorkspaces: async () => ({ ok: true, workspaces: [] }),
      validateWorkspace: async (p) => ({ ok: true, resolvedPath: p }),
      switchTarget: async () => {
        // 复现真实链路时序：服务端先发 target.switched（同目标）+ runs，随后 switchTarget Promise resolve 触发 applyTargetContext(ctx, true)
        ctxListener?.(localContext)
        currentRuns = [activeRow]
        runListener?.([activeRow], 5)
        return { ok: true, context: localContext }
      },
    }

    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: sameTargetPort,
        targetContext: localContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
        runs: { current: () => currentRuns, subscribe: (l) => { runListener = l } },
      },
    )

    sendText(shell, '/target local /Users/mbp/local-repo')
    await flushMicrotasks()
    expect(shell.getView().runs).toEqual([activeRow])

    // 同时确认 runRevisionSeen 已复位为 -1，后续更小 revision (1) 也能正常更新
    const updatedRow: RunRow = { ...activeRow, state: 'waiting' }
    currentRuns = [updatedRow]
    runListener?.([updatedRow], 1)
    expect(shell.getView().runs).toEqual([updatedRow])

    shell.dispose()
  })

  test('C-P1-4: 远端离线还回未 ack 队列到草稿、守卫 @ 路径补全、守卫归档只读提示与已打开 /config 远端下钻', async () => {
    const sent: Command[] = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    // 1) 提交一条未 ack 输入进 queued，随后远端进入 reconnecting -> 必须自动还回 draft 并清空未 ack 队列
    sendText(shell, '尚未被远端确认的消息')
    expect(shell.getView().queued).toHaveLength(1)
    expect(shell.getView().draft).toBe('')
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '断链' })
    expect(shell.getView().queued).toEqual([])
    expect(shell.getView().draft).toBe('尚未被远端确认的消息')

    // 2) 远端离线时在草稿里输入 @foo 不打开 paths picker，也不发 paths.list / session.references
    sent.length = 0
    shell.key({ kind: 'ctrl+c' }) // 清草稿
    shell.key({ kind: 'char', char: '@' })
    shell.key({ kind: 'char', char: 'f' })
    shell.key({ kind: 'char', char: 'o' })
    shell.key({ kind: 'char', char: 'o' })
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().draft).toBe('@foo')
    expect(sent.filter((c) => c.type === 'paths.list' || c.type === 'session.references')).toEqual([])

    // 2b) 在线打开 @ paths picker 后远端离线：继续输入应收起 picker、保留草稿且不再发 paths.list / session.references
    shell.key({ kind: 'ctrl+c' })
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    shell.key({ kind: 'char', char: '@' })
    expect(shell.getView().dock.kind).toBe('picker')
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '断开' })
    sent.length = 0
    shell.key({ kind: 'char', char: 'a' })
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().draft).toBe('@a')
    expect(sent.filter((c) => c.type === 'paths.list' || c.type === 'session.references')).toEqual([])

    // 3) 已打开 /config 后远端离线：点击「模型与连接」「外部工具」「网页查询与搜索」快速警告，不压重复层、不发 RPC、不滞留 waiting
    shell.key({ kind: 'ctrl+c' })
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    sendText(shell, '/config')
    emitEvent?.(event('model.catalog', { entries: [], configuredModels: {} }))
    emitEvent?.(event('mcp.catalog', { servers: [] } as never))
    emitEvent?.(event('web.state', {} as never))
    const cfgDock = shell.getView().dock
    expect(cfgDock.kind).toBe('picker')
    const cfgRows = cfgDock.kind === 'picker' ? cfgDock.picker.rows : []
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端离线' })
    for (const targetValue of ['model', 'mcp', 'web']) {
      sent.length = 0
      const idx = cfgRows.findIndex((r) => r.value === targetValue)
      expect(idx).toBeGreaterThanOrEqual(0)
      const curDock = shell.getView().dock
      const currentSelected = curDock.kind === 'picker' ? curDock.picker.selected : 0
      const delta = idx - currentSelected
      for (let i = 0; i < Math.abs(delta); i += 1) shell.key(delta > 0 ? DOWN : UP)
      shell.key(ENTER)
      expect(sent).toEqual([])
      expect(shell.getView().toast?.tone).toBe('warn')
      expect(shell.getView().dock.kind).toBe('picker')
    }
    // 未压重复层：单次 Esc 直接回到输入行
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')

    // 4) 归档会话屏在远端离线时：/resume 与 /memory 快速失败且不发 RPC，而 /target 与 /status 仍可用
    emitEvent?.(event('session.state', {
      active: 'sess-arch',
      sessions: [{ id: 'sess-arch', title: '归档远端', at: 1, archived: true }],
    }))
    expect(shell.getView().archived).toBe(true)
    for (const blocked of ['/resume', '/memory']) {
      sent.length = 0
      shell.key({ kind: 'char', char: blocked })
      shell.key(ENTER)
      expect(sent).toEqual([])
      expect(shell.getView().toast?.tone).toBe('warn')
      expect(shell.getView().dock.kind).toBe('input')
    }
    // 逃逸/本地命令 /status 与 /target 仍可正常工作
    shell.key({ kind: 'char', char: '/status' })
    shell.key(ENTER)
    expect(shell.getView().dock.kind).toBe('picker')
    shell.key(ESC)
    shell.key({ kind: 'char', char: '/target' })
    shell.key(ENTER)
    await flushMicrotasks()
    expect(resolveActiveOverlay(shell.getView())?.kind).toBe('target')

    shell.dispose()
  })

  test('C-P1-5: 切目标时取消旧节点在途的 300ms resumed 快照定时器，绝不向新目标注入旧行或工作态', async () => {
    let resumedListener: ((gen: number, snapshot: RunSnapshot) => void) | undefined
    const fakeTarget = makeFakeTargetPort(localContext)
    const shell = createShell(
      { send: () => {}, subscribe: () => () => {} },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: localContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
        resumed: {
          subscribe: (l) => { resumedListener = l },
        },
      },
    )

    await withFakeTimers(async (clock) => {
      // Node A 收到一份真实 RunSnapshot（启动 300ms RESUME_SETTLE_MS 定时器，若未取消将注入 assistant 行与 working 状态）
      const nodeASnapshot: RunSnapshot = {
        watermark: 42,
        turnOpen: true,
        text: '来自旧节点 A 的延迟快照内容',
        tools: [],
        model: 'M-A',
        window: 200_000,
      }
      resumedListener?.(1, nodeASnapshot)

      // 立即切换到 Node B
      sendText(shell, '/target mac-mini /Users/mini/work/magic')
      await clock.advance(10)
      expect(shell.getView().targetContext?.origin.nodeId).toBe(NODE_B)

      // 等待超过 300ms 的 RESUME_SETTLE_MS，验证 Node A 的快照未注入 Node B
      await clock.advance(360)
    })
    expect(shell.getView().rows).toEqual([])
    expect(shell.getView().status.state).toBe('idle')
    expect(shell.getView().status.model).toBeNull()
    expect(shell.getView().settled.some((r) => r.kind === 'assistant' && r.text.includes('旧节点 A'))).toBe(false)

    shell.dispose()
  })

  test('R3-C-P0-1: 远端离线与 /target 切目标释放 /model 保存锁与档位映射锁，且离线点击保存/映射/刷新快速失败不锁死', async () => {
    const sent: Command[] = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    const sampleCatalog = {
      stamp: 'stamp-1',
      entries: [{
        provider: 'custom-p',
        name: 'Custom P',
        baseURL: 'http://127.0.0.1:8080/v1',
        protocol: 'chat-completions',
        auth: 'none',
        cache: { snapshot: { provider: 'custom-p', scope: 's', fetchedAt: 1, models: [{ id: 'm-1', name: 'M1' }] } },
      }],
      configuredModels: { cantrip: { provider: 'custom-p', model: 'm-1' } },
      current: { choice: 'cantrip', provider: 'custom-p', model: 'm-1', protocol: 'chat-completions', endpoint: 'http://127.0.0.1:8080/v1' },
    }
    emitEvent?.(event('model.catalog', sampleCatalog as never))

    // 1) 在 /model manage -> 编辑连接 -> 点击「保存」置 savingEditor 后远端中途离线
    sendText(shell, '/model manage')
    emitEvent?.(event('provider.catalog', { entries: sampleCatalog.entries, vendors: [], stamp: 'stamp-1' } as never))
    shell.key(ENTER) // 进 provider-detail
    shell.key(ENTER) // 进 model-editor（「编辑连接」）
    const editorDock = shell.getView().dock
    expect(editorDock.kind).toBe('picker')
    const saveIdx = editorDock.kind === 'picker' ? editorDock.picker.rows.findIndex((r) => r.value === 'save') : -1
    expect(saveIdx).toBeGreaterThanOrEqual(0)
    for (let i = 0; i < saveIdx; i += 1) shell.key(DOWN)
    sent.length = 0
    shell.key(ENTER) // 触发 provider.save，置 savingEditor + held.pending
    expect(sent.some((c) => c.type === 'provider.save')).toBe(true)

    // 远端离线：必须释放 savingEditor 锁和 pending，且离线再次点击保存直接弹警告不发 RPC
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端断开' })
    sent.length = 0
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')

    // 恢复在线后再次点击保存必须能重新发出 provider.save（绝不被永久锁死在「上一笔保存尚未完成」）
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    sent.length = 0
    shell.key(ENTER)
    expect(sent.some((c) => c.type === 'provider.save')).toBe(true)
    // 结束本次编辑层
    emitEvent?.(event('provider.catalog', { entries: sampleCatalog.entries, vendors: [], stamp: 'stamp-2', saved: true, note: '已保存' } as never))
    shell.key(ESC)
    shell.key(ESC)
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')

    // 2) 进入 /config -> 模型与连接 -> 编辑 cantrip 映射 -> 选中模型置 mappingSave，随后不等待回执直接 /target local
    sendText(shell, '/config')
    emitEvent?.(event('model.catalog', sampleCatalog as never))
    emitEvent?.(event('mcp.catalog', { servers: [] } as never))
    emitEvent?.(event('web.state', {} as never))
    shell.key(ENTER) // 打开模型与连接（首行 model）
    emitEvent?.(event('model.catalog', sampleCatalog as never))
    const modelDock = shell.getView().dock
    expect(modelDock.kind).toBe('picker')
    const editCantripIdx = modelDock.kind === 'picker'
      ? modelDock.picker.rows.findIndex((r) => r.value === 'edit:cantrip')
      : -1
    expect(editCantripIdx).toBeGreaterThanOrEqual(0)
    const curSel = modelDock.kind === 'picker' ? modelDock.picker.selected : 0
    for (let i = 0; i < Math.abs(editCantripIdx - curSel); i += 1) shell.key(editCantripIdx > curSel ? DOWN : UP)
    shell.key(ENTER) // 进入 edit:cantrip 模型列表

    // 离线态点击映射行应快速警告且不发 model.configure、不锁 mappingSave
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '断链' })
    sent.length = 0
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')

    // 恢复在线，点击映射行发 model.configure（置 mappingSave），不等回执直接退回输入行并 /target local
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    sent.length = 0
    shell.key(ENTER)
    expect(sent.some((c) => c.type === 'model.configure')).toBe(true)
    shell.key(ESC)
    shell.key(ESC)
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')

    sendText(shell, '/target local')
    await flushMicrotasks()
    expect(shell.getView().targetContext?.origin.isRemote).toBe(false)

    // 切到本地后重新打开映射编辑并提交，必须能正常发出 model.configure（mappingSave 已随切目标释放）
    sendText(shell, '/config')
    emitEvent?.(event('model.catalog', sampleCatalog as never))
    emitEvent?.(event('mcp.catalog', { servers: [] } as never))
    emitEvent?.(event('web.state', {} as never))
    shell.key(ENTER)
    emitEvent?.(event('model.catalog', sampleCatalog as never))
    const localModelDock = shell.getView().dock
    const localEditIdx = localModelDock.kind === 'picker'
      ? localModelDock.picker.rows.findIndex((r) => r.value === 'edit:cantrip')
      : -1
    const localCurSel = localModelDock.kind === 'picker' ? localModelDock.picker.selected : 0
    for (let i = 0; i < Math.abs(localEditIdx - localCurSel); i += 1) shell.key(localEditIdx > localCurSel ? DOWN : UP)
    shell.key(ENTER)
    sent.length = 0
    shell.key(ENTER)
    expect(sent.some((c) => c.type === 'model.configure')).toBe(true)

    shell.dispose()
  })

  test('R3-C-P1-1: 归档会话只读提示提交 /cluster add 与 /cluster reset-pairing 后，新打开的 prompt 保持打开不被立即关掉', () => {
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const shell = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: makeFakeTargetPort(localContext).port,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
      },
    )

    emitEvent?.(event('session.state', {
      active: 'sess-arch-cluster',
      sessions: [{ id: 'sess-arch-cluster', title: '归档会话', at: 1, archived: true }],
    }))
    expect(shell.getView().archived).toBe(true)

    // /cluster add -> 打开添加节点 prompt 且不被 submitAsk 立即抹成 input
    shell.key({ kind: 'char', char: '/cluster add' })
    shell.key(ENTER)
    const addDock = shell.getView().dock
    expect(addDock.kind).toBe('prompt')
    if (addDock.kind === 'prompt') {
      expect(addDock.prompt.label).not.toBe('只读会话命令')
    }
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')

    // /cluster reset-pairing -> 打开重置配对确认 prompt 且保持打开
    shell.key({ kind: 'char', char: '/cluster reset-pairing' })
    shell.key(ENTER)
    const resetDock = shell.getView().dock
    expect(resetDock.kind).toBe('prompt')
    if (resetDock.kind === 'prompt') {
      expect(resetDock.prompt.label).not.toBe('只读会话命令')
    }
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')

    shell.dispose()
  })

  test('R3-C-P1-2: 远端断线时 waitsForSession==="background" 与已打开三选菜单中选「转到后台」均干净退出', () => {
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }

    // 1) sessionId 尚未认出时选「转到后台」（waitsForSession = 'background'），随后远端断线 -> leaving: true
    let emitEvent1: ((ev: KernelEvent) => void) | undefined
    const fakeTarget1 = makeFakeTargetPort(remoteContext)
    const shell1 = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent1 = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget1.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
      },
    )
    emitEvent1?.(event('turn.start', { turn: 1 } as never))
    expect(shell1.getView().sessionId).toBeNull()
    shell1.key({ kind: 'ctrl+c' }) // 打开三选菜单
    shell1.key(DOWN) // 选中「转到后台」
    shell1.key(ENTER) // 挂起 waitsForSession = 'background'
    expect(shell1.getView().leaving).toBe(false)
    fakeTarget1.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '断开' })
    expect(shell1.getView().leaving).toBe(true)
    shell1.dispose()

    // 2) 三选菜单已打开时远端离线，随后用户选择「转到后台」-> 关闭菜单并 leaving: true
    let emitEvent2: ((ev: KernelEvent) => void) | undefined
    const fakeTarget2 = makeFakeTargetPort(remoteContext)
    const shell2 = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent2 = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget2.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
      },
    )
    emitEvent2?.(event('session.state', {
      active: 'sess-bg-2',
      sessions: [{ id: 'sess-bg-2', title: '后台任务', at: 1, archived: false }],
    }, { session: 'sess-bg-2' }))
    emitEvent2?.(event('turn.start', { turn: 1 } as never, { session: 'sess-bg-2' }))
    shell2.key({ kind: 'ctrl+c' }) // 打开三选菜单
    fakeTarget2.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '心跳超时' })
    shell2.key(DOWN) // 选中「转到后台」
    shell2.key(ENTER)
    expect(shell2.getView().leaving).toBe(true)
    shell2.dispose()
  })

  test('R3-C-P1-3: subscribeContext(..., { switched: true }) 在迟到同目标切换时强制重置且不与 onSwitched 重复重置', async () => {
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    let ctxListener: ((ctx: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) | undefined

    const port: TargetPort = {
      currentContext: () => localContext,
      currentStatus: () => undefined,
      subscribeContext: (l) => { ctxListener = l; return () => { ctxListener = undefined } },
      subscribeStatus: () => () => {},
      listWorkspaces: async () => ({ ok: true, workspaces: [] }),
      validateWorkspace: async (p) => ({ ok: true, resolvedPath: p }),
      switchTarget: async () => {
        ctxListener?.(localContext, { switched: true })
        return { ok: true, context: localContext }
      },
    }

    const shell = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: port,
        targetContext: localContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mbp/local-repo'],
      },
    )

    // 1) 迟到的同目标 target.switched（例如超时后晚到、没有对应 onSwitched）：仅靠 { switched: true } 必须强制重置
    emitEvent?.(event('session.state', {
      active: 'sess-stale-1',
      sessions: [{ id: 'sess-stale-1', title: '旧会话', at: 1, archived: false }],
    }, { session: 'sess-stale-1' }))
    const page0 = shell.getView().page
    expect(shell.getView().sessionId).toBe('sess-stale-1')
    ctxListener?.(localContext, { switched: true })
    expect(shell.getView().sessionId).toBeNull()
    expect(shell.getView().page).toBe(page0 + 1)

    // 2) 正常同目标 /target 切换（先触发 subscribeContext(..., { switched: true })，随后 switchTarget resolve 调 onSwitched）：
    //    只重置一次（page 只 +1，且只有一条「已切换工作目标」回执）
    emitEvent?.(event('session.state', {
      active: 'sess-stale-2',
      sessions: [{ id: 'sess-stale-2', title: '旧会话 2', at: 2, archived: false }],
    }, { session: 'sess-stale-2' }))
    const page1 = shell.getView().page
    sendText(shell, '/target local /Users/mbp/local-repo')
    await flushMicrotasks()
    expect(shell.getView().sessionId).toBeNull()
    expect(shell.getView().page).toBe(page1 + 1)
    const switchReceipts = shell.getView().settled.filter((r) => r.kind === 'receipt' && r.text.includes('已切换工作目标'))
    expect(switchReceipts).toHaveLength(1)

    shell.dispose()
  })

  test('R3-C-P1-4: 远端离线清理 turn 防恢复后误清屏，并守卫 @ tabPath、已打开 /resume Enter / Shift+Tab', () => {
    const sent: Command[] = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    // 1) 在线执行 /clear 置 turn={kind:'new'}，未回包前远端断线 -> turn 被清零；恢复后 session.state 到达不会按旧 /clear 翻页清屏
    emitEvent?.(event('session.state', {
      active: 'sess-keep',
      sessions: [
        { id: 'sess-keep', title: '保留会话', at: 1, archived: false },
        { id: 'sess-other', title: '另一会话', at: 2, archived: false },
      ],
    }, { session: 'sess-keep' }))
    sendText(shell, '/clear')
    const pageBeforeOffline = shell.getView().page
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '断链' })
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    emitEvent?.(event('session.state', {
      active: 'sess-keep',
      sessions: [
        { id: 'sess-keep', title: '保留会话', at: 1, archived: false },
        { id: 'sess-other', title: '另一会话', at: 2, archived: false },
      ],
    }, { session: 'sess-keep' }))
    expect(shell.getView().page).toBe(pageBeforeOffline)

    // 2) 在线打开 @ paths picker 并收到目录项后远端离线 -> 按 Tab（tabPath）快速警告且不发 paths.list / session.references
    shell.key({ kind: 'char', char: '@' })
    emitEvent?.(event('paths.catalog', {
      query: '',
      rows: [{ path: '/Users/mini/work/magic/src', display: 'src', kind: 'directory' }],
    } as never))
    expect(shell.getView().dock.kind).toBe('picker')
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '断开' })
    sent.length = 0
    shell.key({ kind: 'tab' })
    expect(sent).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')
    shell.key(ESC)
    shell.key({ kind: 'ctrl+c' }) // 清草稿

    // 3) 在线打开 /resume 后远端离线 -> Shift+Tab、Enter（切换会话）、Ctrl+G->查看记录 均快速警告、不设卡死 flash、不发 RPC
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'online' })
    sendText(shell, '/resume')
    emitEvent?.(event('session.state', {
      active: 'sess-keep',
      sessions: [
        { id: 'sess-keep', title: '保留会话', at: 1, archived: false },
        { id: 'sess-other', title: '另一会话', at: 2, archived: false },
      ],
    }, { session: 'sess-keep' }))
    expect(shell.getView().dock.kind).toBe('picker')
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'reconnecting', message: '心跳超时' })

    // Shift+Tab 切换归档视图
    sent.length = 0
    shell.key({ kind: 'shift+tab' })
    expect(sent).toEqual([])
    expect(shell.getView().flash).toBeNull()
    expect(shell.getView().toast?.tone).toBe('warn')

    // 选中另一会话按 Enter
    shell.key(DOWN)
    sent.length = 0
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().dock.kind).toBe('picker')
    expect(shell.getView().toast?.tone).toBe('warn')

    // Ctrl+G 打开 session-actions -> 首项「查看记录」按 Enter 不发 history.read
    shell.key({ kind: 'ctrl+g' })
    sent.length = 0
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')

    shell.dispose()
  })

  test('R4-C-P0-1: 远端离线时提交思考 token 预算弹窗不产生僵尸弹窗锁死，Esc 正常退回且离线不可新开预算弹窗', () => {
    const sent: Command[] = []
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      {
        send: (cmd) => { sent.push(cmd) },
        subscribe: (l) => { emitEvent = l; return () => {} },
      },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    const budgetCatalog = {
      stamp: 'stamp-budget',
      entries: [{
        provider: 'p-claude',
        name: 'Claude',
        protocol: 'messages',
        cache: { snapshot: { provider: 'p-claude', scope: 's', fetchedAt: 1, models: [{ id: 'm-think', name: 'Think' }] } },
        effectiveReasoning: {
          'm-think': { disable: true, budget: { minTokens: 1024, maxTokens: 32768 } },
        },
      }],
      configuredModels: { spell: { provider: 'p-claude', model: 'm-think' } },
      current: { choice: 'spell', provider: 'p-claude', model: 'm-think', protocol: 'messages', endpoint: 'http://remote' },
    }
    emitEvent?.(event('session.state', {
      active: 'sess-budget',
      sessions: [{ id: 'sess-budget', title: '思考预算会话', at: 1, archived: false }],
    }, { session: 'sess-budget' }))
    sendText(shell, '/effort')
    emitEvent?.(event('model.catalog', budgetCatalog as never))
    const reasonDock = shell.getView().dock
    expect(reasonDock.kind).toBe('picker')
    const budgetIdx = reasonDock.kind === 'picker'
      ? reasonDock.picker.rows.findIndex((r) => r.value === 'budget')
      : -1
    expect(budgetIdx).toBeGreaterThanOrEqual(0)
    const curSel = reasonDock.kind === 'picker' ? reasonDock.picker.selected : 0
    for (let i = 0; i < Math.abs(budgetIdx - curSel); i += 1) shell.key(budgetIdx > curSel ? DOWN : UP)
    shell.key(ENTER) // 打开思考 token 预算 prompt
    expect(shell.getView().dock.kind).toBe('prompt')

    // 远端中途离线后提交合法预算：不得先 clear prompt 再早退锁死键盘！
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '断开' })
    sent.length = 0
    shell.key({ kind: 'paste', text: '4096' })
    shell.key(ENTER)
    expect(sent).toEqual([])
    expect(shell.getView().toast?.tone).toBe('warn')
    expect(shell.getView().dock.kind).toBe('prompt')

    // 确认不是僵尸 prompt：可以继续编辑字符，且按 Esc 顺畅退回 model-reasoning
    shell.key({ kind: 'backspace' })
    const alivePrompt = shell.getView().dock
    expect(alivePrompt.kind).toBe('prompt')
    if (alivePrompt.kind === 'prompt') expect(alivePrompt.prompt.display).toBe('409')
    shell.key(ESC)
    const backPicker = shell.getView().dock
    expect(backPicker.kind).toBe('picker')
    if (backPicker.kind === 'picker') expect(backPicker.picker.source).toBe('model-reasoning')

    // 离线态直接在 model-reasoning 里再点「budget」也应快速警告，不打开新 prompt
    shell.key(ENTER)
    expect(shell.getView().dock.kind).toBe('picker')
    expect(shell.getView().toast?.tone).toBe('warn')

    // 再按 Esc 顺畅回到 input
    shell.key(ESC)
    expect(shell.getView().dock.kind).toBe('input')

    shell.dispose()
  })

  test('R4-C-P1-1: applyTargetStatus 离线时保留 models.onTargetOffline() 的 showEditor() 重绘，model-editor 不再残留「正在保存…」', () => {
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const fakeTarget = makeFakeTargetPort(remoteContext)
    const shell = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: fakeTarget.port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    const entries = [{
      provider: 'custom-p',
      name: 'Custom P',
      baseURL: 'http://127.0.0.1:8080/v1',
      protocol: 'chat-completions',
      auth: 'none',
    }]
    emitEvent?.(event('model.catalog', { entries, configuredModels: {}, stamp: 's1' } as never))
    sendText(shell, '/model manage')
    emitEvent?.(event('provider.catalog', { entries, vendors: [], stamp: 's1' } as never))
    shell.key(ENTER) // provider-detail
    shell.key(ENTER) // model-editor
    const editorDock = shell.getView().dock
    expect(editorDock.kind).toBe('picker')
    const saveIdx = editorDock.kind === 'picker' ? editorDock.picker.rows.findIndex((r) => r.value === 'save') : -1
    expect(saveIdx).toBeGreaterThanOrEqual(0)
    for (let i = 0; i < saveIdx; i += 1) shell.key(DOWN)
    shell.key(ENTER) // 保存中 -> hint 含「正在保存…」
    const savingDock = shell.getView().dock
    expect(savingDock.kind).toBe('picker')
    if (savingDock.kind === 'picker') {
      expect(savingDock.picker.hint).toContain('正在保存…')
    }

    // 远端离线：commit(next) 后才执行 models.onTargetOffline()，确保 view.dock 保留刷新后的离线提示而非被旧 next 覆盖回「正在保存…」
    fakeTarget.emitStatus({ nodeId: NODE_B, nodeName: 'mac-mini', state: 'offline', message: '对端断开' })
    const afterOfflineDock = shell.getView().dock
    expect(afterOfflineDock.kind).toBe('picker')
    if (afterOfflineDock.kind === 'picker') {
      expect(afterOfflineDock.picker.source).toBe('model-editor')
      expect(afterOfflineDock.picker.hint).not.toContain('正在保存…')
      expect(afterOfflineDock.picker.hint).toContain('远端节点已离线，保存状态未确认；草稿已保留')
    }

    shell.dispose()
  })

  test('R4-C-P1-2: 迟到被动 target.switched 关闭 model-editor / provider-detail / session 等目标绑定浮层并保留 cluster 浮层', () => {
    let emitEvent: ((ev: KernelEvent) => void) | undefined
    let ctxListener: ((ctx: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) | undefined
    const remoteContext: WorkContextSnapshot = {
      origin: { nodeId: NODE_B, nodeName: 'mac-mini', dataLocation: '/Users/mini/.magic', serviceInstance: 'inst-b', isRemote: true },
      workspace: ['/Users/mini/work/magic'],
      projectRules: [],
    }
    const port: TargetPort = {
      currentContext: () => remoteContext,
      currentStatus: () => undefined,
      subscribeContext: (l) => { ctxListener = l; return () => { ctxListener = undefined } },
      subscribeStatus: () => () => {},
      listWorkspaces: async () => ({ ok: true, workspaces: [] }),
      validateWorkspace: async (p) => ({ ok: true, resolvedPath: p }),
      switchTarget: async () => ({ ok: true, context: localContext }),
    }

    const shell = createShell(
      { send: () => {}, subscribe: (l) => { emitEvent = l; return () => {} } },
      {
        cluster: makeFakeClusterPort(sampleProjection).port,
        target: port,
        targetContext: remoteContext,
        magicBase: '/tmp/mbp/.magic',
        workspaceRoots: ['/Users/mini/work/magic'],
      },
    )

    const entries = [{
      provider: 'remote-p',
      name: 'Remote P',
      baseURL: 'http://127.0.0.1:8080/v1',
      protocol: 'chat-completions',
      auth: 'none',
    }]

    const pickerSource = (): string | null => {
      const dock = shell.getView().dock
      return dock.kind === 'picker' ? dock.picker.source : null
    }

    // 1) provider-detail 打开时收到迟到 target.switched -> 必须关回 input，且不残留 manageAt
    emitEvent?.(event('model.catalog', { entries, configuredModels: {}, stamp: 'r1' } as never))
    sendText(shell, '/model manage')
    emitEvent?.(event('provider.catalog', { entries, vendors: [], stamp: 'r1' } as never))
    shell.key(ENTER)
    expect(pickerSource()).toBe('provider-detail')
    ctxListener?.(localContext, { switched: true })
    expect(shell.getView().dock.kind).toBe('input')
    expect(shell.getView().targetContext).toEqual(localContext)

    // 2) model-editor 打开时收到迟到 target.switched -> 必须关回 input
    emitEvent?.(event('model.catalog', { entries, configuredModels: {}, stamp: 'r2' } as never))
    sendText(shell, '/model manage')
    emitEvent?.(event('provider.catalog', { entries, vendors: [], stamp: 'r2' } as never))
    shell.key(ENTER) // provider-detail
    shell.key(ENTER) // model-editor
    expect(pickerSource()).toBe('model-editor')
    ctxListener?.(remoteContext, { switched: true })
    expect(shell.getView().dock.kind).toBe('input')

    // 3) /resume session picker 打开时收到迟到 target.switched -> 必须关回 input
    sendText(shell, '/resume')
    emitEvent?.(event('session.state', {
      active: 'sess-r1',
      sessions: [{ id: 'sess-r1', title: '远端会话', at: 1, archived: false }],
    }, { session: 'sess-r1' }))
    expect(pickerSource()).toBe('session')
    ctxListener?.(localContext, { switched: true })
    expect(shell.getView().dock.kind).toBe('input')

    // 4) /cluster 浮层不属于目标会话面 -> 收到 target.switched 时保持打开
    sendText(shell, '/cluster')
    expect(pickerSource()).toBe('cluster')
    ctxListener?.(remoteContext, { switched: true })
    expect(pickerSource()).toBe('cluster')

    shell.dispose()
  })
})
