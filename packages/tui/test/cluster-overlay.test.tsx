import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { render } from 'ink'
import { createElement as h } from 'react'
import { PassThrough } from 'node:stream'
import {
  resolveMagicHome,
  type ClusterAction,
  type ClusterProjection,
} from '@magic/protocol'
import {
  AppView,
  createShell,
  createView,
  type ClusterActionResult,
  type ClusterPort,
  type ShellKey,
} from '../src/index.ts'
import { resolveActiveOverlay } from '../src/store/overlaySlice.ts'

const ENTER: ShellKey = { kind: 'enter' }
const ESCAPE: ShellKey = { kind: 'escape' }
const DOWN: ShellKey = { kind: 'down' }

function makeFakeClusterPort(initial: ClusterProjection, isRunning = true): {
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
      for (const listener of [...listeners]) listener(next)
    },
    port: {
      current: () => current,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      refresh: async () => current,
      applyAction: async (action): Promise<ClusterActionResult> => {
        actions.push(action)
        if (action.type === 'listen.set') {
          current = {
            ...current,
            listen: {
              enabled: action.enabled,
              host: action.host ?? current.listen.host,
              port: action.port ?? current.listen.port,
            },
            listening: action.enabled && isRunning,
          }
          for (const listener of [...listeners]) listener(current)
          return { ok: true, projection: current }
        }
        if (action.type === 'invite.export') {
          return { ok: true, projection: current, encodedInvite: 'invite-b64u-sample', nodeId: current.nodeId }
        }
        return { ok: true, projection: current }
      },
      running: () => isRunning,
    },
  }
}

