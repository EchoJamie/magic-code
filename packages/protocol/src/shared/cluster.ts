/**
 * 共享语言 · 引擎集群互联契约。
 *
 * 仅含常量与纯类型定义（零运行时依赖）。
 */

export const CLUSTER_PROTOCOL = 'magic-cluster.v1' as const
export const CLUSTER_PATH = '/magic/cluster' as const
export const COMPANION_PATH = '/magic/companion' as const
export const NEARBY_PAIR_PATH = '/magic/pair' as const
export const CLUSTER_DEFAULT_HOST = '0.0.0.0' as const
export const CLUSTER_DEFAULT_PORT = 47471
export const NETWORK_FILE_NAME = 'network.json' as const
export const NETWORK_FILE_VERSION = 1 as const
export const CLUSTER_HANDSHAKE_MAX_FRAME_BYTES = 65_536
export const CLUSTER_MAX_FRAME_BYTES = CLUSTER_HANDSHAKE_MAX_FRAME_BYTES
export const CLUSTER_BUSINESS_MAX_FRAME_BYTES = 1_048_576
export const CLUSTER_CHUNK_THRESHOLD_BYTES = 262_144
export const CLUSTER_MAX_SEND_BACKLOG_BYTES = 16 * 1024 * 1024
export const CLUSTER_SLOW_CONSUMER_GRACE_MS = 30_000
export const CLUSTER_MAX_UNAUTH_INBOUND = 32

/** 64 位小写十六进制节点标识（SPKI DER 公钥的 SHA-256）。 */
export type ClusterNodeId = string

/** 工作所属节点来源（单机/远端工作与会话统一标识）。 */
export type WorkOrigin = {
  readonly nodeId?: ClusterNodeId
  readonly nodeName: string
  readonly dataLocation: string
  readonly serviceInstance: string
  readonly isRemote: boolean
}

/** 节点工作区候选目录。 */
export type WorkspaceCandidate = {
  readonly path: string
  readonly label: string
  readonly source: 'recent' | 'configured' | 'home'
  readonly lastUsedAt?: number
  readonly sessionCount?: number
}

export type ClusterStreamKind = 'client' | 'observer'

export type ClusterRpcErrorCode =
  | 'PEER_OFFLINE'
  | 'TIMEOUT'
  | 'NOT_FOUND'
  | 'INVALID_PATH'
  | 'INVALID_PARAMS'
  | 'AMBIGUOUS'
  | 'BUSY'
  | 'UNSUPPORTED'
  | 'INTERNAL'

export type ClusterRpcMethod =
  | 'companion'
  | 'workspace.list'
  | 'workspace.validate'
  | 'session.resolve'
  | 'native.sessions'
  | 'native.history'
  | 'native.inspect'
  | 'native.stop'
  | 'native.read'
  | 'native.delivered'
  | 'native.session.manage'
  | 'native.memory'
  | 'native.memory.source'
  | 'native.question.answer'
  | 'native.goal.toggle'

export type ClusterListenConfig = {
  readonly enabled: boolean
  readonly host: string
  readonly port: number
}

export type ClusterPeerTarget = {
  readonly endpoint: string
  readonly enabled: boolean
  readonly label?: string
}

export type ClusterPeerRecord = {
  readonly publicKey: string
  readonly certificate: string
  readonly name: string
  readonly paired: boolean
  readonly target?: ClusterPeerTarget
  readonly pendingAccessKey?: string
}

export type ClusterIdentityRecord = {
  readonly privateKey: string
  readonly publicKey: string
  readonly certificate: string
  readonly accessKey: string
}

export type ClusterNetworkFile = {
  readonly version: typeof NETWORK_FILE_VERSION
  readonly identity?: ClusterIdentityRecord
  readonly listen: ClusterListenConfig
  readonly peers: Readonly<Record<ClusterNodeId, ClusterPeerRecord>>
  readonly companions?: readonly (CompanionDevice & { readonly apnsToken?: string })[]
}

/** 仅在生成二维码时返回。nodeId 即 TLS 证书 SPKI 的 SHA-256 指纹。 */
export type CompanionInvite = {
  readonly role: 'companion'
  readonly nodeId: ClusterNodeId
  readonly endpoint: string
  readonly token: string
}

/** id 是随机令牌的 SHA-256 摘要，服务端不保留令牌本身。 */
export type CompanionDevice = {
  readonly id: string
  readonly name: string
}

export type ClusterInvite = {
  readonly version: typeof NETWORK_FILE_VERSION
  readonly nodeId: ClusterNodeId
  readonly publicKey: string
  readonly certificate: string
  readonly accessKey: string
  readonly suggestedEndpoint?: string
}

export type ClusterPeerConnectionState =
  | 'offline'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'attention'

export type ClusterNodeSummary = {
  readonly nodeId: ClusterNodeId
  readonly name: string
  readonly dataLocation: string
  readonly softwareVersion: string
  readonly clusterProtocol: typeof CLUSTER_PROTOCOL
}

