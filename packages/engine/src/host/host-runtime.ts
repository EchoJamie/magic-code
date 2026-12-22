import { NATIVE_PROTOCOL, SOFTWARE_FULL_VERSION, resolveMagicHome, type HostDiscovery } from '@magic/protocol'
import type { CodingOrInjection } from '../coding-defaults.ts'
import { engineAlive, readEngineState } from './engine-state.ts'
import { sameProcess, startTimeOf } from '@magic/agent-core'
import { tmpdir } from 'node:os'
import { isAbsolute } from 'node:path'
import { loadConfig } from '../state/index.ts'
import { runPathsOf } from '../state/paths.ts'
import { createProcessLauncher } from './launch.ts'
import { startManager, type Manager } from './manager.ts'
import { softwareSource } from './runtime-launch.ts'
import { writeEngineState } from './engine-state.ts'

const PARENT_POLL_MS = 250
const PARENT_IDENTITY_CHECK_EVERY = 4
const MAX_CONSECUTIVE_INDETERMINATE = 3
const PPID_POLL_MS = 500
const PARENT_EXIT_HARD_TIMEOUT_MS = 25_000

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

type ParentProbe =
  | { readonly kind: 'alive'; readonly startedAt: number }
  | { readonly kind: 'dead' }
  | { readonly kind: 'indeterminate' }

async function probeParent(pid: number): Promise<ParentProbe> {
  if (!pidExists(pid)) return { kind: 'dead' }
  let out: Uint8Array
  try {
    const done = Bun.spawn(['/bin/ps', '-o', 'stat=,lstart=', '-p', String(pid)], {
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    })
    const output = new Response(done.stdout).arrayBuffer()
    if (await done.exited !== 0) {
      return pidExists(pid) ? { kind: 'indeterminate' } : { kind: 'dead' }
    }
    out = new Uint8Array(await output)
  } catch {
    return pidExists(pid) ? { kind: 'indeterminate' } : { kind: 'dead' }
  }

  const text = new TextDecoder().decode(out).trim()
  if (text === '') return pidExists(pid) ? { kind: 'indeterminate' } : { kind: 'dead' }
  const match = /^(\S+)\s+(.+)$/.exec(text)
  if (!match) return { kind: 'indeterminate' }
  const stat = match[1]!
  // 未被回收的僵尸父进程（stat 以 Z 开头）已结束执行，kill(pid, 0) 仍成功但必须视为退出。
  if (stat.startsWith('Z')) return { kind: 'dead' }
  const at = Date.parse(`${match[2]!.trim()} UTC`)
  return Number.isFinite(at) ? { kind: 'alive', startedAt: at } : { kind: 'indeterminate' }
}

type ParentWatchOptions = {
  readonly exitOnStdinEof: boolean
  readonly parentPid: number | undefined
  readonly parentStartedAt: number | undefined
}

function installParentWatch(
  options: ParentWatchOptions,
  onGone: () => void,
): { readonly initialCheck: Promise<void>; dispose(): void } {
  let disposed = false
  let triggered = false
  let ppidTimer: ReturnType<typeof setInterval> | undefined
  let parentTimer: ReturnType<typeof setTimeout> | undefined

  const fire = (): void => {
    if (disposed || triggered) return
    triggered = true
    onGone()
  }

  if (options.exitOnStdinEof) {
    const initialPpid = process.ppid
    process.stdin.on('end', fire)
    process.stdin.on('close', fire)
    process.stdin.on('error', fire)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) fire()
    // 除 stdin 管道 EOF 外再兜一层 ppid 变迁：即便管道 fd 被意外继承，父进程死亡重挂 PID 1 仍会立即收尾。
    if (initialPpid > 1) {
      ppidTimer = setInterval(() => {
        if (process.ppid !== initialPpid) fire()
      }, PPID_POLL_MS)
      ppidTimer.unref()
    }
  }

  let initialCheck = Promise.resolve()
  if (options.parentPid !== undefined) {
    const targetPid = options.parentPid
    let expectedStartedAt = options.parentStartedAt
    let tick = 0
    let consecutiveIndeterminate = 0

    const scheduleNext = (): void => {
      if (disposed || triggered) return
      parentTimer = setTimeout(() => {
        void poll()
      }, PARENT_POLL_MS)
      parentTimer.unref()
    }

    const poll = async (): Promise<void> => {
      if (disposed || triggered) return
      if (!pidExists(targetPid)) {
        fire()
        return
      }
      tick += 1
      if (tick % PARENT_IDENTITY_CHECK_EVERY === 0) {
        const probed = await probeParent(targetPid)
        if (disposed || triggered) return
        if (probed.kind === 'dead') {
          fire()
          return
        }
        if (probed.kind === 'indeterminate') {
          consecutiveIndeterminate += 1
          if (!pidExists(targetPid) || consecutiveIndeterminate >= MAX_CONSECUTIVE_INDETERMINATE) {
            fire()
            return
          }
          scheduleNext()
          return
        }
        consecutiveIndeterminate = 0
        if (!sameProcess({ startedAt: expectedStartedAt }, probed.startedAt)) {
          fire()
          return
        }
      }
      scheduleNext()
    }

    initialCheck = (async () => {
      let probed = await probeParent(targetPid)
      if (probed.kind === 'indeterminate' && !disposed && !triggered) {
        await Bun.sleep(50)
        probed = await probeParent(targetPid)
      }
      if (disposed || triggered) return
      if (probed.kind === 'dead') {
        fire()
        return
      }
      if (probed.kind === 'alive') {
        if (expectedStartedAt !== undefined) {
          if (!sameProcess({ startedAt: expectedStartedAt }, probed.startedAt)) {
            fire()
            return
          }
        } else {
          expectedStartedAt = probed.startedAt
        }
      } else {
        if (expectedStartedAt === undefined) {
          fire()
          return
        }
        consecutiveIndeterminate = 1
      }
      scheduleNext()
    })()
  }

  return {
    initialCheck,
    dispose() {
      disposed = true
      if (ppidTimer !== undefined) {
        clearInterval(ppidTimer)
        ppidTimer = undefined
      }
      if (parentTimer !== undefined) {
        clearTimeout(parentTimer)
        parentTimer = undefined
      }
      if (options.exitOnStdinEof) {
        process.stdin.off('end', fire)
        process.stdin.off('close', fire)
        process.stdin.off('error', fire)
        process.stdin.pause()
        ;(process.stdin as { unref?: () => void }).unref?.()
      }
    },
  }
}

