/**
 * 集群节点身份、ASN.1 DER 编解码与 X.509 v3 自签名证书（ECDSA P-256，兼容 Ed25519 读取）。
 *
 * 完全基于 `node:crypto` 与纯 TypeScript DER 构造，不调用外部 `openssl` 子进程。
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import {
  isBase64Url,
  isClusterNodeId,
  isPemCertificate,
  type ClusterIdentityRecord,
  type ClusterNodeId,
} from '@magic/protocol'

/** RFC 5758 §3.2: ecdsa-with-SHA256 (1.2.840.10045.4.3.2)，parameters 必须省略。 */
const OID_ECDSA_WITH_SHA256 = Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])
const OID_ED25519 = Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70])
const OID_CN = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03])
const OID_KEY_USAGE = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x0f])
const OID_SAN = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11])
const OID_BASIC_CONSTRAINTS = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13])
const DER_TRUE = Buffer.from([0x01, 0x01, 0xff])

export type ClusterKeyAlgorithm = 'ecdsa-p256' | 'ed25519'

export function clusterKeyAlgorithmOf(keyObj: KeyObject): ClusterKeyAlgorithm | undefined {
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
