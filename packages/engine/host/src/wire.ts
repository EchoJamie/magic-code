import type { Socket } from 'bun'
import {
  CONTROL_BACKLOG_CHECK_MS,
  CONTROL_BACKLOG_GRACE_MS,
  decodeClusterAction,
  decodeNativeMessage,
  WIRE_IMAGE_MESSAGE_BUDGET_BYTES,
  isClusterNodeId,
  isClusterProjection,
  isWorkOrigin,
  isWorkspaceCandidate,
  WIRE_MESSAGE_BUDGET_BYTES,
  WIRE_RECEIVE_HARD_CAP_BYTES,
  WIRE_SEND_BACKLOG_BYTES,
} from '@magic/contracts'
import type { Wire } from '@magic/contracts'
export type { Wire, ClientToManager, ManagerToClient, ExecutorToManager, ManagerToExecutor, McpProbeRow } from '@magic/contracts'

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') return false
  }
  return true
}

/** 收一条线上的帧——**解不出来就是 `undefined`**（不是抛：坏行不该把连接带死）。 */
export function wireOf(line: string): Wire | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const one = parsed as Record<string, unknown>
    const t = one.t
    if (typeof t !== 'string') return undefined
    if (t.startsWith('native.') || one.role === 'observer') return decodeNativeMessage(one) as Wire | undefined
    if (t === 'hello') {
      if (
        one.role === 'client' &&
        (typeof one.cwd !== 'string' ||
          typeof one.protocol !== 'number' ||
          typeof one.version !== 'string' ||
          typeof one.source !== 'string' ||
          (one.nodeId !== undefined && !isClusterNodeId(one.nodeId)) ||
          (one.workspace !== undefined && typeof one.workspace !== 'string'))
      ) return undefined
      if (one.role !== 'client') return undefined
    }
    if (t === 'cmd' && (typeof one.cmd !== 'object' || one.cmd === null || typeof (one.cmd as { type?: unknown }).type !== 'string')) return undefined
    if (t === 'read' && (!Array.isArray(one.ids) || !one.ids.every((id) => typeof id === 'string'))) return undefined
    if (t === 'cluster.read') return Object.keys(one).length === 1 ? one as Wire : undefined
    if (t === 'cluster.action') {
      return typeof one.requestId === 'string' && decodeClusterAction(one.action) !== undefined ? one as Wire : undefined
    }
    if (t === 'cluster.state') return isClusterProjection(one.cluster) ? one as Wire : undefined
    if (t === 'cluster.result') {
      return typeof one.requestId === 'string' && typeof one.ok === 'boolean' && isClusterProjection(one.projection) &&
        (one.encodedInvite === undefined || typeof one.encodedInvite === 'string') &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.error === undefined || typeof one.error === 'string')
        ? one as Wire : undefined
    }
    if (t === 'target.switch') {
      return typeof one.requestId === 'string' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.workspace === undefined || typeof one.workspace === 'string') &&
        (one.session === undefined || typeof one.session === 'string') &&
        (one.mode === undefined || one.mode === 'new' || one.mode === 'resume') &&
        (one.environment === undefined || isStringRecord(one.environment))
        ? one as Wire : undefined
    }
    if (t === 'workspace.list') {
      return typeof one.requestId === 'string' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId))
        ? one as Wire : undefined
    }
    if (t === 'workspace.validate') {
      return typeof one.requestId === 'string' &&
        typeof one.path === 'string' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId))
        ? one as Wire : undefined
    }
    if (t === 'target.context') {
      const ctx = one.context as Record<string, unknown> | undefined
      return ctx !== null && typeof ctx === 'object' && !Array.isArray(ctx) &&
        isWorkOrigin(ctx.origin) && Array.isArray(ctx.workspace) && ctx.workspace.every((w) => typeof w === 'string')
        ? one as Wire : undefined
    }
    if (t === 'target.status') {
      return isClusterNodeId(one.nodeId) &&
        typeof one.nodeName === 'string' &&
        (one.state === 'online' || one.state === 'reconnecting' || one.state === 'offline') &&
        (one.message === undefined || typeof one.message === 'string')
        ? one as Wire : undefined
    }
    if (t === 'target.switched') {
      const ctx = one.context as Record<string, unknown> | undefined
      const tgt = one.target as Record<string, unknown> | undefined
      const targetOk =
        tgt === undefined ||
        (tgt !== null &&
          typeof tgt === 'object' &&
          !Array.isArray(tgt) &&
          (tgt.gen === null || (typeof tgt.gen === 'number' && Number.isInteger(tgt.gen))) &&
          (tgt.session === null || typeof tgt.session === 'string'))
      return typeof one.requestId === 'string' && typeof one.ok === 'boolean' &&
        (ctx === undefined || (ctx !== null && typeof ctx === 'object' && !Array.isArray(ctx) && isWorkOrigin(ctx.origin) && Array.isArray(ctx.workspace) && ctx.workspace.every((w) => typeof w === 'string'))) &&
        targetOk &&
        (one.error === undefined || typeof one.error === 'string')
        ? one as Wire : undefined
    }
    if (t === 'workspace.list.result') {
      return typeof one.requestId === 'string' && typeof one.ok === 'boolean' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.workspaces === undefined || (Array.isArray(one.workspaces) && one.workspaces.every(isWorkspaceCandidate))) &&
        (one.error === undefined || typeof one.error === 'string')
        ? one as Wire : undefined
    }
    if (t === 'workspace.validate.result') {
      return typeof one.requestId === 'string' && typeof one.ok === 'boolean' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.resolvedPath === undefined || typeof one.resolvedPath === 'string') &&
        (one.gitRepo === undefined || typeof one.gitRepo === 'string') &&
        (one.error === undefined || typeof one.error === 'string')
        ? one as Wire : undefined
    }
    return one as Wire
  } catch {
    return undefined
  }
}

