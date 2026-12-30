/** 轮边界（外循环端口）——从 agent-loop.ts 拆出的「轮前 / 批前 / 收尾」判定与账务。
 *
 * 横切在轮循环体里的特性逻辑——协作准入、
 * 压缩、提示词材料、回执账务、知识记账。循环核心只调这里的端口，不再知道有哪几层材料、
 * 哪些策略；每个关注点一个归属文件，改 A 碰不到 B。
 *
 * 与 Claude Code 的对应：`prepareModelContext` ≈ 调模型前的预处理管道（压缩/材料/准入）；
 * `gateToolBatch` ≈ 工具批前的 use-hook 位；`afterModelError` ≈ 终止原因→处置的映射。
 * 判据全部来自运行时端口（runtime.*），本文件不含任何「替会话决定」的状态。
 */
import { pendingViews, type EventKind, type ModelErrorTier, type RecordId, type ToolCall } from '@magic/protocol'
import {
  BUSINESS_ALLOWED_HOOK_ORDER,
  RULES_PREFLIGHT_HOOK_ORDER,
  createAgentHooks,
  type AgentHookRegistry,
} from '../hooks/agent-points.ts'
import { assembleContext, type BudgetPressure } from './context.ts'
import { collaborationPrompt } from './work-coordination.ts'
import { appendToolCallEntry, appendToolResultEntry } from './entries.ts'
import { readPlanOf } from './plan.ts'
import { needsReviewText, overflowText } from './rules.ts'
import { RESPONSE_EVENTS } from './receipt-accounts.ts'
import { entryLogOf, type Announcer, type LoopRuntime } from './loop-runtime.ts'

function hasHookId(hooks: AgentHookRegistry, point: 'beforeModelCall' | 'beforeToolBatch', id: string): boolean {
  return hooks.registry.list(point).some((reg) => reg.id === id)
}

function ensureModelHooks(runtime: LoopRuntime): AgentHookRegistry {
  const hooks = runtime.hooks ?? createAgentHooks()
  if (!hasHookId(hooks, 'beforeModelCall', 'agent.collaboration-tail')) {
    hooks.register('beforeModelCall', {
      id: 'agent.collaboration-tail',
      tier: 'builtin',
      order: 0,
      async run(ctx) {
        const collaboration = (await collaborationPrompt('', runtime.collaboration)).trim()
        return collaboration === ''
          ? { action: 'continue' }
          : { action: 'continue', result: [...ctx.result, collaboration] }
      },
    })
  }
  if (!hasHookId(hooks, 'beforeModelCall', 'agent.plan-tail')) {
    hooks.register('beforeModelCall', {
      id: 'agent.plan-tail',
      tier: 'builtin',
      order: 10,
      run(ctx) {
        const plan = renderPlanBlock(runtime)
        return plan === undefined
          ? { action: 'continue' }
          : { action: 'continue', result: [...ctx.result, plan] }
      },
    })
  }
  return hooks
}

function ensureBatchHooks(runtime: LoopRuntime): AgentHookRegistry {
  const hooks = runtime.hooks ?? createAgentHooks()
  if (runtime.collaboration !== undefined && !hasHookId(hooks, 'beforeToolBatch', 'agent.collaboration-batch')) {
    hooks.register('beforeToolBatch', {
      id: 'agent.collaboration-batch',
      tier: 'builtin',
      order: BUSINESS_ALLOWED_HOOK_ORDER,
      run() {
        const refusal = runtime.collaboration?.admit()
        return refusal === undefined
          ? { action: 'continue' }
          : { action: 'stop', status: 'rejected', reason: refusal, meta: { scope: 'all' } }
      },
    })
  }
  if (runtime.rules !== undefined && !hasHookId(hooks, 'beforeToolBatch', 'agent.rules-preflight')) {
    hooks.register('beforeToolBatch', {
      id: 'agent.rules-preflight',
      tier: 'builtin',
      order: RULES_PREFLIGHT_HOOK_ORDER,
      async run(ctx) {
        if (ctx.input.validCalls.length === 0 || runtime.rules === undefined) {
          return { action: 'continue' }
        }
        const check = await runtime.rules.preflight(ctx.input.validCalls, ctx.signal)
        const heldText =
          check.kind === 'review'
            ? needsReviewText(check.blocking)
            : check.kind === 'overflow'
              ? overflowText()
              : undefined
        return heldText === undefined
          ? { action: 'continue' }
          : { action: 'stop', status: 'rejected', reason: heldText, meta: { scope: 'valid-only' } }
      },
    })
  }
  return hooks
}

