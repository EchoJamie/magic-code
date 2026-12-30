/**
 * 集群身份、X.509 DER 证书、握手签名与 `<magic.base>/network.json` 持久存储公开入口。
 *
 * 按职责分层组织在 `./network/` 下：
 * - `certificate.ts`：ASN.1 DER / X.509 v3 证书构造、身份生成与校验；
 * - `handshake.ts`：双向质询握手规范摘要与签名/验签；
 * - `store.ts`：`network.json` 加锁持久化、语义校验与离线投影；
 * - `companion.ts`：伴侣设备配对与推送令牌；
 * - `pairing.ts`：集群身份初始化、监听配置、邀请与节点配对状态机。
 */

export {
  certificatePemOf,
  clusterDnsNameOf,
  clusterNodeIdOf,
  clusterNodeIdOfPublicKeyB64u,
  generateClusterIdentity,
  privateKeyPemOf,
  verifyClusterCertificate,
} from './network/certificate.ts'

export {
  buildHandshakeTranscript,
  signClusterHandshake,
  verifyClusterHandshake,
  type ClusterHandshakeDirection,
  type ClusterHandshakeTranscriptInput,
} from './network/handshake.ts'

export {
  buildOfflineClusterProjection,
  defaultClusterNetworkFile,
  loadNetworkFile,
  networkFilePathOf,
  type LoadedNetworkState,
  type NetworkOutcome,
} from './network/store.ts'

export {
  companionDeviceId,
  registerPushToken,
  updateCompanionPairing,
} from './network/companion.ts'

export {
  commitInboundPairing,
  commitOutboundPairing,
  ensureClusterIdentity,
  exportClusterInvite,
  importClusterInvite,
  removeClusterPeer,
  resetClusterPairing,
  setClusterListen,
  setClusterPeerEnabled,
  updateClusterPeerEndpoint,
} from './network/pairing.ts'
