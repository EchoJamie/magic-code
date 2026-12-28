/** 输入受理 —— 从 agent-loop.ts 按职责拆出（行为不变）。
 *
 * 这一份职责：一条交代**开轮之前**的全部闸门与落账——发不出去拦、引用取不到拦、
 * 图片与模型不配拦、技能取不到拦、落账与回执（`message.user` / `input.settled` / `input.pending`）。
 */
import type {
  InputRef,
  InputRefEntry,
  RecordId,
  TurnId,
  UserInput,
} from '@magic/protocol'
import { pendingViews } from '@magic/protocol'
import { createAgentHooks, type AgentHookRegistry } from '../hooks/agent-points.ts'
import { resolveTurnOrigin } from '../hooks/chain.ts'
import type { HookRejection } from '../hooks/types.ts'
import { isAbortError } from '../model/errors.ts'
import { appendUserEntry } from './entries.ts'
import type { LoopRuntime } from './loop-runtime.ts'
import { entryLogOf } from './loop-runtime.ts'

/** 可并入合并的排队交代：纯文本、无材料、无插入位、非协作位、纯 user 来源且无 originId。 */
export function isMergeableTextInput(input: UserInput): boolean {
  return (
    input.insert !== true &&
    !input.goal &&
    input.notice === undefined &&
    input.background === undefined &&
    input.purpose !== 'next' &&
    resolveTurnOrigin(input) === 'user' &&
    input.originId === undefined &&
    input.text.trim() !== '' &&
    !input.annotations?.length &&
    (input.refs === undefined || input.refs.length === 0)
  )
}

function ensureInputHooks(runtime: LoopRuntime): AgentHookRegistry {
  const hooks = runtime.hooks ?? createAgentHooks()
  const existing = hooks.registry.list('beforeInput')
  if (runtime.acceptsImages !== undefined && !existing.some((reg) => reg.id === 'agent.image-refusal')) {
    hooks.register('beforeInput', {
      id: 'agent.image-refusal',
      tier: 'builtin',
      order: -200,
      run(ctx) {
        const reason = imageRefusalReasonFromInputRefs(runtime.acceptsImages, ctx.input.input?.refs ?? [])
        return reason === undefined
          ? { action: 'continue' }
          : { action: 'stop', status: 'rejected', reason }
      },
    })
  }
  if (runtime.collaboration !== undefined && !existing.some((reg) => reg.id === 'agent.collaboration-admit')) {
    hooks.register('beforeInput', {
      id: 'agent.collaboration-admit',
      tier: 'builtin',
      order: -100,
      run(ctx) {
        if (ctx.input.input === undefined) return { action: 'continue' }
        const refusal = runtime.collaboration?.admit()
        return refusal === undefined
          ? { action: 'continue' }
          : { action: 'stop', status: 'rejected', reason: refusal }
      },
    })
  }
  return hooks
}

function rejectionKeepDraft(rejection: HookRejection | undefined): boolean | undefined {
  if (rejection?.tier !== 'builtin') return undefined
  return (rejection.meta as { readonly keepDraft?: boolean } | undefined)?.keepDraft
}

/**
 * 普通交代与协作补充共用材料读取、图片能力检查、落账与原稿回执。
 */