// ══ 提示词材料链 ════════════════════════════════════════════════════════

async function withRules(runtime: LoopRuntime, signal?: AbortSignal, readOnly = false): Promise<string> {
  if (readOnly && runtime.rules?.peekPrompt !== undefined) {
    return await runtime.rules.peekPrompt(runtime.systemPrompt, signal)
  }
  return (await runtime.rules?.promptFor(runtime.systemPrompt, signal)) ?? runtime.systemPrompt
}

async function withSkills(runtime: LoopRuntime, base: string, signal?: AbortSignal): Promise<string> {
  return (await runtime.skills?.promptFor(base, signal)) ?? base
}

/** 计划属于每轮动态运行态材料：旧段被压缩后，目标、步骤与下一步仍每请求在场，但不破坏静态系统前缀。 */
export function renderPlanBlock(runtime: LoopRuntime): string | undefined {
  const { plan } = readPlanOf(runtime.records, runtime.session)
  if (plan === null) return undefined
  const goal = plan.goal === undefined || plan.goal.trim() === '' ? '' : `目标：${plan.goal}\n`
  const steps = plan.steps.length === 0 ? '步骤：无\n' : `步骤：\n${plan.steps.map(step => `- [${step.status}] ${step.text}`).join('\n')}\n`
  const notes = plan.notes.trim() === '' ? '' : `备注：${plan.notes}\n`
  return `【当前计划】\n${goal}${steps}${notes}`.trimEnd()
}

// ══ 轮账务 ══════════════════════════════════════════════════════════════

/**
 * 一轮的边界账务——回执（哪些输入真进了请求）。
 *
 * **每轮造一份**：`owed` 每趟请求重置（超限重发那一趟照旧只报一次回执）。
 */
/** 一轮的边界账务（显式接口——避免 ReturnType 自引用）。 */
export type TurnAccounting = {
  /** 每趟模型调用开头重置——超限重发那一趟的回执从头记账（原口径）。 */
  newPass(): void
  /** 装配结果登记——回执 flush 时按它核销「已送达」的输入。 */
  registerResponseScope(included: readonly number[], userEntries: readonly RecordId[]): void
  /** 流式事件过账——返回 true ＝「这一次请求真回来了」（回执在这一刻还上）。 */
  onStreamEvent(event: { readonly kind: string }): boolean
}

export function createTurnAccounting(runtime: LoopRuntime, announce: Announcer): TurnAccounting {
  let owed = true
  let included: readonly number[] = []
  let userEntries: readonly RecordId[] = []

  return {
    /** 每趟模型调用开头重置——超限重发那一趟的回执从头记账（原口径）。 */
    newPass() {
      owed = true
    },
    /** 装配结果登记——回执 flush 时按它核销「已送达」的输入。 */
    registerResponseScope(includedIds: readonly number[], userEntriesIds: readonly RecordId[]): void {
      included = includedIds
      userEntries = userEntriesIds
    },
    /**
     * 流式事件过账。**返回 true ＝「这一次请求真回来了」**——回执欠账在这一刻还上
     * （判据与原实现一字不差：只有**供应商产出的**事件才算数，`call.start` 这类本地帧
     * 不算——首轮假阳性事故的教训见 agent-loop.ts 的注）。
     */
    onStreamEvent(event: { readonly kind: EventKind; readonly data?: unknown }): boolean {
      // 用量读数是压缩的触发凭据（分子/分母一次到齐），先过账再判回执。
      if (event.kind === 'model.usage') runtime.compact?.observe((event as { readonly data: { readonly inputTokens?: number | undefined; readonly contextWindow?: number | undefined } }).data)
      if (!owed || !RESPONSE_EVENTS.has(event.kind)) return false
      owed = false
      const acceptedInputs = runtime.records.inputs.included(userEntries)
      for (const input of acceptedInputs) {
        runtime.sink.emit(runtime.stamper.stamp('input.settled', { ref: input.ref, ok: true, stage: 'included' }))
      }
      if (acceptedInputs.length > 0) {
        runtime.sink.emit(runtime.stamper.stamp('input.pending', { inputs: pendingViews(runtime.records.inputs.list()) }))
      }
      runtime.collaboration?.requested(included)
      announce.flush()
      return true
    },
  }
}

// ══ 轮前闸（轮前检查 + 阈值判断）════════════════════════════════════════