export type ClusterPeerStatus = {
  readonly nodeId: ClusterNodeId
  readonly name: string
  readonly paired: boolean
  readonly state: ClusterPeerConnectionState
  readonly endpoint?: string
  readonly enabled: boolean
  readonly label?: string
  readonly direction?: 'outbound' | 'inbound'
  readonly summary?: ClusterNodeSummary
  readonly lastError?: string
}

export type ClusterNearbyRequest = {
  readonly id: string
  readonly deviceName: string
  readonly verificationCode: string
  readonly createdAt: number
}

export type ClusterProjection = {
  readonly nodeId?: ClusterNodeId
  readonly listen: ClusterListenConfig
  readonly listening: boolean
  readonly listenError?: string
  readonly nearbyListening?: boolean
  readonly nearbyRequest?: ClusterNearbyRequest
  readonly peers: readonly ClusterPeerStatus[]
  readonly companions?: readonly CompanionDevice[]
}

export type ClusterErrorCode =
  | 'AUTH_FAILED'
  | 'IDENTITY_MISMATCH'
  | 'SELF_CONNECTION'
  | 'PROTOCOL_ERROR'
  | 'STORE_UNAVAILABLE'
  | 'DUPLICATE_CONNECTION'

export type ClusterWireMessage =
  | {
      readonly t: 'challenge'
      readonly nonce: string
    }
  | {
      readonly t: 'hello'
      readonly protocol: typeof CLUSTER_PROTOCOL
      readonly role: 'peer'
      readonly expectedNodeId: ClusterNodeId
      readonly publicKey: string
      readonly certificate: string
      readonly name: string
      readonly softwareVersion: string
      readonly accessKey: string | null
      readonly signature: string
    }
  | {
      readonly t: 'welcome'
      readonly protocol: typeof CLUSTER_PROTOCOL
      readonly nodeId: ClusterNodeId
      readonly publicKey: string
      readonly certificate: string
      readonly name: string
      readonly softwareVersion: string
      readonly signature: string
    }
  | {
      readonly t: 'summary'
      readonly summary: ClusterNodeSummary
    }
  | {
      readonly t: 'ping'
      readonly id: string
    }
  | {
      readonly t: 'pong'
      readonly id: string
    }
  | {
      readonly t: 'error'
      readonly code: ClusterErrorCode
    }
  | {
      readonly t: 'rpc.req'
      readonly id: string
      readonly method: ClusterRpcMethod
      readonly params: Record<string, unknown>
    }
  | {
      readonly t: 'rpc.res'
      readonly id: string
      readonly ok: true
      readonly result: unknown
    }
  | {
      readonly t: 'rpc.res'
      readonly id: string
      readonly ok: false
      readonly code: ClusterRpcErrorCode
      readonly error: string
    }
  | {
      readonly t: 'rpc.chunk'
      readonly id: string
      readonly chunkId: string
      readonly index: number
      readonly total: number
      readonly data: string
    }
  | {
      readonly t: 'stream.open'
      readonly streamId: string
      readonly kind: ClusterStreamKind
      readonly init?: Record<string, unknown>
    }
  | {
      readonly t: 'stream.opened'
      readonly streamId: string
      readonly ok: true
    }
  | {
      readonly t: 'stream.opened'
      readonly streamId: string
      readonly ok: false
      readonly code: ClusterRpcErrorCode
      readonly error: string
    }
  | {
      readonly t: 'stream.frame'
      readonly streamId: string
      readonly payload: Record<string, unknown>
    }
  | {
      readonly t: 'stream.chunk'
      readonly streamId: string
      readonly chunkId: string
      readonly index: number
      readonly total: number
      readonly data: string
    }
  | {
      readonly t: 'stream.close'
      readonly streamId: string
      readonly reason?: string
    }

export type ClusterAction =
  | { readonly type: 'companion.issue'; readonly name: string; readonly endpoint: string }
  | { readonly type: 'companion.revoke'; readonly id: string }
  | { readonly type: 'nearby.configure'; readonly enabled: boolean; readonly hostName?: string }
  | { readonly type: 'nearby.approve'; readonly requestId: string; readonly endpoints: readonly string[] }
  | { readonly type: 'nearby.reject'; readonly requestId: string; readonly reason?: string }
  | {
      readonly type: 'listen.set'
      readonly enabled: boolean
      readonly host?: string
      readonly port?: number
    }
  | {
      readonly type: 'invite.export'
      readonly suggestedEndpoint?: string
    }
  | {
      readonly type: 'invite.import'
      readonly invite: string | ClusterInvite
      readonly endpoint?: string
      readonly label?: string
    }
  | {
      readonly type: 'peer.endpoint'
      readonly nodeId: ClusterNodeId
      readonly endpoint: string
      readonly label?: string
    }
  | {
      readonly type: 'peer.enabled'
      readonly nodeId: ClusterNodeId
      readonly enabled: boolean
    }
  | {
      readonly type: 'peer.remove'
      readonly nodeId: ClusterNodeId
    }
  | {
      readonly type: 'pairing.reset'
    }
  | {
      readonly type: 'reconnect'
      readonly nodeId?: ClusterNodeId
    }