/**
 * 一条**已经通了信**的双向连接。
 *
 * 两个动作各说各话：`send` 是「往对端送」，`onMessage` 是「收对端来的」——名字与契约里
 * 那两个传输端口同一条口径（`ControlTransport` / `KernelTransport` 的两端也是这么分的）。
 */
export type Link<In extends Wire = Wire> = {
  /** 送一条消息；**对端没了**返回 `false`（不抛——收尾那几条路不该被一句送不出去的话打断）。 */
  send(message: Wire): boolean
  /**
   * 收对端来的消息。
   *
   * 泛型 `In` 是**这一端会收到的那一族**：四个方向里有两对判别联合（客户端收
   * `ManagerToClient`、管理者收 `ClientToManager | ExecutorToManager`……），
   * 而 `Wire` 是四者的并——不指出方向的话，`t: 'ev'` 那一支同时匹配两个形状，
   * 收窄当场退化。方向是**造这条连接的人知道的事**，故由他给。
   */
  onMessage(listener: (message: In) => void): void
  /** 断开时告知（**只报一次**，无论谁先断）。 */
  onClose(listener: (error?: Error) => void): void
  /** 关掉（先 FIN）。重复调用无害。 */
  close(): void
  readonly closed: boolean
}

/**
 * `socket` 与它的 `Link` 的对应表——**够不到 `socket.data` 那条路**。
 *
 * 为什么不用 `socket.data`：`Bun.listen` 的那个 `data` 是**监听器级**的一份，
 * 而每一条接进来的连接要有**自己**的一份——照那条路写，第二个连接会把第一个的
 * 收包回调顶掉，症状是「第一条连上的人永远收不到回话」。`WeakMap` 按 socket 认，
 * 各是各的，也不多占谁的生命周期。
 */
const LINKS = new WeakMap<Socket<unknown>, Link>()

/** 诊断用：这一帧是什么消息（`t` 与事件 kind 的短 token，**不带正文**）。 */
function frameKindOf(message: Wire): string {
  const record = message as { t?: unknown; event?: { kind?: unknown } }
  const t = typeof record.t === 'string' ? record.t : 'unknown'
  const kind = typeof record.event?.kind === 'string' ? record.event.kind : undefined
  return (kind === undefined ? t : `${t}:${kind}`).slice(0, 48)
}

