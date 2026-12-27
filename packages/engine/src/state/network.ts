/**
 * 集群身份、X.509 DER 证书、握手签名与 `<magic.base>/network.json` 持久存储。
 *
 * - 密钥与证书完全基于 `node:crypto` ECDSA P-256（兼容旧 Ed25519 读取）+ 纯 TS ASN.1 DER 构造，不调用外部 openssl 子进程。
 * - `network.json` 复用 `acquireFileLock` + `configStamp` + 0600 临时文件原子替换，不碰 `state-revision.json`。
 * - 文件损坏、版本不匹配、密钥/证书自检失败或无身份却含已配对节点时拒绝覆盖与重生身份，返回明确错误。
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CLUSTER_DEFAULT_HOST,
  CLUSTER_DEFAULT_PORT,
  CLUSTER_PROTOCOL,
  decodeClusterInvite,
  decodeClusterNetworkFile,
  encodeClusterInvite,
  isBase64Url,
  isClusterNodeId,
  isClusterPort,
  isPemCertificate,
  NETWORK_FILE_NAME,
  NETWORK_FILE_VERSION,
  parseClusterEndpoint,
  type ClusterAction,
  type CompanionInvite,
  type ClusterIdentityRecord,
  type ClusterInvite,
  type ClusterListenConfig,
  type ClusterNetworkFile,
  type ClusterNodeId,
  type ClusterPeerRecord,
  type ClusterPeerStatus,
  type ClusterProjection,
  type MagicHome,
} from '@magic/protocol'
import { acquireFileLock } from './file-lock.ts'
import { configStamp } from './fingerprint.ts'

export type NetworkOutcome<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly error: string; readonly code?: 'CORRUPTED' | 'AUTH_FAILED' | 'IDENTITY_MISMATCH' | 'SELF_CONNECTION' | 'NOT_FOUND' | 'INVALID_INPUT' | 'IO_ERROR' }

export type LoadedNetworkState = {
  readonly network: ClusterNetworkFile
  readonly nodeId?: ClusterNodeId
  readonly exists: boolean
  readonly stamp: string | null
}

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

// ══ ASN.1 DER & X.509 v3 证书构造（ECDSA P-256，兼容 Ed25519）══════════════

/** RFC 5758 §3.2: ecdsa-with-SHA256 (1.2.840.10045.4.3.2)，parameters 必须省略。 */
const OID_ECDSA_WITH_SHA256 = Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
const OID_ED25519 = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70])
const OID_CN = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03])
const OID_KEY_USAGE = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x0f])
const OID_SAN = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11])
const OID_BASIC_CONSTRAINTS = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13])
const DER_TRUE = Buffer.from([0x01, 0x01, 0xff])

type ClusterKeyAlgorithm = 'ecdsa-p256' | 'ed25519'

function clusterKeyAlgorithmOf(keyObj: KeyObject): ClusterKeyAlgorithm | undefined {
  if (keyObj.asymmetricKeyType === 'ec') {
    const curve = keyObj.asymmetricKeyDetails?.namedCurve
    if (curve === 'prime256v1' || curve === 'P-256' || curve === 'secp256r1') {
      return 'ecdsa-p256'
    }
    return undefined
  }
  if (keyObj.asymmetricKeyType === 'ed25519') {
    return 'ed25519'
  }
  return undefined
}

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body])
}

function derInteger(raw: Uint8Array): Buffer {
  let b = Buffer.from(raw)
  while (b.length > 1 && b[0] === 0 && (b[1]! & 0x80) === 0) {
    b = b.subarray(1)
  }
  if ((b[0]! & 0x80) !== 0) {
    b = Buffer.concat([Buffer.from([0]), b])
  }
  return derTlv(0x02, b)
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear()
  const pad = (n: number) => String(n).padStart(2, '0')
  const useGeneralized = year >= 2050
  const yearText = useGeneralized ? String(year) : pad(year % 100)
  const text =
    yearText +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  return derTlv(useGeneralized ? 0x18 : 0x17, Buffer.from(text, 'ascii'))
}

