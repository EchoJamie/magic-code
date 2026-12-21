import { NATIVE_PROTOCOL, SOFTWARE_FULL_VERSION, resolveMagicHome, type HostDiscovery } from '@magic/protocol'
import type { CodingOrInjection } from '../coding-defaults.ts'
import { engineAlive, readEngineState } from './engine-state.ts'
import { startTimeOf } from '@magic/agent-core'
import { tmpdir } from 'node:os'
import { isAbsolute } from 'node:path'
import { loadConfig } from '../state/index.ts'
import { runPathsOf } from '../state/paths.ts'
import { createProcessLauncher } from './launch.ts'
import { startManager } from './manager.ts'
import { softwareSource } from './runtime-launch.ts'
import { writeEngineState } from './engine-state.ts'

/** launchd 直接托管；stdin/图形客户端关闭不参与 Engine 寿命。 */
export async function runEngine(argv: readonly string[], coding?: CodingOrInjection): Promise<number> {
  const value = (name: string): string => {
    const at = argv.indexOf(name), found = at < 0 ? undefined : argv[at + 1]
    if (!found) throw new Error(`缺少启动参数 ${name}`)
    return found
  }
  const home = value('--home'), parent = value('--parent'), discovery = value('--discovery'), source = value('--source'), lifecycle = value('--lifecycle')
  if (![home, parent, discovery, source].every(isAbsolute) || source !== softwareSource()) throw new Error('Engine 启动身份不匹配')
  const magic = resolveMagicHome({ MAGIC_HOME: parent }, home)
  const paths = runPathsOf(magic, tmpdir())
  let state: HostDiscovery = {
    protocol: NATIVE_PROTOCOL, version: SOFTWARE_FULL_VERSION, source, serviceInstance: crypto.randomUUID(),
    base: magic.base, socket: paths.socket, lifecycle, state: 'starting', pid: process.pid, startedAt: await startTimeOf(process.pid),
  }
  let publishChain: Promise<void> = Promise.resolve()
  const publish = (): Promise<void> => {
    const snapshot = state
    const task = publishChain.then(async () => {
      // 落账守卫：磁盘记录已被**别的生命周期**认领且其进程还活着时，晚到的落账让位——
      // 垂死宿主的 stopping/stopped 不得覆盖新宿主的 ready（核销后旧账失效）。
      const current = readEngineState(discovery)
      if (current !== undefined && current.lifecycle !== lifecycle && await engineAlive(current) === true) return
      writeEngineState(discovery, snapshot)
    })
    publishChain = task.catch(() => undefined)
    return task
  }
  await publish()
  try {
    const loaded = loadConfig({ magic })
    const started = await startManager({
      paths, magic, launch: createProcessLauncher(), mcp: loaded.config.mcp?.servers ?? {},
      ...(coding === undefined ? {} : { coding }),
      onIdentityChanged: next => {
        state = { ...state, ...next }
        void publish()
      },
      engineState: async (phase, request, error) => { state = { ...state, state: phase, request, error }; await publish() },
      beforeExit: async () => { state = { ...state, state: 'stopped', error: undefined }; await publish() },
      onShutdownError: error => { state = { ...state, state: 'failed', error }; void publish() },
    })
    if (started.role !== 'manager') throw new Error(started.role === 'existing' ? '所选实例已有 Engine，未覆盖它' : started.reason)
    state = { ...state, ...started.manager.identity, state: 'ready' }; await publish()
    const stop = () => { state = { ...state, state: 'stopping' }; void publish(); started.manager.stop('系统会话结束') }
    process.on('SIGTERM', stop); process.on('SIGINT', stop)
    await started.manager.waitUntilExit()
    process.off('SIGTERM', stop); process.off('SIGINT', stop)
    return 0
  } catch (error) {
    // 可识别的配置/公共资源错误不触发 launchd 异常恢复循环。
    state = { ...state, state: 'failed', error: error instanceof Error ? error.message : String(error) }; await publish()
    return 0
  }
}