/** 轮起的一次性前置：用量达阈值 → 压了再跑（避免撞上超限白搭一次调用）。 */
export async function beforeTurn(runtime: LoopRuntime, signal: AbortSignal): Promise<void> {
  const compact = runtime.compact
  if (compact !== undefined && compact.needed()) {
    await compact.run({ trigger: 'threshold', signal })
  }
}

/**
 * 构造静态系统提示词前缀——核心四段 ＋ 环境块 ＋ 项目规约 ＋ 技能目录。
 * 跨轮字节完全一致，同时供同前缀内联压缩复用（Prompt Cache 命中）。
 */
export async function buildStaticSystemPrompt(
  runtime: LoopRuntime,
  signal?: AbortSignal,
  options?: { readonly readOnly?: boolean },
): Promise<string> {
  return await withSkills(runtime, await withRules(runtime, signal, options?.readOnly === true), signal)
}

/**
 * 构造每轮动态运行态尾块——通过 `beforeModelCall` 钩子链聚合各提供者片段（协作、计划与扩展尾块）。
 * 每请求现取且不进静态 `system` 与数据库条目，由 `assembleContext` 附在出站消息最末尾。
 */
export async function buildDynamicTurnTail(
  runtime: LoopRuntime,
  staticSystem = '',
  signal?: AbortSignal,
): Promise<string | undefined> {
  const hooks = ensureModelHooks(runtime)
  const ctx = await hooks.run('beforeModelCall', {
    sessionId: runtime.session,
    ...(runtime.origin === undefined ? {} : { origin: runtime.origin }),
    ...(runtime.originId === undefined ? {} : { originId: runtime.originId }),
    ...(signal === undefined ? {} : { signal }),
    input: { session: runtime.session, staticSystem },
    result: [],
  })
  try {
    const parts = ctx.result.filter((part) => part !== '')
    return parts.length === 0 ? undefined : parts.join('\n\n')
  } finally {
    await ctx.runFinallies()
  }
}

/** 同时构造静态系统前缀与每轮动态运行态尾块。 */
export async function buildTurnPromptParts(
  runtime: LoopRuntime,
  signal?: AbortSignal,
): Promise<{ readonly staticSystem: string; readonly dynamicTail: string | undefined }> {
  const staticSystem = await buildStaticSystemPrompt(runtime, signal)
  const dynamicTail = await buildDynamicTurnTail(runtime, staticSystem, signal)
  return { staticSystem, dynamicTail }
}

/**
 * 构造单轮完整业务提示词（兼容直接调用方：将静态系统前缀与动态尾块拼合）。
 */
export async function buildTurnSystemPrompt(
  runtime: LoopRuntime,
  signal?: AbortSignal,
): Promise<string> {
  const { staticSystem, dynamicTail } = await buildTurnPromptParts(runtime, signal)
  return dynamicTail === undefined ? staticSystem : `${staticSystem}\n\n${dynamicTail}`
}

/**
 * 调用前预处理管道（每趟模型调用一次，超限重发也走它）：协作消费 → 准入 →
 * 材料链 → 上下文装配。**返回三种走法**：
 * - `ready`：请求可发（messages 就绪；回执范围已登记）；
 * - `aborted`：被中止，或协作准入拒了这一轮（收束方式由调用方定：`close('aborted')`）；
 * - `error`：装配兜底拒绝发送（说清原因，本轮照常收束——不把超预算请求交给供应商）。
 */
export async function prepareModelContext(
  runtime: LoopRuntime,
  signal: AbortSignal,
  accounting: TurnAccounting,
  inputFrom: RecordId,
  initialInput: string | undefined,
): Promise<
  { kind: 'ready'; readonly messages: Awaited<ReturnType<typeof assembleContext>>; included: readonly number[] }
  | { kind: 'aborted' }
  | { kind: 'error'; readonly reason: string }
