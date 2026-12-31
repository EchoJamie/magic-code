import {
  CLUSTER_BUSINESS_MAX_FRAME_BYTES,
  CLUSTER_HANDSHAKE_MAX_FRAME_BYTES,
  CLUSTER_PROTOCOL,
  NETWORK_FILE_VERSION,
  type ClusterAction,
  type ClusterErrorCode,
  type ClusterIdentityRecord,
  type ClusterInvite,
  type ClusterListenConfig,
  type ClusterNearbyRequest,
  type ClusterNetworkFile,
  type ClusterNodeId,
  type ClusterNodeSummary,
  type ClusterPeerConnectionState,
  type ClusterPeerRecord,
  type ClusterPeerStatus,
  type ClusterPeerTarget,
  type ClusterProjection,
  type ClusterRpcErrorCode,
  type ClusterRpcMethod,
  type ClusterStreamKind,
  type ClusterWireMessage,
  type WorkOrigin,
  type WorkspaceCandidate,
} from './cluster.ts'

const CLUSTER_PEER_STATES: readonly ClusterPeerConnectionState[] = [
  'offline',
  'connecting',
  'online',
  'reconnecting',
  'attention',
]

type ObjectValue = Record<string, unknown>

const CLUSTER_ERROR_CODES: readonly ClusterErrorCode[] = [
  'AUTH_FAILED',
  'IDENTITY_MISMATCH',
  'SELF_CONNECTION',
  'PROTOCOL_ERROR',
  'STORE_UNAVAILABLE',
  'DUPLICATE_CONNECTION',
]

const CLUSTER_RPC_ERROR_CODES: readonly ClusterRpcErrorCode[] = [
  'PEER_OFFLINE',
  'TIMEOUT',
  'NOT_FOUND',
  'INVALID_PATH',
  'INVALID_PARAMS',
  'AMBIGUOUS',
  'BUSY',
  'UNSUPPORTED',
  'INTERNAL',
]

const CLUSTER_RPC_METHODS: readonly ClusterRpcMethod[] = [
  'companion',
  'workspace.list',
  'workspace.validate',
  'session.resolve',
  'native.sessions',
  'native.history',
  'native.inspect',
  'native.stop',
  'native.read',
  'native.delivered',
  'native.session.manage',
  'native.memory',
  'native.memory.source',
  'native.question.answer',
  'native.goal.toggle',
]

const CLUSTER_STREAM_KINDS: readonly ClusterStreamKind[] = ['client', 'observer']

const isObject = (v: unknown): v is ObjectValue =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const isNonEmptyText = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0

const hasOnlyKeys = (obj: ObjectValue, allowed: readonly string[]): boolean =>
  Object.keys(obj).every((k) => allowed.includes(k))

export function isClusterNodeId(v: unknown): v is ClusterNodeId {
  return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
}

export function isBase64Url(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length > 0 &&
    v.length % 4 !== 1 &&
    /^[A-Za-z0-9_-]+$/.test(v)
  )
}

export function isPemCertificate(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const trimmed = v.trim()
  if (
    !trimmed.startsWith('-----BEGIN CERTIFICATE-----') ||
    !trimmed.endsWith('-----END CERTIFICATE-----')
  ) {
    return false
  }
  const body = trimmed
    .slice('-----BEGIN CERTIFICATE-----'.length, -'-----END CERTIFICATE-----'.length)
    .replace(/[\r\n\s]+/g, '')
  return body.length > 0 && body.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(body)
}

export function isClusterCertificateText(v: unknown): v is string {
  return isPemCertificate(v) || isBase64Url(v)
}

export function isClusterPort(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65_535
}

export type ParsedClusterEndpoint = {
  readonly host: string
  readonly port: number
  readonly endpoint: string
}

/**
 * 解析集群对端地址（仅允许 `host:port` 或 `[ipv6]:port`）。
 * 拒绝 scheme、userinfo、path、query、fragment、空白字符、非法端口与未指定绑定地址。
 */
