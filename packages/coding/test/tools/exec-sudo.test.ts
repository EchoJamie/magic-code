/**
 * `exec` 的 sudo 专用认证——**认证先于执行**，失败时原命令一个字节都不跑。
 */

import { describe, expect, test } from 'bun:test'
import type { BackgroundFinish, BackgroundStart, SudoAuthResult } from '@magic/protocol'
import type { BackgroundRuns, SudoAuth } from '@magic/coding'
import { execCall, makeToolDeps } from './helpers.ts'

const plan = { command: 'sudo ls /root', run: 'sudo -n ls /root', program: 'ls' }

function auth(result: SudoAuthResult): { readonly port: SudoAuth; readonly calls: { command: string; cwd?: string }[] } {
  const calls: { command: string; cwd?: string }[] = []
  return {
    calls,
    port: {
      async authenticate(request) {
        calls.push({ command: request.command, ...(request.cwd === undefined ? {} : { cwd: request.cwd }) })
        return result
      },
    },
  }
}

describe('exec 的 sudo 认证', () => {
  test('认证通过 → 执行 `sudo -n …`（不是模型原句）', async () => {
    const fake = auth({ ok: true })
    const deps = makeToolDeps({ sudo: plan, sudoAuth: fake.port, exec: { 'sudo -n ls /root': { ok: true, exit: 0, stdout: 'bin\n', stderr: '' } } })

    const outcome = await deps.runtime.invoke(execCall('sudo ls /root'), {})

    expect(fake.calls).toEqual([{ command: 'sudo ls /root', cwd: '/work/proj' }])
    expect(deps.sandbox.execs.map((one) => one.cmd)).toEqual(['sudo -n ls /root'])
    expect(outcome.ok).toBe(true)
    expect(outcome.output).toBe('[退出 0 · /work/proj]\nbin\n')
  })

  test('重定向保留到 sudo -n 执行行（shell 以当前用户执行，不改 sudo 目标）', async () => {
    const fake = auth({ ok: true })
    const redirected = { command: 'sudo ls > out.txt', run: 'sudo -n ls > out.txt', program: 'ls' }
    const deps = makeToolDeps({ sudo: redirected, sudoAuth: fake.port, exec: { 'sudo -n ls > out.txt': { ok: true, exit: 0, stdout: '', stderr: '' } } })

    const outcome = await deps.runtime.invoke(execCall('sudo ls > out.txt'), {})

    expect(fake.calls).toEqual([{ command: 'sudo ls > out.txt', cwd: '/work/proj' }])
    expect(deps.sandbox.execs.map((one) => one.cmd)).toEqual(['sudo -n ls > out.txt'])
    expect(outcome.ok).toBe(true)
  })

  test('认证失败 → 不启动原命令，回执如实说「未执行」', async () => {
    const fake = auth({ ok: false, reason: 'failed', detail: 'Sorry, try again.' })
    const deps = makeToolDeps({ sudo: plan, sudoAuth: fake.port })

    const outcome = await deps.runtime.invoke(execCall('sudo ls /root'), {})

    expect(deps.sandbox.execs).toEqual([])
    expect(outcome.ok).toBe(false)
    expect(outcome.output).toContain('sudo 认证没通过')
    expect(outcome.output).toContain('命令未执行')
    expect(outcome.output).not.toContain('correct-password')
  })

  test('用户取消 → 命令不执行', async () => {
    const fake = auth({ ok: false, reason: 'cancelled' })
    const deps = makeToolDeps({ sudo: plan, sudoAuth: fake.port })

    const outcome = await deps.runtime.invoke(execCall('sudo ls /root'), {})

    expect(deps.sandbox.execs).toEqual([])
    expect(outcome.output).toContain('已取消 sudo 认证')
    expect(outcome.output).not.toContain('打开终端')
    expect(outcome.output).toContain('命令未执行')
  })

  test('没有认证通道 → 不执行，并说清楚是通道没接', async () => {
    const deps = makeToolDeps({ sudo: plan })

    const outcome = await deps.runtime.invoke(execCall('sudo ls /root'), {})

    expect(deps.sandbox.execs).toEqual([])
    expect(outcome.output).toContain('没有接入 sudo 密码组件')
  })

  test('认证返回 SUDO_ASKPASS env 与 dispose → 改写为 sudo -A、透传 env 并在 finally 释放（含抛错路径）', async () => {
    let disposed = 0
    const askpassEnv = { SUDO_ASKPASS: '/tmp/magic-askpass-fake/askpass.sh' }
    const fake = auth({ ok: true, env: askpassEnv, dispose: () => { disposed += 1 } })
    const deps = makeToolDeps({
      sudo: plan,
      sudoAuth: fake.port,
      exec: { 'sudo -A ls /root': { ok: true, exit: 0, stdout: 'root-bin\n', stderr: '' } },
    })

    const outcome = await deps.runtime.invoke(execCall('sudo ls /root'), {})
    expect(outcome.ok).toBe(true)
    expect(deps.sandbox.execs[0]?.cmd).toBe('sudo -A ls /root')
    expect(deps.sandbox.execs[0]?.opts.env).toEqual(askpassEnv)
    expect(disposed).toBe(1)

    let disposedOnError = 0
    const errFake = auth({ ok: true, env: askpassEnv, dispose: () => { disposedOnError += 1 } })
    const errDeps = makeToolDeps({
      sudo: plan,
      sudoAuth: errFake.port,
      exec: () => { throw new Error('sandbox exploded') },
    })
    await expect(errDeps.runtime.invoke(execCall('sudo ls /root', 'call_err'), {})).resolves.toMatchObject({ ok: false })
    expect(disposedOnError).toBe(1)
  })

  test('后台 sudo 传入 env 与 onFinish，结束时才调用 dispose；启动失败立即 dispose', async () => {
    let disposed = 0
    let savedFinish: ((finish: BackgroundFinish) => void) | undefined
    let receivedEnv: Readonly<Record<string, string>> | undefined
    let startedCmd: string | undefined
    const askpassEnv = { SUDO_ASKPASS: '/tmp/magic-askpass-bg/askpass.sh' }
    const bgRuns: BackgroundRuns = {
      async start(cmd, opts): Promise<BackgroundStart> {
        startedCmd = cmd
        receivedEnv = opts?.env
        savedFinish = opts?.onFinish
        return { ok: true, id: 'bg-sudo', outputPath: '/run/bg/bg-sudo.log' }
      },
      running: () => [],
      stop: async () => ({ ok: true, note: 'stopped' }),
    }
    const deps = makeToolDeps({
      sudo: plan,
      sudoAuth: auth({ ok: true, env: askpassEnv, dispose: () => { disposed += 1 } }).port,
      background: bgRuns,
    })

    const outcome = await deps.runtime.invoke({ id: 'c_bg', name: 'exec', args: { command: 'sudo ls /root', description: '后台 sudo', background: true } }, {})
    expect(outcome.ok).toBe(true)
    expect(startedCmd).toBe('sudo -A ls /root')
    expect(receivedEnv).toEqual(askpassEnv)
    expect(disposed).toBe(0)
    savedFinish?.({ id: 'bg-sudo', command: 'sudo -A ls /root', outputPath: '/run/bg/bg-sudo.log', ok: true, exit: 0 })
    expect(disposed).toBe(1)

    let failedDisposed = 0
    const failDeps = makeToolDeps({
      sudo: plan,
      sudoAuth: auth({ ok: true, env: askpassEnv, dispose: () => { failedDisposed += 1 } }).port,
      background: {
        async start() { return { ok: false, reason: 'spawn failed' } },
        running: () => [],
        stop: async () => ({ ok: true, note: '' }),
      },
    })
    const failed = await failDeps.runtime.invoke({ id: 'c_bg_fail', name: 'exec', args: { command: 'sudo ls /root', description: '后台 sudo 失败', background: true } }, {})
    expect(failed.ok).toBe(false)
    expect(failedDisposed).toBe(1)
  })
})
