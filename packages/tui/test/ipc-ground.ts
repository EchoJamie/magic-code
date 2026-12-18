import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { NATIVE_PROTOCOL, SOFTWARE_VERSION } from '@magic/protocol'
import type { HostDiscovery, ServiceIdentity } from '@magic/protocol'
import { hostDiscoveryPath, softwareSource } from '../src/index.ts'

function publishHostDiscovery(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function ipcGround() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mc-tui-ipc-')))
  const home = join(root, 'home')
  const base = join(root, 'selected/.magic')
  const dataDir = base
  const app = join(root, 'Magic ; test.app')
  for (const path of [home, base, dataDir, app]) mkdirSync(path, { recursive: true })
  writeFileSync(join(base, 'config.json'), JSON.stringify({ providers: {} }))
  const discoveryPath = hostDiscoveryPath(home)
  const identity: ServiceIdentity = {
    protocol: NATIVE_PROTOCOL,
    version: SOFTWARE_VERSION,
    source: softwareSource(),
    serviceInstance: 'service-one',
    base,
  }
  const discovery: HostDiscovery = {
    ...identity,
    state: 'ready',
    lifecycle: 'life-one',
    base,
    socket: join(root, 's.sock'),
  }
  return {
    root,
    home,
    base,
    dataDir,
    app,
    discoveryPath,
    discovery,
    identity,
    publish(value: unknown = discovery, path = discoveryPath) {
      publishHostDiscovery(path, value)
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  }
}
