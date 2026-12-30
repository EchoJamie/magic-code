/**
 * `<magic.base>/network.json` 加锁持久化、语义自检与离线集群投影。
 *
 * - 复用 `acquireFileLock` + `configStamp` + 0600 临时文件原子替换，不触碰 `state-revision.json`；
 * - 文件损坏、版本不匹配、密钥/证书自检失败或无身份却含已配对节点时拒绝覆盖与重生身份。
 */

import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CLUSTER_DEFAULT_HOST,
  CLUSTER_DEFAULT_PORT,
  decodeClusterNetworkFile,
  NETWORK_FILE_NAME,
  NETWORK_FILE_VERSION,
  type ClusterIdentityRecord,
  type ClusterNetworkFile,
  type ClusterNodeId,
  type ClusterPeerStatus,
  type ClusterProjection,
  type MagicHome,
} from '@magic/protocol'
import { acquireFileLock } from '../file-lock.ts'
import { configStamp } from '../fingerprint.ts'
import {
  clusterKeyAlgorithmOf,
  clusterNodeIdOf,
  verifyClusterCertificate,
} from './certificate.ts'

export type NetworkOutcome<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false
      readonly error: string
      readonly code?:
        | 'CORRUPTED'
        | 'AUTH_FAILED'
        | 'IDENTITY_MISMATCH'
        | 'SELF_CONNECTION'
        | 'NOT_FOUND'
        | 'INVALID_INPUT'
        | 'IO_ERROR'
    }

export type LoadedNetworkState = {
  readonly network: ClusterNetworkFile
  readonly nodeId?: ClusterNodeId
  readonly exists: boolean
  readonly stamp: string | null
}

export function networkFilePathOf(magic: MagicHome): string {
  return join(magic.base, NETWORK_FILE_NAME)
}

export function defaultClusterNetworkFile(): ClusterNetworkFile {
  return {
    version: NETWORK_FILE_VERSION,
    listen: {
      enabled: false,
      host: CLUSTER_DEFAULT_HOST,
      port: CLUSTER_DEFAULT_PORT,
    },
    peers: {},
  }
}

function validateIdentityRecord(
  identity: ClusterIdentityRecord,
): { readonly ok: true; readonly nodeId: ClusterNodeId } | { readonly ok: false; readonly error: string } {
  let derivedSpki: Buffer
  try {
    const priv = createPrivateKey({
      key: Buffer.from(identity.privateKey, 'base64url'),
      format: 'der',
      type: 'pkcs8',
    })
    if (clusterKeyAlgorithmOf(priv) === undefined) {
      return { ok: false, error: '本机集群私钥算法必须是 ECDSA P-256 或 Ed25519' }
    }
    derivedSpki = createPublicKey(priv).export({ type: 'spki', format: 'der' })
  } catch {
    return { ok: false, error: '本机集群私钥损坏或不可解析' }
  }

  let declaredSpki: Buffer
  try {
    declaredSpki = Buffer.from(identity.publicKey, 'base64url')
  } catch {
    return { ok: false, error: '本机集群公钥编码无效' }
  }
  if (Buffer.compare(derivedSpki, declaredSpki) !== 0) {
    return { ok: false, error: '本机集群私钥与公钥不匹配' }
  }

  const accessKeyBytes = Buffer.from(identity.accessKey, 'base64url')
  if (accessKeyBytes.byteLength !== 32) {
    return { ok: false, error: '本机集群 accessKey 长度无效' }
  }

  const nodeId = clusterNodeIdOf(derivedSpki)
  const certCheck = verifyClusterCertificate(identity.certificate, identity.publicKey, nodeId)
  if (!certCheck.ok) {
    return { ok: false, error: `本机集群证书校验失败：${certCheck.error}` }
  }

  return { ok: true, nodeId }
}

function validateNetworkSemantic(
  file: ClusterNetworkFile,
): { readonly ok: true; readonly nodeId?: ClusterNodeId } | { readonly ok: false; readonly error: string } {
  let selfNodeId: ClusterNodeId | undefined
  if (file.identity !== undefined) {
    const idCheck = validateIdentityRecord(file.identity)
    if (!idCheck.ok) return idCheck
    selfNodeId = idCheck.nodeId
  }

  for (const [nodeId, peer] of Object.entries(file.peers)) {
    if (selfNodeId !== undefined && nodeId === selfNodeId) {
      return { ok: false, error: '对端列表不能包含本机自身节点' }
    }
    if (peer.paired && file.identity === undefined) {
      return { ok: false, error: '缺少本机身份时不允许存在已配对节点' }
    }
    const certCheck = verifyClusterCertificate(peer.certificate, peer.publicKey, nodeId)
    if (!certCheck.ok) {
      return { ok: false, error: `节点 ${nodeId.slice(0, 12)} 证书校验失败：${certCheck.error}` }
    }
    if (
      peer.pendingAccessKey !== undefined &&
      Buffer.from(peer.pendingAccessKey, 'base64url').byteLength !== 32
    ) {
      return { ok: false, error: `节点 ${nodeId.slice(0, 12)} 的待配对凭据长度无效` }
    }
  }

  return { ok: true, ...(selfNodeId === undefined ? {} : { nodeId: selfNodeId }) }
}

