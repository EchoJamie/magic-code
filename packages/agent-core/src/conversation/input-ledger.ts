/** 输入受理 —— 从 service.ts 按职责拆出（行为不变）。
 *
 * 这一份职责：**账本交互与受理判定**——`accept` 落账与回执（`input.settled` / `input.pending`）、
 * `manage` 的四支账本操作（edit / withdraw / retry / 立即消费）与各自的 note 文案。
 * 队列本体（drain / holdQueued / 唤起与排空）仍归 `service.ts`——本模块经 `QueueBundle`
 * 拿到队列状态束，判定与落账在此，排空触发经回调交回。
 */
import { pendingViews, type InputManage, type StoredInput, type UserInput } from '@magic/protocol'
import type { EventSink, EventStamper } from '../ports.ts'
import type { ConversationDeps } from './service.ts'
import { messageOf } from './input-intake.ts'

/** 队列的一件——整份输入＋ 共享标志 ＋ 兑现回调。 */
export type QueueItem = { input: UserInput | undefined; shared: boolean; done?: () => void }
/** 协作补充的一件——在模型/工具边界消费（不在轮中途插条目）。 */
export type SupplementItem = { input: UserInput; shared: boolean; done: () => void }

/** 输入受理的依赖束——队列状态与账本读写的把手。 */
export type QueueBundle = {
  readonly deps: ConversationDeps
  readonly sink: EventSink
  readonly stamper: EventStamper
  /** 队列状态束（布尔位按对象属性共享——见 service.ts 的注）。 */
  readonly state: { readonly closed: boolean; readonly running: boolean }
  readonly pending: QueueItem[]
  readonly supplements: SupplementItem[]
  /** **打断插入式**的队列（option+回车）：只在下一请求边界消费，工具批内不碰。 */
  readonly inserts: SupplementItem[]
  /** 空闲即排空（压缩挂起时不启动——判定归 service）。 */
  readonly startDrainIfIdle: () => void
  /** 新插入式消息入队前复核（用于零探测撤回后复位 yieldedInPass）。 */
  readonly onBeforeInsertQueued?: () => void
  /** 插入式消息撤回后复核（及时复位 yieldedInPass）。 */
  readonly onInsertWithdrawn?: () => void
  /** 新插入式消息进入 inserts 队列（非 notice）时通知让出监听器。 */
  readonly onInsertQueued?: () => void
}

function hasQueuedRef(bundle: QueueBundle, ref: string): boolean {
  return (
    bundle.pending.some((one) => one.input?.ref === ref) ||
    bundle.inserts.some((one) => one.input.ref === ref) ||
    bundle.supplements.some((one) => one.input.ref === ref)
  )
}

function enqueueLiveInput(
  bundle: QueueBundle,
  input: UserInput,
  shared: boolean,
  done: () => void = () => {},
  wakeIfQueued = false,
): void {
  if (input.ref !== undefined && hasQueuedRef(bundle, input.ref)) {
    if (bundle.state.running && shared !== true && input.insert === true) {
      let promoted = false
      const pendingIndex = bundle.pending.findIndex((one) => one.input?.ref === input.ref)
      if (pendingIndex !== -1) {
        const [moved] = bundle.pending.splice(pendingIndex, 1)
        if (moved?.input !== undefined) {
          if (input.notice !== true) {
            try { bundle.onBeforeInsertQueued?.() } catch { /* 回调异常不影响入队 */ }
          }
          bundle.inserts.push({ input, shared: false, done: moved.done ?? (() => {}) })
          promoted = true
        }
      } else {
        const insertIndex = bundle.inserts.findIndex((one) => one.input.ref === input.ref)
        if (insertIndex !== -1) {
          bundle.inserts[insertIndex] = { ...bundle.inserts[insertIndex]!, input }
        }
      }
      if (
        (promoted || wakeIfQueued) &&
        input.notice !== true &&
        bundle.inserts.some((one) => one.input.ref === input.ref)
      ) {
        try {
          bundle.onInsertQueued?.()
        } catch {
          // 监听器异常不影响消息入队。
        }
      }
    }
    done()
    return
  }
  if (bundle.state.running && shared === true) {
    bundle.supplements.push({ input, shared, done })
  } else if (bundle.state.running && input.insert === true) {
    if (input.notice !== true) {
      try { bundle.onBeforeInsertQueued?.() } catch { /* 回调异常不影响入队 */ }
    }
    bundle.inserts.push({ input, shared, done })
    if (input.notice !== true) {
      try {
        bundle.onInsertQueued?.()
      } catch {
        // 监听器异常不影响消息入队。
      }
    }
  } else {
    bundle.pending.push({ input, shared, done })
  }
  bundle.startDrainIfIdle()
}

