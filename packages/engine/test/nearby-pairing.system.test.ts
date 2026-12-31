import { afterEach, expect, test } from 'bun:test'
import { createECDH, randomBytes } from 'node:crypto'
import { COMPANION_PATH, NEARBY_PAIR_PATH, type NativeResponse } from '@magic/protocol'
import { connectClusterObserver } from '../src/index.ts'
import { clusterDnsNameOf, loadNetworkFile } from '../src/state/index.ts'
import { buildNearbyTranscriptHash, deriveNearbyKeys, openNearbyGrant } from '../src/host/cluster/nearby-pairing.ts'
import { createTempMagic, runCleanups, startNode, type CleanupStack } from './support/cluster.ts'
import { reservePort, waitUntil } from './support/runtime.ts'

const cleanups: CleanupStack = []
afterEach(() => runCleanups(cleanups))

test('近场配对复用同端口 TLS /magic/pair：禁用拒 403、并发拒 busy、允许后签发的伴侣令牌可直接接入', async () => {
  const magic = createTempMagic(cleanups, 'cl', 'nearby')
  const port = reservePort()
  await startNode(cleanups, magic, { nodeName: 'mini', listenPort: port })
  const observer = await connectClusterObserver(magic)
  if (!observer) throw new Error('未接入本机控制面')
  cleanups.push(() => observer.close())

  const loaded = loadNetworkFile(magic)
  if (!loaded.ok) throw new Error(loaded.error)
  const nodeId = loaded.nodeId!
  const ca = loaded.network.identity!.certificate
  const tls = { ca, serverName: clusterDnsNameOf(nodeId), rejectUnauthorized: true }

  // 未开启近场配对时拒绝升级
  const disabledRes = await fetch(`https://127.0.0.1:${port}${NEARBY_PAIR_PATH}`, {
    tls,
  })
  expect(disabledRes.status).toBe(403)

  // 开启近场配对
  const configured = await observer.applyAction({
    type: 'nearby.configure',
    enabled: true,
    hostName: 'Jamie Mac',
  })
  expect(configured.ok).toBe(true)
  expect(configured.projection.nearbyListening).toBe(true)

  // 发起近场配对握手
  const clientEcdh = createECDH('prime256v1')
  clientEcdh.generateKeys()
  const clientPub = clientEcdh.getPublicKey().subarray(1)
  const clientNonce = randomBytes(16)
  const frames1: string[] = []
  const ws1 = new WebSocket(`wss://127.0.0.1:${port}${NEARBY_PAIR_PATH}`, { tls })
  cleanups.push(() => ws1.close())
  ws1.onmessage = (event) => frames1.push(String(event.data))
  await new Promise<void>((resolve, reject) => {
    ws1.onopen = () => resolve()
    ws1.onerror = (err) => reject(err)
  })
  ws1.send(JSON.stringify({
    type: 'pair.hello',
    version: 1,
    deviceName: 'iPhone 14 Pro',
    clientPublicKey: clientPub.toString('base64'),
    clientNonce: clientNonce.toString('base64'),
  }))

  const challengeRaw = await waitUntil(() => frames1[0], '收到 pair.challenge')
  const challenge = JSON.parse(challengeRaw)
  expect(challenge.type).toBe('pair.challenge')
  expect(challenge.nodeId).toBe(nodeId)
  expect(challenge.hostName).toBe('Jamie Mac')

  const transcript = buildNearbyTranscriptHash(
    clientPub,
    Buffer.from(challenge.serverPublicKey, 'base64'),
    clientNonce,
    Buffer.from(challenge.serverNonce, 'base64'),
    nodeId,
  )
  const clientKeys = deriveNearbyKeys(clientEcdh, Buffer.from(challenge.serverPublicKey, 'base64'), transcript)

  const pendingReq = await waitUntil(() => observer.current().nearbyRequest, '控制面收到配对请求')
  expect(pendingReq.deviceName).toBe('iPhone 14 Pro')
  expect(pendingReq.verificationCode).toBe(clientKeys.sasCode)

  // 第二台并发设备收到 busy
  const frames2: string[] = []
  const ws2 = new WebSocket(`wss://127.0.0.1:${port}${NEARBY_PAIR_PATH}`, { tls })
  cleanups.push(() => ws2.close())
  ws2.onmessage = (event) => frames2.push(String(event.data))
  const busyRaw = await waitUntil(() => frames2[0], '并发设备收到 busy')
  expect(JSON.parse(busyRaw)).toEqual({ type: 'pair.result', accepted: false, reason: 'busy' })

  // Mac 允许并下发加密授权
  const approved = await observer.applyAction({
    type: 'nearby.approve',
    requestId: pendingReq.id,
    endpoints: [`127.0.0.1:${port}`],
  })
  expect(approved.ok).toBe(true)
  expect(approved.projection.nearbyRequest).toBeUndefined()
  expect(approved.projection.companions?.map((d) => d.name)).toEqual(['iPhone 14 Pro'])

  const resultRaw = await waitUntil(() => frames1[1], '收到 pair.result')
  const result = JSON.parse(resultRaw)
  expect(result.accepted).toBe(true)
  const grant = openNearbyGrant(result.encryptedPayload, clientKeys.symmetricKey, transcript)
  expect(grant.invite.nodeId).toBe(nodeId)
  expect(grant.invite.endpoint).toBe(`127.0.0.1:${port}`)

  // 签发的伴侣令牌可直接接入 /magic/companion
  const companionMsgs: NativeResponse[] = []
  const companionWs = new WebSocket(`wss://${grant.invite.endpoint}${COMPANION_PATH}`, {
    headers: { Authorization: `Bearer ${grant.invite.token}` },
    tls,
  })
  cleanups.push(() => companionWs.close())
  companionWs.onmessage = (event) => companionMsgs.push(JSON.parse(String(event.data)))
  const welcome = await waitUntil(() => companionMsgs.find((m) => m.t === 'native.welcome'), '伴侣接入')
  expect(welcome.t).toBe('native.welcome')
})
