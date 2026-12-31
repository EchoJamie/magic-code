import { describe, expect, test } from 'bun:test'
import { createECDH } from 'node:crypto'
import type { ClusterNearbyRequest, CompanionInvite, MagicHome } from '@magic/protocol'
import {
  buildNearbyTranscriptHash,
  createNearbyPairingController,
  deriveNearbyKeys,
  openNearbyGrant,
  sealNearbyGrant,
  type NearbyPairSocket,
} from '../src/host/cluster/nearby-pairing.ts'

function fakeSocket(): NearbyPairSocket & {
  readonly sent: string[]
  closed?: { readonly code?: number; readonly reason?: string }
} {
  const sent: string[] = []
  return {
    sent,
    send(data) {
      sent.push(data)
    },
    close(code, reason) {
      this.closed = { ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) }
    },
  }
}

function makeClientHello(deviceName = 'Jamie iPhone') {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const pubRaw = ecdh.getPublicKey().subarray(1)
  const nonce = Buffer.alloc(16, 0x11)
  return {
    ecdh,
    pubRaw,
    nonce,
    frame: JSON.stringify({
      type: 'pair.hello',
      version: 1,
      deviceName,
      clientPublicKey: pubRaw.toString('base64'),
      clientNonce: nonce.toString('base64'),
    }),
  }
}

describe('nearby-pairing crypto & cross-language vector', () => {
  test('matches deterministic P-256 ECDH / HKDF / AES-256-GCM vector shared with MagicKit', () => {
    const clientPriv = Buffer.from('0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20', 'hex')
    const serverPriv = Buffer.from('2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40', 'hex')
    const client = createECDH('prime256v1')
    client.setPrivateKey(clientPriv)
    const server = createECDH('prime256v1')
    server.setPrivateKey(serverPriv)

    const cPub = client.getPublicKey().subarray(1)
    const sPub = server.getPublicKey().subarray(1)
    const cNonce = Buffer.from('a0a1a2a3a4a5a6a7a8a9aaabacadaeaf', 'hex')
    const sNonce = Buffer.from('b0b1b2b3b4b5b6b7b8b9babbbcbdbebf', 'hex')
    const nodeId = 'c'.repeat(64)

    const transcript = buildNearbyTranscriptHash(cPub, sPub, cNonce, sNonce, nodeId)
    expect(transcript.toString('base64')).toBe('e1a/uBXzU3ajOhRxDi85OjMM2gjuy0QNBkFQsnU8+uU=')

    const serverKeys = deriveNearbyKeys(server, cPub, transcript)
    const clientKeys = deriveNearbyKeys(client, sPub, transcript)
    expect(serverKeys.sasCode).toBe('580 005')
    expect(clientKeys.sasCode).toBe('580 005')
    expect(serverKeys.symmetricKey.equals(clientKeys.symmetricKey)).toBe(true)

    const sealedVector =
      'ABEiM0RVZneImaq7QflYkTooK9JlZDu65BgtU65lKCKmlDuCjUj+L9i58hx2d4xI3q4IvicmwnpE4jlzcQfIOecJ7M34H/aE9Q+xZKJwowVDKssybw8s1BYRImVazrJsSw6U/lSSlQWLtWEgcWspbBhNh7xgo8gHGwTvz3joNEe7cv9wls3zDGdWYpO5pBH+ZFqRLqcnNV5XeSEMUwGflSFJ5eECMgXjtRK+6W7pdUlpDe7mU7y3b8BmOZ/P0bLqVwUUGnCi2ZPcC5Xgo52oagZpryoErJBj8bTQuwJttlSbl9zanKPwF55FLvybfXbjOy1v1GH7xwoe78g1OObYLtR0vcyF/Q=='
    const opened = openNearbyGrant(sealedVector, clientKeys.symmetricKey, transcript)
    expect(opened).toEqual({
      invite: { role: 'companion', nodeId, endpoint: '192.168.1.10:47471', token: 'tok123' },
      hostName: 'Studio',
      endpoints: ['192.168.1.10:47471'],
      serviceName: 'Studio',
    })

    const reSealed = sealNearbyGrant(opened, serverKeys.symmetricKey, transcript, Buffer.from('00112233445566778899aabb', 'hex'))
    expect(reSealed).toBe(sealedVector)

    const wrongTranscript = buildNearbyTranscriptHash(sPub, cPub, cNonce, sNonce, nodeId)
    expect(() => openNearbyGrant(sealedVector, clientKeys.symmetricKey, wrongTranscript)).toThrow()
  })
})

