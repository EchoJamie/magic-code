import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto'
import { CLUSTER_DEFAULT_PORT, CLUSTER_MAX_FRAME_BYTES, CLUSTER_PROTOCOL, decodeClusterInvite, decodeClusterWireMessage, encodeClusterInvite, NETWORK_FILE_NAME, parseClusterEndpoint, resolveMagicHome, type MagicHome } from '@magic/protocol'
import {
  buildHandshakeTranscript,
  clusterDnsNameOf,
  clusterNodeIdOf,
  clusterNodeIdOfPublicKeyB64u,
  commitInboundPairing,
  commitOutboundPairing,
  ensureClusterIdentity,
  exportClusterInvite,
  generateClusterIdentity,
  importClusterInvite,
  loadNetworkFile,
  networkFilePathOf,
  privateKeyPemOf,
  resetClusterPairing,
  setClusterListen,
  setClusterPeerEnabled,
  signClusterHandshake,
  stateRevisionPathOf,
  updateClusterPeerEndpoint,
  updateCompanionPairing,
  verifyClusterCertificate,
  verifyClusterHandshake,
} from '../../src/state/index.ts'

const temps: string[] = []

function makeTempMagic(label = 'magic'): MagicHome {
  const root = mkdtempSync(join(tmpdir(), `magic-net-${label}-`))
  temps.push(root)
  return resolveMagicHome({ MAGIC_HOME: root }, root)
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

test('伴侣配对绑定证书指纹，磁盘仅留设备摘要，重置配对同时清除伴侣', async () => {
  const magic = makeTempMagic('companion')
  const endpoint = 'mini.local:47471'
  const result = await updateCompanionPairing(magic, { type: 'companion.issue', name: 'iPhone', endpoint })
  if (!result.ok || !result.encodedInvite) throw new Error('未生成配对信息')
  const invite = JSON.parse(result.encodedInvite)
  const loaded = loadNetworkFile(magic)
  if (!loaded.ok) throw new Error(loaded.error)
  const identity = loaded.network.identity!
  const key = new X509Certificate(identity.certificate).publicKey.export({ type: 'spki', format: 'der' })
  expect(invite).toEqual({ role: 'companion', endpoint, nodeId: clusterNodeIdOf(key), token: expect.any(String) })
  expect(JSON.stringify(loaded.network)).not.toContain(invite.token)
  expect(decodeClusterInvite(result.encodedInvite)).toBeUndefined()
  const reset = await resetClusterPairing(magic)
  expect(reset.ok && reset.network.companions).toEqual([])
})

describe('cluster-codec 校验', () => {
  test('parseClusterEndpoint 接受 host:port 与 [ipv6]:port，拒绝非法格式', () => {
    expect(parseClusterEndpoint('127.0.0.1:47471')).toEqual({
      host: '127.0.0.1',
      port: 47471,
      endpoint: '127.0.0.1:47471',
    })
    expect(parseClusterEndpoint('[::1]:8443')).toEqual({
      host: '::1',
      port: 8443,
      endpoint: '[::1]:8443',
    })

    for (const bad of [
      '',
      ' 127.0.0.1:47471',
      'wss://127.0.0.1:47471',
      'https://example.com:443',
      'user@example.com:47471',
      'example.com:47471/magic/cluster',
      'example.com:47471?a=1',
      'example.com:47471#frag',
      'example.com',
      'example.com:0',
      'example.com:65536',
      'example.com:-1',
      'example.com:080',
      '0.0.0.0:47471',
      '[::]:47471',
      '::1:47471',
    ]) {
      expect(parseClusterEndpoint(bad), `应拒绝 ${bad}`).toBeUndefined()
    }
  })

  test('encodeClusterInvite / decodeClusterInvite 往返且拒绝未知字段与私钥', () => {
    const { identity, nodeId } = generateClusterIdentity()
    const invite = {
      version: 1 as const,
      nodeId,
      publicKey: identity.publicKey,
      certificate: identity.certificate,
      accessKey: identity.accessKey,
      suggestedEndpoint: '127.0.0.1:47471',
    }
    const encoded = encodeClusterInvite(invite)
    expect(decodeClusterInvite(encoded)).toEqual(invite)
    expect(decodeClusterInvite(JSON.stringify(invite))).toEqual(invite)

    expect(decodeClusterInvite(JSON.stringify({ ...invite, privateKey: identity.privateKey }))).toBeUndefined()
    expect(decodeClusterInvite(JSON.stringify({ ...invite, extra: 1 }))).toBeUndefined()
    expect(decodeClusterInvite(JSON.stringify({ ...invite, nodeId: 'abc' }))).toBeUndefined()
    expect(decodeClusterInvite(JSON.stringify({ ...invite, accessKey: 'not+base64url=' }))).toBeUndefined()
  })

  test('decodeClusterWireMessage 拒绝未知字段、畸形 base64url 与超限帧', () => {
    const nonce = randomBytes(32).toString('base64url')
    expect(decodeClusterWireMessage(JSON.stringify({ t: 'challenge', nonce }))).toEqual({
      t: 'challenge',
      nonce,
    })
    expect(decodeClusterWireMessage(JSON.stringify({ t: 'challenge', nonce, extra: true }))).toBeUndefined()
    expect(decodeClusterWireMessage(JSON.stringify({ t: 'challenge', nonce: 'bad==' }))).toBeUndefined()

    const oversized = JSON.stringify({
      t: 'ping',
      id: 'x'.repeat(CLUSTER_MAX_FRAME_BYTES),
    })
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(CLUSTER_MAX_FRAME_BYTES)
    expect(decodeClusterWireMessage(oversized)).toBeUndefined()
  })
})

describe('ECDSA P-256 身份、X.509 DER 证书与握手摘要签名', () => {
  test('生成 ECDSA P-256 节点身份并签发/校验自签名 X.509 v3 证书', () => {
    const { identity, nodeId } = generateClusterIdentity()
    expect(nodeId).toMatch(/^[0-9a-f]{64}$/)
    expect(clusterNodeIdOf(Buffer.from(identity.publicKey, 'base64url'))).toBe(nodeId)
    expect(clusterDnsNameOf(nodeId)).toBe(`n-${nodeId.slice(0, 32)}.${nodeId.slice(32)}.magic.invalid`)

    const pub = createPublicKey({
      key: Buffer.from(identity.publicKey, 'base64url'),
      format: 'der',
      type: 'spki',
    })
    expect(pub.asymmetricKeyType).toBe('ec')
    expect(pub.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
    expect(new X509Certificate(identity.certificate).verify(pub)).toBe(true)

    const ok = verifyClusterCertificate(identity.certificate, identity.publicKey, nodeId)
    expect(ok.ok).toBe(true)

    // 篡改证书内容或替换公钥/nodeId/时间窗口均失败
    const other = generateClusterIdentity()
    expect(verifyClusterCertificate(identity.certificate, other.identity.publicKey, nodeId).ok).toBe(false)
    expect(verifyClusterCertificate(identity.certificate, identity.publicKey, other.nodeId).ok).toBe(false)
    expect(verifyClusterCertificate(other.identity.certificate, identity.publicKey, nodeId).ok).toBe(false)

    // 篡改证书最后一个签名字符
    const lines = identity.certificate.trim().split('\n')
    const body = lines.slice(1, -1).join('')
    const tampered = [
      lines[0],
      body.slice(0, -4) + (body.endsWith('AAAA') ? 'BBBB' : 'AAAA'),
      lines[lines.length - 1],
    ].join('\n')
    expect(verifyClusterCertificate(tampered, identity.publicKey, nodeId).ok).toBe(false)

    // 过期时间窗口拒绝
    expect(
      verifyClusterCertificate(
        identity.certificate,
        identity.publicKey,
        nodeId,
        Date.now() + 20 * 365 * 24 * 60 * 60_000,
      ).ok,
    ).toBe(false)
  })

  test('握手 canonical transcript 4 字节大端长度前缀与防篡改验签', () => {
    const alice = generateClusterIdentity()
    const bob = generateClusterIdentity()
    const nonce = randomBytes(32).toString('base64url')

    const input = {
      direction: 'hello' as const,
      nonce,
      expectedNodeId: bob.nodeId,
      role: 'peer' as const,
      publicKey: alice.identity.publicKey,
      name: 'Alice Engine',
      softwareVersion: '0.2.0',
      accessKey: bob.identity.accessKey,
    }
    const transcript = buildHandshakeTranscript(input)
    const firstLen = transcript.readUInt32BE(0)
    expect(transcript.subarray(4, 4 + firstLen).toString('utf8')).toBe(CLUSTER_PROTOCOL)

    const sig = signClusterHandshake(input, alice.identity.privateKey)
    expect(verifyClusterHandshake(input, sig, alice.identity.publicKey)).toBe(true)

    // 任意字段被篡改即拒绝
    expect(verifyClusterHandshake({ ...input, direction: 'welcome' }, sig, alice.identity.publicKey)).toBe(false)
    expect(verifyClusterHandshake({ ...input, name: 'Mallory' }, sig, alice.identity.publicKey)).toBe(false)
    expect(verifyClusterHandshake({ ...input, expectedNodeId: alice.nodeId }, sig, alice.identity.publicKey)).toBe(false)
    expect(verifyClusterHandshake({ ...input, accessKey: null }, sig, alice.identity.publicKey)).toBe(false)
    expect(verifyClusterHandshake(input, sig, bob.identity.publicKey)).toBe(false)

    // welcome 方向携带 null accessKey（0 字节编码）
    const welcomeInput = {
      direction: 'welcome' as const,
      nonce,
      expectedNodeId: alice.nodeId,
      role: 'peer' as const,
      publicKey: bob.identity.publicKey,
      name: 'Bob Engine',
      softwareVersion: '0.2.0',
      accessKey: null,
    }
    const welcomeSig = signClusterHandshake(welcomeInput, bob.identity.privateKey)
    expect(verifyClusterHandshake(welcomeInput, welcomeSig, bob.identity.publicKey)).toBe(true)
  })

  test('拒绝非 P-256 的 EC 曲线，同时兼容历史 Ed25519 节点读取与验签', () => {
    const unsupported = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
    const unsupportedPubB64u = unsupported.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    const unsupportedNodeId = clusterNodeIdOf(unsupported.publicKey.export({ type: 'spki', format: 'der' }))
    expect(() => clusterNodeIdOfPublicKeyB64u(unsupportedPubB64u)).toThrow('ECDSA P-256')
    const alice = generateClusterIdentity()
    expect(verifyClusterCertificate(alice.identity.certificate, unsupportedPubB64u, unsupportedNodeId).ok).toBe(false)

    // 合成历史 Ed25519 节点身份（固定时间戳测试夹具），确保升级迁移前已有配置仍可校验与握手。
    const legacyEd25519 = {
      nowMs: 1_797_270_000_000,
      nodeId: 'c1484ceb4d14958e18b11cc7f3d0a1ed59399842e64bd65be9904bfcada0d2e1',
      publicKey: 'MCowBQYDK2VwAyEA8eDSRcI5MMV8ywATDy0KPG6APE7fUeKKHKj5SDqIoJ0',
      privateKey: 'MC4CAQAwBQYDK2VwBCIEILeZ-_1Euy1kZcLLU75eGIlgyWhx_Yov47ugl0U34Jd5',
      certificate: [
        '-----BEGIN CERTIFICATE-----',
        'MIIB6TCCAZugAwIBAgIBATAFBgMrZXAwXDFaMFgGA1UEAwxRbi1jMTQ4NGNlYjRk',
        'MTQ5NThlMThiMTFjYzdmM2QwYTFlZC41OTM5OTg0MmU2NGJkNjViZTk5MDRiZmNh',
        'ZGEwZDJlMS5tYWdpYy5pbnZhbGlkMB4XDTI2MTIxNDE3MzUwMFoXDTM2MTIxMTE3',
        'NDAwMFowXDFaMFgGA1UEAwxRbi1jMTQ4NGNlYjRkMTQ5NThlMThiMTFjYzdmM2Qw',
        'YTFlZC41OTM5OTg0MmU2NGJkNjViZTk5MDRiZmNhZGEwZDJlMS5tYWdpYy5pbnZh',
        'bGlkMCowBQYDK2VwAyEA8eDSRcI5MMV8ywATDy0KPG6APE7fUeKKHKj5SDqIoJ2j',
        'gYEwfzAPBgNVHRMBAf8EBTADAQH/MA4GA1UdDwEB/wQEAwIBhjBcBgNVHREEVTBT',
        'glFuLWMxNDg0Y2ViNGQxNDk1OGUxOGIxMWNjN2YzZDBhMWVkLjU5Mzk5ODQyZTY0',
        'YmQ2NWJlOTkwNGJmY2FkYTBkMmUxLm1hZ2ljLmludmFsaWQwBQYDK2VwA0EADNIl',
        'esuWgDvqTHGRsWL2jPnwyWO3dU5bPAPSS6mhDvwsgtqQh6aeu1I63B1M6vqyFb4C',
        'PN2i4ZLw7iMgq4kPAw==',
        '-----END CERTIFICATE-----',
      ].join('\n'),
    }
    expect(clusterNodeIdOfPublicKeyB64u(legacyEd25519.publicKey)).toBe(legacyEd25519.nodeId)
    expect(privateKeyPemOf(legacyEd25519.privateKey)).toContain('BEGIN PRIVATE KEY')
    expect(
      verifyClusterCertificate(
        legacyEd25519.certificate,
        legacyEd25519.publicKey,
        legacyEd25519.nodeId,
        legacyEd25519.nowMs,
      ).ok,
    ).toBe(true)

    const legacyTranscript = {
      direction: 'hello' as const,
      nonce: randomBytes(32).toString('base64url'),
      expectedNodeId: alice.nodeId,
      role: 'peer' as const,
      publicKey: legacyEd25519.publicKey,
      name: 'Legacy Node',
      softwareVersion: '0.2.0',
      accessKey: alice.identity.accessKey,
    }
    const legacySig = signClusterHandshake(legacyTranscript, legacyEd25519.privateKey)
    expect(verifyClusterHandshake(legacyTranscript, legacySig, legacyEd25519.publicKey)).toBe(true)
  })
})

describe('network.json 存储、权限、损坏保护与隔离', () => {
  test('首次落盘权限为目录 0700 / 文件 0600，且不触碰 state-revision.json', async () => {
    const magic = makeTempMagic('perms')
    const before = loadNetworkFile(magic)
    expect(before.ok).toBe(true)
    if (before.ok) {
      expect(before.exists).toBe(false)
      expect(before.network.listen).toEqual({
        enabled: false,
        host: '0.0.0.0',
        port: CLUSTER_DEFAULT_PORT,
      })
    }

    const ensured = await ensureClusterIdentity(magic)
    expect(ensured.ok).toBe(true)

    const netPath = networkFilePathOf(magic)
    expect(netPath).toBe(join(magic.base, NETWORK_FILE_NAME))
    expect(statSync(magic.base).mode & 0o777).toBe(0o700)
    expect(statSync(netPath).mode & 0o777).toBe(0o600)
    expect(existsSync(stateRevisionPathOf(join(magic.base, 'config.json')))).toBe(false)
  })

  test('损坏的 network.json（坏 JSON / 版本错 / 密钥错配 / 缺身份却有已配对）拒绝覆盖或重生身份', async () => {
    const magic = makeTempMagic('corrupt')
    mkdirSync(magic.base, { recursive: true, mode: 0o700 })
    const netPath = networkFilePathOf(magic)

    // 1. 坏 JSON
    writeFileSync(netPath, '{broken json', { mode: 0o600 })
    expect(loadNetworkFile(magic).ok).toBe(false)
    expect((await ensureClusterIdentity(magic)).ok).toBe(false)
    expect(readFileSync(netPath, 'utf8')).toBe('{broken json')

    // 2. 未知版本
    const versionTwo = JSON.stringify({
      version: 2,
      listen: { enabled: false, host: '0.0.0.0', port: 47471 },
      peers: {},
    })
    writeFileSync(netPath, versionTwo, { mode: 0o600 })
    expect(loadNetworkFile(magic).ok).toBe(false)
    expect((await setClusterListen(magic, { enabled: true })).ok).toBe(false)
    expect(readFileSync(netPath, 'utf8')).toBe(versionTwo)

    // 3. 密钥错配
    const a = generateClusterIdentity()
    const b = generateClusterIdentity()
    const mismatch = JSON.stringify({
      version: 1,
      identity: { ...a.identity, privateKey: b.identity.privateKey },
      listen: { enabled: false, host: '0.0.0.0', port: 47471 },
      peers: {},
    })
    writeFileSync(netPath, mismatch, { mode: 0o600 })
    expect(loadNetworkFile(magic).ok).toBe(false)
    expect((await ensureClusterIdentity(magic)).ok).toBe(false)
    expect(readFileSync(netPath, 'utf8')).toBe(mismatch)

    // 4. 缺少 identity 但存在 paired: true 节点
    const orphanPaired = JSON.stringify({
      version: 1,
      listen: { enabled: false, host: '0.0.0.0', port: 47471 },
      peers: {
        [b.nodeId]: {
          publicKey: b.identity.publicKey,
          certificate: b.identity.certificate,
          name: 'Peer B',
          paired: true,
        },
      },
    })
    writeFileSync(netPath, orphanPaired, { mode: 0o600 })
    expect(loadNetworkFile(magic).ok).toBe(false)
    expect((await ensureClusterIdentity(magic)).ok).toBe(false)
    expect(readFileSync(netPath, 'utf8')).toBe(orphanPaired)
  })

  test('双 MAGIC_HOME 彻底隔离，且修改 endpoint / enabled 不丢配对', async () => {
    const homeA = makeTempMagic('home-a')
    const homeB = makeTempMagic('home-b')

    const idA = await ensureClusterIdentity(homeA)
    const expB = await exportClusterInvite(homeB, '127.0.0.1:47471')
    expect(idA.ok).toBe(true)
    expect(expB.ok).toBe(true)
    if (!idA.ok || !expB.ok) return

    expect(idA.nodeId).not.toBe(expB.invite.nodeId)

    const imp = await importClusterInvite(homeA, {
      invite: expB.encoded,
      endpoint: '127.0.0.1:50001',
      label: 'mac-mini',
    })
    expect(imp.ok).toBe(true)

    const outCommit = await commitOutboundPairing(homeA, {
      nodeId: expB.invite.nodeId,
      publicKey: expB.invite.publicKey,
      certificate: expB.invite.certificate,
      name: 'Node B',
      expectedAccessKey: expB.invite.accessKey,
    })
    expect(outCommit.ok).toBe(true)
    if (outCommit.ok) {
      expect(outCommit.peer.paired).toBe(true)
      expect(outCommit.peer.pendingAccessKey).toBeUndefined()
    }

    // 改地址与停用/启用不重置配对状态
    const updated = await updateClusterPeerEndpoint(homeA, {
      nodeId: expB.invite.nodeId,
      endpoint: '127.0.0.1:50002',
    })
    expect(updated.ok).toBe(true)
    if (updated.ok) {
      expect(updated.peer.paired).toBe(true)
      expect(updated.peer.target?.endpoint).toBe('127.0.0.1:50002')
    }

    const disabled = await setClusterPeerEnabled(homeA, {
      nodeId: expB.invite.nodeId,
      enabled: false,
    })
    expect(disabled.ok).toBe(true)
    if (disabled.ok) {
      expect(disabled.peer.paired).toBe(true)
      expect(disabled.peer.target?.enabled).toBe(false)
    }

    // 确认 homeB 未被 homeA 操作污染
    const loadedB = loadNetworkFile(homeB)
    expect(loadedB.ok).toBe(true)
    if (loadedB.ok) {
      expect(Object.keys(loadedB.network.peers)).toEqual([])
    }

    // 对已配对同公钥节点再次导入邀请以补充出站地址时，保留 paired=true 并附带新 pendingAccessKey
    const expB2 = await exportClusterInvite(homeB, '127.0.0.1:47472')
    expect(expB2.ok).toBe(true)
    if (expB2.ok) {
      const reimp = await importClusterInvite(homeA, {
        invite: expB2.encoded,
        endpoint: '127.0.0.1:47472',
      })
      expect(reimp.ok).toBe(true)
      if (reimp.ok) {
        expect(reimp.peer.paired).toBe(true)
        expect(reimp.peer.pendingAccessKey).toBe(expB2.invite.accessKey)
        expect(reimp.peer.target?.endpoint).toBe('127.0.0.1:47472')
      }
    }
  })

  test('resetClusterPairing 与 commitInboundPairing 并发竞争时绝不残留旧凭据配对', async () => {
    for (let round = 0; round < 5; round++) {
      const homeB = makeTempMagic(`race-b-${round}`)
      const ensuredB = await ensureClusterIdentity(homeB)
      expect(ensuredB.ok).toBe(true)
      if (!ensuredB.ok) return

      const oldAccessKey = ensuredB.network.identity!.accessKey
      const peerA = generateClusterIdentity()

      const [resetRes, inboundRes] = await Promise.all([
        resetClusterPairing(homeB),
        commitInboundPairing(homeB, {
          nodeId: peerA.nodeId,
          publicKey: peerA.identity.publicKey,
          certificate: peerA.identity.certificate,
          name: 'Peer A',
          expectedAccessKey: oldAccessKey,
        }),
      ])

      expect(resetRes.ok).toBe(true)
      const finalState = loadNetworkFile(homeB)
      expect(finalState.ok).toBe(true)
      if (!finalState.ok) return

      expect(finalState.network.identity?.accessKey).not.toBe(oldAccessKey)
      // 无论并发顺序如何，被 reset 过的状态中绝不应存在使用旧 accessKey 的 paired=true 节点（除非 reset 先发生而 commit 被拒，或 commit 先发生而被 reset 清掉）
      if (!inboundRes.ok) {
        expect(inboundRes.code).toBe('AUTH_FAILED')
      }
      const peerEntry = finalState.network.peers[peerA.nodeId]
      expect(peerEntry?.paired ?? false).toBe(false)
    }
  })
})