> {
  let compactedForBudget = false
  for (;;) {
    accounting.newPass()
    // **用户打断插入优先于 worker board 通报**：先消费插队输入再读协作新帖，不中止在跑工具/worker。
    await runtime.consumeInserts?.()
    if (signal.aborted) return { kind: 'aborted' }
    await runtime.collaboration?.consume()
    if (runtime.collaboration?.admit() !== undefined) return { kind: 'aborted' }

    let included: readonly number[] = []
    let userEntries: readonly RecordId[] = []
    let pressure: BudgetPressure | undefined
    const { staticSystem, dynamicTail } = await buildTurnPromptParts(
      runtime,
      signal,
    )
    const assembly = await assembleContext({
      // 装配兜底：压缩没做成时，请求也不能以超限的形式发出去。
      budget: runtime.capacity?.().inputBudget,
      onBudgetPressure: info => { pressure = info },
      latestInput: runtime.records.inputs.list().filter(row => row.entry !== undefined && row.entry >= inputFrom
        && !row.input.notice && (row.state === 'consumed' || row.state === 'included')).at(-1)?.input.text ?? initialInput,
      records: runtime.records,
      onIncluded: ids => { included = ids },
      onUserEntries: ids => { userEntries = ids },
      session: runtime.session,
      systemPrompt: staticSystem,
      dynamicTail,
    }).then(messages => ({ ok: true as const, messages }), (error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) }))

    if (signal.aborted || runtime.collaboration?.admit() !== undefined) return { kind: 'aborted' }
    if (pressure !== undefined && !compactedForBudget && runtime.compact !== undefined) {
      compactedForBudget = true
      const outcome = await runtime.compact.run({ trigger: pressure.action === 'overflow' ? 'context-limit' : 'threshold', signal })
      if (signal.aborted) return { kind: 'aborted' }
      if (outcome.ok) continue
    }
    if (!assembly.ok) return { kind: 'error', reason: assembly.reason }
    accounting.registerResponseScope(included, userEntries)
    return { kind: 'ready', messages: assembly.messages, included }
  }
}

/** 超限处置（`context-limit` 触发路径）——压一次、本轮重发（只给一次机会）。 */
export async function afterModelError(
  runtime: LoopRuntime,
  tier: ModelErrorTier | undefined,
  signal: AbortSignal,
  alreadyRetried: boolean,
): Promise<'retry' | 'aborted' | 'stop'> {
  if (tier !== 'context-limit' || alreadyRetried || runtime.compact === undefined) return 'stop'
  const outcome = await runtime.compact.run({ trigger: 'context-limit', signal })
  if (outcome.ok) return 'retry'
  if (signal.aborted) return 'aborted'
  runtime.sink.emit(runtime.stamper.stamp('error', { message: `原上下文已超限，压缩未完成（${outcome.reason}），本轮暂不能继续；原始记录已保留，可再试一次，或换用更大的模型` }))
  return 'stop'
}

// ══ 收束判定（外循环端口——轮尾的「续不续」由账面回答）════════════════

/** 无工具调用的轮收束：用户打断插入优先，其次检查未读 Board `@mention`；续不续由准入闸回答。 */
export async function settleContinuation(runtime: LoopRuntime, signal?: AbortSignal): Promise<boolean> {
  const isAborted = (): boolean => signal?.aborted === true
  if (isAborted()) return false
  const inserted = await runtime.consumeInserts?.()
  if (isAborted()) return false
  const changed = await runtime.collaboration?.consume()
  if (isAborted()) return false
  return (inserted === true || changed === true) && runtime.collaboration?.admit() === undefined
}

/** 轮尾继续条件的一翼：协作准入当前是否放行（未拒 ＝ true）。 */
export function admitted(runtime: LoopRuntime): boolean {
  return runtime.collaboration?.admit() === undefined
}

// ══ 工具批前闸（批前检查 + 规约预查）════════════════════════════════════

/**
 * 一批工具调用的**批前裁决**——哪些执行、哪些扣下（含扣下的账目书写）。
 *
 * 三类扣下（都不碰工具域，账目与事件**成对闭合**，见 `withhold`）：
 * - 协作准入拒绝（`admit(call)`）；
 * - 批内出现了新的协作交代（`consume()` 返回真——同一批里前几条已动、后几条被拦的
 *   话比整批重提更费解，故**整批一起拦**的口径沿旧）；
 * - 目标预查：这一批的目标上有还没送达的规约——一份不执行。
 *
 * 批内每条发起前自查中止（与原实现同拍：consume/预查的间隙里也可能来中止）。
 */
