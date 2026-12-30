/**
 * 伴侣设备配对（签发/撤销）与推送令牌持久化。
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  parseClusterEndpoint,
  type ClusterAction,
  type CompanionInvite,
  type MagicHome,
} from '@magic/protocol'
import { generateClusterIdentity } from './certificate.ts'
import {
  readNetworkLocked,
  withNetworkLock,
  writeNetworkLocked,
  type NetworkOutcome,
} from './store.ts'

export function companionDeviceId(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function registerPushToken(magic: MagicHome, deviceId: string, token?: string) {
  return withNetworkLock(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded
    const { network, stamp } = loaded
    const devices = network.companions ?? []
    const current = devices.find((device) => device.id === deviceId)
    if (!current) return { ok: false, error: '配对已撤销' }
    if (current.apnsToken === token) return { ok: true, stamp }
    const companions = devices.map((device) => {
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
  return withNetworkLock<{ encodedInvite?: string }>(magic, (path) => {
    const loaded = readNetworkLocked(path)
    if (!loaded.ok) return loaded
    const { network, stamp } = loaded
    const devices = network.companions ?? []
    if (action.type === 'companion.revoke') {
      const companions = devices.filter((device) => device.id !== action.id)
      const written = writeNetworkLocked(path, { ...network, companions }, stamp)
      return written.ok ? { ok: true } : written
    }

    const address = parseClusterEndpoint(action.endpoint)
    if (!address) {
      return { ok: false, code: 'INVALID_INPUT', error: '请填写设备可达的接入地址（主机:端口）' }
    }
    const { nodeId, identity } =
      loaded.nodeId === undefined
        ? generateClusterIdentity()
        : { nodeId: loaded.nodeId, identity: network.identity }
    const token = randomBytes(32).toString('base64url')
    const invite: CompanionInvite = { role: 'companion', nodeId, endpoint: address.endpoint, token }
    const companions = [...devices, { id: companionDeviceId(token), name: action.name }]
    const written = writeNetworkLocked(path, { ...network, identity, companions }, stamp)
    return written.ok ? { ok: true, encodedInvite: JSON.stringify(invite) } : written
  })
}
