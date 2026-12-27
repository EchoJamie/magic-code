import { sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { connect, type ClientHttp2Session } from 'node:http2'
import { join, resolve } from 'node:path'
import type { MagicHome } from '@magic/protocol'
import { loadNetworkFile } from '../state/index.ts'

type APNs = { keyId: string; teamId: string; keyPath: string; topic: string; sandbox?: boolean }
type PushConfig = { apns?: APNs; bark?: string; reports?: boolean }
export type MobilePush = (kind: 'session' | 'report' | 'schedule', id: string, nodeId?: string) => void

const encode = (object: object) => Buffer.from(JSON.stringify(object)).toString('base64url')

function sendAPNs(session: ClientHttp2Session, topic: string, bearer: string, token: string, url: string, urgent: boolean) {
  return new Promise<void>((resolve, reject) => {
    const request = session.request({
      ':method': 'POST', ':path': '/3/device/' + encodeURIComponent(token),
      authorization: 'bearer ' + bearer, 'apns-topic': topic, 'apns-push-type': 'alert',
    })
    request.on('error', reject)
    request.on('response', headers => {
      if (headers[':status'] === 200) resolve()
      else reject(new Error('APNs ' + headers[':status']))
    })
    request.resume()
    request.end(JSON.stringify({
      url,
      aps: {
        alert: { title: 'Magic Code', 'loc-key': url.startsWith('magiccode://session/') ? 'PUSH_APPROVAL' : urgent ? 'PUSH_FAULT' : 'PUSH_REPORT' },
        'interruption-level': urgent ? 'time-sensitive' : 'passive',
        ...(urgent ? { sound: 'default' } : {}),
      },
    }))
  })
}

export function createMobilePush(
  magic: MagicHome, failure: (channel: string) => void,
  open: (address: string) => ClientHttp2Session = connect,
): MobilePush | undefined {
  const path = join(magic.base, 'push.json')
  if (!existsSync(path)) return
  let config: PushConfig
  try { config = JSON.parse(readFileSync(path, 'utf8')) }
  catch { failure('push.json'); return }
  if (!config?.apns && !config?.bark) return

  // Apple 限制同一密钥的令牌更新频率，沿用同一个令牌 50 分钟。
  let issued = 0
  let bearer = ''
  async function apple(apns: APNs, url: string, urgent: boolean) {
    const loaded = loadNetworkFile(magic)
    if (!loaded.ok) throw new Error(loaded.error)
    const tokens = loaded.network.companions?.flatMap(device => device.apnsToken || []) ?? []
    if (!tokens.length) return
    const now = Math.floor(Date.now() / 1000)
    if (now - issued >= 3000) {
      const key = readFileSync(resolve(magic.base, apns.keyPath))
      const input = encode({ alg: 'ES256', kid: apns.keyId }) + '.' + encode({ iss: apns.teamId, iat: now })
      bearer = input + '.' + sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
      issued = now
    }
    const session = open(apns.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com')
    session.on('error', () => failure('APNs'))
    try { await Promise.all(tokens.map(token => sendAPNs(session, apns.topic, bearer, token, url, urgent))) }
    finally { session.close() }
  }

  async function bark(endpoint: string, body: string, url: string, urgent: boolean) {
    const target = new URL(endpoint.replace(/\/$/, '') + '/Magic%20Code/' + encodeURIComponent(body))
    target.searchParams.set('url', url)
    target.searchParams.set('level', urgent ? 'timeSensitive' : 'passive')
    const response = await fetch(target)
    if (!response.ok) failure('Bark')
  }

  return (kind, id, nodeId) => {
    const urgent = kind !== 'report'
    if (!urgent && !config.reports) return
    const url = 'magiccode://' + kind + '/' + encodeURIComponent(id) + (nodeId ? '?node=' + encodeURIComponent(nodeId) : '')
    if (config.apns) void apple(config.apns, url, urgent).catch(() => failure('APNs'))
    if (config.bark) {
      const title = { session: '需要你确认', report: '新战报', schedule: '计划已熔断' }[kind]
      void bark(config.bark, title, url, urgent).catch(() => failure('Bark'))
    }
  }
}