function derToPem(label: string, der: Uint8Array): string {
  const b64 = Buffer.from(der).toString('base64')
  const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
  return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----\n`
}

export function clusterNodeIdOf(spkiDer: Uint8Array): ClusterNodeId {
  return createHash('sha256').update(spkiDer).digest('hex')
}

export function clusterDnsNameOf(nodeId: ClusterNodeId): string {
  return `n-${nodeId.slice(0, 32)}.${nodeId.slice(32)}.magic.invalid`
}

export function clusterNodeIdOfPublicKeyB64u(publicKeyB64u: string): ClusterNodeId {
  if (!isBase64Url(publicKeyB64u)) {
    throw new Error('无效的集群公钥编码')
  }
  const spkiDer = Buffer.from(publicKeyB64u, 'base64url')
  const keyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
  if (clusterKeyAlgorithmOf(keyObj) === undefined) {
    throw new Error('集群密钥必须是 ECDSA P-256 或 Ed25519')
  }
  return clusterNodeIdOf(keyObj.export({ type: 'spki', format: 'der' }))
}

export function certificatePemOf(certPemOrB64u: string): string {
  if (isPemCertificate(certPemOrB64u)) {
    return `${certPemOrB64u.trim().replace(/\r\n/g, '\n')}\n`
  }
  if (isBase64Url(certPemOrB64u)) {
    return derToPem('CERTIFICATE', Buffer.from(certPemOrB64u, 'base64url'))
  }
  throw new Error('无效的集群证书格式')
}

export function privateKeyPemOf(privateKeyB64u: string): string {
  if (!isBase64Url(privateKeyB64u)) {
    throw new Error('无效的集群私钥格式')
  }
  const keyObj = createPrivateKey({
    key: Buffer.from(privateKeyB64u, 'base64url'),
    format: 'der',
    type: 'pkcs8',
  })
  if (clusterKeyAlgorithmOf(keyObj) === undefined) {
    throw new Error('集群私钥必须是 ECDSA P-256 或 Ed25519')
  }
  return keyObj.export({ type: 'pkcs8', format: 'pem' }).toString()
}

function buildClusterCertificatePem(
  privateKey: KeyObject,
  publicKey: KeyObject,
  nodeId: ClusterNodeId,
  nowMs = Date.now(),
): string {
  const alg = clusterKeyAlgorithmOf(privateKey)
  if (alg === undefined) {
    throw new Error('集群私钥必须是 ECDSA P-256 或 Ed25519')
  }
  const dnsName = clusterDnsNameOf(nodeId)
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const algId = derTlv(0x30, alg === 'ecdsa-p256' ? OID_ECDSA_WITH_SHA256 : OID_ED25519)

  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 0x7f) | 0x01

  const dn = derTlv(
    0x30,
    derTlv(0x31, derTlv(0x30, OID_CN, derTlv(0x0c, Buffer.from(dnsName, 'utf8')))),
  )

  const notBefore = new Date(nowMs - 5 * 60_000)
  const notAfter = new Date(nowMs + 10 * 365 * 24 * 60 * 60_000)
  const validity = derTlv(0x30, derTime(notBefore), derTime(notAfter))

  const extBasicConstraints = derTlv(
    0x30,
    OID_BASIC_CONSTRAINTS,
    DER_TRUE,
    derTlv(0x04, derTlv(0x30, DER_TRUE)),
  )
  // digitalSignature (0), keyCertSign (5), cRLSign (6) => 0b10000110 = 0x86 with 1 unused bit
  const extKeyUsage = derTlv(
    0x30,
    OID_KEY_USAGE,
    DER_TRUE,
    derTlv(0x04, Buffer.from([0x03, 0x02, 0x01, 0x86])),
  )
  const extSan = derTlv(
    0x30,
    OID_SAN,
    derTlv(0x04, derTlv(0x30, derTlv(0x82, Buffer.from(dnsName, 'ascii')))),
  )
  const extensions = derTlv(0xa3, derTlv(0x30, extBasicConstraints, extKeyUsage, extSan))

  const tbs = derTlv(
    0x30,
    derTlv(0xa0, derInteger(Buffer.from([2]))), // v3
    derInteger(serial),
    algId,
    dn,
    validity,
    dn,
    spkiDer,
    extensions,
  )

  const signature = sign(alg === 'ecdsa-p256' ? 'sha256' : null, tbs, privateKey)
  const certDer = derTlv(
    0x30,
    tbs,
    algId,
    derTlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
  )
  return derToPem('CERTIFICATE', certDer)
}

export function generateClusterIdentity(): {
  readonly identity: ClusterIdentityRecord
  readonly nodeId: ClusterNodeId
} {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const pkcs8Der = privateKey.export({ type: 'pkcs8', format: 'der' })
  const nodeId = clusterNodeIdOf(spkiDer)
  const certificate = buildClusterCertificatePem(privateKey, publicKey, nodeId)
  return {
    nodeId,
    identity: {
      privateKey: pkcs8Der.toString('base64url'),
      publicKey: spkiDer.toString('base64url'),
      certificate,
      accessKey: randomBytes(32).toString('base64url'),
    },
  }
}

export function verifyClusterCertificate(
  certPemOrB64u: string,
  expectedPublicKeyB64u: string,
  expectedNodeId: ClusterNodeId,
  nowMs = Date.now(),
): { readonly ok: true; readonly certificatePem: string } | { readonly ok: false; readonly error: string } {
  if (!isClusterNodeId(expectedNodeId)) {
    return { ok: false, error: '节点标识格式无效' }
  }
  if (!isBase64Url(expectedPublicKeyB64u)) {
    return { ok: false, error: '公钥编码格式无效' }
  }

  let expectedSpki: Buffer
  let expectedKeyObj: KeyObject
  try {
    expectedSpki = Buffer.from(expectedPublicKeyB64u, 'base64url')
    expectedKeyObj = createPublicKey({ key: expectedSpki, format: 'der', type: 'spki' })
  } catch {
    return { ok: false, error: '无法解析预期公钥' }
  }
  if (clusterKeyAlgorithmOf(expectedKeyObj) === undefined) {
    return { ok: false, error: '集群公钥算法必须是 ECDSA P-256 或 Ed25519' }
  }

  const canonicalSpki = expectedKeyObj.export({ type: 'spki', format: 'der' })
  if (Buffer.compare(canonicalSpki, expectedSpki) !== 0) {
    return { ok: false, error: '公钥 DER 编码不规范' }
  }
  if (clusterNodeIdOf(canonicalSpki) !== expectedNodeId) {
    return { ok: false, error: '节点标识与公钥指纹不匹配' }
  }

  let certPem: string
  let x509: X509Certificate
  try {
    certPem = certificatePemOf(certPemOrB64u)
    x509 = new X509Certificate(certPem)
  } catch {
    return { ok: false, error: '无法解析 X.509 证书' }
  }

  let certSpki: Buffer
  try {
    certSpki = x509.publicKey.export({ type: 'spki', format: 'der' })
  } catch {
    return { ok: false, error: '无法提取证书公钥' }
  }
  if (Buffer.compare(certSpki, canonicalSpki) !== 0) {
    return { ok: false, error: '证书内公钥与预期公钥不一致' }
  }

  let verified = false
  try {
    verified = x509.verify(expectedKeyObj)
  } catch {
    verified = false
  }
  if (!verified) {
    return { ok: false, error: '证书签名校验失败' }
  }

  if (!x509.ca) {
    return { ok: false, error: '证书缺少 BasicConstraints CA 约束' }
  }

  const fromMs = x509.validFromDate.getTime()
  const toMs = x509.validToDate.getTime()
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || nowMs < fromMs || nowMs > toMs) {
    return { ok: false, error: '证书不在有效期内' }
  }

  const expectedDns = clusterDnsNameOf(expectedNodeId)
  if (x509.checkHost(expectedDns) !== expectedDns) {
    return { ok: false, error: '证书 SAN 主机名不匹配' }
  }
  const sanEntries = (x509.subjectAltName ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  if (!sanEntries.includes(`DNS:${expectedDns}`)) {
    return { ok: false, error: '证书 SAN 缺少预期 DNS 名称' }
  }

  return { ok: true, certificatePem: certPem }
}

// ══ 握手摘要构造与签名校验 ═════════════════════════════════════════════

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

// ══ network.json 持久存储 ════════════════════════════════════════════════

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

function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.byteLength !== bb.byteLength) return false
  return timingSafeEqual(ba, bb)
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

function readNetworkLocked(path: string): NetworkOutcome<LoadedNetworkState> {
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

function writeNetworkLocked(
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

async function withNetworkLock<T>(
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

export function companionDeviceId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function registerPushToken(magic: MagicHome, deviceId: string, token?: string) {
  return withNetworkLock(magic, path => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded
    const { network, stamp } = loaded
    const devices = network.companions ?? []
    const current = devices.find(device => device.id === deviceId)
    if (!current) return { ok: false, error: '配对已撤销' }
    if (current.apnsToken === token) return { ok: true, stamp }
    const companions = devices.map(device => {
      if (device.id === deviceId) return { ...device, apnsToken: token }
      if (token && device.apnsToken === token) return { id: device.id, name: device.name }
      return device
    })
    return writeNetworkLocked(path, { ...network, companions }, stamp)
  })
}

export async function updateCompanionPairing(
  magic: MagicHome,
  action: Extract<ClusterAction, { type: 'companion.issue' | 'companion.revoke' }>,
): Promise<NetworkOutcome<{ readonly encodedInvite?: string }>> {
  return withNetworkLock<{ encodedInvite?: string }>(magic, path => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded
    const { network, stamp } = loaded
    const devices = network.companions ?? []
    if (action.type === 'companion.revoke') {
      const companions = devices.filter(device => device.id !== action.id)
      const written = writeNetworkLocked(path, { ...network, companions }, stamp)
      return written.ok ? { ok: true } : written
    }

    const address = parseClusterEndpoint(action.endpoint)
    if (!address) return { ok: false, code: 'INVALID_INPUT', error: '请填写设备可达的接入地址（主机:端口）' }
    const { nodeId, identity } = loaded.nodeId === undefined ? generateClusterIdentity() : { nodeId: loaded.nodeId, identity: network.identity }
    const token = randomBytes(32).toString('base64url')
    const invite: CompanionInvite = { role: 'companion', nodeId, endpoint: address.endpoint, token }
    const companions = [...devices, { id: companionDeviceId(token), name: action.name }]
    const written = writeNetworkLocked(path, { ...network, identity, companions }, stamp)
    return written.ok ? { ok: true, encodedInvite: JSON.stringify(invite) } : written
  })
}

export async function ensureClusterIdentity(
  magic: MagicHome,
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId: ClusterNodeId; readonly stamp: string | null }>> {
  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded
    if (loaded.network.identity !== undefined && loaded.nodeId !== undefined) {
      return {
        ok: true,
        network: loaded.network,
        nodeId: loaded.nodeId,
        stamp: loaded.stamp,
      }
    }

    const generated = generateClusterIdentity()
    const next: ClusterNetworkFile = {
      ...loaded.network,
      identity: generated.identity,
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return {
      ok: true,
      network: next,
      nodeId: generated.nodeId,
      stamp: written.stamp,
    }
  })
}

export async function exportClusterInvite(
  magic: MagicHome,
  suggestedEndpoint?: string,
): Promise<NetworkOutcome<{ readonly invite: ClusterInvite; readonly encoded: string }>> {
  let normalizedEndpoint: string | undefined
  if (suggestedEndpoint !== undefined) {
    const parsed = parseClusterEndpoint(suggestedEndpoint)
    if (parsed === undefined) {
      return { ok: false, code: 'INVALID_INPUT', error: '建议接入地址格式无效' }
    }
    normalizedEndpoint = parsed.endpoint
  }

  const ensured = await ensureClusterIdentity(magic)
  if (!ensured.ok) return ensured

  const { identity } = ensured.network
  if (identity === undefined) {
    return { ok: false, code: 'CORRUPTED', error: '缺少本机集群身份' }
  }

  const invite: ClusterInvite = {
    version: NETWORK_FILE_VERSION,
    nodeId: ensured.nodeId,
    publicKey: identity.publicKey,
    certificate: identity.certificate,
    accessKey: identity.accessKey,
    ...(normalizedEndpoint === undefined ? {} : { suggestedEndpoint: normalizedEndpoint }),
  }
  return {
    ok: true,
    invite,
    encoded: encodeClusterInvite(invite),
  }
}

export async function importClusterInvite(
  magic: MagicHome,
  input: {
    readonly invite: string | ClusterInvite
    readonly endpoint?: string
    readonly label?: string
  },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId: ClusterNodeId; readonly peer: ClusterPeerRecord }>> {
  const invite = decodeClusterInvite(input.invite)
  if (invite === undefined) {
    return { ok: false, code: 'INVALID_INPUT', error: '邀请码格式无效' }
  }

  const certCheck = verifyClusterCertificate(invite.certificate, invite.publicKey, invite.nodeId)
  if (!certCheck.ok) {
    return { ok: false, code: 'IDENTITY_MISMATCH', error: `邀请证书无效：${certCheck.error}` }
  }

  let resolvedEndpoint: string | undefined
  if (input.endpoint !== undefined) {
    const parsed = parseClusterEndpoint(input.endpoint)
    if (parsed === undefined) {
      return { ok: false, code: 'INVALID_INPUT', error: '对端地址格式无效' }
    }
    resolvedEndpoint = parsed.endpoint
  } else if (invite.suggestedEndpoint !== undefined) {
    resolvedEndpoint = invite.suggestedEndpoint
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    let network = loaded.network
    let selfNodeId = loaded.nodeId
    if (network.identity === undefined || selfNodeId === undefined) {
      const generated = generateClusterIdentity()
      network = { ...network, identity: generated.identity }
      selfNodeId = generated.nodeId
    }

    if (invite.nodeId === selfNodeId) {
      return { ok: false, code: 'SELF_CONNECTION', error: '不能导入本机自己的集群邀请码' }
    }

    const existing = network.peers[invite.nodeId]
    if (existing !== undefined && existing.publicKey !== invite.publicKey) {
      return { ok: false, code: 'IDENTITY_MISMATCH', error: '节点公钥与已保存记录冲突' }
    }

    const cleanLabel = input.label?.trim()
    const target =
      resolvedEndpoint !== undefined
        ? {
            endpoint: resolvedEndpoint,
            enabled: true,
            ...(cleanLabel ? { label: cleanLabel } : existing?.target?.label ? { label: existing.target.label } : {}),
          }
        : existing?.target

    // 已配对对端重新导入同公钥邀请时保留 paired=true（避免切断既有入站重连），同时记录新 pendingAccessKey 以支持出站配对/重连
    const peer: ClusterPeerRecord = {
      publicKey: invite.publicKey,
      certificate: certCheck.certificatePem,
      name:
        existing?.name ??
        cleanLabel ??
        resolvedEndpoint ??
        invite.nodeId.slice(0, 12),
      paired: existing?.paired === true,
      ...(target === undefined ? {} : { target }),
      pendingAccessKey: invite.accessKey,
    }

    const next: ClusterNetworkFile = {
      ...network,
      peers: {
        ...network.peers,
        [invite.nodeId]: peer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, nodeId: invite.nodeId, peer }
  })
}

export async function setClusterListen(
  magic: MagicHome,
  input: { readonly enabled: boolean; readonly host?: string; readonly port?: number },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId?: ClusterNodeId }>> {
  if (input.port !== undefined && !isClusterPort(input.port)) {
    return { ok: false, code: 'INVALID_INPUT', error: '监听端口必须在 1..65535 之间' }
  }
  if (
    input.host !== undefined &&
    (input.host.trim().length === 0 ||
      input.host !== input.host.trim() ||
      /[\s\u0000-\u001f\u007f/?#@\\]/.test(input.host))
  ) {
    return { ok: false, code: 'INVALID_INPUT', error: '监听主机地址无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    let identity = loaded.network.identity
    let nodeId = loaded.nodeId
    if (input.enabled && (identity === undefined || nodeId === undefined)) {
      const generated = generateClusterIdentity()
      identity = generated.identity
      nodeId = generated.nodeId
    }

    const listen: ClusterListenConfig = {
      enabled: input.enabled,
      host: input.host ?? loaded.network.listen.host,
      port: input.port ?? loaded.network.listen.port,
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      ...(identity === undefined ? {} : { identity }),
      listen,
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, ...(nodeId === undefined ? {} : { nodeId }) }
  })
}

export async function updateClusterPeerEndpoint(
  magic: MagicHome,
  input: { readonly nodeId: ClusterNodeId; readonly endpoint: string; readonly label?: string },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }
  const parsed = parseClusterEndpoint(input.endpoint)
  if (parsed === undefined) {
    return { ok: false, code: 'INVALID_INPUT', error: '对端地址格式无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const existing = loaded.network.peers[input.nodeId]
    if (existing === undefined) {
      return { ok: false, code: 'NOT_FOUND', error: '未找到指定节点' }
    }

    const nextLabel =
      input.label === undefined ? existing.target?.label : input.label.trim() || undefined
    const updatedPeer: ClusterPeerRecord = {
      ...existing,
      target: {
        endpoint: parsed.endpoint,
        enabled: existing.target?.enabled ?? true,
        ...(nextLabel === undefined ? {} : { label: nextLabel }),
      },
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: updatedPeer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer: updatedPeer }
  })
}

export async function setClusterPeerEnabled(
  magic: MagicHome,
  input: { readonly nodeId: ClusterNodeId; readonly enabled: boolean },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const existing = loaded.network.peers[input.nodeId]
    if (existing === undefined) {
      return { ok: false, code: 'NOT_FOUND', error: '未找到指定节点' }
    }
    if (existing.target === undefined) {
      return { ok: false, code: 'INVALID_INPUT', error: '该节点尚未配置出站接入地址' }
    }

    const updatedPeer: ClusterPeerRecord = {
      ...existing,
      target: {
        ...existing.target,
        enabled: input.enabled,
      },
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: updatedPeer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer: updatedPeer }
  })
}

export async function removeClusterPeer(
  magic: MagicHome,
  nodeId: ClusterNodeId,
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile }>> {
  if (!isClusterNodeId(nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    if (!Object.hasOwn(loaded.network.peers, nodeId)) {
      return { ok: false, code: 'NOT_FOUND', error: '未找到指定节点' }
    }

    const peers = { ...loaded.network.peers }
    delete peers[nodeId]
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers,
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next }
  })
}

export async function commitInboundPairing(
  magic: MagicHome,
  input: {
    readonly nodeId: ClusterNodeId
    readonly publicKey: string
    readonly certificate: string
    readonly name: string
    readonly expectedAccessKey: string | null
  },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }
  const certCheck = verifyClusterCertificate(input.certificate, input.publicKey, input.nodeId)
  if (!certCheck.ok) {
    return { ok: false, code: 'IDENTITY_MISMATCH', error: certCheck.error }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const identity = loaded.network.identity
    if (identity === undefined || loaded.nodeId === undefined) {
      return { ok: false, code: 'CORRUPTED', error: '本机集群身份尚未初始化' }
    }
    if (input.nodeId === loaded.nodeId) {
      return { ok: false, code: 'SELF_CONNECTION', error: '拒绝连接本机自身节点' }
    }

    const existing = loaded.network.peers[input.nodeId]
    if (existing !== undefined && existing.publicKey !== input.publicKey) {
      return { ok: false, code: 'IDENTITY_MISMATCH', error: '对端公钥与已配对记录不匹配' }
    }

    const cleanName = input.name.trim() || existing?.name || input.nodeId.slice(0, 12)
    if (existing?.paired === true) {
      // 幂等重连：已配对节点无需再次携带 accessKey；若名称无变化可免写盘
      if (existing.name === cleanName && existing.certificate === certCheck.certificatePem) {
        return { ok: true, network: loaded.network, peer: existing }
      }
      const updated: ClusterPeerRecord = {
        ...existing,
        certificate: certCheck.certificatePem,
        name: cleanName,
      }
      const next: ClusterNetworkFile = {
        ...loaded.network,
        peers: { ...loaded.network.peers, [input.nodeId]: updated },
      }
      const written = writeNetworkLocked(path, next, loaded.stamp)
      if (!written.ok) return written
      return { ok: true, network: next, peer: updated }
    }

    if (
      input.expectedAccessKey === null ||
      !timingSafeStringEqual(input.expectedAccessKey, identity.accessKey)
    ) {
      return { ok: false, code: 'AUTH_FAILED', error: '集群接入凭据不匹配或已失效' }
    }

    const peer: ClusterPeerRecord = {
      publicKey: input.publicKey,
      certificate: certCheck.certificatePem,
      name: cleanName,
      paired: true,
      ...(existing?.target === undefined ? {} : { target: existing.target }),
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: peer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer }
  })
}

export async function commitOutboundPairing(
  magic: MagicHome,
  input: {
    readonly nodeId: ClusterNodeId
    readonly publicKey: string
    readonly certificate: string
    readonly name: string
    readonly expectedAccessKey?: string | null
  },
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly peer: ClusterPeerRecord }>> {
  if (!isClusterNodeId(input.nodeId)) {
    return { ok: false, code: 'INVALID_INPUT', error: '节点标识无效' }
  }
  const certCheck = verifyClusterCertificate(input.certificate, input.publicKey, input.nodeId)
  if (!certCheck.ok) {
    return { ok: false, code: 'IDENTITY_MISMATCH', error: certCheck.error }
  }

  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    const existing = loaded.network.peers[input.nodeId]
    if (existing === undefined) {
      return { ok: false, code: 'NOT_FOUND', error: '对端记录已被移除或重置' }
    }
    if (existing.publicKey !== input.publicKey) {
      return { ok: false, code: 'IDENTITY_MISMATCH', error: '对端公钥与本地记录不匹配' }
    }

    if (!existing.paired && existing.pendingAccessKey === undefined) {
      return { ok: false, code: 'AUTH_FAILED', error: '缺少有效配对凭据（可能已被重置）' }
    }
    if (
      existing.pendingAccessKey !== undefined &&
      input.expectedAccessKey !== undefined &&
      input.expectedAccessKey !== null &&
      !timingSafeStringEqual(input.expectedAccessKey, existing.pendingAccessKey)
    ) {
      return { ok: false, code: 'AUTH_FAILED', error: '本地配对凭据已更新，请重试新连接' }
    }

    const cleanName = input.name.trim() || existing.name || input.nodeId.slice(0, 12)
    const peer: ClusterPeerRecord = {
      publicKey: existing.publicKey,
      certificate: certCheck.certificatePem,
      name: cleanName,
      paired: true,
      ...(existing.target === undefined ? {} : { target: existing.target }),
    }
    const next: ClusterNetworkFile = {
      ...loaded.network,
      peers: {
        ...loaded.network.peers,
        [input.nodeId]: peer,
      },
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, peer }
  })
}

export async function resetClusterPairing(
  magic: MagicHome,
): Promise<NetworkOutcome<{ readonly network: ClusterNetworkFile; readonly nodeId: ClusterNodeId }>> {
  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded

    let identity = loaded.network.identity
    let nodeId = loaded.nodeId
    if (identity === undefined || nodeId === undefined) {
      const generated = generateClusterIdentity()
      identity = generated.identity
      nodeId = generated.nodeId
    } else {
      identity = {
        ...identity,
        accessKey: randomBytes(32).toString('base64url'),
      }
    }

    const nextPeers: Record<ClusterNodeId, ClusterPeerRecord> = {}
    for (const [peerId, peer] of Object.entries(loaded.network.peers)) {
      if (peer.target === undefined) continue
      nextPeers[peerId] = {
        publicKey: peer.publicKey,
        certificate: peer.certificate,
        name: peer.name,
        paired: false,
        target: {
          ...peer.target,
          enabled: false,
        },
      }
    }

    const next: ClusterNetworkFile = {
      ...loaded.network,
      identity,
      peers: nextPeers,
      companions: [],
    }
    const written = writeNetworkLocked(path, next, loaded.stamp)
    if (!written.ok) return written
    return { ok: true, network: next, nodeId }
  })
}
