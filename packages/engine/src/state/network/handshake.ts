/**
 * 集群双向质询握手的规范摘要编码、签名与验签。
 */

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import {
  CLUSTER_PROTOCOL,
  isBase64Url,
  isClusterNodeId,
  type ClusterNodeId,
} from '@magic/protocol'
import { clusterKeyAlgorithmOf } from './certificate.ts'

export type ClusterHandshakeDirection = 'hello' | 'welcome'

export type ClusterHandshakeTranscriptInput = {
  readonly direction: ClusterHandshakeDirection
  readonly nonce: string
  readonly expectedNodeId: ClusterNodeId
  readonly role: 'peer'
  readonly publicKey: string
  readonly name: string
  readonly softwareVersion: string
  readonly accessKey: string | null
}

function encodeLengthPrefixed(chunks: readonly Uint8Array[]): Buffer {
  let total = 0
  for (const chunk of chunks) {
    total += 4 + chunk.byteLength
  }
  const out = Buffer.allocUnsafe(total)
  let offset = 0
  for (const chunk of chunks) {
    out.writeUInt32BE(chunk.byteLength, offset)
    offset += 4
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function buildHandshakeTranscript(input: ClusterHandshakeTranscriptInput): Buffer {
  if (input.direction !== 'hello' && input.direction !== 'welcome') {
    throw new Error('无效的握手方向')
  }
  if (!isBase64Url(input.nonce)) {
    throw new Error('无效的握手 nonce')
  }
  const nonceBytes = Buffer.from(input.nonce, 'base64url')
  if (nonceBytes.byteLength !== 32) {
    throw new Error('握手 nonce 必须为 32 字节')
  }
  if (!isClusterNodeId(input.expectedNodeId)) {
    throw new Error('无效的预期节点标识')
  }
  if (input.role !== 'peer') {
    throw new Error('无效的握手角色')
  }
  if (!isBase64Url(input.publicKey)) {
    throw new Error('无效的公钥编码')
  }
  const publicKeyDer = Buffer.from(input.publicKey, 'base64url')

  let accessKeyBytes: Buffer
  if (input.accessKey === null) {
    accessKeyBytes = Buffer.alloc(0)
  } else {
    if (!isBase64Url(input.accessKey)) {
      throw new Error('无效的 accessKey 编码')
    }
    accessKeyBytes = Buffer.from(input.accessKey, 'base64url')
    if (accessKeyBytes.byteLength !== 32) {
      throw new Error('accessKey 必须为 32 字节')
    }
  }

  return encodeLengthPrefixed([
    Buffer.from(CLUSTER_PROTOCOL, 'utf8'),
    Buffer.from(input.direction, 'utf8'),
    nonceBytes,
    Buffer.from(input.expectedNodeId, 'utf8'),
    Buffer.from(input.role, 'utf8'),
    publicKeyDer,
    Buffer.from(input.name, 'utf8'),
    Buffer.from(input.softwareVersion, 'utf8'),
    accessKeyBytes,
  ])
}

export function signClusterHandshake(
  input: ClusterHandshakeTranscriptInput,
  privateKeyB64u: string,
): string {
  const transcript = buildHandshakeTranscript(input)
  const keyObj = createPrivateKey({
    key: Buffer.from(privateKeyB64u, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  })
  const alg = clusterKeyAlgorithmOf(keyObj)
  if (alg === undefined) {
    throw new Error('集群私钥必须是 ECDSA P-256 或 Ed25519')
  }
  return sign(alg === 'ecdsa-p256' ? 'sha256' : null, transcript, keyObj).toString('base64url')
}

export function verifyClusterHandshake(
  input: ClusterHandshakeTranscriptInput,
  signatureB64u: string,
  publicKeyB64u: string,
): boolean {
  if (!isBase64Url(signatureB64u) || !isBase64Url(publicKeyB64u)) return false
  try {
    const signature = Buffer.from(signatureB64u, 'base64url')
    const spkiDer = Buffer.from(publicKeyB64u, 'base64url')
    const keyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
    const alg = clusterKeyAlgorithmOf(keyObj)
    if (alg === undefined) return false
    if (alg === 'ed25519') {
      if (signature.byteLength !== 64) return false
    } else if (signature.byteLength < 8 || signature.byteLength > 72) {
      return false
    }
    const transcript = buildHandshakeTranscript(input)
    return verify(alg === 'ecdsa-p256' ? 'sha256' : null, transcript, keyObj, signature)
  } catch {
    return false
  }
}
