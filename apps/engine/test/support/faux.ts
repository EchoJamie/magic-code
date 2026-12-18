import type {
  Command,
  ControlTransport,
  EventDataOf,
  EventKind,
  InputSubmit,
  KernelEvent,
  ModelErrorTier,
  ModelFinishReason,
  ModelSwitchRequest,
  ToolCall,
  TurnId,
  UserInput,
} from '@magic/protocol'
import type {
  EventStamper,
  ModelGateway,
  ModelRequest,
  ModelResult,
  ModelSelection,
  ModelSwitchResult,
} from '@magic/agent-core'

export type FauxText = string | readonly string[]

export type FauxToolCall = {
  readonly name: string
  readonly args?: Readonly<Record<string, unknown>>
  readonly id?: string
}

export type FauxTurn = {
  readonly thinking?: FauxText
  readonly text?: FauxText
  readonly toolCalls?: readonly FauxToolCall[]
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number }
  readonly error?: { readonly tier: ModelErrorTier; readonly message: string }
}

export type FauxResult = ModelResult & {
  readonly model: string
  readonly text: string
  readonly thinking: string
  readonly error: { readonly tier: ModelErrorTier; readonly message: string } | undefined
  readonly aborted: boolean
}

export type FauxStream = {
  readonly events: AsyncIterable<KernelEvent>
  readonly result: Promise<FauxResult>
}

export interface FauxGateway extends ModelGateway {
  stream(request: ModelRequest, options?: { signal?: AbortSignal }): FauxStream
  readonly requests: readonly ModelRequest[]
}

export type FauxGatewayOptions = {
  readonly stamper: EventStamper
  readonly turns: readonly FauxTurn[]
  readonly model?: string
  readonly stepDelayMs?: number
}

const FAUX_MODEL = 'faux-1'
const toPieces = (text: FauxText | undefined): readonly string[] =>
  text === undefined ? [] : typeof text === 'string' ? [text] : text

type Piece =
  | { readonly channel: 'text' | 'thinking'; readonly text: string }
  | { readonly channel: 'toolcall'; readonly text: string; readonly name: string; readonly id: string }

const callIdOf = (call: FauxToolCall, index: number): string => call.id ?? `call_${index + 1}`

function piecesOf(turn: FauxTurn): readonly Piece[] {
  const pieces: Piece[] = []
  for (const text of toPieces(turn.thinking)) pieces.push({ channel: 'thinking', text })
  for (const text of toPieces(turn.text)) pieces.push({ channel: 'text', text })
  for (const [index, call] of (turn.toolCalls ?? []).entries()) {
    const id = callIdOf(call, index)
    pieces.push({ channel: 'toolcall', text: '', name: call.name, id })
    pieces.push({ channel: 'toolcall', text: JSON.stringify(call.args ?? {}), name: call.name, id })
  }
  return pieces
}

function pace(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted === true) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
}

export function createFauxGateway(options: FauxGatewayOptions): FauxGateway {
  const { stamper, turns } = options
  const model = options.model ?? FAUX_MODEL
  const stepDelayMs = options.stepDelayMs ?? 0
  let cursor = 0
  const requests: ModelRequest[] = []

  return {
    get requests(): readonly ModelRequest[] { return requests },
    stream(request: ModelRequest, streamOptions?: { signal?: AbortSignal }): FauxStream {
      requests.push({
        ...request,
        messages: [...request.messages],
        ...(request.tools === undefined ? {} : { tools: [...request.tools] }),
      })
      const rawTurn = turns[cursor++]
      if (rawTurn === undefined) throw new Error(`Faux 脚本已用尽（第 ${cursor} 次 / 共 ${turns.length} 段）`)
      const turn = rawTurn

      const signal = streamOptions?.signal
      const toolCalls: readonly ToolCall[] = (turn.toolCalls ?? []).map((call, index) => ({
        id: callIdOf(call, index),
        name: call.name,
        args: call.args ?? {},
      }))
      const state = { text: '', thinking: '', aborted: false, complete: false }
      let settle!: (result: FauxResult) => void
      const result = new Promise<FauxResult>((resolve) => { settle = resolve })
      const finishReason: ModelFinishReason | undefined =
        turn.error !== undefined ? undefined : toolCalls.length > 0 ? 'tool-calls' : 'stop'

      async function* pump(): AsyncGenerator<KernelEvent> {
        try {
          yield stamper.stamp('model.call.start', { model })
          for (const piece of piecesOf(turn)) {
            await pace(stepDelayMs, signal)
            if (signal?.aborted === true) { state.aborted = true; state.complete = true; return }
            if (piece.channel === 'text') state.text += piece.text
            if (piece.channel === 'thinking') state.thinking += piece.text
            yield piece.channel === 'toolcall'
              ? stamper.stamp('model.delta', { channel: 'toolcall', text: piece.text, name: piece.name, id: piece.id })
              : stamper.stamp('model.delta', { channel: piece.channel, text: piece.text })
          }
          if (turn.error !== undefined) {
            yield stamper.stamp('model.error', { tier: turn.error.tier, message: turn.error.message })
            state.complete = true
            return
          }
          if (turn.usage !== undefined) {
            yield stamper.stamp('model.usage', { inputTokens: turn.usage.inputTokens, outputTokens: turn.usage.outputTokens })
          }
          yield stamper.stamp('model.call.end', {})
          state.complete = true
        } finally {
          settle({
            model,
            text: state.text,
            thinking: state.thinking,
            toolCalls,
            usage: turn.usage,
            finishReason,
            error: turn.error,
            aborted: state.aborted,
            complete: state.complete,
          })
        }
      }
      return { events: pump(), result }
    },
  }
}

