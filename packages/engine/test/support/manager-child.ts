import { tmpdir } from 'node:os'
import { resolveMagicHome, type ExecutorToManager, type ManagerToExecutor } from '@magic/protocol'
import { runEngine, runPathsOf, startManager, type ExecutorLauncher, type Link } from '../../src/index.ts'

const mode = process.argv[2]

if (mode === 'engine') {
  const code = await runEngine(process.argv.slice(3))
  process.exit(code)
}

if (mode === 'race') {
  const home = process.argv[3]!
  const delayMs = Number(process.argv[5] ?? '0')
  if (delayMs > 0) await Bun.sleep(delayMs)

  const magic = resolveMagicHome({ MAGIC_HOME: undefined }, home)
  const paths = runPathsOf(magic, tmpdir())

  const noopLaunch: ExecutorLauncher = {
    spawn(request) {
      let onMsg: ((msg: ManagerToExecutor) => void) | undefined
      let onExitCb: ((reason: string) => void) | undefined
      let closed = false
      const link: Link<ExecutorToManager> = {
        get closed() { return closed },
        send(msg) {
          if (closed) return false
          queueMicrotask(() => {
            if (msg.t === 'snapshot') onMsg?.({ t: 'snapshot', seq: msg.seq, snapshot: { watermark: 0, turnOpen: false, tools: [] } } as never)
            if (msg.t === 'bye') {
              onMsg?.({ t: 'stopping', why: msg.why } as never)
              closed = true
              onExitCb?.(msg.why)
            }
          })
          return true
        },
        onMessage(h) { onMsg = h as never },
        onClose() {},
        close() { closed = true },
      }
      queueMicrotask(() => {
        onMsg?.({ t: 'assembled', session: request.session, workspace: [request.cwd] } as never)
        onMsg?.({ t: 'ready' } as never)
      })
      return {
        link,
        onExit(cb) { onExitCb = cb },
        cancel() { closed = true; onExitCb?.('cancelled') },
        kill() { closed = true; onExitCb?.('killed') },
      }
    },
  }

  const started = await startManager({ paths, magic, launch: noopLaunch, stopGraceMs: 50, stopKillMs: 50 })
  if (started.role !== 'manager') {
    console.log(JSON.stringify({ role: started.role, dir: paths.dir, socket: paths.socket }))
    process.exit(0)
  }

  console.log(JSON.stringify({ role: 'manager', pid: process.pid, dir: paths.dir, socket: paths.socket }))
  const stop = () => { started.manager.stop('race-stop') }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  await started.manager.waitUntilExit()
  process.exit(0)
}

throw new Error(`unknown mode: ${String(mode)}`)
