/**
 * 引擎侧被动近场配对控制器（`/magic/pair` WSS + `magic-nearby-pair-v1`）。
 *
 * 与 MagicKit `NearbyPairingCrypto` 保持逐字节一致的 P-256 ECDH + HKDF-SHA256
 * 6 位核对码（SAS）与 AES-256-GCM 授权封包；仅响应已开启监听时的外部请求，不主动探测。
 */

import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import type {
  ClusterNearbyRequest,
  CompanionInvite,
  MagicHome,
} from '@magic/protocol'
import { updateCompanionPairing } from '../../state/index.ts'

export const NEARBY_PAIRING_SERVICE_TYPE = '_magicpair._tcp' as const
const MAX_PAIRING_FRAME_BYTES = 65_536
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_CONFIRM_TIMEOUT_MS = 60_000

export type NearbyPairGrantPayload = {
  readonly invite: CompanionInvite
  readonly hostName: string
  readonly endpoints: readonly string[]
  readonly serviceName?: string
}

type PairHello = {
  readonly type: 'pair.hello'
  readonly version: 1
  readonly deviceName: string
  readonly clientPublicKey: string
  readonly clientNonce: string
}

type PairChallenge = {
  readonly type: 'pair.challenge'
  readonly version: 1
  readonly hostName: string
  readonly nodeId: string
  readonly serverPublicKey: string
  readonly serverNonce: string
}

type PairResult = {
  readonly type: 'pair.result'
  readonly accepted: boolean
  readonly encryptedPayload?: string
  readonly reason?: string
}

export type NearbyPairSocket = {
  send(data: string): unknown
  close(code?: number, reason?: string): unknown
}

export type NearbyPairingTimings = {
  readonly handshakeTimeoutMs?: number
  readonly confirmTimeoutMs?: number
  readonly now?: () => number
}

export function buildNearbyTranscriptHash(
  clientPubRaw: Uint8Array,
  serverPubRaw: Uint8Array,
  clientNonce: Uint8Array,
  serverNonce: Uint8Array,
  nodeId: string,
): Buffer {
  const hash = createHash('sha256')
  hash.update(Buffer.from('magic-nearby-pair-v1', 'utf8'))
  const fields = [
    Buffer.from(clientPubRaw),
    Buffer.from(serverPubRaw),
    Buffer.from(clientNonce),
    Buffer.from(serverNonce),
    Buffer.from(nodeId, 'utf8'),
  ]
  for (const field of fields) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(field.byteLength, 0)
    hash.update(length)
    hash.update(field)
  }
  return hash.digest()
}

export function deriveNearbyKeys(
  serverEcdh: ReturnType<typeof createECDH>,
  clientPubRaw: Uint8Array,
  transcriptHash: Uint8Array,
): { readonly sasCode: string; readonly symmetricKey: Buffer } {
  if (clientPubRaw.byteLength !== 64) {
    throw new Error('客户端公钥长度无效')
  }
  const uncompressed = Buffer.concat([Buffer.from([0x04]), Buffer.from(clientPubRaw)])
  const sharedSecret = serverEcdh.computeSecret(uncompressed)
  const sasBytes = Buffer.from(hkdfSync('sha256', sharedSecret, transcriptHash, Buffer.from('sas', 'utf8'), 4))
  const value = sasBytes.readUInt32BE(0) % 1_000_000
  const high = String(Math.floor(value / 1000)).padStart(3, '0')
  const low = String(value % 1000).padStart(3, '0')
  const symmetricKey = Buffer.from(
    hkdfSync('sha256', sharedSecret, transcriptHash, Buffer.from('aes-gcm-key', 'utf8'), 32),
  )
  return { sasCode: `${high} ${low}`, symmetricKey }
}

export function sealNearbyGrant(
  payload: NearbyPairGrantPayload,
  key: Uint8Array,
  transcriptHash: Uint8Array,
  nonce: Uint8Array = randomBytes(12),
): string {
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(transcriptHash)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  // 与 CryptoKit AES.GCM.SealedBox.combined 一致：nonce(12) || ciphertext || tag(16)
  return Buffer.concat([Buffer.from(nonce), ciphertext, authTag]).toString('base64')
}