export function makeTestStamper(session = 's1'): EventStamper {
  let id = 0
  let turn: TurnId | null = null
  return {
    stamp: <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
      ({ id: ++id, session, turn, at: 1_700_000_000_000, kind, data }) as KernelEvent,
    beginTurn: (next) => { turn = next ?? null },
  }
}

export type ShellSwitch = { readonly request: ModelSwitchRequest; readonly selection: ModelSelection }

export type ShellHandle = {
  readonly events: readonly KernelEvent[]
  readonly switches: readonly ShellSwitch[]
  submit(input: string | UserInput, timeoutMs?: number): Promise<void>
  send(command: Command): void
  switchModel(request: ModelSwitchRequest): ModelSelection
  until(test: (event: KernelEvent) => boolean, timeoutMs?: number): Promise<KernelEvent>
  dispose(): void
}

export type AttachShellOptions = {
  readonly boot?: (() => Promise<void>) | undefined
  readonly onEvent?: (event: KernelEvent) => void
  readonly onSwitch?: (request: ModelSwitchRequest) => ModelSwitchResult
  readonly timeoutMs?: number
}

function deadline(timeoutMs: number, what: string): { promise: Promise<never>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`外壳等待超时（${timeoutMs}ms）：${what}`)), timeoutMs)
  })
  return { promise, cancel: () => { if (timer !== undefined) clearTimeout(timer) } }
}

export function attachShell(shell: ControlTransport, options: AttachShellOptions = {}): ShellHandle {
  const timeoutMs = options.timeoutMs ?? 120_000
  const events: KernelEvent[] = []
  const switches: ShellSwitch[] = []
  let waiting = 0
  const idleWaiters: { readonly target: number; readonly settle: () => void }[] = []
  const untilWaiters: { readonly test: (event: KernelEvent) => boolean; readonly settle: (event: KernelEvent) => void }[] = []

  const off = shell.subscribe((event) => {
    events.push(event)
    options.onEvent?.(event)
    for (let i = untilWaiters.length - 1; i >= 0; i -= 1) {
      const w = untilWaiters[i]
      if (w !== undefined && w.test(event)) { untilWaiters.splice(i, 1); w.settle(event) }
    }
    if (event.kind === 'agent.state' && event.data.state === 'waiting') {
      waiting += 1
      for (let i = idleWaiters.length - 1; i >= 0; i -= 1) {
        const w = idleWaiters[i]
        if (w !== undefined && waiting >= w.target) { idleWaiters.splice(i, 1); w.settle() }
      }
    }
  })

  return {
    get events() { return events },
    get switches() { return switches },
    switchModel(request) {
      const onSwitch = options.onSwitch
      if (onSwitch === undefined) throw new Error('未接 onSwitch')
      const result = onSwitch(request)
      if (!result.ok) throw new Error(`换模型不成功：${result.reason}`)
      switches.push({ request, selection: result.selection })
      return result.selection
    },
    submit(input, overrideTimeoutMs) {
      const command: InputSubmit = typeof input === 'string' ? { type: 'input.submit', text: input } : { type: 'input.submit', ...input }
      const target = waiting + 1
      const armed = deadline(overrideTimeoutMs ?? timeoutMs, `等等待输入（${command.text}）`)
      const settled = new Promise<void>((settle) => { idleWaiters.push({ target, settle }) })
      shell.send(command)
      return Promise.race([settled, armed.promise]).finally(armed.cancel)
    },
    send(command) { shell.send(command) },
    until(test, overrideTimeoutMs) {
      const armed = deadline(overrideTimeoutMs ?? timeoutMs, '等事件')
      const waiter = { test, settle: (_event: KernelEvent) => {} }
      const matched = new Promise<KernelEvent>((settle) => { waiter.settle = settle; untilWaiters.push(waiter) })
      return Promise.race([matched, armed.promise]).finally(() => {
        armed.cancel()
        const idx = untilWaiters.indexOf(waiter)
        if (idx >= 0) untilWaiters.splice(idx, 1)
      })
    },
    dispose() { off() },
  }
}

export async function runShellScript(
  shell: ControlTransport,
  script: { readonly inputs: readonly (string | { readonly switch: ModelSwitchRequest } | { readonly input: UserInput })[]; readonly timeoutMs?: number },
  options: AttachShellOptions = {},
): Promise<ShellHandle> {
  const handle = attachShell(shell, options)
  await options.boot?.()
  for (const step of script.inputs) {
    if (typeof step === 'string') await handle.submit(step, script.timeoutMs)
    else if ('input' in step) await handle.submit(step.input, script.timeoutMs)
    else handle.switchModel(step.switch)
  }
  return handle
}