export async function gateToolBatch(
  runtime: LoopRuntime,
  calls: readonly ToolCall[],
  signal: AbortSignal,
): Promise<{ readonly begun: readonly ToolBatchCall[]; readonly aborted: boolean }> {
  const validCalls =
    runtime.tools.validate === undefined
      ? calls
      : calls.filter((call) => runtime.tools.validate!(call) === undefined)

  const hooks = ensureBatchHooks(runtime)
  let batchHeldText: string | undefined
  let batchScope: 'all' | 'valid-only' = 'all'
  if (hooks.has('beforeToolBatch')) {
    const batchCtx = await hooks.run('beforeToolBatch', {
      sessionId: runtime.session,
      ...(runtime.origin === undefined ? {} : { origin: runtime.origin }),
      ...(runtime.originId === undefined ? {} : { originId: runtime.originId }),
      signal,
      input: { calls, validCalls },
    })
    try {
      if (batchCtx.status === 'rejected') {
        batchHeldText = batchCtx.rejection?.reason ?? '本次调用批已被拦截，未执行。'
        batchScope =
          batchCtx.rejection?.tier === 'builtin' &&
          (batchCtx.rejection.meta as { readonly scope?: string } | undefined)?.scope === 'valid-only'
            ? 'valid-only'
            : 'all'
      }
    } finally {
      await batchCtx.runFinallies()
    }
  }

  let rejudging = false
  const begun: ToolBatchCall[] = []
  for (const call of calls) {
    if (signal.aborted) {
      // **中止收口**：此前迭代已放进 begun 的调用，条目已经落在台账上
      // （beginToolCall）——就此返回会让它们永远「有调用无结果」（在途语义被中止批量制造）。
      // 补一条「没跑」的结果条目配平；不发 `tool.result` 事件——`tool.call` 事件从未
      // 发出，屏上本就没有这几件在飞的东西可清。
      for (const started of begun) {
        appendToolResultEntry(entryLogOf(runtime), {
          ok: false, text: `已停止：${started.call.name} 没有开始执行`, content: { text: `已停止：${started.call.name} 没有开始执行` }, notExecuted: true, call: started.call.id,
        })
      }
      return { begun, aborted: true }
    }
    if (batchHeldText !== undefined && batchScope === 'all') {
      withhold(runtime, call, batchHeldText)
      continue
    }
    rejudging = (await runtime.collaboration?.consume()) === true || rejudging
    const refusal = runtime.collaboration?.admit(call)
    if (refusal !== undefined || rejudging) {
      withhold(runtime, call, refusal ?? '收到新的协作交代，本次尚未执行的调用已暂停；先重新判断。')
      continue
    }
    if (batchHeldText !== undefined && runtime.tools.validate?.(call) === undefined) {
      withhold(runtime, call, batchHeldText)
      continue
    }
    // 调用条目**按发起序**先落（与结果条目成对，回放/在途识别都靠它）
    begun.push(beginToolCall(runtime, call))
  }
  return { begun, aborted: false }
}

/** 批内一条已放行的调用——发起阶段的落账形态（结果条目按它成对）。 */
export type ToolBatchCall = {
  readonly call: ToolCall
  readonly entry: RecordId
}

function beginToolCall(
  runtime: LoopRuntime,
  call: ToolCall,
): ToolBatchCall {
  return { call, entry: appendToolCallEntry(entryLogOf(runtime), call) }
}

/** 扣下一次调用——落账一对条目 ＋ 发一对事件，**不碰工具域**（连闸门都没问）。 */
function withhold(
  runtime: LoopRuntime,
  call: ToolCall,
  text: string,
): void {
  const log = entryLogOf(runtime)

  appendToolCallEntry(log, call)
  // **不成形时那段原文随行**——与工具域那一条同一形（见 `@magic/coding 工具层` 的
  // `toolCallEvent`）：本域不 import 工具域（域间只经契约），故这一位在两处各自成形，
  // 但字段名与判据只有契约那一份。扣下的这一批**同样**可能是坏参数——
  // 「没执行」与「参数不成形」是两件事，后者照样要有据可查。
  const opened = runtime.stamper.stamp('tool.call', {
    name: call.name,
    args: call.args,
    ...(call.rawArgs === undefined ? {} : { rawArgs: call.rawArgs }),
  })
  runtime.sink.emit(opened)

  // **「没跑」由产生处写死**（`notExecuted`）：条目与事件**同源同带**——外壳实时看事件、
  // 切会话回来看条目，两路读的是这一位。此前谁都没记，下游只好拿结果正文首行去猜
  // （2026-09-20 三轮裁，改的正是那条正文协议）。
  appendToolResultEntry(log, { ok: false, text, content: { text }, notExecuted: true, call: call.id })
  runtime.sink.emit(
    runtime.stamper.stamp('tool.result', {
      call: opened.id,
      ok: false,
      output: { text },
      notExecuted: true,
    }),
  )
}
