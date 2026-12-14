import { describe, expect, test } from 'bun:test'
import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_HANDSHAKE_MAX_FRAME_BYTES,
  CLUSTER_MAX_FRAME_BYTES,
  decodeClusterWireMessage,
  isWorkOrigin,
  isWorkspaceCandidate,
} from '../src/index.ts'

describe('集群多路复用契约与校验（U143）', () => {
  test('认证前仅允许握手/控制帧且严格限制 64 KiB，拒绝 rpc/stream 帧', () => {
    expect(CLUSTER_MAX_FRAME_BYTES).toBe(CLUSTER_HANDSHAKE_MAX_FRAME_BYTES)
    expect(decodeClusterWireMessage({ t: 'ping', id: 'p1' })).toEqual({ t: 'ping', id: 'p1' })

    const multiplexFrames = [
      { t: 'rpc.req', id: 'r1', method: 'workspace.list', params: {} },
      { t: 'rpc.res', id: 'r1', ok: true, result: [] },
      { t: 'rpc.chunk', id: 'r1', chunkId: 'rc1', index: 0, total: 2, data: 'abc' },
      { t: 'stream.open', streamId: 's1', kind: 'client', init: { cwd: '/tmp' } },
      { t: 'stream.opened', streamId: 's1', ok: true },
      { t: 'stream.frame', streamId: 's1', payload: { t: 'bye', why: 'done' } },
      { t: 'stream.chunk', streamId: 's1', chunkId: 'c1', index: 0, total: 2, data: 'abc' },
      { t: 'stream.close', streamId: 's1', reason: 'eof' },
    ]
    for (const frame of multiplexFrames) {
      expect(decodeClusterWireMessage(frame)).toBeUndefined()
      expect(decodeClusterWireMessage(frame, { authenticated: false })).toBeUndefined()
    }

    const oversizedPreAuth = JSON.stringify({ t: 'ping', id: 'x'.repeat(CLUSTER_HANDSHAKE_MAX_FRAME_BYTES) })
    expect(Buffer.byteLength(oversizedPreAuth, 'utf8')).toBeGreaterThan(CLUSTER_HANDSHAKE_MAX_FRAME_BYTES)
    expect(decodeClusterWireMessage(oversizedPreAuth)).toBeUndefined()
  })

  test('认证后放行 7 类多路复用帧至 1 MiB，拒绝非法 method/code/chunk/多余字段', () => {
    const validFrames = [
      { t: 'rpc.req', id: 'r1', method: 'workspace.list', params: {} },
      { t: 'rpc.res', id: 'r1', ok: true, result: { workspaces: [] } },
      { t: 'rpc.res', id: 'r2', ok: false, code: 'INVALID_PATH', error: '路径不存在' },
      { t: 'rpc.chunk', id: 'r1', chunkId: 'rc1', index: 0, total: 1, data: '{"t":"rpc.res"}' },
      { t: 'stream.open', streamId: 's1', kind: 'observer' },
      { t: 'stream.opened', streamId: 's1', ok: false, code: 'BUSY', error: '繁忙' },
      { t: 'stream.frame', streamId: 's1', payload: { t: 'runs', revision: 1, rows: [] } },
      { t: 'stream.chunk', streamId: 's1', chunkId: 'c1', index: 0, total: 1, data: 'hello' },
      { t: 'stream.close', streamId: 's1' },
    ]
    for (const frame of validFrames) {
      expect(decodeClusterWireMessage(JSON.stringify(frame), { authenticated: true })).toEqual(frame as never)
    }

    // 认证后支持大于 64 KiB 但小于 1 MiB 的分块帧
    const bigChunk = JSON.stringify({
      t: 'stream.chunk',
      streamId: 's1',
      chunkId: 'c-big',
      index: 0,
      total: 4,
      data: 'a'.repeat(262_144),
    })
    expect(Buffer.byteLength(bigChunk, 'utf8')).toBeGreaterThan(CLUSTER_HANDSHAKE_MAX_FRAME_BYTES)
    expect(Buffer.byteLength(bigChunk, 'utf8')).toBeLessThan(CLUSTER_BUSINESS_MAX_FRAME_BYTES)
    expect(decodeClusterWireMessage(bigChunk, { authenticated: true })).toBeDefined()

    // 超过 1 MiB 拒绝
    const overBusiness = JSON.stringify({
      t: 'stream.chunk',
      streamId: 's1',
      chunkId: 'c-over',
      index: 0,
      total: 1,
      data: 'a'.repeat(CLUSTER_BUSINESS_MAX_FRAME_BYTES),
    })
    expect(decodeClusterWireMessage(overBusiness, { authenticated: true })).toBeUndefined()

    // 非法变体拒绝
    expect(decodeClusterWireMessage({ t: 'rpc.req', id: 'r1', method: 'evil.eval', params: {} }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'rpc.res', id: 'r1', ok: false, code: 'UNKNOWN', error: 'x' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'stream.chunk', streamId: 's1', chunkId: 'c1', index: 2, total: 2, data: 'a' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'stream.chunk', streamId: 's1', chunkId: 'c1', index: 0, total: 257, data: 'a' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'stream.chunk', streamId: 's1', chunkId: 'c1', index: 0, total: 1, data: '' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'rpc.chunk', id: 'r1', chunkId: 'rc1', index: 2, total: 2, data: 'a' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'rpc.chunk', id: 'r1', chunkId: 'rc1', index: 0, total: 257, data: 'a' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'rpc.chunk', id: 'r1', chunkId: 'rc1', index: 0, total: 1, data: '' }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'stream.chunk', streamId: 's1', chunkId: 'c1', index: 0, total: 1, data: 'x'.repeat(CLUSTER_BUSINESS_MAX_FRAME_BYTES + 1) }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'rpc.chunk', id: 'r1', chunkId: 'rc1', index: 0, total: 1, data: 'x'.repeat(CLUSTER_BUSINESS_MAX_FRAME_BYTES + 1) }, { authenticated: true })).toBeUndefined()
    expect(decodeClusterWireMessage({ t: 'stream.frame', streamId: 's1', payload: {}, extra: 1 }, { authenticated: true })).toBeUndefined()
  })

  test('isWorkOrigin 与 isWorkspaceCandidate 严格校验结构与边界', () => {
    const validNodeId = 'a'.repeat(64)
    expect(isWorkOrigin({
      nodeId: validNodeId,
      nodeName: 'Mac mini',
      dataLocation: '/Users/mini/.magic',
      serviceInstance: 'svc-1',
      isRemote: true,
    })).toBe(true)
    expect(isWorkOrigin({
      nodeName: 'Local Mac',
      dataLocation: '/Users/me/.magic',
      serviceInstance: 'svc-local',
      isRemote: false,
    })).toBe(true)
    expect(isWorkOrigin({
      nodeId: 'bad-id',
      nodeName: 'Mac mini',
      dataLocation: '/Users/mini/.magic',
      serviceInstance: 'svc-1',
      isRemote: true,
    })).toBe(false)
    expect(isWorkOrigin({
      nodeName: '   ',
      dataLocation: '/Users/mini/.magic',
      serviceInstance: 'svc-1',
      isRemote: false,
    })).toBe(false)

    expect(isWorkspaceCandidate({
      path: '/Users/mini/repo',
      label: 'repo',
      source: 'recent',
      lastUsedAt: 1_790_400_000_000,
      sessionCount: 3,
    })).toBe(true)
    expect(isWorkspaceCandidate({ path: '/Users/mini/repo', label: 'repo', source: 'configured' })).toBe(true)
    expect(isWorkspaceCandidate({ path: '/Users/mini/repo', label: 'repo', source: 'recent', sessionCount: -1 })).toBe(false)
    expect(isWorkspaceCandidate({ path: '/Users/mini/repo', label: 'repo', source: 'other' })).toBe(false)
  })
})