export async function prepareInput(
  runtime: LoopRuntime,
  input: UserInput | undefined,
  accepted?: (entry: RecordId, committedText?: string, committedRefs?: readonly string[]) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<{ refs: readonly InputRefEntry[]; entry?: RecordId; latestInput?: string } | undefined> {
  signal?.throwIfAborted()
  const stored = input?.ref === undefined ? undefined : runtime.records.inputs.get(input.ref)
  // **executing 也进**（出队消费流）：本执行者刚出队的行在此落账消费
  // （inputs.consume 接 pending/executing 两源，executing→consumed 归执行者）。
  if (input?.ref !== undefined && stored?.state !== 'pending' && stored?.state !== 'executing') return undefined
  // **队列合并**（一期）：带 mergedRefs 的输入，正文以调用方拼接的合并稿为准
  // （账本行的 body 仍是各自的原稿，行随 attach 指向同一条合并条目）。
  if (stored !== undefined) input = input?.mergedRefs === undefined ? stored.input : { ...stored.input, text: input.text, mergedRefs: input.mergedRefs }

  const origin = resolveTurnOrigin(input)
  const originId = input?.originId
  if (runtime.turn === undefined) {
    runtime.origin = origin
    runtime.originId = originId
  }

  const hooks = ensureInputHooks(runtime)
  if (hooks.has('beforeInput')) {
    const inputCtx = await hooks.run('beforeInput', {
      sessionId: runtime.session,
      origin,
      ...(originId === undefined ? {} : { originId }),
      ...(signal === undefined ? {} : { signal }),
      input: { input },
    })
    try {
      if (signal?.aborted) signal.throwIfAborted()
      if (inputCtx.status === 'rejected') {
        refuse(runtime, input, inputCtx.rejection!.reason, rejectionKeepDraft(inputCtx.rejection))
        return undefined
      }
    } finally {
      await inputCtx.runFinallies()
    }
  }

  signal?.throwIfAborted()
  const refs = input?.refs ?? []
  const delivery = await loadRefs(runtime, refs, signal)
  signal?.throwIfAborted()
  if (!delivery.ok) {
    // 材料取不到＝这一份输入**没进会话**：配对一次 false（说得出是哪一份、为什么）
    refuse(runtime, input, delivery.reason)
    return undefined
  }

  // @file.png 等文件引用经 loadRefs 识别后才提升为 kind: 'image'，此处补做能力校验，不再重跑 beforeInput。
  const wrongModel = imageRefusalReason(runtime.acceptsImages, delivery.refs)
  if (wrongModel !== undefined) {
    refuse(runtime, input, wrongModel)
    return undefined
  }

  signal?.throwIfAborted()
  let acceptedEntry: RecordId | undefined
  let allocatedTurn: TurnId | undefined
  const releaseTurn = (status: 'aborted' | 'failed'): void => {
    if (allocatedTurn === undefined) return
    const turn = allocatedTurn
    allocatedTurn = undefined
    runtime.turn = undefined
    try { runtime.records.endTurn(turn, status, runtime.now()) } catch { /* ignore when ledger write already failed */ }
  }
  try {
    if (input !== undefined) {
      const mergedRows = (input.mergedRefs ?? []).map((ref) => ({ ref, row: runtime.records.inputs.get(ref) }))
      const ledgerMergedRows = mergedRows.filter(
        (one): one is { readonly ref: string; readonly row: NonNullable<typeof one.row> } => one.row !== undefined,
      )
      const mergedPrefixMatch =
        input.mergedRefs !== undefined &&
        stored !== undefined &&
        input.text.startsWith(`${stored.input.text}\n\n`)
      const rebuildMergedRetry = (latest: NonNullable<typeof stored>): UserInput => {
        const allowMerge =
          isMergeableTextInput(latest.input) &&
          (ledgerMergedRows.length === mergedRows.length || mergedPrefixMatch)
        const surviving = allowMerge
          ? (input.mergedRefs ?? [])
              .map((ref) => runtime.records.inputs.get(ref))
              .filter(
                (row): row is NonNullable<typeof row> =>
                  row !== undefined &&
                  (row.state === 'pending' || row.state === 'executing') &&
                  isMergeableTextInput(row.input),
              )
          : []
        return surviving.length > 0
          ? {
              ...latest.input,
              text: [latest.input.text, ...surviving.map((one) => one.input.text)].join('\n\n'),
              mergedRefs: surviving.map((one) => one.ref),
            }
          : latest.input
      }

      const extraStateStale = ledgerMergedRows.some(
        (one) => one.row.state !== 'pending' && one.row.state !== 'executing',
      )
      const extraContentDrifted =
        mergedRows.length > 0 &&
        ledgerMergedRows.length === mergedRows.length &&
        stored !== undefined &&
        (!isMergeableTextInput(stored.input) ||
          ledgerMergedRows.some((one) => !isMergeableTextInput(one.row.input)) ||
          input.text !== [stored.input.text, ...ledgerMergedRows.map((one) => one.row.input.text)].join('\n\n'))

      if (extraStateStale || extraContentDrifted) {
        const latest = input.ref === undefined ? undefined : runtime.records.inputs.get(input.ref)
        if (latest === undefined || (latest.state !== 'pending' && latest.state !== 'executing')) return undefined
        return prepareInput(runtime, rebuildMergedRetry(latest), accepted, signal)
      }
      const extras = ledgerMergedRows.map((one) => ({ ref: one.ref, revision: one.row.revision }))

      if (runtime.turn === undefined) {
        allocatedTurn = runtime.nextTurnId()
        runtime.turn = allocatedTurn
      }
      const entryId = await appendUserEntry(entryLogOf(runtime), input.text, {
        ...(input.ref === undefined ? {} : { ref: input.ref, revision: stored!.revision }),
        ...(extras.length === 0 ? {} : { extras }),
        admit: () => runtime.collaboration?.admit(),
        refs: delivery.refs,
        annotations: input.annotations,
        ...(input.notice === true ? { notice: true as const } : {}),
        ...(input.background === undefined ? {} : { background: input.background }),
      })
      if (entryId === undefined) {
        releaseTurn('aborted')
        if (signal?.aborted) signal.throwIfAborted()
        const latest = input.ref === undefined ? undefined : runtime.records.inputs.get(input.ref)
        const headChanged = latest !== undefined && (latest.state === 'pending' || latest.state === 'executing') && latest.revision !== stored?.revision
        const extraChanged = extras.some((one) => {
          const nowRow = runtime.records.inputs.get(one.ref)
          return nowRow === undefined || (nowRow.state !== 'pending' && nowRow.state !== 'executing') || nowRow.revision !== one.revision
        })
        if (latest !== undefined && (latest.state === 'pending' || latest.state === 'executing') && (headChanged || extraChanged)) {
          return prepareInput(runtime, rebuildMergedRetry(latest), accepted, signal)
        }
        return undefined
      }
      acceptedEntry = entryId
      const committedRefs =
        input.mergedRefs === undefined && input.ref === undefined
          ? undefined
          : [input.ref, ...(input.mergedRefs ?? [])].filter((ref): ref is string => ref !== undefined)
      runtime.sink.emit(runtime.stamper.stamp('message.user', {
        entry: entryId,
        // **队列合并**：这次并入消费了哪些输入行（含合并进来的后续行）——外壳据它把整组排队条上屏。
        ...(committedRefs === undefined ? {} : { refs: committedRefs }),
      }))
      if(input.ref!==undefined)runtime.sink.emit(runtime.stamper.stamp('input.pending',{inputs:pendingViews(runtime.records.inputs.list())}))
      // **共同约束的发布要真等**：`userInput` 经帧的写现在返回 Promise——
      // 失败在这里上抛，走 refuse（回执 ok:false）与 error 事件。输入此刻已被消费
      // （`inputs.fail` 对 consumed 是空操作），条目照旧保留（如实保留已落账原文）；
      // 但要把本次新分配的轮号收尾归还——脏 `runtime.turn` 会让下一个交代挂在一条从没跑过的轮上。
      try { await accepted?.(entryId, input.text, committedRefs) }
      catch (error) {
        releaseTurn(signal?.aborted ? 'aborted' : 'failed')
        refuse(runtime, input, `输入已保存，但共同补充未能发布（${messageOf(error)}）；未继续执行，原稿保留`)
        reportError(runtime, error)
        return undefined
      }
    }
  } catch (error) {
    releaseTurn(signal?.aborted ? 'aborted' : 'failed')
    if (signal?.aborted || isAbortError(error)) throw error
    // 落账失败＝同样**没进会话**——配对一次 false（不给的话，给了 ref 的那一份草稿
    // 就永远等不到终态）
    refuse(runtime, input, `这一条没能记下来（${messageOf(error)}）——请重新发送`)
    reportError(runtime, error)
    return undefined
  }

  // **收下了**——完整输入（正文 ＋ 引用材料）已经落进会话，**落账那一刻就成立**。
  //
  // ⚠️ 它与 `skill.used` **不是同一件事**：这一条说的是「会话收下了」，
  // 那一条说的是「送进了模型」。故此后模型那边再怎么失败（SDK 参数错 / 网络断 / 被停止），
  // **照模型失败报**（`model.error` · `turn.end{reason:'error'}`），**不撤销这一条**、
  // 也不暗示用户重发——已经进了会话的话，重发就是把同一件事说两遍。


  // **回执的兑现点**（收下 ＋ **真读到的**技能）——**按「这一次交代」记一份账，跨轮不重来**
  // （见 `createAnnouncer`：首轮报过一次就不再报，工具轮再多也只有那一次）。
  //
  // 正文里的技能引用不预支 `skill.used`：引用了**不等于**看过了，只有模型真用 `skill` 工具
  // 取回来、那一份进了下一趟请求，才谈得上「本次使用技能」（与「没读也要有痕迹」同源，见 `createMaterialWatch`）。
  return { refs: delivery.refs, ...(acceptedEntry === undefined ? {} : { entry: acceptedEntry }),
    ...(input === undefined || input.notice ? {} : { latestInput: input.text }) }
}

/**
 * **带图的那一条，当前模型吃不吃得下**——`undefined` ＝放行。
 *
 * 只在**明确不支持**时回一句拒绝的缘由（设计：那种情形要「保留输入，提示换模型或移除图片」）。
 * 三种情形各有各的话，用户看完就知道下一步动哪儿：
 * - 「不知道」⇒ 放行（见 `LoopRuntime.acceptsImages`——未知不是「不支持」）；
 * - 「支持」⇒ 放行；
 * - 「不支持」⇒ 拒绝，并**指出两条出路**（换模型 / 把图去掉）。
 *
 * 本域不持有实际型号；拒绝原因通过统一能力读数给出，设置入口可查看实际选择。
 */
function formatImageRefusal(
  acceptsImages: (() => boolean | undefined) | undefined,
  imageNames: readonly string[],
): string | undefined {
  if (imageNames.length === 0) return undefined
  if (acceptsImages?.() !== false) return undefined

  const which = imageNames.join(' · ')

  return (
    `这一条带${imageNames.length === 1 ? '了一张图片' : `了 ${imageNames.length} 张图片`}（${which}），` +
    `而当前模型明确不支持图片输入——换一个支持看图的模型（用 /model 看此刻是谁），` +
    `或把这几处图片引用去掉再发（这一条没跑，原稿还在）。`
  )
}

export function imageRefusalReasonFromInputRefs(
  acceptsImages: (() => boolean | undefined) | undefined,
  refs: readonly InputRef[],
): string | undefined {
  const names = refs.flatMap((ref) => (ref.kind === 'image' ? [ref.name] : []))
  return formatImageRefusal(acceptsImages, names)
}

export function imageRefusalReason(
  acceptsImages: (() => boolean | undefined) | undefined,
  refs: readonly InputRefEntry[],
): string | undefined {
  const names = refs.flatMap((ref) => (ref.kind === 'image' ? [ref.name] : []))
  return formatImageRefusal(acceptsImages, names)
}

/**
 * 取齐这一条交代里的引用——**没接引用送达＝没有引用可取**。
 *
 * 三态收在一处：给了引用但这次装配没接送达（`rejected`，与「取不到」同一条出口——
 * 那正是「丢掉材料继续跑」）· 取不到（`rejected`）· 取齐了。
 */
async function loadRefs(
  runtime: LoopRuntime,
  refs: readonly InputRef[],
  signal?: AbortSignal,
): Promise<{ readonly ok: true; readonly refs: readonly InputRefEntry[] } | { readonly ok: false; readonly reason: string }> {
  if (refs.length === 0) return { ok: true, refs: [] }
  if (runtime.refs === undefined) {
    return { ok: false, reason: '这次装配没有接材料来源——交代里的引用取不了，所以这一条没跑' }
  }

  return (await runtime.refs.load(refs, signal))
}

/**
 * 一份输入**没进会话**——配对一次 `ok:false`（给了 `ref` 才发；失败不静默）。
 *
 * `keepDraft`：**这一份草稿要不要还回输入行**。缺省还（既有约定：没送出
 * 就不丢稿——用户要改的多半就是稿子里那一处引用）。给 `false` 只有一种情形：
 * **下一步要敲的是一条命令**（见 `SubmitRefusal.keepDraft`：还回去反而挡路）。
 * 稿子不丢，它在 `↑` 历史里。
 */
export function refuse(
  runtime: LoopRuntime,
  input: UserInput | undefined,
  reason: string,
  keepDraft?: boolean,
): void {
  if (input === undefined) return
  if (input.ref !== undefined) runtime.records.inputs.fail(input.ref, reason)
  runtime.sink.emit(
    runtime.stamper.stamp('input.settled', {
      ...(input.ref === undefined ? {} : { ref: input.ref }),
      ok: false,
      reason,
      ...(keepDraft === undefined ? {} : { keepDraft }),
    }),
  )
  if (input.ref !== undefined) {
    runtime.sink.emit(runtime.stamper.stamp('input.pending', { inputs: pendingViews(runtime.records.inputs.list()) }))
  }
}

/** 兜底（轮外）——内核自身异常：发 `error` 事件并交回结束方式。 */
export function reportError(runtime: LoopRuntime, error: unknown): 'error' {
  runtime.sink.emit(
    runtime.stamper.stamp('error', { message: `对话域异常：${describeError(error)}` }),
  )
  return 'error'
}

export function messageOf(error: unknown): string {
  return describeError(error)
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
