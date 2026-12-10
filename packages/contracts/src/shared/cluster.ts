/**
 * 共享语言 · 引擎集群互联契约（U142）。
 *
 * 仅含常量与纯类型定义（零运行时依赖）。
 */

export const CLUSTER_PROTOCOL = 'magic-cluster.v1' as const
export const CLUSTER_PATH = '/magic/cluster' as const
export const CLUSTER_DEFAULT_HOST = '0.0.0.0' as const
export const CLUSTER_DEFAULT_PORT = 47471
export const NETWORK_FILE_NAME = 'network.json' as const
export const NETWORK_FILE_VERSION = 1 as const
export const CLUSTER_MAX_FRAME_BYTES = 65_536
export const CLUSTER_MAX_SEND_BACKLOG_BYTES = 256 * 1024

/** 64 位小写十六进制节点标识（SPKI DER 公钥的 SHA-256）。 */
export type ClusterNodeId = string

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

export type ClusterProjection = {
  readonly nodeId?: ClusterNodeId
  readonly listen: ClusterListenConfig
  readonly listening: boolean
  readonly listenError?: string
  readonly peers: readonly ClusterPeerStatus[]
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

export type ClusterAction =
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
