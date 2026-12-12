import { describe, expect, test } from 'bun:test'
import { render } from 'ink'
import { createElement as h } from 'react'
import { PassThrough } from 'node:stream'
import type {
  ClusterNodeId,
  ClusterProjection,
  Command,
  WorkContextSnapshot,
  WorkspaceCandidate,
} from '@magic/contracts'
import {
  AppView,
  createShell,
  createView,
  type ClusterPort,
  type ShellKey,
  type TargetPort,
  type TargetStatusView,
} from '../src/index.ts'
import { resolveActiveOverlay } from '../src/store/overlaySlice.ts'
import { statusRows } from '../src/shell-status.ts'

const ENTER: ShellKey = { kind: 'enter' }
const DOWN: ShellKey = { kind: 'down' }
const LEFT: ShellKey = { kind: 'left' }

const NODE_A = 'a'.repeat(64)
const NODE_B = 'b'.repeat(64)
const NODE_C = 'c'.repeat(64)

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

function makeFakeClusterPort(initial: ClusterProjection): ClusterPort {
  let current = initial
  const listeners = new Set<(p: ClusterProjection) => void>()
  return {
    current: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    refresh: async () => current,
    applyAction: async () => ({ ok: true, projection: current }),
    running: () => true,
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

describe('/target 跨节点工作区切换与远端状态展示 (U143)', () => {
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
          softwareVersion: '0.2.0',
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
        cluster: makeFakeClusterPort(sampleProjection),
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
      { cluster: makeFakeClusterPort(sampleProjection), target: fakeTarget.port, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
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
      { cluster: makeFakeClusterPort(sampleProjection), target: fakeTarget.port, magicBase: '/tmp/mbp/.magic', workspaceRoots: ['/Users/mbp/local-repo'] },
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
        cluster: makeFakeClusterPort(sampleProjection),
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
})