export function parseClusterEndpoint(raw: unknown): ParsedClusterEndpoint | undefined {
  if (typeof raw !== 'string') return undefined
  if (raw.length === 0 || raw !== raw.trim()) return undefined
  if (/[\s\u0000-\u001f\u007f@/?#\\]/.test(raw)) return undefined
  if (raw.includes('://')) return undefined

  let host: string
  let portText: string
  let isIPv6 = false

  if (raw.startsWith('[')) {
    const closeBracket = raw.indexOf(']')
    if (closeBracket <= 1) return undefined
    if (raw[closeBracket + 1] !== ':') return undefined
    host = raw.slice(1, closeBracket)
    portText = raw.slice(closeBracket + 2)
    isIPv6 = true
    if (host.includes('[') || host.includes(']') || !host.includes(':')) return undefined
    if (!/^[0-9A-Fa-f:.]+$/.test(host)) return undefined
    if (host === '::' || host === '0:0:0:0:0:0:0:0') return undefined
  } else {
    const colon = raw.lastIndexOf(':')
    if (colon <= 0) return undefined
    host = raw.slice(0, colon)
    portText = raw.slice(colon + 1)
    if (host.includes(':') || host.includes('[') || host.includes(']')) return undefined
    if (!/^[A-Za-z0-9.-]+$/.test(host)) return undefined
    if (host === '0.0.0.0' || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      return undefined
    }
  }

  if (!/^[1-9][0-9]*$/.test(portText)) return undefined
  const port = Number(portText)
  if (!isClusterPort(port)) return undefined

  return {
    host,
    port,
    endpoint: isIPv6 ? `[${host}]:${port}` : `${host}:${port}`,
  }
}

export function isClusterListenConfig(v: unknown): v is ClusterListenConfig {
  if (!isObject(v)) return false
  if (!hasOnlyKeys(v, ['enabled', 'host', 'port'])) return false
  return (
    typeof v['enabled'] === 'boolean' &&
    isNonEmptyText(v['host']) &&
    v['host'] === v['host'].trim() &&
    !/[\s\u0000-\u001f\u007f/?#@\\]/.test(v['host']) &&
    isClusterPort(v['port'])
  )
}

export function isClusterPeerTarget(v: unknown): v is ClusterPeerTarget {
  if (!isObject(v)) return false
  if (!hasOnlyKeys(v, ['endpoint', 'enabled', 'label'])) return false
  if (parseClusterEndpoint(v['endpoint']) === undefined) return false
  if (typeof v['enabled'] !== 'boolean') return false
  if (v['label'] !== undefined && typeof v['label'] !== 'string') return false
  return true
}

export function isClusterIdentityRecord(v: unknown): v is ClusterIdentityRecord {
  if (!isObject(v)) return false
  if (!hasOnlyKeys(v, ['privateKey', 'publicKey', 'certificate', 'accessKey'])) return false
  return (
    isBase64Url(v['privateKey']) &&
    isBase64Url(v['publicKey']) &&
    isClusterCertificateText(v['certificate']) &&
    isBase64Url(v['accessKey'])
  )
}

export function isClusterPeerRecord(v: unknown): v is ClusterPeerRecord {
  if (!isObject(v)) return false
  if (
    !hasOnlyKeys(v, [
      'publicKey',
      'certificate',
      'name',
      'paired',
      'target',
      'pendingAccessKey',
    ])
  ) {
    return false
  }
  if (!isBase64Url(v['publicKey'])) return false
  if (!isClusterCertificateText(v['certificate'])) return false
  if (!isNonEmptyText(v['name'])) return false
  if (typeof v['paired'] !== 'boolean') return false
  if (v['target'] !== undefined && !isClusterPeerTarget(v['target'])) return false
  if (v['pendingAccessKey'] !== undefined && !isBase64Url(v['pendingAccessKey'])) return false
  return true
}

function validCompanions(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(
    item => isObject(item) && typeof item.id === 'string' && typeof item.name === 'string',
  ))
}

export function decodeClusterNetworkFile(v: unknown): ClusterNetworkFile | undefined {
  if (!isObject(v)) return undefined
  if (!hasOnlyKeys(v, ['version', 'identity', 'listen', 'peers', 'companions'])) return undefined
  if (!validCompanions(v.companions)) return undefined
  if (v['version'] !== NETWORK_FILE_VERSION) return undefined
  if (v['identity'] !== undefined && !isClusterIdentityRecord(v['identity'])) return undefined
  if (!isClusterListenConfig(v['listen'])) return undefined
  if (!isObject(v['peers'])) return undefined

  for (const [nodeId, record] of Object.entries(v['peers'])) {
    if (!isClusterNodeId(nodeId)) return undefined
    if (!isClusterPeerRecord(record)) return undefined
  }
  return v as ClusterNetworkFile
}

function isClusterNodeSummary(v: unknown): v is ClusterNodeSummary {
  if (!isObject(v)) return false
  if (
    !hasOnlyKeys(v, ['nodeId', 'name', 'dataLocation', 'softwareVersion', 'clusterProtocol'])
  ) {
    return false
  }
  return (
    isClusterNodeId(v['nodeId']) &&
    isNonEmptyText(v['name']) &&
    isNonEmptyText(v['dataLocation']) &&
    isNonEmptyText(v['softwareVersion']) &&
    v['clusterProtocol'] === CLUSTER_PROTOCOL
  )
}

export function isClusterInvite(v: unknown): v is ClusterInvite {
  if (!isObject(v)) return false
  if (
    !hasOnlyKeys(v, [
      'version',
      'nodeId',
      'publicKey',
      'certificate',
      'accessKey',
      'suggestedEndpoint',
    ])
  ) {
    return false
  }
  if (v['version'] !== NETWORK_FILE_VERSION) return false
  if (!isClusterNodeId(v['nodeId'])) return false
  if (!isBase64Url(v['publicKey'])) return false
  if (!isClusterCertificateText(v['certificate'])) return false
  if (!isBase64Url(v['accessKey'])) return false
  if (
    v['suggestedEndpoint'] !== undefined &&
    parseClusterEndpoint(v['suggestedEndpoint']) === undefined
  ) {
    return false
  }
  return true
}

function utf8ToBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToUtf8(b64u: string): string | undefined {
  if (!isBase64Url(b64u)) return undefined
  const pad = (4 - (b64u.length % 4)) % 4
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad)
  let binary: string
  try {
    binary = atob(b64)
  } catch {
    return undefined
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

export function encodeClusterInvite(invite: ClusterInvite): string {
  if (!isClusterInvite(invite)) {
    throw new Error('无效的集群邀请信息')
  }
  const canonical: ClusterInvite = {
    version: invite.version,
    nodeId: invite.nodeId,
    publicKey: invite.publicKey,
    certificate: invite.certificate,
    accessKey: invite.accessKey,
    ...(invite.suggestedEndpoint === undefined
      ? {}
      : { suggestedEndpoint: parseClusterEndpoint(invite.suggestedEndpoint)!.endpoint }),
  }
  return utf8ToBase64Url(JSON.stringify(canonical))
}

export function decodeClusterInvite(raw: unknown): ClusterInvite | undefined {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    const jsonText = trimmed.startsWith('{') ? trimmed : base64UrlToUtf8(trimmed)
    if (jsonText === undefined) return undefined
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      return undefined
    }
  }
  if (!isClusterInvite(parsed)) return undefined
  const endpoint =
    parsed.suggestedEndpoint === undefined
      ? undefined
      : parseClusterEndpoint(parsed.suggestedEndpoint)?.endpoint
  return {
    version: parsed.version,
    nodeId: parsed.nodeId,
    publicKey: parsed.publicKey,
    certificate: parsed.certificate,
    accessKey: parsed.accessKey,
    ...(endpoint === undefined ? {} : { suggestedEndpoint: endpoint }),
  }
}

export function isWorkOrigin(v: unknown): v is WorkOrigin {
  if (!isObject(v)) return false
  if (!hasOnlyKeys(v, ['nodeId', 'nodeName', 'dataLocation', 'serviceInstance', 'isRemote'])) return false
  return (
    (v['nodeId'] === undefined || isClusterNodeId(v['nodeId'])) &&
    isNonEmptyText(v['nodeName']) &&
    isNonEmptyText(v['dataLocation']) &&
    isNonEmptyText(v['serviceInstance']) &&
    typeof v['isRemote'] === 'boolean'
  )
}

export function isWorkspaceCandidate(v: unknown): v is WorkspaceCandidate {
  if (!isObject(v)) return false
  if (!hasOnlyKeys(v, ['path', 'label', 'source', 'lastUsedAt', 'sessionCount'])) return false
  const src = v['source']
  return (
    isNonEmptyText(v['path']) &&
    isNonEmptyText(v['label']) &&
    (src === 'recent' || src === 'configured' || src === 'home') &&
    (v['lastUsedAt'] === undefined || (typeof v['lastUsedAt'] === 'number' && Number.isFinite(v['lastUsedAt']))) &&
    (v['sessionCount'] === undefined || (typeof v['sessionCount'] === 'number' && Number.isSafeInteger(v['sessionCount']) && v['sessionCount'] >= 0))
  )
}

export function decodeClusterWireMessage(
  raw: unknown,
  options?: { readonly authenticated?: boolean },
): ClusterWireMessage | undefined {
  const authenticated = options?.authenticated === true
  const maxBytes = authenticated ? CLUSTER_BUSINESS_MAX_FRAME_BYTES : CLUSTER_HANDSHAKE_MAX_FRAME_BYTES
  let value: unknown = raw
  if (typeof raw === 'string') {
    if (new TextEncoder().encode(raw).byteLength > maxBytes) return undefined
    try {
      value = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (!isObject(value) || typeof value['t'] !== 'string') return undefined

  switch (value['t']) {
    case 'challenge':
      return hasOnlyKeys(value, ['t', 'nonce']) && isBase64Url(value['nonce'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'hello':
      return hasOnlyKeys(value, [
        't',
        'protocol',
        'role',
        'expectedNodeId',
        'publicKey',
        'certificate',
        'name',
        'softwareVersion',
        'accessKey',
        'signature',
      ]) &&
        value['protocol'] === CLUSTER_PROTOCOL &&
        value['role'] === 'peer' &&
        isClusterNodeId(value['expectedNodeId']) &&
        isBase64Url(value['publicKey']) &&
        isClusterCertificateText(value['certificate']) &&
        isNonEmptyText(value['name']) &&
        isNonEmptyText(value['softwareVersion']) &&
        (value['accessKey'] === null || isBase64Url(value['accessKey'])) &&
        isBase64Url(value['signature'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'welcome':
      return hasOnlyKeys(value, [
        't',
        'protocol',
        'nodeId',
        'publicKey',
        'certificate',
        'name',
        'softwareVersion',
        'signature',
      ]) &&
        value['protocol'] === CLUSTER_PROTOCOL &&
        isClusterNodeId(value['nodeId']) &&
        isBase64Url(value['publicKey']) &&
        isClusterCertificateText(value['certificate']) &&
        isNonEmptyText(value['name']) &&
        isNonEmptyText(value['softwareVersion']) &&
        isBase64Url(value['signature'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'summary':
      return hasOnlyKeys(value, ['t', 'summary']) && isClusterNodeSummary(value['summary'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'ping':
      return hasOnlyKeys(value, ['t', 'id']) && isNonEmptyText(value['id'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'pong':
      return hasOnlyKeys(value, ['t', 'id']) && isNonEmptyText(value['id'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'error':
      return hasOnlyKeys(value, ['t', 'code']) &&
        CLUSTER_ERROR_CODES.includes(value['code'] as ClusterErrorCode)
        ? (value as ClusterWireMessage)
        : undefined
    case 'rpc.req':
      return authenticated &&
        hasOnlyKeys(value, ['t', 'id', 'method', 'params']) &&
        isNonEmptyText(value['id']) &&
        value['id'].length <= 128 &&
        CLUSTER_RPC_METHODS.includes(value['method'] as ClusterRpcMethod) &&
        isObject(value['params'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'rpc.res':
      if (!authenticated || !isNonEmptyText(value['id']) || value['id'].length > 128) return undefined
      if (value['ok'] === true) {
        return hasOnlyKeys(value, ['t', 'id', 'ok', 'result'])
          ? (value as ClusterWireMessage)
          : undefined
      }
      if (value['ok'] === false) {
        return hasOnlyKeys(value, ['t', 'id', 'ok', 'code', 'error']) &&
          CLUSTER_RPC_ERROR_CODES.includes(value['code'] as ClusterRpcErrorCode) &&
          isNonEmptyText(value['error'])
          ? (value as ClusterWireMessage)
          : undefined
      }
      return undefined
    case 'rpc.chunk': {
      const index = value['index']
      const total = value['total']
      return authenticated &&
        hasOnlyKeys(value, ['t', 'id', 'chunkId', 'index', 'total', 'data']) &&
        isNonEmptyText(value['id']) &&
        value['id'].length <= 128 &&
        isNonEmptyText(value['chunkId']) &&
        value['chunkId'].length <= 128 &&
        typeof total === 'number' &&
        Number.isSafeInteger(total) &&
        total >= 1 &&
        total <= 256 &&
        typeof index === 'number' &&
        Number.isSafeInteger(index) &&
        index >= 0 &&
        index < total &&
        typeof value['data'] === 'string' &&
        value['data'].length > 0 &&
        value['data'].length <= CLUSTER_BUSINESS_MAX_FRAME_BYTES &&
        (value['data'].length <= CLUSTER_BUSINESS_MAX_FRAME_BYTES / 3 ||
          new TextEncoder().encode(value['data']).byteLength <= CLUSTER_BUSINESS_MAX_FRAME_BYTES)
        ? (value as ClusterWireMessage)
        : undefined
    }
    case 'stream.open':
      return authenticated &&
        hasOnlyKeys(value, ['t', 'streamId', 'kind', 'init']) &&
        isNonEmptyText(value['streamId']) &&
        value['streamId'].length <= 128 &&
        CLUSTER_STREAM_KINDS.includes(value['kind'] as ClusterStreamKind) &&
        (value['init'] === undefined || isObject(value['init']))
        ? (value as ClusterWireMessage)
        : undefined
    case 'stream.opened':
      if (!authenticated || !isNonEmptyText(value['streamId']) || value['streamId'].length > 128) return undefined
      if (value['ok'] === true) {
        return hasOnlyKeys(value, ['t', 'streamId', 'ok'])
          ? (value as ClusterWireMessage)
          : undefined
      }
      if (value['ok'] === false) {
        return hasOnlyKeys(value, ['t', 'streamId', 'ok', 'code', 'error']) &&
          CLUSTER_RPC_ERROR_CODES.includes(value['code'] as ClusterRpcErrorCode) &&
          isNonEmptyText(value['error'])
          ? (value as ClusterWireMessage)
          : undefined
      }
      return undefined
    case 'stream.frame':
      return authenticated &&
        hasOnlyKeys(value, ['t', 'streamId', 'payload']) &&
        isNonEmptyText(value['streamId']) &&
        value['streamId'].length <= 128 &&
        isObject(value['payload'])
        ? (value as ClusterWireMessage)
        : undefined
    case 'stream.chunk': {
      const index = value['index']
      const total = value['total']
      return authenticated &&
        hasOnlyKeys(value, ['t', 'streamId', 'chunkId', 'index', 'total', 'data']) &&
        isNonEmptyText(value['streamId']) &&
        value['streamId'].length <= 128 &&
        isNonEmptyText(value['chunkId']) &&
        value['chunkId'].length <= 128 &&
        typeof total === 'number' &&
        Number.isSafeInteger(total) &&
        total >= 1 &&
        total <= 256 &&
        typeof index === 'number' &&
        Number.isSafeInteger(index) &&
        index >= 0 &&
        index < total &&
        typeof value['data'] === 'string' &&
        value['data'].length > 0 &&
        value['data'].length <= CLUSTER_BUSINESS_MAX_FRAME_BYTES &&
        (value['data'].length <= CLUSTER_BUSINESS_MAX_FRAME_BYTES / 3 ||
          new TextEncoder().encode(value['data']).byteLength <= CLUSTER_BUSINESS_MAX_FRAME_BYTES)
        ? (value as ClusterWireMessage)
        : undefined
    }
    case 'stream.close':
      return authenticated &&
        hasOnlyKeys(value, ['t', 'streamId', 'reason']) &&
        isNonEmptyText(value['streamId']) &&
        value['streamId'].length <= 128 &&
        (value['reason'] === undefined || typeof value['reason'] === 'string')
        ? (value as ClusterWireMessage)
        : undefined
    default:
      return undefined
  }
}

const isBoundedString = (v: unknown, maxLen: number): v is string =>
  typeof v === 'string' && v.length <= maxLen

export function isClusterNearbyRequest(v: unknown): v is ClusterNearbyRequest {
  if (!isObject(v)) return false
  if (!hasOnlyKeys(v, ['id', 'deviceName', 'verificationCode', 'createdAt'])) return false
  return (
    isBoundedString(v['id'], 128) &&
    v['id'].length > 0 &&
    isBoundedString(v['deviceName'], 256) &&
    isBoundedString(v['verificationCode'], 32) &&
    typeof v['createdAt'] === 'number' &&
    Number.isFinite(v['createdAt'])
  )
}

export function decodeClusterAction(v: unknown): ClusterAction | undefined {
  if (!isObject(v) || typeof v['type'] !== 'string') return undefined

  switch (v['type']) {
    case 'companion.issue':
      return typeof v.name === 'string' && typeof v.endpoint === 'string' ? v as ClusterAction : undefined
    case 'companion.revoke':
      return typeof v.id === 'string' ? v as ClusterAction : undefined
    case 'nearby.configure':
      return hasOnlyKeys(v, ['type', 'enabled', 'hostName']) &&
        typeof v['enabled'] === 'boolean' &&
        (v['hostName'] === undefined || isBoundedString(v['hostName'], 256))
        ? (v as ClusterAction)
        : undefined
    case 'nearby.approve':
      return hasOnlyKeys(v, ['type', 'requestId', 'endpoints']) &&
        isBoundedString(v['requestId'], 128) &&
        v['requestId'].length > 0 &&
        Array.isArray(v['endpoints']) &&
        v['endpoints'].length <= 16 &&
        v['endpoints'].every((ep) => isBoundedString(ep, 512))
        ? (v as ClusterAction)
        : undefined
    case 'nearby.reject':
      return hasOnlyKeys(v, ['type', 'requestId', 'reason']) &&
        isBoundedString(v['requestId'], 128) &&
        v['requestId'].length > 0 &&
        (v['reason'] === undefined || isBoundedString(v['reason'], 256))
        ? (v as ClusterAction)
        : undefined
    case 'listen.set':
      return hasOnlyKeys(v, ['type', 'enabled', 'host', 'port']) &&
        typeof v['enabled'] === 'boolean' &&
        (v['host'] === undefined || isBoundedString(v['host'], 512)) &&
        (v['port'] === undefined || isClusterPort(v['port']))
        ? (v as ClusterAction)
        : undefined
    case 'invite.export':
      return hasOnlyKeys(v, ['type', 'suggestedEndpoint']) &&
        (v['suggestedEndpoint'] === undefined || isBoundedString(v['suggestedEndpoint'], 512))
        ? (v as ClusterAction)
        : undefined
    case 'invite.import':
      return hasOnlyKeys(v, ['type', 'invite', 'endpoint', 'label']) &&
        (isBoundedString(v['invite'], 65_536) || isClusterInvite(v['invite'])) &&
        (v['endpoint'] === undefined || isBoundedString(v['endpoint'], 512)) &&
        (v['label'] === undefined || isBoundedString(v['label'], 512))
        ? (v as ClusterAction)
        : undefined
    case 'peer.endpoint':
      return hasOnlyKeys(v, ['type', 'nodeId', 'endpoint', 'label']) &&
        isClusterNodeId(v['nodeId']) &&
        isBoundedString(v['endpoint'], 512) &&
        (v['label'] === undefined || isBoundedString(v['label'], 512))
        ? (v as ClusterAction)
        : undefined
    case 'peer.enabled':
      return hasOnlyKeys(v, ['type', 'nodeId', 'enabled']) &&
        isClusterNodeId(v['nodeId']) &&
        typeof v['enabled'] === 'boolean'
        ? (v as ClusterAction)
        : undefined
    case 'peer.remove':
      return hasOnlyKeys(v, ['type', 'nodeId']) && isClusterNodeId(v['nodeId'])
        ? (v as ClusterAction)
        : undefined
    case 'pairing.reset':
      return hasOnlyKeys(v, ['type']) ? (v as ClusterAction) : undefined
    case 'reconnect':
      return hasOnlyKeys(v, ['type', 'nodeId']) &&
        (v['nodeId'] === undefined || isClusterNodeId(v['nodeId']))
        ? (v as ClusterAction)
        : undefined
    default:
      return undefined
  }
}

export function isClusterPeerStatus(v: unknown): v is ClusterPeerStatus {
  if (!isObject(v)) return false
  if (
    !hasOnlyKeys(v, [
      'nodeId',
      'name',
      'paired',
      'state',
      'endpoint',
      'enabled',
      'label',
      'direction',
      'summary',
      'lastError',
    ])
  ) {
    return false
  }
  return (
    isClusterNodeId(v['nodeId']) &&
    typeof v['name'] === 'string' &&
    typeof v['paired'] === 'boolean' &&
    CLUSTER_PEER_STATES.includes(v['state'] as ClusterPeerConnectionState) &&
    (v['endpoint'] === undefined || parseClusterEndpoint(v['endpoint']) !== undefined) &&
    typeof v['enabled'] === 'boolean' &&
    (v['label'] === undefined || typeof v['label'] === 'string') &&
    (v['direction'] === undefined || v['direction'] === 'outbound' || v['direction'] === 'inbound') &&
    (v['summary'] === undefined || isClusterNodeSummary(v['summary'])) &&
    (v['lastError'] === undefined || typeof v['lastError'] === 'string')
  )
}

export function isClusterProjection(v: unknown): v is ClusterProjection {
  if (!isObject(v)) return false
  if (
    !hasOnlyKeys(v, [
      'nodeId',
      'listen',
      'listening',
      'listenError',
      'nearbyListening',
      'nearbyRequest',
      'peers',
      'companions',
    ])
  ) {
    return false
  }
  return (
    validCompanions(v.companions) &&
    (v['nodeId'] === undefined || isClusterNodeId(v['nodeId'])) &&
    isClusterListenConfig(v['listen']) &&
    typeof v['listening'] === 'boolean' &&
    (v['listenError'] === undefined || typeof v['listenError'] === 'string') &&
    (v['nearbyListening'] === undefined || typeof v['nearbyListening'] === 'boolean') &&
    (v['nearbyRequest'] === undefined || isClusterNearbyRequest(v['nearbyRequest'])) &&
    Array.isArray(v['peers']) &&
    v['peers'].every(isClusterPeerStatus)
  )
}
