/**
 * 执行者这一侧的 sudo 认证端口（并入统一 question 机制 · `secret-auth` 分支）。
 *
 * 一条链，四个边界：
 * 1. 工具域 `exec` 认出合格的短 sudo → 调 `SudoAuth.authenticate`；
 * 2. 本模块向管理者发 `question.request(kind='secret-auth')`（只有 `requestId` 与命令，**没有密码**）；
 * 3. 管理者把 UI 的 `question.answer` 送回来——密码只在这一跳经过内存；
 * 4. 密码交给执行域的 `validateSudoPassword`（`sudo -S -v` 的 stdin），随后丢弃。
 *
 * 密码**不落事件、不落记录、不进模型上下文**：本模块只认识 `SudoAuth` 与链路消息。
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExecutorToManager, ManagerToExecutor, SudoAuthResult } from '@magic/protocol'
import type { SudoValidator as SudoAuth } from '@magic/agent-core'
import type { SudoValidateFn } from '../coding-defaults.ts'

const ASKPASS_TTL_MS = 60_000

const quoteSh = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/** 为单次 sudo -A 调用构造一次性 SUDO_ASKPASS 环境；密码读取一次即删除，dispose() 幂等清理目录。 */
export function createSudoAskpass(password: string): {
  readonly env: Readonly<Record<string, string>>
  readonly dispose: () => void
} {
  let dir: string | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'magic-askpass-'))
    chmodSync(dir, 0o700)
    const secretPath = join(dir, 'secret')
    writeFileSync(secretPath, `${password}\n`, { mode: 0o600 })
    chmodSync(secretPath, 0o600)
    const scriptPath = join(dir, 'askpass.sh')
    const quoted = quoteSh(secretPath)
    const script = [
      '#!/bin/sh',
      `cat ${quoted}`,
      'status=$?',
      `rm -f ${quoted}`,
      'exit "$status"',
      '',
    ].join('\n')
    writeFileSync(scriptPath, script, { mode: 0o700 })
    chmodSync(scriptPath, 0o700)
    const createdDir = dir
    let disposed = false
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      clearTimeout(timer)
      try { rmSync(createdDir, { recursive: true, force: true }) } catch { /* 清理失败不影响主流程 */ }
    }
    const timer = setTimeout(dispose, ASKPASS_TTL_MS)
    timer.unref?.()
    return { env: { SUDO_ASKPASS: scriptPath }, dispose }
  } catch {
    if (dir !== undefined) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败不影响主流程 */ }
    }
    throw new Error('无法准备 sudo 一次性认证环境')
  }
}

export type SudoAuthLink = {
  send(message: ExecutorToManager): boolean
}

export type SudoAuthPort = {
  readonly auth: SudoAuth
  /** 管理者送回来的答复——由执行者的消息循环转进来。 */
  answer(message: Extract<ManagerToExecutor, { t: 'question.answer' }>): void
  /** 轮收束 / 收摊：在途认证一律取消，原命令不启动。 */
  cancelAll(): void
}

const DEFAULT_SUDO_VALIDATE: SudoValidateFn = async () => ({
  ok: false,
  detail: '当前运行环境未注入 sudo 认证器',
})

export function createSudoAuth(options: {
  readonly link: SudoAuthLink
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly validate?: SudoValidateFn | undefined
}): SudoAuthPort {
  const waiting = new Map<string, (answer: { secret?: string; cancelled?: boolean }) => void>()
  const validate = options.validate ?? DEFAULT_SUDO_VALIDATE

  const port: SudoAuth = {
    authenticate: ({ command, cwd, signal }) => new Promise<SudoAuthResult>((resolve) => {
      if (signal?.aborted === true) {
        resolve({ ok: false, reason: 'cancelled' })
        return
      }
      const requestId = crypto.randomUUID()
      let done = false
      const finish = (result: SudoAuthResult): void => {
        if (done) return
        done = true
        waiting.delete(requestId)
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = (): void => {
        options.link.send({ t: 'question.cancel', requestId, reason: '已取消' })
        finish({ ok: false, reason: 'cancelled' })
      }

      waiting.set(requestId, (answer) => {
        if (answer.cancelled === true) {
          finish({ ok: false, reason: 'cancelled' })
          return
        }
        const password = answer.secret ?? ''
        void validate(password, {
          cwd: cwd ?? options.cwd,
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(signal === undefined ? {} : { signal }),
        }).then(
          (valid) => {
            if (done) return
            if (!valid.ok) {
              finish({
                ok: false,
                reason: 'failed',
                ...(valid.detail === undefined ? {} : { detail: valid.detail }),
              })
              return
            }
            try {
              const askpass = createSudoAskpass(password)
              finish({ ok: true, env: askpass.env, dispose: askpass.dispose })
            } catch (error) {
              finish({
                ok: false,
                reason: 'failed',
                detail: error instanceof Error ? error.message : String(error),
              })
            }
          },
          (error: unknown) => finish({
            ok: false,
            reason: 'failed',
            detail: error instanceof Error ? error.message : String(error),
          }),
        )
      })

      signal?.addEventListener('abort', onAbort, { once: true })
      if (!options.link.send({ t: 'question.request', question: { kind: 'secret-auth', requestId, command } })) {
        finish({ ok: false, reason: 'failed', detail: '与后台服务的连接不可用' })
      }
    }),
  }

  return {
    auth: port,
    answer(message) {
      const settle = waiting.get(message.answer.requestId)
      if (settle === undefined) return // 迟到 / 重复答复——静默
      waiting.delete(message.answer.requestId)
      settle(message.answer.cancelled === true ? { cancelled: true } : { secret: message.answer.secret ?? '' })
    },
    cancelAll() {
      for (const requestId of [...waiting.keys()]) {
        options.link.send({ t: 'question.cancel', requestId, reason: '本轮对话已结束' })
      }
      for (const settle of [...waiting.values()]) settle({ cancelled: true })
      waiting.clear()
    },
  }
}