/** launchd 直接托管；缺省时 stdin/图形客户端关闭不参与 Engine 寿命，仅显式测试标志开启随父进程退出。 */
export async function runEngine(argv: readonly string[], coding?: CodingOrInjection): Promise<number> {
  const value = (name: string): string => {
    const at = argv.indexOf(name), found = at < 0 ? undefined : argv[at + 1]
    if (!found) throw new Error(`缺少启动参数 ${name}`)
    return found
  }
  const optionalValue = (name: string): string | undefined => {
    const at = argv.indexOf(name)
    if (at < 0) return undefined
    const found = argv[at + 1]
    if (!found) throw new Error(`缺少启动参数 ${name}`)
    return found
  }
  const home = value('--home'), parent = value('--parent'), discovery = value('--discovery'), source = value('--source'), lifecycle = value('--lifecycle')
  if (![home, parent, discovery, source].every(isAbsolute) || source !== softwareSource()) throw new Error('Engine 启动身份不匹配')
  const exitOnStdinEof = argv.includes('--exit-on-stdin-eof')
  const parentPidRaw = optionalValue('--parent-pid')
  const parentStartedAtRaw = optionalValue('--parent-started-at')
  if (parentStartedAtRaw !== undefined && parentPidRaw === undefined) throw new Error('--parent-started-at 必须与 --parent-pid 一起提供')
  const parentPid = parentPidRaw === undefined ? undefined : (/^\d+$/.test(parentPidRaw) ? Number(parentPidRaw) : Number.NaN)
  if (parentPid !== undefined && (!Number.isInteger(parentPid) || parentPid <= 1)) throw new Error('无效的 --parent-pid')
  const parentStartedAt = parentStartedAtRaw === undefined ? undefined : Number(parentStartedAtRaw)
  if (parentStartedAt !== undefined && (!Number.isFinite(parentStartedAt) || parentStartedAt <= 0)) throw new Error('无效的 --parent-started-at')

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
  let manager: Manager | undefined
  let stopping = false
  let parentGone = false
  let hardExitTimer: ReturnType<typeof setTimeout> | undefined
  const requestStop = (why: string): void => {
    if (stopping || state.state === 'stopped' || state.state === 'failed') return
    stopping = true
    state = { ...state, state: 'stopping' }
    void publish()
    manager?.stop(why)
  }
  const parentWatch = installParentWatch({ exitOnStdinEof, parentPid, parentStartedAt }, () => {
    parentGone = true
    if (hardExitTimer === undefined) {
      hardExitTimer = setTimeout(() => {
        console.error('[engine] 父进程退出后优雅收尾超时，强制退出')
        process.exit(1)
      }, PARENT_EXIT_HARD_TIMEOUT_MS)
      hardExitTimer.unref()
    }
    if (manager !== undefined) requestStop('父进程已退出')
  })

  await publish()
  try {
    await parentWatch.initialCheck
    if (parentGone) {
      stopping = true
      state = { ...state, state: 'stopped', error: undefined }
      await publish()
      return 0
    }
    const loaded = loadConfig({ magic })
    const started = await startManager({
      paths, magic, launch: createProcessLauncher(), mcp: loaded.config.mcp?.servers ?? {},
      ...(coding === undefined ? {} : { coding }),
      onIdentityChanged: next => {
        state = { ...state, ...next }
        void publish()
      },
      engineState: async (phase, request, error) => {
        if (phase === 'stopping' || phase === 'stopped' || phase === 'failed') stopping = true
        state = { ...state, state: phase, request, error }
        await publish()
      },
      beforeExit: async () => {
        stopping = true
        state = { ...state, state: 'stopped', error: undefined }
        await publish()
      },
      onShutdownError: error => {
        stopping = true
        state = { ...state, state: 'failed', error }
        void publish()
      },
    })
    if (started.role !== 'manager') throw new Error(started.role === 'existing' ? '所选实例已有 Engine，未覆盖它' : started.reason)
    manager = started.manager
    const onSignal = () => requestStop('系统会话结束')
    process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal)
    try {
      if (parentGone) {
        state = { ...state, ...manager.identity }
        requestStop('父进程已退出')
      } else {
        state = { ...state, ...manager.identity, state: 'ready' }; await publish()
        if (parentGone) requestStop('父进程已退出')
      }
      await manager.waitUntilExit()
      parentWatch.dispose()
    } finally {
      process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal)
    }
    return 0
  } catch (error) {
    // 可识别的配置/公共资源错误不触发 launchd 异常恢复循环。
    stopping = true
    state = { ...state, state: 'failed', error: error instanceof Error ? error.message : String(error) }; await publish()
    return 0
  } finally {
    parentWatch.dispose()
    if (hardExitTimer !== undefined) clearTimeout(hardExitTimer)
    await publishChain
  }
}
