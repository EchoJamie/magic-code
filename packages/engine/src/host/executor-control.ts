import type { AgentModelConfig, Diagnostics, McpCatalogRow } from '@magic/protocol'
import type { ProcessLedger } from '@magic/agent-core'
import type { WorkEnvironment } from '../state/work-environment.ts'
import type { RunRecord } from './facts.ts'
import type { ExecutorSpawned } from './launch.ts'
import type {
  ExecutorToManager,
  Link,
  ManagerToExecutor,
} from './wire.ts'

export type Executor = {
  readonly ledger: ProcessLedger
  readonly network: WorkEnvironment
  /** 管理者分配的执行代次，后继代不会复用。 */
  readonly gen: number
  /** 发车时给的令牌——认「这条连上来的是我叫起来的那一个」。 */
  readonly executionId: string
  /** 运行事实的唯一来源。 */
  readonly run: RunRecord
  readonly spawned: ExecutorSpawned
  exited: boolean
  /** 当前**写连接**：第一个绑定它的窗口；写者断开释放，后来者接管写位。 */
  writerConn?: number
  /** 空闲提交等待回执，排队提交只在实际消费时发布转正及启用目标。 */
  companionInputs?: Map<string, (error?: string) => void>
  readonly link: Link<ExecutorToManager>
  /** 诊断留痕（manager DiagnosticLog 的定向计数通道；发送失败/超时类在此分计）。 */
  readonly diagnostic: (level: 'debug' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => void
  /** 上次补发消费信号的时刻（对账器补发 wake 的去抖）。 */
  lastWakeAt?: number
  /** 冷会话只读旁路快问专用唤醒进程：不入主运行账本，不响应主任务绑定与待办消费。 */
  readonly readonlyWake?: true | undefined
  readonly readonlySwitchKey?: string | undefined
  readonly readonlyWorktreeKey?: string | undefined
}

/**
 * 发送。**ready 前一律不发**：待办已落账（受理前移），帧只是
 * 加速信号——ready 后由 ready 处理与对账器补发消费信号，执行者从账本捞待办。
 * 连接层未绑定（子进程未连回）同样不发；有回执的请求（settings/compact）由各自
 * 超时兜底给「未确认」与出路。
 *
 * ⚠️ **snapshot 是例外**：bind 的快照握手等的就是这一帧的回执——
 * ready 门把它丢了，连接的 `awaiting` 永卡，执行者的事件流全部停在缓冲里，窗口
 * 收到的只剩旁路（pushRuns/notice/detached）——「提交中」卡死、回复永不渲染。
 * ready 前的快照＝空水位（fresh 执行器还没消费任何东西），与 bind 的时序语义一致；
 * 重绑到运行中的执行器时它已 ready，不走这条例外。
 * `worktree.reply` 同理：执行者 `assembly.boot()` 在 `ready` 之前会发 `reconcile` 仲裁请求，需放行回执以免启动死锁。
 * `bye` 同理：启动超时与主动停止必须在 `ready` 前直达执行者，立即取消装配而不拖到强杀。
 * 发送失败（通道拒收）按帧类分计：wake 用 `wake.write-fail`，其余 `send.write-fail`。
 */
/**
 * ready 前送达的普通命令帧按执行者对象引用隔离排队（由 `sendToExecutor` 与控制面共用，
 * 避免模块全局 `Map` 按代复用撞车或退出后残留）。
 */
const pendingCommands = new WeakMap<Executor, ManagerToExecutor[]>()

export function sendToExecutor(executor: Executor, message: ManagerToExecutor): boolean {
  if (executor.run.ended !== undefined) return false
  if (!executor.run.ready && message.t !== 'snapshot' && message.t !== 'worktree.reply' && message.t !== 'bye') {
    // **普通命令帧按执行者排队**：无账本的命令（history.read / git.refresh 等）
    // ready 前送达不再静默丢弃——ready 时刻原序补发；执行者退出/收代时清空。
    if (message.t === 'cmd') {
      let frames = pendingCommands.get(executor)
      if (frames === undefined) {
        frames = []
        pendingCommands.set(executor, frames)
      }
      frames.push(message)
      return true
    }
    return false
  }
  if (!executor.link.send(message)) {
    executor.diagnostic('warn', message.t === 'collaboration.wake' ? 'wake.write-fail' : 'send.write-fail',
      { gen: executor.gen, session: executor.run.session, kind: message.t })
    return false
  }
  return true
}

/** 执行者协议的待确认请求；回执必须来自原对象，不能跨代完成。 */
export function createExecutorControl(
  onStartupTimeout: (executor: Executor) => void,
  options?: {
    readonly onBtwSendFailed?: (executor: Executor, frame: Extract<ManagerToExecutor, { t: 'btw.ask' }>) => void
  },
) {
  const compactions = new Map<string, { executor: Executor; started: () => void; resolve: (state: import('@magic/protocol').CompactState) => void; reject: (error: Error) => void }>()
  /** ready 闸门前送达会被丢弃的压缩请求——按代排队，ready 时刻补发。 */
  const pendingCompacts = new Map<number, { request: { requestId: string; focus?: string }; signal: AbortSignal; started: () => void }[]>()
  /** ready 闸门前送达会被丢弃的换模请求——按代排队，ready 时刻补发（此前既不排队
   * 也无超时，配置悬到 retire 才落定；常规路径 startMember 先等 ready，缺口只在竞态窗口）。 */
  const pendingConfigures = new Map<number, { requestId: string; model: AgentModelConfig }[]>()
  const tidies = new Map<string, { executor: Executor; resolve: (state: import('@magic/protocol').EventDataOf['memory.tidy.state']) => void; reject: (error: Error) => void }>()
  const pendingTidies = new Map<number, { request: { requestId: string; focus?: string }; signal: AbortSignal }[]>()
  const configurationWaiters = new Map<string, { executor: Executor; resolve: () => void; reject: (error: Error) => void }>()
  const readyWaiters = new Map<number, { resolve: () => void; reject: (reason: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  const executorSettings = new WeakMap<Executor, readonly McpCatalogRow[]>()
  const settingsReplies = new Map<string, { executor: Executor; resolve: (note: string) => void; reject: (error: Error) => void }>()
  /** ready 前到达的设置/诊断请求按执行者对象隔离排队，ready 时刻原序补发并起表超时，退出/收代就地拒绝。 */
  const pendingSettings = new WeakMap<Executor, { request: string; message: ManagerToExecutor; arm: () => void }[]>()
  /** ready 前唤醒冷活跃会话时排队的旁路快问，ready 时刻按序补发，若就绪前取消/关窗则直接从队列剔除。 */
  const pendingBtws = new WeakMap<Executor, Extract<ManagerToExecutor, { t: 'btw.ask' }>[]>()

  /** 执行者退出/收代：ready 前排队的请求**就地落定**，队列条目清掉——不再悬挂、不再累积。 */
  function dropQueuedPreReady(executor: Executor, note: string): void {
    const queuedCompacts = pendingCompacts.get(executor.gen)
    if (queuedCompacts !== undefined) {
      pendingCompacts.delete(executor.gen)
      for (const item of queuedCompacts) {
        const pending = compactions.get(item.request.requestId)
        if (pending?.executor === executor) { compactions.delete(item.request.requestId); pending.reject(new Error(`${note}，本次压缩中断`)) }
      }
    }
    const queuedTidies = pendingTidies.get(executor.gen)
    if (queuedTidies !== undefined) {
      pendingTidies.delete(executor.gen)
      for (const item of queuedTidies) {
        const pending = tidies.get(item.request.requestId)
        if (pending?.executor === executor) { tidies.delete(item.request.requestId); pending.reject(new Error(`${note}，本次笔记整理中断`)) }
      }
    }
    const queuedSettings = pendingSettings.get(executor)
    if (queuedSettings !== undefined) {
      pendingSettings.delete(executor)
      for (const item of queuedSettings) {
        const pending = settingsReplies.get(item.request)
        if (pending?.executor === executor) {
          settingsReplies.delete(item.request)
          pending.reject(new Error(`${note}，设置受理未确认；请重新读取`))
        }
      }
    }
    pendingConfigures.delete(executor.gen)
    pendingCommands.delete(executor)
    pendingBtws.delete(executor)
  }
  function settingsToExecutor(executor: Executor, server?: string, inspect = false, diagnostics?: Diagnostics): Promise<string> {
    return new Promise((resolve, reject) => {
      if (executor.run.ended !== undefined) {
        reject(new Error('执行实例已结束，设置受理未确认；请重新读取'))
        return
      }
      const request = crypto.randomUUID()
      let timeout: ReturnType<typeof setTimeout> | undefined
      const clear = () => {
        if (timeout !== undefined) {
          clearTimeout(timeout)
          timeout = undefined
        }
      }
      // 仅在帧真正发给已就绪执行者时开始计时；启动期（!ready）排队由执行者启动超时或退出/收代兜底，
      // 避免 diagnostics.sync 的 5s 超时在慢 MCP 启动完成前提前爆掉并中断配置同步。
      const arm = () => {
        if (timeout !== undefined || settingsReplies.get(request)?.executor !== executor) return
        timeout = setTimeout(() => {
          timeout = undefined
          if (settingsReplies.get(request)?.executor !== executor) return
          settingsReplies.delete(request)
          const queue = pendingSettings.get(executor)
          if (queue !== undefined) {
            const at = queue.findIndex(item => item.request === request)
            if (at >= 0) queue.splice(at, 1)
            if (queue.length === 0) pendingSettings.delete(executor)
          }
          reject(new Error('执行者未确认设置受理，请重新读取当前事实'))
        }, diagnostics ? 5_000 : 30_000)
      }
      settingsReplies.set(request, {
        executor,
        resolve: note => { clear(); resolve(note) },
        reject: error => { clear(); reject(error) },
      })
      const message: ManagerToExecutor = diagnostics
        ? { t: 'diagnostics.sync', request, value: diagnostics }
        : inspect
          ? { t: 'settings.inspect', request }
          : server === undefined
            ? { t: 'settings.sync', request }
            : { t: 'settings.reconnect', request, server }
      if (!executor.run.ready) {
        let queue = pendingSettings.get(executor)
        if (queue === undefined) {
          queue = []
          pendingSettings.set(executor, queue)
        }
        queue.push({ request, message, arm })
        return
      }
      arm()
      sendToExecutor(executor, message)
    })
  }

  function waitUntilReady(executor: Executor): Promise<void> {
    return new Promise((resolve, reject) => {
      const previous = readyWaiters.get(executor.gen)
      if (previous !== undefined) {
        const done = previous.resolve
        const failed = previous.reject
        previous.resolve = () => { done(); resolve() }
        previous.reject = reason => { failed(reason); reject(reason) }
        return
      }
      const timer = setTimeout(() => {
        readyWaiters.delete(executor.gen)
        onStartupTimeout(executor)
        reject(new Error('成员启动未就绪，正在回收'))
      }, 30_000)
      readyWaiters.set(executor.gen, { resolve, reject, timer })
    })
  }

  return {
    compact(executor: Executor, request: { requestId: string; focus?: string }, signal: AbortSignal, started: () => void): Promise<import('@magic/protocol').CompactState> {
      signal.throwIfAborted()
      return new Promise((resolve, reject) => {
        const abort = () => {
          // **还没送出就撤销**（ready 前排队的那一档）：帧没有在途的收口——就地落定，
          // 不再等一个不会来的 compact.result。
          const queue = pendingCompacts.get(executor.gen)
          const at = queue?.findIndex(item => item.request.requestId === request.requestId) ?? -1
          if (queue !== undefined && at >= 0) {
            queue.splice(at, 1)
            if (queue.length === 0) pendingCompacts.delete(executor.gen)
            const pending = compactions.get(request.requestId)
            if (pending?.executor === executor) {
              compactions.delete(request.requestId)
              pending.resolve({ requestId: request.requestId, state: 'cancelled', reason: '执行者就绪前撤销' })
            }
            return
          }
          sendToExecutor(executor, { t: 'compact.cancel', requestId: request.requestId })
        }
        compactions.set(request.requestId, { executor, started, resolve: state => { signal.removeEventListener('abort', abort); resolve(state) }, reject: error => { signal.removeEventListener('abort', abort); reject(error) } })
        signal.addEventListener('abort', abort, { once: true })
        if (!executor.run.ready) {
          // ready 闸门会丢这一帧——排队，ready 时刻补发（撤销走同一 abort）。
          const queue = pendingCompacts.get(executor.gen) ?? []
          queue.push({ request, signal, started })
          pendingCompacts.set(executor.gen, queue)
          return
        }
        sendToExecutor(executor, { t: 'compact', request })
      })
    },
    compactStarted(executor: Executor, requestId: string): void { const operation = compactions.get(requestId); if (operation?.executor === executor) operation.started() },
    compactResult(executor: Executor, requestId: string, state: import('@magic/protocol').CompactState): void {
      const operation = compactions.get(requestId)
      if (operation?.executor !== executor) return
      compactions.delete(requestId); operation.resolve(state)
    },
    tidyMemory(executor: Executor, request: { requestId: string; focus?: string }, signal: AbortSignal): Promise<import('@magic/protocol').EventDataOf['memory.tidy.state']> {
      signal.throwIfAborted()
      return new Promise((resolve, reject) => {
        const abort = () => {
          const queue = pendingTidies.get(executor.gen)
          const at = queue?.findIndex(item => item.request.requestId === request.requestId) ?? -1
          if (queue !== undefined && at >= 0) {
            queue.splice(at, 1)
            if (queue.length === 0) pendingTidies.delete(executor.gen)
            const pending = tidies.get(request.requestId)
            if (pending?.executor === executor) {
              tidies.delete(request.requestId)
              pending.reject(new Error('执行者就绪前撤销，本次笔记整理中断'))
            }
          }
        }
        tidies.set(request.requestId, {
          executor,
          resolve: state => { signal.removeEventListener('abort', abort); resolve(state) },
          reject: error => { signal.removeEventListener('abort', abort); reject(error) },
        })
        signal.addEventListener('abort', abort, { once: true })
        if (!executor.run.ready) {
          const queue = pendingTidies.get(executor.gen) ?? []
          queue.push({ request, signal })
          pendingTidies.set(executor.gen, queue)
          return
        }
        sendToExecutor(executor, { t: 'memory.tidy', request })
      })
    },
    tidyResult(executor: Executor, requestId: string, state: import('@magic/protocol').EventDataOf['memory.tidy.state']): void {
      const operation = tidies.get(requestId)
      if (operation?.executor !== executor) return
      tidies.delete(requestId); operation.resolve(state)
    },
    waitUntilReady,
    btwAsk(executor: Executor, frame: Extract<ManagerToExecutor, { t: 'btw.ask' }>): void {
      if (executor.run.ended !== undefined) {
        options?.onBtwSendFailed?.(executor, frame)
        return
      }
      if (!executor.run.ready) {
        let queue = pendingBtws.get(executor)
        if (queue === undefined) {
          queue = []
          pendingBtws.set(executor, queue)
        }
        queue.push(frame)
        return
      }
      if (!sendToExecutor(executor, frame)) {
        options?.onBtwSendFailed?.(executor, frame)
      }
    },
    btwCancel(executor: Executor, frame: Extract<ManagerToExecutor, { t: 'btw.cancel' }>): boolean {
      const queue = pendingBtws.get(executor)
      if (queue !== undefined) {
        const at = queue.findIndex(
          (item) =>
            item.forkId === frame.forkId &&
            (frame.requestId === undefined || item.requestId === frame.requestId),
        )
        if (at >= 0) {
          queue.splice(at, 1)
          if (queue.length === 0) pendingBtws.delete(executor)
          return true
        }
      }
      if (executor.run.ready) {
        sendToExecutor(executor, frame)
      }
      return false
    },
    btwClose(executor: Executor, frame: Extract<ManagerToExecutor, { t: 'btw.close' }>): void {
      const queue = pendingBtws.get(executor)
      if (queue !== undefined) {
        const kept = queue.filter((item) => item.forkId !== frame.forkId)
        if (kept.length === 0) pendingBtws.delete(executor)
        else pendingBtws.set(executor, kept)
      }
      if (executor.run.ready) {
        sendToExecutor(executor, frame)
      }
    },
    settings: settingsToExecutor,
    servers: (executor: Executor) => executorSettings.get(executor),
    observe: (executor: Executor, servers: readonly McpCatalogRow[]) => executorSettings.set(executor, servers),
    configure(executor: Executor, model: AgentModelConfig): Promise<void> {
      return new Promise((resolve, reject) => {
        const requestId = crypto.randomUUID()
        configurationWaiters.set(requestId, { executor, resolve, reject })
        if (!executor.run.ready) {
          // ready 闸门会丢这一帧——排队，ready 时刻补发；退出/收代在 dropQueuedPreReady 落定。
          const queue = pendingConfigures.get(executor.gen) ?? []
          queue.push({ requestId, model })
          pendingConfigures.set(executor.gen, queue)
          return
        }
        sendToExecutor(executor, { t: 'collaboration.configure', requestId, model })
      })
    },
    configured(executor: Executor, message: Extract<ExecutorToManager, { t: 'collaboration.configured' }>): void {
      const pending = configurationWaiters.get(message.requestId)
      if (pending?.executor !== executor) return
      configurationWaiters.delete(message.requestId)
      if (message.result.ok) pending.resolve()
      else pending.reject(new Error(message.result.reason))
    },
    ready(executor: Executor): void {
      const waiting = readyWaiters.get(executor.gen)
      if (waiting !== undefined) {
        clearTimeout(waiting.timer)
        readyWaiters.delete(executor.gen)
        waiting.resolve()
      }
      // ready 闸门（sendToExecutor 丢弃非 snapshot 帧）的补发口：排队中的压缩与换模此刻放行。
      const queued = pendingCompacts.get(executor.gen)
      if (queued !== undefined) {
        pendingCompacts.delete(executor.gen)
        for (const item of queued) {
          if (item.signal.aborted) {
            const pending = compactions.get(item.request.requestId)
            if (pending?.executor === executor) {
              compactions.delete(item.request.requestId)
              pending.resolve({ requestId: item.request.requestId, state: 'cancelled', reason: '执行者就绪前撤销' })
            }
            continue
          }
          sendToExecutor(executor, { t: 'compact', request: item.request })
        }
      }
      const queuedConfigures = pendingConfigures.get(executor.gen)
      if (queuedConfigures !== undefined) {
        pendingConfigures.delete(executor.gen)
        for (const item of queuedConfigures) sendToExecutor(executor, { t: 'collaboration.configure', requestId: item.requestId, model: item.model })
      }
      const queuedTidies = pendingTidies.get(executor.gen)
      if (queuedTidies !== undefined) {
        pendingTidies.delete(executor.gen)
        for (const item of queuedTidies) {
          if (item.signal.aborted) {
            const pending = tidies.get(item.request.requestId)
            if (pending?.executor === executor) {
              tidies.delete(item.request.requestId)
              pending.reject(new Error('执行者就绪前撤销，本次笔记整理中断'))
            }
            continue
          }
          sendToExecutor(executor, { t: 'memory.tidy', request: item.request })
        }
      }
      const queuedSettings = pendingSettings.get(executor)
      if (queuedSettings !== undefined) {
        pendingSettings.delete(executor)
        for (const item of queuedSettings) {
          if (settingsReplies.get(item.request)?.executor !== executor) continue
          item.arm()
          sendToExecutor(executor, item.message)
        }
      }
      // **普通命令帧补发**：ready 位已落，排队中的无账本命令原序放行。
      const queuedCommands = pendingCommands.get(executor)
      if (queuedCommands !== undefined) {
        pendingCommands.delete(executor)
        for (const frame of queuedCommands) sendToExecutor(executor, frame)
      }
      const queuedBtws = pendingBtws.get(executor)
      if (queuedBtws !== undefined) {
        pendingBtws.delete(executor)
        for (const frame of queuedBtws) {
          if (!sendToExecutor(executor, frame)) {
            options?.onBtwSendFailed?.(executor, frame)
          }
        }
      }
    },
    synced(executor: Executor, message: Extract<ExecutorToManager, { t: 'settings.synced' }>): void {
      executorSettings.set(executor, message.mcp)
      const pending = settingsReplies.get(message.request)
      if (pending?.executor !== executor) return
      settingsReplies.delete(message.request)
      if (message.error !== undefined) pending.reject(new Error(message.error))
      else pending.resolve(message.note ?? '已受理设置')
    },
    exited(executor: Executor): void {
      for (const [id, operation] of compactions) if (operation.executor === executor) { compactions.delete(id); operation.reject(new Error('执行实例已结束，本次压缩中断')) }
      for (const [id, operation] of tidies) if (operation.executor === executor) { tidies.delete(id); operation.reject(new Error('执行实例已结束，本次笔记整理中断')) }
      pendingCompacts.delete(executor.gen)
      pendingTidies.delete(executor.gen)
      for (const [request, pending] of settingsReplies) if (pending.executor === executor) {
        settingsReplies.delete(request)
        pending.reject(new Error('执行者已退出，设置受理未确认；请重新读取'))
      }
      dropQueuedPreReady(executor, '执行实例已结束')
    },
    retire(executor: Executor, reason: string): void {
      for (const [id, pending] of configurationWaiters) if (pending.executor === executor) {
        configurationWaiters.delete(id)
        pending.reject(new Error('成员配置结果未确认，原持久配置保留'))
      }
      dropQueuedPreReady(executor, reason)
      for (const [request, pending] of settingsReplies) if (pending.executor === executor) {
        settingsReplies.delete(request)
        pending.reject(new Error(`${reason}，设置受理未确认；请重新读取`))
      }

      const ready = readyWaiters.get(executor.gen)
      if (ready !== undefined) {
        clearTimeout(ready.timer)
        readyWaiters.delete(executor.gen)
        ready.reject(new Error(reason))
      }
    },
  }
}