/** 计算一条控制帧的单帧预算：仅对携带 base64 图片数据的输入命令放宽至与图片数据相匹配的上限，其余保持 `WIRE_MESSAGE_BUDGET_BYTES`。 */
function messageBudgetOf(message: Wire | undefined): number {
  if (message === undefined) return WIRE_MESSAGE_BUDGET_BYTES
  const record = message as Record<string, unknown>
  if (record.t === 'cmd' && typeof record.cmd === 'object' && record.cmd !== null) {
    const cmd = record.cmd as Record<string, unknown>
    const input = cmd.type === 'input.submit'
      ? cmd
      : cmd.type === 'collaboration.input' && typeof cmd.input === 'object' && cmd.input !== null
        ? (cmd.input as Record<string, unknown>)
        : cmd.type === 'input.manage' && cmd.action === 'edit' && typeof cmd.input === 'object' && cmd.input !== null
          ? (cmd.input as Record<string, unknown>)
          : undefined
    if (input !== undefined && Array.isArray(input.refs)) {
      let imageDataBytes = 0
      for (const ref of input.refs) {
        if (typeof ref === 'object' && ref !== null && (ref as { kind?: unknown }).kind === 'image') {
          const data = (ref as { data?: unknown }).data
          if (typeof data === 'string') imageDataBytes += data.length
        }
      }
      if (imageDataBytes > 0) {
        return Math.min(WIRE_IMAGE_MESSAGE_BUDGET_BYTES, WIRE_MESSAGE_BUDGET_BYTES + imageDataBytes)
      }
    }
  }
  return WIRE_MESSAGE_BUDGET_BYTES
}

/**
 * 把一个 Bun socket 包成 `Link`——**服务端接进来的与客户端连上的走同一条路**。
 *
 * 两处各写一份的代价是「服务端那条路忘了回报 `close`」这类只在一边出现的毛病。
 */
/**
 * **这一层要知道的坏事往哪写**（D75 排查补：原先一处都不写）。
 *
 * `wire.ts` 是引擎与终端**共用**的传输层，它自己不知道身份——故由造连接的人给一个汇：
 * 引擎那边写进诊断日志（`manager` / `executor` 分量），终端那边可以不给。
 *
 * 两条级别定死：**`terminate` 是 error**（连接被我们硬砍，对端只会看到「没原因」），
 * **`close` 是 info**（正常收尾）；对端先断且没给 error 的那一形由调用方按 warn 记
 * ——那正是「连不上却查不到」的那一类。
 */
export type LinkHooks = {
  readonly fault?: (event: string, data: Record<string, unknown>) => void
  readonly closed?: (detail: { readonly by: 'local' | 'peer'; readonly reason?: string }) => void
}