export function openNearbyGrant(
  encoded: string,
  key: Uint8Array,
  transcriptHash: Uint8Array,
): NearbyPairGrantPayload {
  const combined = Buffer.from(encoded, 'base64')
  if (combined.byteLength < 12 + 16) {
    throw new Error('配对密文长度无效')
  }
  const nonce = combined.subarray(0, 12)
  const authTag = combined.subarray(combined.byteLength - 16)
  const ciphertext = combined.subarray(12, combined.byteLength - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(transcriptHash)
  decipher.setAuthTag(authTag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return JSON.parse(plaintext.toString('utf8')) as NearbyPairGrantPayload
}

function parsePairHello(raw: string): PairHello | undefined {
  if (Buffer.byteLength(raw, 'utf8') > MAX_PAIRING_FRAME_BYTES) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record['type'] !== 'pair.hello' || record['version'] !== 1) return undefined
  const deviceName = typeof record['deviceName'] === 'string' ? record['deviceName'].trim() : ''
  const clientPublicKey = record['clientPublicKey']
  const clientNonce = record['clientNonce']
  if (!deviceName || deviceName.length > 256) return undefined
  if (typeof clientPublicKey !== 'string' || typeof clientNonce !== 'string') return undefined
  return {
    type: 'pair.hello',
    version: 1,
    deviceName,
    clientPublicKey,
    clientNonce,
  }
}

function sendResultAndClose(ws: NearbyPairSocket, result: PairResult, closeCode: number, closeReason: string): void {
  try {
    ws.send(JSON.stringify(result))
  } catch {
    // ignore
  }
  try {
    ws.close(closeCode, closeReason)
  } catch {
    // ignore
  }
}

export type NearbyPairingControllerDeps = {
  readonly magic: MagicHome
  readonly defaultHostName: string
  readonly getNodeId: () => string | undefined
  readonly getListenPort: () => number
  readonly isEnabled: () => boolean
  readonly setEnabled: (enabled: boolean, hostName: string) => void
  readonly getHostName: () => string
  readonly setRequest: (request: ClusterNearbyRequest | undefined) => void
  readonly onStateChanged: () => void
  readonly timings?: NearbyPairingTimings
  readonly issueCompanion?: typeof updateCompanionPairing
}

export type NearbyPairingApproveOutcome =
  | { readonly ok: true; readonly encodedInvite: string }
  | { readonly ok: false; readonly error: string }

export type NearbyPairingController = {
  isEnabled(): boolean
  getHostName(): string
  configure(enabled: boolean, hostName?: string): void
  onOpen(ws: NearbyPairSocket): void
  onMessage(ws: NearbyPairSocket, raw: string): void
  onClose(ws: NearbyPairSocket): void
  approve(requestId: string, endpoints: readonly string[]): Promise<NearbyPairingApproveOutcome>
  reject(requestId: string, reason?: string): { readonly ok: true } | { readonly ok: false; readonly error: string }
  closeAll(reason?: string): void
}

type ActiveSession = {
  readonly id: string
  readonly ws: NearbyPairSocket
  readonly deviceName: string
  readonly symmetricKey: Buffer
  readonly transcriptHash: Buffer
  confirmTimer?: ReturnType<typeof setTimeout>
}

export function createNearbyPairingController(deps: NearbyPairingControllerDeps): NearbyPairingController {
  const handshakeTimeoutMs = deps.timings?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const confirmTimeoutMs = deps.timings?.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
  const now = deps.timings?.now ?? Date.now
  const issueCompanion = deps.issueCompanion ?? updateCompanionPairing

  let handshakeSocket: NearbyPairSocket | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  let activeSession: ActiveSession | undefined
  let approvingRequestId: string | undefined

  const clearHandshake = (): void => {
    if (handshakeTimer !== undefined) {
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
    }
    handshakeSocket = undefined
  }

  const clearActiveSession = (): void => {
    if (activeSession?.confirmTimer !== undefined) {
      clearTimeout(activeSession.confirmTimer)
      activeSession.confirmTimer = undefined
    }
    activeSession = undefined
    deps.setRequest(undefined)
  }

  const closeAll = (reason = 'cancelled'): void => {
    const hadRequest = activeSession !== undefined
    if (handshakeSocket !== undefined) {
      const ws = handshakeSocket
      clearHandshake()
      sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason }, 1000, reason)
    }
    if (activeSession !== undefined) {
      const ws = activeSession.ws
      approvingRequestId = undefined
      clearActiveSession()
      sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason }, 1000, reason)
    }
    if (hadRequest) deps.onStateChanged()
  }

  const rejectActive = (reason = 'declined'): void => {
    const session = activeSession
    if (session === undefined || approvingRequestId === session.id) return
    clearActiveSession()
    deps.onStateChanged()
    sendResultAndClose(session.ws, { type: 'pair.result', accepted: false, reason }, 1000, reason)
  }

  return {
    isEnabled() {
      return deps.isEnabled()
    },

    getHostName() {
      const current = deps.getHostName().trim()
      return current || deps.defaultHostName
    },

    configure(enabled, hostName) {
      const trimmed = hostName?.trim()
      const nextHostName = trimmed && trimmed.length > 0 ? trimmed : (deps.getHostName().trim() || deps.defaultHostName)
      deps.setEnabled(enabled, nextHostName)
      if (!enabled) {
        closeAll('cancelled')
      }
      deps.onStateChanged()
    },

    onOpen(ws) {
      if (!deps.isEnabled() || deps.getNodeId() === undefined) {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'disabled' }, 1008, 'disabled')
        return
      }
      if (handshakeSocket !== undefined || activeSession !== undefined) {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'busy' }, 1013, 'busy')
        return
      }
      handshakeSocket = ws
      handshakeTimer = setTimeout(() => {
        if (handshakeSocket !== ws) return
        clearHandshake()
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'timeout' }, 1008, 'timeout')
      }, handshakeTimeoutMs)
      handshakeTimer.unref?.()
    },

    onMessage(ws, raw) {
      if (handshakeSocket !== ws) {
        return
      }
      clearHandshake()
      const nodeId = deps.getNodeId()
      if (!deps.isEnabled() || nodeId === undefined) {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'disabled' }, 1008, 'disabled')
        return
      }
      if (activeSession !== undefined) {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'busy' }, 1013, 'busy')
        return
      }
      const hello = parsePairHello(raw)
      if (hello === undefined) {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'invalid' }, 1007, 'invalid')
        return
      }

      const clientPubRaw = Buffer.from(hello.clientPublicKey, 'base64')
      const clientNonce = Buffer.from(hello.clientNonce, 'base64')
      if (clientPubRaw.byteLength !== 64 || clientNonce.byteLength !== 16) {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'invalid' }, 1007, 'invalid')
        return
      }

      let serverPubRaw: Buffer
      let serverNonce: Buffer
      let transcriptHash: Buffer
      let keys: { readonly sasCode: string; readonly symmetricKey: Buffer }
      try {
        const serverEcdh = createECDH('prime256v1')
        serverEcdh.generateKeys()
        const fullPub = serverEcdh.getPublicKey()
        serverPubRaw = fullPub.subarray(1)
        serverNonce = randomBytes(16)
        transcriptHash = buildNearbyTranscriptHash(clientPubRaw, serverPubRaw, clientNonce, serverNonce, nodeId)
        keys = deriveNearbyKeys(serverEcdh, clientPubRaw, transcriptHash)
      } catch {
        sendResultAndClose(ws, { type: 'pair.result', accepted: false, reason: 'crypto-failure' }, 1008, 'crypto-failure')
        return
      }

      const hostName = deps.getHostName().trim() || deps.defaultHostName
      const challenge: PairChallenge = {
        type: 'pair.challenge',
        version: 1,
        hostName,
        nodeId,
        serverPublicKey: serverPubRaw.toString('base64'),
        serverNonce: serverNonce.toString('base64'),
      }

      try {
        ws.send(JSON.stringify(challenge))
      } catch {
        try { ws.close(1011, 'challenge-failed') } catch { /* ignore */ }
        return
      }

      const requestId = randomUUID()
      const session: ActiveSession = {
        id: requestId,
        ws,
        deviceName: hello.deviceName,
        symmetricKey: keys.symmetricKey,
        transcriptHash,
      }
      session.confirmTimer = setTimeout(() => {
        if (activeSession?.id !== requestId || approvingRequestId === requestId) return
        rejectActive('timeout')
      }, confirmTimeoutMs)
      session.confirmTimer.unref?.()

      activeSession = session
      deps.setRequest({
        id: requestId,
        deviceName: hello.deviceName,
        verificationCode: keys.sasCode,
        createdAt: now(),
      })
      deps.onStateChanged()
    },

    onClose(ws) {
      if (handshakeSocket === ws) {
        clearHandshake()
        return
      }
      if (activeSession?.ws === ws && approvingRequestId !== activeSession.id) {
        clearActiveSession()
        deps.onStateChanged()
      }
    },

    async approve(requestId, endpoints) {
      const session = activeSession
      if (session === undefined || session.id !== requestId) {
        return { ok: false, error: '配对请求已过期或已取消' }
      }
      if (approvingRequestId !== undefined) {
        return { ok: false, error: '正在处理该配对请求' }
      }
      approvingRequestId = session.id
      if (session.confirmTimer !== undefined) {
        clearTimeout(session.confirmTimer)
        session.confirmTimer = undefined
      }
      try {
        const cleanEndpoints = endpoints.map((ep) => ep.trim()).filter((ep) => ep.length > 0)
        const port = deps.getListenPort()
        const primary = cleanEndpoints[0] ?? `127.0.0.1:${port}`
        const issued = await issueCompanion(deps.magic, {
          type: 'companion.issue',
          name: session.deviceName,
          endpoint: primary,
        })
        if (!issued.ok || !issued.encodedInvite) {
          const error = issued.ok ? '生成设备授权失败' : issued.error
          if (activeSession?.id === session.id) {
            clearActiveSession()
            deps.onStateChanged()
          }
          sendResultAndClose(session.ws, { type: 'pair.result', accepted: false, reason: error }, 1011, 'issue-failed')
          return { ok: false, error }
        }
        if (activeSession?.id !== session.id) {
          return { ok: false, error: '配对请求已取消' }
        }
        const invite = JSON.parse(issued.encodedInvite) as CompanionInvite
        const hostName = deps.getHostName().trim() || deps.defaultHostName
        const payload: NearbyPairGrantPayload = {
          invite,
          hostName,
          endpoints: cleanEndpoints.length > 0 ? cleanEndpoints : [primary],
          serviceName: hostName,
        }
        const encryptedPayload = sealNearbyGrant(payload, session.symmetricKey, session.transcriptHash)
        clearActiveSession()
        deps.onStateChanged()
        sendResultAndClose(session.ws, { type: 'pair.result', accepted: true, encryptedPayload }, 1000, 'granted')
        return { ok: true, encodedInvite: issued.encodedInvite }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        if (activeSession?.id === session.id) {
          clearActiveSession()
          deps.onStateChanged()
        }
        sendResultAndClose(session.ws, { type: 'pair.result', accepted: false, reason: error }, 1011, 'error')
        return { ok: false, error }
      } finally {
        if (approvingRequestId === session.id) {
          approvingRequestId = undefined
        }
      }
    },

    reject(requestId, reason) {
      const session = activeSession
      if (session === undefined || session.id !== requestId) {
        return { ok: false, error: '配对请求已过期或已取消' }
      }
      if (approvingRequestId === session.id) {
        return { ok: false, error: '配对授权正在签发中' }
      }
      rejectActive(reason?.trim() || 'declined')
      return { ok: true }
    },

    closeAll,
  }
}