function renderOnce(view: ReturnType<typeof createView>): string {
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream & { columns: number; rows: number }
  stdout.columns = 100
  stdout.rows = 30
  let output = ''
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8')
  })
  const inst = render(h(AppView, { view, columns: 100, rows: 30 }), {
    stdout,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  inst.unmount()
  return output
}

describe('TUI /cluster 视图与独立模式', () => {
  test('openCluster 与子层导航保留用户草稿且渲染本机节点与五态对端列表', async () => {
    const localId = 'a'.repeat(64)
    const peerId = 'b'.repeat(64)
    const initial: ClusterProjection = {
      nodeId: localId,
      listen: { enabled: true, host: '0.0.0.0', port: 47471 },
      listening: true,
      peers: [
        {
          nodeId: peerId,
          name: 'gpu-node',
          paired: true,
          state: 'attention',
          endpoint: '10.0.0.2:47471',
          enabled: true,
          label: '训练机',
          lastError: 'IDENTITY_MISMATCH',
        },
      ],
    }

    const fake = makeFakeClusterPort(initial)
    let sentCommands = 0
    const root = mkdtempSync(join(tmpdir(), 'magic-cluster-tui-'))
    try {
      const magic = resolveMagicHome({ MAGIC_HOME: root }, root)
      const shell = createShell(
        {
          send() {
            sentCommands += 1
          },
          subscribe() {
            return () => {}
          },
        },
        {
          magicBase: magic.base,
          cluster: fake.port,
          copyText: async () => {},
        },
      )

      // 用户正在编辑一条草稿
      for (const ch of '帮我重构集群代码') {
        shell.key({ kind: 'char', char: ch })
      }
      expect(shell.getView().draft).toBe('帮我重构集群代码')

      // 打开集群面板 -> 草稿完整保留
      shell.openCluster()
      expect(resolveActiveOverlay(shell.getView())?.kind).toBe('cluster')
      expect(shell.getView().draft).toBe('帮我重构集群代码')

      const frame = renderOnce(shell.getView())
      expect(frame).toContain(localId)
      expect(frame).toContain('0.0.0.0:47471')
      expect(frame).toContain('训练机')
      expect(frame).toContain('需处理')
      expect(frame).toContain('对端节点身份')

      // 导航进入重置配对提示并按 Esc 返回 -> 草稿依然完整保留
      for (let i = 0; i < 6; i += 1) shell.key(DOWN)
      shell.key(ENTER)
      expect(shell.getView().dock.kind).toBe('prompt')
      shell.key(ESCAPE)
      expect(resolveActiveOverlay(shell.getView())?.kind).toBe('cluster')
      shell.key(ESCAPE)
      expect(shell.getView().dock.kind).toBe('input')
      expect(shell.getView().draft).toBe('帮我重构集群代码')
      expect(sentCommands).toBe(0)

      shell.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('/cluster 命令与子命令不创建会话也不触发输入发送', async () => {
    const fake = makeFakeClusterPort({
      nodeId: 'c'.repeat(64),
      listen: { enabled: false, host: '0.0.0.0', port: 47471 },
      listening: false,
      peers: [],
    })
    let sentCommands = 0
    const root = mkdtempSync(join(tmpdir(), 'magic-cluster-tui-slash-'))
    try {
      const magic = resolveMagicHome({ MAGIC_HOME: root }, root)
      const shell = createShell(
        {
          send() {
            sentCommands += 1
          },
          subscribe() {
            return () => {}
          },
        },
        {
          settingsOnly: true,
          initialOverlay: 'cluster',
          magicBase: magic.base,
          cluster: fake.port,
        },
      )

      // initialOverlay: 'cluster' 直接打开集群面板，未创建会话
      expect(resolveActiveOverlay(shell.getView())?.kind).toBe('cluster')
      expect(shell.getView().sessionId).toBeNull()
      shell.key(ESCAPE)
      expect(shell.getView().dock.kind).toBe('input')

      for (const ch of '/cluster enable 127.0.0.1 48001') {
        shell.key({ kind: 'char', char: ch })
      }
      shell.key(ENTER)
      await new Promise((r) => setTimeout(r, 10))
      expect(fake.actions.at(-1)).toEqual({
        type: 'listen.set',
        enabled: true,
        host: '127.0.0.1',
        port: 48001,
      })
      expect(sentCommands).toBe(0)

      shell.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('/cluster 在初始投影为空时改端口不误开监听；重置配对后清除旧邀请回显', async () => {
    let current: ClusterProjection | undefined
    const listeners = new Set<(p: ClusterProjection) => void>()
    const actions: ClusterAction[] = []
    const root = mkdtempSync(join(tmpdir(), 'magic-cluster-tui-port-'))
    try {
      const magic = resolveMagicHome({ MAGIC_HOME: root }, root)
      const shell = createShell(
        { send() {}, subscribe() { return () => {} } },
        {
          settingsOnly: true,
          magicBase: magic.base,
          cluster: {
            current: () => current,
            subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
            refresh: async () => current ?? { listen: { enabled: false, host: '0.0.0.0', port: 47471 }, listening: false, peers: [] },
            applyAction: async (action) => {
              actions.push(action)
              if (action.type === 'invite.export') {
                const next: ClusterProjection = current ?? { nodeId: 'd'.repeat(64), listen: { enabled: false, host: '0.0.0.0', port: 47471 }, listening: false, peers: [] }
                current = next
                return { ok: true, projection: next, encodedInvite: 'sensitive-invite-token-xyz' }
              }
              if (action.type === 'pairing.reset') {
                const next: ClusterProjection = current ?? { nodeId: 'd'.repeat(64), listen: { enabled: false, host: '0.0.0.0', port: 47471 }, listening: false, peers: [] }
                current = next
                return { ok: true, projection: next }
              }
              const next: ClusterProjection = {
                nodeId: 'd'.repeat(64),
                listen: { enabled: action.type === 'listen.set' ? action.enabled : false, host: '0.0.0.0', port: action.type === 'listen.set' ? (action.port ?? 47471) : 47471 },
                listening: false,
                peers: [],
              }
              current = next
              return { ok: true, projection: next }
            },
            running: () => true,
          },
        },
      )

      for (const ch of '/cluster port 48888') shell.key({ kind: 'char', char: ch })
      shell.key(ENTER)
      await new Promise((r) => setTimeout(r, 10))
      expect(actions[0]).toEqual({ type: 'listen.set', enabled: false, port: 48888 })

      for (const ch of '/cluster export') shell.key({ kind: 'char', char: ch })
      shell.key(ENTER)
      await new Promise((r) => setTimeout(r, 10))
      shell.openCluster()
      expect(renderOnce(shell.getView())).toContain('sensitive-invite-token')

      shell.key(ESCAPE)
      for (const ch of '/cluster reset-pairing') shell.key({ kind: 'char', char: ch })
      shell.key(ENTER)
      for (const ch of 'reset') shell.key({ kind: 'char', char: ch })
      shell.key(ENTER)
      await new Promise((r) => setTimeout(r, 10))
      shell.openCluster()
      expect(renderOnce(shell.getView())).not.toContain('sensitive-invite-token')

      shell.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('peer.remove 在详情页成功执行时退回 /cluster 主列表，不因双重 popLayer 误关面板', async () => {
    const localId = 'a'.repeat(64)
    const peerId = 'c'.repeat(64)
    let current: ClusterProjection = {
      nodeId: localId,
      listen: { enabled: true, host: '0.0.0.0', port: 47471 },
      listening: true,
      peers: [
        {
          nodeId: peerId,
          name: 'worker-node',
          paired: true,
          state: 'online',
          endpoint: '10.0.0.8:47471',
          enabled: true,
        },
      ],
    }
    const listeners = new Set<(p: ClusterProjection) => void>()
    const root = mkdtempSync(join(tmpdir(), 'magic-cluster-tui-remove-'))
    try {
      const magic = resolveMagicHome({ MAGIC_HOME: root }, root)
      const shell = createShell(
        { send() {}, subscribe() { return () => {} } },
        {
          settingsOnly: true,
          magicBase: magic.base,
          cluster: {
            current: () => current,
            subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
            refresh: async () => current,
            applyAction: async (action) => {
              if (action.type === 'peer.remove') {
                const next: ClusterProjection = {
                  ...current,
                  peers: current.peers.filter((p) => p.nodeId !== action.nodeId),
                }
                current = next
                // 模拟运行态：订阅先推送投影（已移除该节点），随后 action 结果返回
                for (const listener of [...listeners]) listener(next)
                return { ok: true, projection: next }
              }
              return { ok: true, projection: current }
            },
            running: () => true,
          },
        },
      )

      shell.openCluster()
      const openedDock = shell.getView().dock
      expect(openedDock.kind).toBe('picker')
      if (openedDock.kind === 'picker') {
        expect(openedDock.picker.source).toBe('cluster')
      }

      // 进入对端详情页
      shell.key(ENTER)
      const peerDock = shell.getView().dock
      if (peerDock.kind === 'picker') {
        expect(peerDock.picker.source).toBe('cluster-peer')
      }

      // 光标移到第 4 项 peer.remove 并回车确认
      shell.key(DOWN)
      shell.key(DOWN)
      shell.key(DOWN)
      shell.key(ENTER)
      await new Promise((r) => setTimeout(r, 15))

      const afterDock = shell.getView().dock
      expect(afterDock.kind).toBe('picker')
      if (afterDock.kind === 'picker') {
        expect(afterDock.picker.source).toBe('cluster')
      }
      expect(resolveActiveOverlay(shell.getView())?.kind).toBe('cluster')

      shell.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
