/**
 * **测试用外壳驱动** —— 无人值守的控制面脚本驱动（原装配根测试辅助）。
 *
 * 把控制面两端（`shell.subscribe` / `shell.send`）接上，让全链在没有真 TUI 界面的情况下
 * 按脚本运行；不做呈现，只记录事件轨迹与等待条件。
 *
 * 纪律（控制域：无订阅方时命令丢弃）：**先接订阅、后放开输入**。
 */

import type { Command, ControlTransport, InputSubmit, KernelEvent, ModelSwitchRequest, UserInput } from '@magic/protocol'
import type { ModelSelection, ModelSwitchResult } from '@magic/agent-core'

/** 一次会话中途的换模型（请求 ＋ 落地后的选中）。 */
export type ShellSwitch = {
  readonly request: ModelSwitchRequest
  readonly selection: ModelSelection
}

/** 接上外壳位之后拿到的把手——驱动全链用。 */
export type ShellHandle = {
  /** 迄今收到的事件（按到达序，含瞬时增量）。 */
  readonly events: readonly KernelEvent[]
  /** 迄今换过的模型（按发生序）。 */
  readonly switches: readonly ShellSwitch[]
  /** 发一条交代并等它收束（回到 `agent.state{waiting}`）。 */
  submit(input: string | UserInput, timeoutMs?: number): Promise<void>
  /** 发一条命令（不等待）——中断等非提交用途。 */
  send(command: Command): void
  /** 会话中途换模型——交给 `options.onSwitch`，失败即抛。 */
  switchModel(request: ModelSwitchRequest): ModelSelection
  /** 等一个满足条件的未来事件（从调用时刻起；已过去的请扫 `events`）。 */
  until(test: (event: KernelEvent) => boolean, timeoutMs?: number): Promise<KernelEvent>
  /** 退订。 */
  dispose(): void
}

export type AttachShellOptions = {
  /** 启动流转——订阅之后、放开输入之前那一条。 */
  readonly boot?: (() => Promise<void>) | undefined
  /** 事件观察者——在送达订阅者的同一步被调。 */
  readonly onEvent?: (event: KernelEvent) => void
  /** 换模型的落点。 */
  readonly onSwitch?: (request: ModelSwitchRequest) => ModelSwitchResult
  /** 等待上限（毫秒）——缺省 120 秒。 */
  readonly timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 120_000

function describeSwitchRequest(request: ModelSwitchRequest): string {
  return request.choice ?? '思考设置'
}

function deadline(timeoutMs: number, what: string): { promise: Promise<never>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined

  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`外壳等待超时（${timeoutMs}ms）：${what}`)),
      timeoutMs,
    )
  })

  return {
    promise,
    cancel: (): void => {
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}

/** 接上外壳位——订阅当场接上，返回驱动把手。 */
export function attachShell(shell: ControlTransport, options: AttachShellOptions = {}): ShellHandle {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const events: KernelEvent[] = []
  const switches: ShellSwitch[] = []
  let waiting = 0
  const idleWaiters: { readonly target: number; readonly settle: () => void }[] = []
  const untilWaiters: { readonly test: (event: KernelEvent) => boolean; readonly settle: (event: KernelEvent) => void }[] = []

  const off = shell.subscribe((event) => {
    events.push(event)
    options.onEvent?.(event)

    for (let i = untilWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = untilWaiters[i]
      if (waiter === undefined || !waiter.test(event)) continue
      untilWaiters.splice(i, 1)
      waiter.settle(event)
    }

    if (event.kind === 'agent.state' && event.data.state === 'waiting') {
      waiting += 1
      for (let i = idleWaiters.length - 1; i >= 0; i -= 1) {
        const waiter = idleWaiters[i]
        if (waiter === undefined || waiting < waiter.target) continue
        idleWaiters.splice(i, 1)
        waiter.settle()
      }
      return
    }
  })

  return {
    get events(): readonly KernelEvent[] {
      return events
    },

    get switches(): readonly ShellSwitch[] {
      return switches
    },

    switchModel(request: ModelSwitchRequest): ModelSelection {
      const onSwitch = options.onSwitch
      if (onSwitch === undefined) {
        throw new Error('这次装配没接「换模型」的落点（onSwitch）——脚本里的 switch 无处可落')
      }

      const result = onSwitch(request)
      if (!result.ok) {
        throw new Error(
          `换模型不成功（${describeSwitchRequest(request)}）：${result.reason}`,
        )
      }

      switches.push({ request, selection: result.selection })
      return result.selection
    },

    submit(input: string | UserInput, overrideTimeoutMs?: number): Promise<void> {
      const command: InputSubmit = typeof input === 'string'
        ? { type: 'input.submit', text: input }
        : { type: 'input.submit', ...input }

      const target = waiting + 1
      const armed = deadline(
        overrideTimeoutMs ?? timeoutMs,
        `等「回到等待输入」（交代：${command.text}）`,
      )

      const settled = new Promise<void>((settle) => {
        idleWaiters.push({ target, settle })
      })

      shell.send(command)

      return Promise.race([settled, armed.promise]).finally(armed.cancel)
    },

    send(command: Command): void {
      shell.send(command)
    },

    until(test: (event: KernelEvent) => boolean, overrideTimeoutMs?: number): Promise<KernelEvent> {
      const armed = deadline(overrideTimeoutMs ?? timeoutMs, '等一个事件')
      const waiter = { test, settle: (_event: KernelEvent): void => {} }

      const matched = new Promise<KernelEvent>((settle) => {
        waiter.settle = settle
        untilWaiters.push(waiter)
      })

      return Promise.race([matched, armed.promise]).finally(() => {
        armed.cancel()
        const index = untilWaiters.indexOf(waiter)
        if (index >= 0) untilWaiters.splice(index, 1)
      })
    },

    dispose(): void {
      off()
    },
  }
}

/** 脚本的一步——交代、换模型、或完整结构化交代。 */
export type ShellStep =
  | string
  | { readonly switch: ModelSwitchRequest }
  | { readonly input: UserInput }

/** 一段无人值守的脚本——步骤按序走，每条交代等上一轮收束。 */
export type ShellScript = {
  readonly inputs: readonly ShellStep[]
  readonly timeoutMs?: number
}

/** 按脚本跑一遍——先订阅、后启动流转、最后按序放开输入。 */
export async function runShellScript(
  shell: ControlTransport,
  script: ShellScript,
  options: AttachShellOptions = {},
): Promise<ShellHandle> {
  const handle = attachShell(shell, options)

  await options.boot?.()

  for (const step of script.inputs) {
    if (typeof step === 'string') {
      await handle.submit(step, script.timeoutMs)
      continue
    }
    if ('input' in step) {
      await handle.submit(step.input, script.timeoutMs)
      continue
    }
    handle.switchModel(step.switch)
  }

  return handle
}