export function linkOf<In extends Wire = Wire>(socket: Socket<unknown>, hooks?: LinkHooks): Link<In> {
  const existing = LINKS.get(socket)
  if (existing !== undefined) return existing as Link<In>

  let buffered = ''
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let closed = false
  let listeners: ((message: Wire) => void)[] = []
  let closeListeners: ((error?: Error) => void)[] = []

  /**
   * **还没送出去的那一截**（空＝没有欠账）——见 `pump` 那段注。
   *
   * 收在**字节**这一层（不是字符串）：`socket.write` 报回来的是**字节数**，
   * 而按字符切一个含中文的串会切在**码点的中间**（一个汉字三个字节、一个字符）。
   */
  let pending: Uint8Array = EMPTY_BYTES
  let projection: Uint8Array | undefined

  /** 是不是我们自己关的（`close()` 那一路）——判「谁先断」用。 */
  let ending = false

  /** 最近一次**真正写出字节**的时刻——积压宽限的判据（见 `syncBacklog`）。 */
  let lastProgressAt = Date.now()
  /** 有欠账时挂着的检查定时器——欠账清空即摘掉。 */
  let backlogTimer: ReturnType<typeof setTimeout> | undefined
  /** 当前是否处于一次「欠账 episode」——**进入时才起算宽限**，见下。 */
  let inBacklog = false
  /** 本 episode 里被积压拒发的帧数——只报第一次，终止时汇总。 */
  let backlogRejected = 0

  const queuedBytes = (): number => pending.length + (projection?.length ?? 0)

  const clearBacklogCheck = (): void => {
    if (backlogTimer !== undefined) { clearTimeout(backlogTimer); backlogTimer = undefined }
  }

  /**
   * **积压宽限**（2026-11-21）：对端不读，不等于这一条连接已经坏了。
   * 只有欠账持续存在、且 `CONTROL_BACKLOG_GRACE_MS` 内**一个字节都没写出去**，
   * 才认「连接坏了」并断开；任何一次成功写出都会把计时推后。
   *
   * ⚠️ **进入欠账时才起算**：连接空闲很久后第一次写不出去，不能拿「上次写出」
   * 的旧时间戳当场判死——那是把「刚有消息」误当成「对端已经卡了半分钟」。
   *
   * ⚠️ 检查必须**自己驱动**：对端不读时不会再有 `send` 或 `drain`，
   * 没有这一跳，宽限永远不会到期。
   */
  const syncBacklog = (): void => {
    if (closed) return
    if (queuedBytes() === 0) {
      clearBacklogCheck()
      inBacklog = false
      backlogRejected = 0
      return
    }
    if (!inBacklog) {
      inBacklog = true
      lastProgressAt = Date.now()
    }
    armBacklogCheck()
  }

  const armBacklogCheck = (): void => {
    if (backlogTimer !== undefined || closed) return
    backlogTimer = setTimeout(() => {
      backlogTimer = undefined
      if (closed) return
      if (queuedBytes() === 0) { inBacklog = false; backlogRejected = 0; return }
      if (Date.now() - lastProgressAt >= CONTROL_BACKLOG_GRACE_MS) {
        ending = true
        hooks?.fault?.('link.terminated', { reason: 'slow-consumer', bytes: queuedBytes(), dropped: backlogRejected })
        try { socket.terminate() } catch {}
        settle(new Error('客户端长时间未接收数据，连接已断开'))
        return
      }
      armBacklogCheck()
    }, CONTROL_BACKLOG_CHECK_MS)
    backlogTimer.unref?.()
  }

  const settle = (error?: Error): void => {
    if (closed) return
    closed = true
    clearBacklogCheck()
    inBacklog = false
    backlogRejected = 0
    // 人都走了，欠着的那一截没有送出去的地方了——丢掉（**不是悄悄丢**：对面收不全
    // 整条消息，它那一侧的断句本来就会把它认成坏行，与「这条连接断了」是同一件事）。
    pending = EMPTY_BYTES
    projection = undefined
    hooks?.closed?.({ by: ending ? 'local' : 'peer', ...(error === undefined ? {} : { reason: error.message }) })
    for (const listener of [...closeListeners]) listener(error)
    closeListeners = []
    listeners = []
  }

  /**
   * **把欠着的那一截尽量送出去**（`send` 与 `drain` 两处都走它）。
   *
   * ⚠️ **这是这一层唯一容易做错的地方**（U75 的真因）：`socket.write` **一次只收得下
   * 发送缓冲装得下的那么多**，返回的是**真收下的字节数**——**超出的那一截它不会替你留着**
   * （实测：这条路上一次写 30 468 字节，对面只收到 8 192；再写第二条又把缓冲装到 8 192 为止）。
   * 早先那一版把整条消息交给一次 `write`、**返回值看都不看**，于是**消息一超过那个缓冲就少一截**：
   * 对面收到半行 JSON、按坏行丢掉（这一层的既定口径），而**那半行后面的一切也跟着错位**——
   * 症状是「小消息一直好好的，大的那一条**一个字都到不了**」。
   *
   * 故两条：**写不完的留成欠账**（`pending`），**缓冲满了就等 `drain`**（Bun 在那条路上
   * 回调 `socket.data.drain`，见 `socketHandlers`）——这一跳是**同步**的（`send` 各处都当
   * 它立刻送出），等的责任只能在连接自己身上。
   *
   * 次序不变：欠账与后来的消息**首尾相接**地攒在一起，先欠的先出。
   */
  const pump = (): boolean => {
    while (!closed && (pending.length > 0 || projection !== undefined)) {
      if (pending.length === 0) { pending = projection!; projection = undefined }
      let accepted: number
      try {
        accepted = socket.write(pending)
      } catch {
        // 写失败是这一条连接坏了——与「一条消息太大」不同，这里要断开并留原因。
        ending = true
        hooks?.fault?.('link.terminated', { reason: 'write-error', bytes: queuedBytes() })
        try { socket.terminate() } catch {}
        settle(new Error('写不进去'))
        return false
      }
      // **0 ＝ 这一下一点都塞不进去**（发送缓冲满）——欠账留着，等 `drain` 那一跳
      if (accepted <= 0) break
      // 任何一次成功写出都算「有进展」——积压宽限从这一下重新起算。
      lastProgressAt = Date.now()
      pending = accepted >= pending.length ? EMPTY_BYTES : pending.slice(accepted)
    }

    if (closed) return false
    // **每条都 flush**（实测要的）：不 flush 的话小消息躺在用户态缓冲里等下一次写，
    // 而「下一次写」可能是几秒之后——线上就成了「发出去半分钟没动静」。
    try { socket.flush() } catch { /* 下一次写/drain 会再试 */ }
    // 无论这一轮有没有进展都要核账：刚进入欠账时这里负责起算并挂上定时器。
    syncBacklog()
    return true
  }

  const link: Link = {
    send(message) {
      if (closed) return false

      let wire: string
      try {
        wire = `${JSON.stringify(message)}\n`
      } catch {
        // 序列化失败是产生侧的 bug——拒发这一帧，但连接不陪葬。
        hooks?.fault?.('link.frame.rejected', { reason: 'unserializable', kind: frameKindOf(message), bytes: 0 })
        return false
      }

      const bytes = encoder.encode(wire)
      const kind = frameKindOf(message)
      const budget = messageBudgetOf(message)
      const backlogLimit = Math.max(WIRE_SEND_BACKLOG_BYTES, budget)
      /**
       * **单帧超限 ≠ 连接坏了**（用户底线：无论数据多大，界面都要可用）。
       * 这一帧一个字节都不写，返回 false 让产生侧降级/重试；连接保持。
       * 超限帧不进入 pending，也不参与积压判定。
       */
      if (bytes.length > budget) {
        hooks?.fault?.('link.frame.rejected', { reason: 'message-too-large', bytes: bytes.length, kind })
        return false
      }

      // 已开始写的帧必须补完；尚未写出的完整投影只保留最新一份。
      // 合并后总欠账仍须在上限内，否则按普通积压拒绝。
      if (message.t === 'native.projection' && pending.length > 0 &&
          pending.length + bytes.length + (projection?.length ?? 0) <= WIRE_SEND_BACKLOG_BYTES) {
        projection = bytes
        syncBacklog()
        return true
      }

      if (pending.length + bytes.length + (projection?.length ?? 0) > backlogLimit) {
        // 欠账装不下这一条：**不入队、不断连**——产生侧下次重试或降级。
        // 每个积压 episode 只报第一次，避免 100ms 一帧的推送把日志刷爆。
        backlogRejected += 1
        if (backlogRejected === 1) {
          hooks?.fault?.('link.frame.rejected', { reason: 'backlog', bytes: pending.length + bytes.length, kind, backlog: queuedBytes() })
        }
        syncBacklog()
        return false
      }

      pending = pending.length === 0 ? bytes : concat(pending, bytes)
      return pump()
    },

    onMessage(listener) {
      if (closed) return
      listeners.push(listener)
    },

    onClose(listener) {
      if (closed) {
        listener()
        return
      }
      closeListeners.push(listener)
    },

    close() {
      ending = true
      try {
        socket.end()
      } catch {
        // 已经断了 / 对端先断：收尾这一跳不该抛
      }
      settle()
    },

    get closed() {
      return closed
    },
  }

  LINKS.set(socket, link)

  // 收到的字节 → 整行 → 消息（坏行丢掉）
  ;(socket as Socket<LinkSlot>).data = {
    chunk: (bytes) => {
      const scanFrom = Math.max(0, buffered.length - 1)
      buffered += decoder.decode(bytes, { stream: true })

      /**
       * **先按行切，再按行判大小**（2026-11-21）：原先先看 `buffered.length`
       * （UTF-16 码元）并与字节常量比较——一串总长超过 8MiB 的**小行**会被误杀，
       * 含中文时单位还差了 3 倍。单行超限只丢这一行；只有「未换行的持续流」
       * 超过硬顶才按协议违规断开。
       */
      // 下标扫描、最后只 slice 一次——别让大量小行在每行都复制剩余缓冲。
      let start = 0
      let at = buffered.indexOf('\n', scanFrom)
      while (at !== -1) {
        const line = buffered.slice(start, at)
        start = at + 1
        if (line.trim() !== '') {
          // UTF-8 每码元最多 3 字节：码元数不超过预算的三分之一时无需计算精确字节数。
          const lineBytes = line.length > WIRE_MESSAGE_BUDGET_BYTES / 3
            ? Buffer.byteLength(line, 'utf8')
            : line.length
          if (lineBytes > WIRE_IMAGE_MESSAGE_BUDGET_BYTES) {
            // 只丢这一行，后面的行照常解析——单条坏帧不该带走整条连接。
            hooks?.fault?.('link.line.rejected', { reason: 'message-too-large', bytes: lineBytes })
          } else {
            const message = wireOf(line)
            if (lineBytes > messageBudgetOf(message)) {
              hooks?.fault?.('link.line.rejected', { reason: 'message-too-large', bytes: lineBytes })
            } else if (message !== undefined) {
              for (const listener of [...listeners]) listener(message)
            }
          }
        }
        at = buffered.indexOf('\n', start)
      }
      if (start > 0) buffered = buffered.slice(start)

      if (buffered.length > WIRE_RECEIVE_HARD_CAP_BYTES / 3) {
        const rest = Buffer.byteLength(buffered, 'utf8')
        if (rest > WIRE_RECEIVE_HARD_CAP_BYTES) {
          ending = true
          hooks?.fault?.('link.terminated', { reason: 'receive-buffer', bytes: rest })
          socket.terminate()
          settle(new Error('消息过大'))
        }
      }
    },
    // **发送缓冲又能装了**（Bun 的回调）——欠着的那一截接着送（见 `pump` 的注）。
    drain: pump,
    gone: settle,
  }

  return link as Link<In>
}