/**
 * 受理一条输入——**账本落账 ＋ 回执 ＋ 入队**（原 `enqueue` 的受理段）。
 *
 * - `accept` 对已有 ref 幂等（engine 受理前移后执行者重过账本同一行无害）；
 * - 已消费/已失败的历史输入不重复驱动；**仍在 pending 的被再次提交＝用户明确要它跑**
 *   （宿主重启后恢复的会话里，重新提交同一条就是「继续」——2026-11-24 裁定），照常入队；
 * - 忙时受理的当前输入进 supplements（在模型/工具边界消费，不插在途条目中间）。
 */
export function acceptInput(bundle: QueueBundle, input: UserInput, shared: boolean, done: () => void = () => {}): void {
  const { deps, sink, stamper, state } = bundle
  if (state.closed) { done(); return }
  const durable = { ...input, ref: input.ref ?? crypto.randomUUID() }
  try {
    // **入队按 ref 去重**：账本行保持 pending 期间，对账器每次敲门都会
    // 把同一行重新 submit——账本受理幂等（ON CONFLICT 不动行），但内存队列会每秒堆积一份、
    // 回执帧每秒重发一遍。排队中的同 ref 只保留队列里那一份（在 pending 帧发出前拦下）。
    if (hasQueuedRef(bundle, durable.ref)) { done(); return }
    const existing = deps.records.inputs.get(durable.ref)
    const row = deps.records.inputs.accept(durable, (deps.now ?? Date.now)())
    sink.emit(stamper.stamp('input.settled', row.state === 'failed' || row.state === 'withdrawn'
      ? { ref: durable.ref, ok: false, reason: row.reason ?? '这条输入已撤回' }
      : { ref: durable.ref, ok: true, stage: row.state === 'included' ? 'included' : 'accepted', ...(row.input.refs === undefined ? {} : { refs: row.input.refs }) }))
    sink.emit(stamper.stamp('input.pending', { inputs: pendingViews(deps.records.inputs.list()) }))
    if (existing !== undefined && existing.state !== 'pending' && existing.state !== 'executing') { done(); return }
    enqueueLiveInput(bundle, row.input, shared, done)
  } catch (error) {
    sink.emit(stamper.stamp('input.settled', { ref: durable.ref, ok: false, reason: `受理失败：${messageOf(error)}` }))
    done()
  }
}

/**
 * 输入管理命令——四支各归各的账本迁移与文案（原 `manage` 的判定与执行）。
 *
 * - **edit / withdraw**：只对 pending（账本按 revision 校验）；
 * - **retry**（契约约束）：只从 failed/rejected 起，**按 `failedFrom` 分文案**——
 *   执行前失败的重提是「重试」；执行中重提＝「重新执行（可能重复副作用）」——那一轮
 *   跑过什么无从判定，重提是把同一次调用再发一遍；
 * - **consume**（旧名 `continue` 并入）：只对 pending——清除 hold、立即入队消费。
 *   准入失败的出路是**再消费一次**，不是把失败当重试。
 */
export function manageInput(bundle: QueueBundle, command: InputManage): void {
  const { deps, sink, stamper, state } = bundle
  if (state.closed) return
  const inputs = deps.records.inputs
  let note: string | undefined
  let withdrawnRefs: readonly string[] | undefined
  if (command.action === 'edit') note = inputs.edit(command.ref, command.revision, command.input) ? '已保存未消费输入' : '输入已消费或已改变，未修改'
  if (command.action === 'withdraw' && inputs.withdraw(command.ref, command.revision)) {
    withdrawnRefs = [command.ref]
    try { bundle.onInsertWithdrawn?.() } catch { /* 回调异常不影响撤回 */ }
  }
  if (command.action === 'retry') {
    const row = inputs.get(command.ref)
    if (row !== undefined && row.revision === command.revision && inputs.retry(command.ref, command.revision)) {
      const fresh = inputs.get(command.ref)!
      enqueueLiveInput(bundle, fresh.input, false)
      note = retryNoteOf(row)
    } else note = '输入不在可重试状态（只从失败/被拒起）或已改变，未重试'
  }
  if (command.action === 'consume' || command.action === 'continue') {
    const row = inputs.get(command.ref)
    if (row?.state === 'pending' && row.revision === command.revision) {
      const releasedHold = row.reason !== undefined
      inputs.hold(row.ref, undefined)
      enqueueLiveInput(bundle, row.input, false, undefined, releasedHold)
    } else note = command.action === 'continue' ? '输入已消费或已改变，未继续' : '输入不在待消费状态（立即消费只对未开始的输入），未消费'
  }
  sink.emit(
    stamper.stamp('input.pending', {
      inputs: pendingViews(inputs.list()),
      ...(note === undefined ? {} : { note }),
      ...(withdrawnRefs === undefined ? {} : { withdrawnRefs }),
    }),
  )
}

/** retry 的 note 按 `failedFrom` 分——执行中重提要明说副作用可能重复。 */
function retryNoteOf(row: StoredInput): string {
  return row.failedFrom === 'executing'
    ? '已重新入队——重新执行（可能重复副作用；先前那一轮跑到哪一步无从判定，先核对再继续）'
    : '已重新入队——重试'
}