describe('createNearbyPairingController', () => {
  const nodeId = 'd'.repeat(64)
  const magic = { home: '/tmp/home', base: '/tmp/base' } as MagicHome

  function setup(opts?: {
    enabled?: boolean
    issueCompanion?: Parameters<typeof createNearbyPairingController>[0]['issueCompanion']
  }) {
    let enabled = opts?.enabled ?? true
    let hostName = 'Mac Studio'
    let currentRequest: ClusterNearbyRequest | undefined
    let changes = 0
    const controller = createNearbyPairingController({
      magic,
      defaultHostName: 'Mac Studio',
      getNodeId: () => nodeId,
      getListenPort: () => 47471,
      isEnabled: () => enabled,
      setEnabled: (nextEnabled, nextName) => {
        enabled = nextEnabled
        hostName = nextName
      },
      getHostName: () => hostName,
      setRequest: (req) => {
        currentRequest = req
      },
      onStateChanged: () => {
        changes += 1
      },
      issueCompanion:
        opts?.issueCompanion ??
        (async (_magic, action) => {
          const invite: CompanionInvite = {
            role: 'companion',
            nodeId,
            endpoint: action.type === 'companion.issue' ? action.endpoint : '127.0.0.1:47471',
            token: 'issued-token',
          }
          return { ok: true, encodedInvite: JSON.stringify(invite) }
        }),
    })
    return {
      controller,
      getRequest: () => currentRequest,
      getChanges: () => changes,
      isEnabled: () => enabled,
    }
  }

  test('completes approve flow, rejects concurrent peer as busy, and clears request', async () => {
    const { controller, getRequest } = setup()
    const ws1 = fakeSocket()
    const ws2 = fakeSocket()
    const hello = makeClientHello('iPhone 14 Pro')

    controller.onOpen(ws1)
    controller.onMessage(ws1, hello.frame)
    expect(ws1.sent).toHaveLength(1)
    const challenge = JSON.parse(ws1.sent[0]!)
    expect(challenge.type).toBe('pair.challenge')
    expect(challenge.nodeId).toBe(nodeId)
    expect(challenge.hostName).toBe('Mac Studio')

    const req = getRequest()
    expect(req).toBeDefined()
    expect(req!.deviceName).toBe('iPhone 14 Pro')
    const transcript = buildNearbyTranscriptHash(
      hello.pubRaw,
      Buffer.from(challenge.serverPublicKey, 'base64'),
      hello.nonce,
      Buffer.from(challenge.serverNonce, 'base64'),
      nodeId,
    )
    const clientKeys = deriveNearbyKeys(hello.ecdh, Buffer.from(challenge.serverPublicKey, 'base64'), transcript)
    expect(req!.verificationCode).toBe(clientKeys.sasCode)

    // Second peer gets busy
    controller.onOpen(ws2)
    expect(ws2.sent).toHaveLength(1)
    expect(JSON.parse(ws2.sent[0]!)).toEqual({ type: 'pair.result', accepted: false, reason: 'busy' })
    expect(ws2.closed?.code).toBe(1013)

    const approved = await controller.approve(req!.id, ['192.168.1.20:47471', 'studio.local:47471'])
    expect(approved.ok).toBe(true)
    expect(getRequest()).toBeUndefined()
    expect(ws1.sent).toHaveLength(2)
    const result = JSON.parse(ws1.sent[1]!)
    expect(result.accepted).toBe(true)
    const grant = openNearbyGrant(result.encryptedPayload, clientKeys.symmetricKey, transcript)
    expect(grant.invite.endpoint).toBe('192.168.1.20:47471')
    expect(grant.endpoints).toEqual(['192.168.1.20:47471', 'studio.local:47471'])
  })

  test('reject, disconnect, and disable clear active requests cleanly', () => {
    const { controller, getRequest } = setup()
    const ws = fakeSocket()
    controller.onOpen(ws)
    controller.onMessage(ws, makeClientHello().frame)
    const id = getRequest()!.id
    expect(controller.reject(id, 'nope')).toEqual({ ok: true })
    expect(getRequest()).toBeUndefined()
    expect(JSON.parse(ws.sent[1]!)).toEqual({ type: 'pair.result', accepted: false, reason: 'nope' })

    const ws2 = fakeSocket()
    controller.onOpen(ws2)
    controller.onMessage(ws2, makeClientHello().frame)
    expect(getRequest()).toBeDefined()
    controller.onClose(ws2)
    expect(getRequest()).toBeUndefined()

    const ws3 = fakeSocket()
    controller.onOpen(ws3)
    controller.onMessage(ws3, makeClientHello().frame)
    expect(getRequest()).toBeDefined()
    controller.configure(false)
    expect(getRequest()).toBeUndefined()
    expect(JSON.parse(ws3.sent[1]!)).toEqual({ type: 'pair.result', accepted: false, reason: 'cancelled' })

    const ws4 = fakeSocket()
    controller.onOpen(ws4)
    expect(JSON.parse(ws4.sent[0]!)).toEqual({ type: 'pair.result', accepted: false, reason: 'disabled' })
  })
})