export function readNetworkLocked(path: string): NetworkOutcome<LoadedNetworkState> {
  let rawText: string
  try {
    rawText = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return {
        ok: true,
        network: defaultClusterNetworkFile(),
        exists: false,
        stamp: null,
      }
    }
    return {
      ok: false,
      code: 'IO_ERROR',
      error: `无法读取集群网络文件（${error instanceof Error ? error.message : String(error)}）`,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return {
      ok: false,
      code: 'CORRUPTED',
      error: '集群网络文件不是合法 JSON——已拒绝覆盖，请人工修复或移除损坏文件',
    }
  }

  const decoded = decodeClusterNetworkFile(parsed)
  if (decoded === undefined) {
    return {
      ok: false,
      code: 'CORRUPTED',
      error: '集群网络文件版本或结构无效——已拒绝覆盖',
    }
  }

  const semantic = validateNetworkSemantic(decoded)
  if (!semantic.ok) {
    return {
      ok: false,
      code: 'CORRUPTED',
      error: `${semantic.error}——已拒绝覆盖`,
    }
  }

  return {
    ok: true,
    network: decoded,
    ...(semantic.nodeId === undefined ? {} : { nodeId: semantic.nodeId }),
    exists: true,
    stamp: configStamp(path),
  }
}

export function writeNetworkLocked(
  path: string,
  next: ClusterNetworkFile,
  expectedStamp: string | null,
): NetworkOutcome<{ readonly stamp: string | null }> {
  const semantic = validateNetworkSemantic(next)
  if (!semantic.ok) {
    return { ok: false, code: 'INVALID_INPUT', error: semantic.error }
  }

  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temp = `${path}.tmp-${process.pid}-${crypto.randomUUID()}`
    try {
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      if (configStamp(path) !== expectedStamp) {
        rmSync(temp, { force: true })
        return { ok: false, code: 'IO_ERROR', error: '集群网络文件在写入前被外部修改' }
      }
      renameSync(temp, path)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  } catch (error) {
    return {
      ok: false,
      code: 'IO_ERROR',
      error: `无法写入集群网络文件（${error instanceof Error ? error.message : String(error)}）`,
    }
  }

  return { ok: true, stamp: configStamp(path) }
}

export async function withNetworkLock<T>(
  magic: MagicHome,
  run: (path: string) => Promise<NetworkOutcome<T>> | NetworkOutcome<T>,
): Promise<NetworkOutcome<T>> {
  const path = networkFilePathOf(magic)
  let lock: Awaited<ReturnType<typeof acquireFileLock>>
  try {
    lock = await acquireFileLock(path)
  } catch (error) {
    return {
      ok: false,
      code: 'IO_ERROR',
      error: error instanceof Error ? error.message : '无法获取集群网络文件锁',
    }
  }
  try {
    return await run(path)
  } finally {
    lock.release()
  }
}

export function loadNetworkFile(magic: MagicHome): NetworkOutcome<LoadedNetworkState> {
  return readNetworkLocked(networkFilePathOf(magic))
}

/** 从已加载的 network.json 构造脱敏的离线集群投影（不含任何私钥或凭据）。 */
export function buildOfflineClusterProjection(loaded: LoadedNetworkState): ClusterProjection {
  const peers: ClusterPeerStatus[] = Object.entries(loaded.network.peers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([nodeId, peer]) => ({
      nodeId,
      name: peer.name,
      paired: peer.paired,
      state: 'offline',
      ...(peer.target?.endpoint === undefined ? {} : { endpoint: peer.target.endpoint }),
      enabled: peer.target?.enabled ?? false,
      ...(peer.target?.label === undefined ? {} : { label: peer.target.label }),
    }))
  return {
    ...(loaded.nodeId === undefined ? {} : { nodeId: loaded.nodeId }),
    listen: loaded.network.listen,
    listening: false,
    peers,
    companions: loaded.network.companions?.map(({ id, name }) => ({ id, name })),
  }
}
