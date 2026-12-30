/**
 * 集群身份初始化、监听配置、邀请导入导出、对端管理与配对状态机持久化。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  decodeClusterInvite,
  encodeClusterInvite,
  isClusterNodeId,
  isClusterPort,
  NETWORK_FILE_VERSION,
  parseClusterEndpoint,
  type ClusterInvite,
  type ClusterListenConfig,
  type ClusterNetworkFile,
  type ClusterNodeId,
  type ClusterPeerRecord,
  type MagicHome,
} from '@magic/protocol'
import { generateClusterIdentity, verifyClusterCertificate } from './certificate.ts'
import {
  readNetworkLocked,
  withNetworkLock,
  writeNetworkLocked,
  type NetworkOutcome,
} from './store.ts'

function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.byteLength !== bb.byteLength) return false
  return timingSafeEqual(ba, bb)
}

export async function ensureClusterIdentity(
  magic: MagicHome,
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId: ClusterNodeId; readonly stamp: string | null }>> {
  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded
    if (loaded.network.identity !== undefined && loaded.nodeId !== undefined) {
      return {
        ok: true,
        network: loaded.network,
        nodeId: loaded.nodeId,
        stamp: loaded.stamp,
      }
    }

    const generated = generateClusterIdentity()
    const next: ClusterNetworkFile = {
      ...loaded.network,
      identity: generated.identity,
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return {
      ok: true,
      network: next,
      nodeId: generated.nodeId,
      stamp: written.stamp,
    }
  })
}

export async function exportClusterInvite(
  magic: MagicHome,
  suggestedEndpoint?: string,
): Promise<NetworkOutcome<{ readonly invite: ClusterInvite; readonly encoded: string }>> {
  let normalizedEndpoint: string | undefined
  if (suggestedEndpoint !== undefined) {
    const parsed = parseClusterEndpoint(suggestedEndpoint)
    if (parsed === undefined) {
      return { ok: false, code: 'INVALID_INPUT', error: '建议接入地址格式无效' }
    }
    normalizedEndpoint = parsed.endpoint
  }

  const ensured = await ensureClusterIdentity(magic)
  if (!ensured.ok) return ensured

  const { identity } = ensured.network
  if (identity === undefined) {
    return { ok: false, code: 'CORRUPTED', error: '缺少本机集群身份' }
  }

  const invite: ClusterInvite = {
    version: NETWORK_FILE_VERSION,
    nodeId: ensured.nodeId,
    publicKey: identity.publicKey,
    certificate: identity.certificate,
    accessKey: identity.accessKey,
    ...(normalizedEndpoint === undefined ? {} : { suggestedEndpoint: normalizedEndpoint }),
  }
  return {
    ok: true,
    invite,
    encoded: encodeClusterInvite(invite),
  }
}

export async function importClusterInvite(
  magic: MagicHome,
  input: {
    readonly invite: string | ClusterInvite
    readonly endpoint?: string
    readonly label?: string
  },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId: ClusterNodeId; readonly peer: ClusterPeerRecord }>> {
  const invite = decodeClusterInvite(input.invite)
  if (invite === undefined) {
    return { ok: false, code: 'INVALID_INPUT', error: '邀请码格式无效' }
  }

  const certCheck = verifyClusterCertificate(invite.certificate, invite.publicKey, invite.nodeId)
  if (!certCheck.ok) {
    return { ok: false, code: 'IDENTITY_MISMATCH', error: `邀请证书无效：${certCheck.error}` }
  }

  let resolvedEndpoint: string | undefined
  if (input.endpoint !== undefined) {
    const parsed = parseClusterEndpoint(input.endpoint)
    if (parsed === undefined) {
      return { ok: false, code: 'INVALID_INPUT', error: '对端地址格式无效' }
    }
    resolvedEndpoint = parsed.endpoint
  } else if (invite.suggestedEndpoint !== undefined) {
    resolvedEndpoint = invite.suggestedEndpoint
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    let network = loaded.network
    let selfNodeId = loaded.nodeId
    if (network.identity === undefined || selfNodeId === undefined) {
      const generated = generateClusterIdentity()
      network = { ...network, identity: generated.identity }
      selfNodeId = generated.nodeId
    }

    if (invite.nodeId === selfNodeId) {
      return { ok: false, code: 'SELF_CONNECTION', error: '不能导入本机自己的集群邀请码' }
    }

    const existing = network.peers[invite.nodeId]
    if (existing !== undefined && existing.publicKey !== invite.publicKey) {
      return { ok: false, code: 'IDENTITY_MISMATCH', error: '节点公钥与已保存记录冲突' }
    }

    const cleanLabel = input.label?.trim()
    const target =
      resolvedEndpoint !== undefined
        ? {
            endpoint: resolvedEndpoint,
            enabled: true,
            ...(cleanLabel ? { label: cleanLabel } : existing?.target?.label ? { label: existing.target.label } : {}),
          }
        : existing?.target

    // 已配对对端重新导入同公钥邀请时保留 paired=true（避免切断既有入站重连），同时记录新 pendingAccessKey 以支持出站配对/重连
    const peer: ClusterPeerRecord = {
      publicKey: invite.publicKey,
      certificate: certCheck.certificatePem,
      name:
        existing?.name ??
        cleanLabel ??
        resolvedEndpoint ??
        invite.nodeId.slice(0, 12),
      paired: existing?.paired === true,
      ...(target === undefined ? {} : { target }),
      pendingAccessKey: invite.accessKey,
    }

    const next: ClusterNetworkFile = {
      ...network,
      peers: {
        ...network.peers,
        [invite.nodeId]: peer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, nodeId: invite.nodeId, peer }
  })
}

export async function setClusterListen(
  magic: MagicHome,
  input: { readonly enabled: boolean; readonly host?: string; readonly port?: number },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId?: ClusterNodeId }>> {
  if (input.port !== undefined && !isClusterPort(input.port)) {
    return { ok: false, code: 'INVALID_INPUT', error: '监听端口必须在 1..65535 之间' }
  }
  if (
    input.host !== undefined &&
    (input.host.trim().length === 0 ||
      input.host !== input.host.trim() ||
      /[\s\u0000-\u001f\u007f/?#@\\]/.test(input.host))
  ) {
    return { ok: false, code: 'INVALID_INPUT', error: '监听主机地址无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    let identity = loaded.network.identity
    let nodeId = loaded.nodeId
    if (input.enabled && (identity === undefined || nodeId === undefined)) {
      const generated = generateClusterIdentity()
      identity = generated.identity
      nodeId = generated.nodeId
    }

    const listen: ClusterListenConfig = {
      enabled: input.enabled,
      host: input.host ?? loaded.network.listen.host,
      port: input.port ?? loaded.network.listen.port,
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      ...(identity === undefined ? {} : { identity }),
      listen,
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, ...(nodeId === undefined ? {} : { nodeId }) }
  })
}

export async function updateClusterPeerEndpoint(
  magic: MagicHome,
  input: { readonly nodeId: ClusterNodeId; readonly endpoint: string; readonly label?: string },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }
  const parsed = parseClusterEndpoint(input.endpoint)
  if (parsed === undefined) {
    return { ok: false, code: 'INVALID_INPUT', error: '对端地址格式无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const existing = loaded.network.peers[input.nodeId]
    if (existing === undefined) {
      return { ok: false, code: 'NOT_FOUND', error: '未找到指定节点' }
    }

    const nextLabel =
      input.label === undefined ? existing.target?.label : input.label.trim() || undefined
    const updatedPeer: ClusterPeerRecord = {
      ...existing,
      target: {
        endpoint: parsed.endpoint,
        enabled: existing.target?.enabled ?? true,
        ...(nextLabel === undefined ? {} : { label: nextLabel }),
      },
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: updatedPeer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer: updatedPeer }
  })
}

export async function setClusterPeerEnabled(
  magic: MagicHome,
  input: { readonly nodeId: ClusterNodeId; readonly enabled: boolean },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const existing = loaded.network.peers[input.nodeId]
    if (existing === undefined) {
      return { ok: false, code: 'NOT_FOUND', error: '未找到指定节点' }
    }
    if (existing.target === undefined) {
      return { ok: false, code: 'INVALID_INPUT', error: '该节点尚未配置出站接入地址' }
    }

    const updatedPeer: ClusterPeerRecord = {
      ...existing,
      target: {
        ...existing.target,
        enabled: input.enabled,
      },
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: updatedPeer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer: updatedPeer }
  })
}

export async function removeClusterPeer(
  magic: MagicHome,
  nodeId: ClusterNodeId,
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile }>> {
  if (!isClusterNodeId(nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    if (!Object.hasOwn(loaded.network.peers, nodeId)) {
      return { ok: false, code: 'NOT_FOUND', error: '未找到指定节点' }
    }

    const peers = { ...loaded.network.peers }
    delete peers[nodeId]
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers,
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next }
  })
}

export async function commitInboundPairing(
  magic: MagicHome,
  input: {
    readonly nodeId: ClusterNodeId
    readonly publicKey: string
    readonly certificate: string
    readonly name: string
    readonly expectedAccessKey: string | null
  },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }
  const certCheck = verifyClusterCertificate(input.certificate, input.publicKey, input.nodeId)
  if (!certCheck.ok) {
    return { ok: false, code: 'IDENTITY_MISMATCH', error: certCheck.error }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const identity = loaded.network.identity
    if (identity === undefined || loaded.nodeId === undefined) {
      return { ok: false, code: 'CORRUPTED', error: '本机集群身份尚未初始化' }
    }
    if (input.nodeId === loaded.nodeId) {
      return { ok: false, code: 'SELF_CONNECTION', error: '拒绝连接本机自身节点' }
    }

    const existing = loaded.network.peers[input.nodeId]
    if (existing !== undefined && existing.publicKey !== input.publicKey) {
      return { ok: false, code: 'IDENTITY_MISMATCH', error: '对端公钥与已配对记录不匹配' }
    }

    const cleanName = input.name.trim() || existing?.name || input.nodeId.slice(0, 12)
    if (existing?.paired === true) {
      // 幂等重连：已配对节点无需再次携带 accessKey；若名称无变化可免写盘
      if (existing.name === cleanName && existing.certificate === certCheck.certificatePem) {
        return { ok: true, network: loaded.network, peer: existing }
      }
      const updated: ClusterPeerRecord = {
        ...existing,
        certificate: certCheck.certificatePem,
        name: cleanName,
      }
      const next: ClusterNetworkFile = {
        ...loaded.network,
        peers: { ...loaded.network.peers, [input.nodeId]: updated },
      }
      const written = writeNetworkLocked(path, next, loaded.stamp)
      if (!written.ok) return written
      return { ok: true, network: next, peer: updated }
    }

    if (
      input.expectedAccessKey === null ||
      !timingSafeStringEqual(input.expectedAccessKey, identity.accessKey)
    ) {
      return { ok: false, code: 'AUTH_FAILED', error: '集群接入凭据不匹配或已失效' }
    }

    const peer: ClusterPeerRecord = {
      publicKey: input.publicKey,
      certificate: certCheck.certificatePem,
      name: cleanName,
      paired: true,
      ...(existing?.target === undefined ? {} : { target: existing.target }),
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: peer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer }
  })
}

export async function commitOutboundPairing(
  magic: MagicHome,
  input: {
    readonly nodeId: ClusterNodeId
    readonly publicKey: string
    readonly certificate: string
    readonly name: string
    readonly expectedAccessKey?: string | null
  },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }
  const certCheck = verifyClusterCertificate(input.certificate, input.publicKey, input.nodeId)
  if (!certCheck.ok) {
    return { ok: false, code: 'IDENTITY_MISMATCH', error: certCheck.error }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const existing = loaded.network.peers[input.nodeId]
    if (existing === undefined) {
      return { ok: false, code: 'NOT_FOUND', error: '对端记录已被移除或重置' }
    }
    if (existing.publicKey !== input.publicKey) {
      return { ok: false, code: 'IDENTITY_MISMATCH', error: '对端公钥与本地记录不匹配' }
    }

    if (!existing.paired && existing.pendingAccessKey === undefined) {
      return { ok: false, code: 'AUTH_FAILED', error: '缺少有效配对凭据（可能已被重置）' }
    }
    if (
      existing.pendingAccessKey !== undefined &&
      input.expectedAccessKey !== undefined &&
      input.expectedAccessKey !== null &&
      !timingSafeStringEqual(input.expectedAccessKey, existing.pendingAccessKey)
    ) {
      return { ok: false, code: 'AUTH_FAILED', error: '本地配对凭据已更新，请重试新连接' }
    }

    const cleanName = input.name.trim() || existing.name || input.nodeId.slice(0, 12)
    const peer: ClusterPeerRecord = {
      publicKey: existing.publicKey,
      certificate: certCheck.certificatePem,
      name: cleanName,
      paired: true,
      ...(existing.target === undefined ? {} : { target: existing.target }),
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: peer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer }
  })
}

export async function resetClusterPairing(
  magic: MagicHome,
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId: ClusterNodeId }>> {
  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    let identity = loaded.network.identity
    let nodeId = loaded.nodeId
    if (identity === undefined || nodeId === undefined) {
      const generated = generateClusterIdentity()
      identity = generated.identity
      nodeId = generated.nodeId
    } else {
      identity = {
        ...identity,
        accessKey: randomBytes(32).toString('base64url'),
      }
    }

    const nextPeers: Record<ClusterNodeId, ClusterPeerRecord> = {}
    for (const [peerId, peer] of Object.entries(loaded.network.peers)) {
      if (peer.target === undefined) continue
      nextPeers[peerId] = {
        publicKey: peer.publicKey,
        certificate: peer.certificate,
        name: peer.name,
        paired: false,
        target: {
          ...peer.target,
          enabled: false,
        },
      }
    }

    const next: ClusterNetworkFile = {
      ...loaded.network,
      identity,
      peers: nextPeers,
      companions: [],
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, nodeId }
  })
}
