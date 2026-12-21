/** 隔离 Engine；由显式 stdin EOF 守卫绑定测试父进程寿命，夹具结束时仍显式停止并留证。 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { hostDiscoveryPath } from '@magic/tui'
import { engineCall, type EngineCall } from '@magic/engine'
import { readEngineState } from '@magic/engine'
import { softwareSource } from '@magic/tui'
import type { Sandbox } from './ui/sandbox.ts'

export async function startResidentHost(sandbox: Sandbox, evidence = join(sandbox.root, `engine-check-${crypto.randomUUID()}`), cli = join(import.meta.dir, '../../engine/src/engine.ts')) {
  const discoveryPath = hostDiscoveryPath(sandbox.home)
  mkdirSync(evidence, { recursive: true })
  const input: EngineCall = { action: 'status', home: sandbox.home, parent: sandbox.env.MAGIC_HOME ?? sandbox.home,
    source: softwareSource(), discovery: discoveryPath }
  const evidenceStderr = join(evidence, 'host.stderr.log')
  const child = Bun.spawn([process.execPath, cli, 'serve', '--home', input.home, '--parent', input.parent,
    '--source', input.source, '--discovery', discoveryPath, '--lifecycle', crypto.randomUUID(), '--exit-on-stdin-eof'], {
      cwd: sandbox.workspace, env: sandbox.env, stdin: 'pipe', stdout: 'ignore',
      // stderr 落到证据文件而非管道：测试超时弃收时，子进程不握着 worker 的
      // stdout/stderr 管道；stdin 管道仅作父进程存活信道，父进程异常退出/SIGKILL 时内核立刻发 EOF。
      stderr: Bun.file(evidenceStderr),
    })
  const keepStdin = child.stdin
  let closed = false
  const closeT0 = Date.now()
  const closeTrace = (step: string) => { if (process.env.INSTALL_TRACE) console.error(`[host-close-trace] +${((Date.now() - closeT0) / 1000).toFixed(1)}s ${step}`) }
  const gone = () => child.exitCode !== null || child.signalCode !== null
  const close = async (how: 'shutdown' | 'signal' = 'shutdown') => {
    if (closed) return
    closed = true
    closeTrace(`close(${how}) 开始`)
    const alreadyGone = gone()
    let failure: unknown
    try {
      const found = readEngineState(discoveryPath)
      if (found) {
        if (!alreadyGone && how === 'signal') child.kill('SIGTERM')
        else {
          closeTrace(`engineCall ${alreadyGone ? 'reclaim' : 'stop'} 发出（记录 state=${found.state}）`)
          const result = await engineCall({ ...input, action: alreadyGone ? 'reclaim' : 'stop', request: 'fixture-close', expected: found })
          closeTrace(`engineCall 返回 state=${result.state}${result.error === undefined ? '' : ` error=${result.error}`}`)
          if (result.state !== 'stopped') throw new Error(result.error ?? '隔离 Engine 收尾未确认')
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try { await Promise.race([child.exited, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('隔离 Engine 未退出')), 15000) })]) }
      finally { clearTimeout(timer) }
      closeTrace('子进程已退出')
      if (!alreadyGone && (child.exitCode !== 0 || readEngineState(discoveryPath)?.state !== 'stopped')) throw new Error('隔离 Engine 未确认停止')
    } catch (error) { failure = error; throw error }
    finally {
      try { keepStdin.end() } catch {}
      if (!gone()) { child.kill('SIGKILL'); await child.exited }
      if (!existsSync(evidenceStderr)) writeFileSync(evidenceStderr, '')
      // 测试断言及 UI 装置的读数，跟随调用者的临时运行目录统一清理。
      writeFileSync(join(evidence, 'host.json'), JSON.stringify({ pid: child.pid, code: child.exitCode, signal: child.signalCode,
        alreadyGone, state: readEngineState(discoveryPath), ...(failure === undefined ? {} : { error: String(failure) }) }))
    }
  }
  try {
    const deadline = Date.now() + 30_000
    let discovery = readEngineState(discoveryPath)
    while ((!discovery || discovery.state === 'starting' || discovery.pid !== child.pid) && !gone() && Date.now() < deadline) {
      await Bun.sleep(10); discovery = readEngineState(discoveryPath)
    }
    if (discovery?.state !== 'ready' || discovery.pid !== child.pid) throw new Error(`隔离 Engine 未就绪：${JSON.stringify(discovery)}`)
    const logs = join(discovery.base, 'logs')
    // 进程隔离后执行者日志以**子进程自己的 pid**命名（进程内时代与引擎同 pid）——
    // 数「本宿主起来之后新增的执行者日志」：宿主复用同一数据目录时，只数增量。
    const knownAtStart = new Set(readdirSync(logs))
    return { pid: child.pid, discovery, evidence, close,
      // 日志可能正被轮转/清理（10MiB 上限）——读的瞬间文件消失不算数，跳过即可。
      executorStarts: () => readdirSync(logs).filter(name => name.startsWith('executor-') && !knownAtStart.has(name)).reduce((sum, name) => {
        try {
          return sum + readFileSync(join(logs, name), 'utf8').split('\n').filter(line => line.includes('"event":"executor.started"')).length
        } catch { return sum }
      }, 0),
    }
  } catch (error) { try { await close() } catch {} throw error }
}