/** 没欠账时那一格（**空数组不新造**——`pending.length === 0` 就是「不欠」的判据）。 */
const EMPTY_BYTES = new Uint8Array(0)

/** 两截字节接起来（欠账 ＋ 新来的那一条）。只在**真有欠账**时才走这一处。 */
function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length)
  out.set(left, 0)
  out.set(right, left.length)
  return out
}

/** 挂在 `socket.data` 上的三件——`Bun.listen` / `Bun.connect` 的回调据以找到自己的 `Link`。 */
type LinkSlot = {
  chunk?: (bytes: Uint8Array) => void
  /** 发送缓冲腾出来了（`socket.write` 又能装了）——把欠着的那一截送出去。 */
  drain?: () => void
  gone?: (error?: Error) => void
}

/**
 * `Bun.listen` / `Bun.connect` 的 socket 回调——**两处共用这一份**。
 *
 * `close` 与 `error` 都收成同一次「这一条断了」：对上层来说那两件事的后果一样
 * （这一端没了），分开报只会让每处调用点各写一遍「两种都要当断」。
 *
 * `open` 那一跳由调用方给（服务端要在此把接进来的连接包成 `Link` 并挂上处理；
 * 客户端那头 `Bun.connect` 的 promise 已经交了 socket，用不上它）。
 */
export function socketHandlers(onOpen?: (socket: Socket<LinkSlot>) => void) {
  return {
    open(socket: Socket<LinkSlot>): void {
      onOpen?.(socket)
    },
    data(socket: Socket<LinkSlot>, bytes: Uint8Array): void {
      socket.data?.chunk?.(bytes)
    },
    /**
     * **发送缓冲腾出来了**——`socket.write` 收不下的那一截还欠着，这一跳接着送
     * （见 `pump` 的注）。⚠️ **少了它，超缓冲的消息就永远差着那一截**：收的人等到的是
     * 一条半行，按坏行丢掉——而发送那一侧看起来「已经送出去了」（`write` 没抛）。
     */
    drain(socket: Socket<LinkSlot>): void {
      socket.data?.drain?.()
    },
    close(socket: Socket<LinkSlot>): void {
      socket.data?.gone?.()
    },
    error(socket: Socket<LinkSlot>, error: Error): void {
      socket.data?.gone?.(error)
    },
  }
}

/** 进程内通道已清退到测试域（`apps/cli/test/executor-test-channel.ts`）——
 * 生产执行者一律独立子进程（`createProcessLauncher`），不经内存直呼通道。 */
