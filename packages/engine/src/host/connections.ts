import type { KernelEvent, ModelSwitchRequest, RunSnapshot } from '@magic/protocol'
import { sendToExecutor as send, type Executor } from './executor-control.ts'
import type { ClientToManager, Link } from './wire.ts'

/** 管理者只读连接事实；目标、订阅、历史读取水位由连接目录独占。 */
export type ClientConn = Readonly<{
  id: number
  link: Link<ClientToManager>
  cwd: string
  /** Entry 侧客户端原始本地工作目录（绝不被远端 workspace 污染，用于 `/target local` 无路径回切）。 */
  localCwd: string
  /** 显式指定的目标工作区路径（`--workspace` / `/target <path>`），优先于 `config.workspaceRoots`。 */
  explicitWorkspace?: string
  switch: ModelSwitchRequest | undefined
  environment: Readonly<Record<string, string>>
  /** Entry 侧客户端原始本地环境（绝不发往远端，用于 `/target local` 回切本地预热执行者）。 */
  localEnvironment: Readonly<Record<string, string>>
  collaborationMember: string | undefined
  target: Executor | undefined
  /** 执行者停止后仍保留用户正在查看的会话。 */
  selectedSession: string | null
  /**
   * **只读观察**：这条会话的执行器已被另一窗口占为写者——本连接明示
   * 「已在别处运行」，写类命令一律拒（不能静默变成旁观者，更不能双写）。
   */
  readonlyObserver?: true
  /** 连接自报的来源（hello 的 source）——占用方明示用（「占用方：终端 X / App」）。 */
  source?: string
  /** 若该连接经由集群流代表远端用户客户端接入，记录对端节点信息（用于隔离本机偏好与本地 env）。 */
  remotePeer?: { readonly nodeId: string; readonly name: string }
}>

/** 等快照期间最多攒多少条事件——超过丢最旧（快照回来会按水位重建）。 */
const BUFFERED_EVENT_LIMIT = 500

type ConnectionState = {
  -readonly [K in keyof ClientConn]: ClientConn[K]
} & {
  selectionRevision: number
  targetSwitchRevision: number
  readRevision: number
  readingSession: string | null
  awaiting: number | null
  buffered: KernelEvent[]
}

/** 仅真正空白且未受理任务的预热件才可被换绑/切目标请退，避免杀掉刚采纳但尚未收到异步 bound 回执的执行者。 */
function isUnusedPrewarm(executor: Executor): boolean {
  return (
    executor.run.session === null
    && !executor.run.busy
    && !executor.run.turnActive
    && !executor.run.stopping
  )
}

/** 终端连接、执行代绑定与快照水位；断开连接不取消执行。 */
export function createClientConnections(
  changed: () => void,
  log?: (line: string) => void,
  onBound?: (executor: Executor) => void,
  onRetirePrewarm?: (executor: Executor, why: string) => void,
) {
  const clients = new Map<number, ConnectionState>()
  const snapshots = new WeakMap<Executor, { seq: number; asking: Map<number, number> }>()
  let nextConn = 1

  // 订阅由连接目标直接推导，不再在执行者上独立维护第二份成员集合。
  function watching(executor: Executor): readonly ClientConn[] {
    return [...clients.values()].filter(conn => conn.target === executor)
  }

  function releaseTarget(conn: ConnectionState): void {
    const prevTarget = conn.target
    conn.readonlyObserver = undefined
    conn.target = undefined
    conn.awaiting = null
    conn.buffered = []
    // 写者离开时只将写位晋升给第一个仍在场的观察者，保持单写者互斥；无存活观察者才清空写位。
    if (prevTarget !== undefined && prevTarget.writerConn === conn.id) {
      let promoted: ConnectionState | undefined
      for (const other of clients.values()) {
        if (other !== conn && other.target === prevTarget && !other.link.closed) {
          promoted = other
          break
        }
      }
      if (promoted !== undefined) {
        prevTarget.writerConn = promoted.id
        promoted.readonlyObserver = undefined
      } else {
        prevTarget.writerConn = undefined
      }
    }
  }

  function dropClient(id: number): void {
    const conn = clients.get(id)
    if (conn === undefined) return
    conn.selectionRevision += 1
    releaseTarget(conn)
    clients.delete(id)
    conn.awaiting = null
    conn.buffered = []
    conn.link.close()
    changed()
    // 最后一个看客走了也不取消执行；收缩由执行者按实际责任判断。
    log?.(`窗口 ${id} 断开（挂着的客户端 ${clients.size}）`)
  }

  function bind(client: ClientConn, executor: Executor): void {
    const conn = client as ConnectionState
    conn.selectionRevision += 1
    // **预热件让位**（三期）：换绑到别的执行者时，原本挂着的空白预热件就地请退（没干过活）。
    if (conn.target !== undefined && conn.target !== executor) {
      if (isUnusedPrewarm(conn.target)) {
        if (onRetirePrewarm !== undefined) {
          onRetirePrewarm(conn.target, '连接已换绑，预热件让位')
        } else {
          conn.target.run.stopping = true
          send(conn.target, { t: 'bye', why: '连接已换绑，预热件让位' })
        }
      }
      // 换绑前先释放旧目标写位并至多晋升一个仍在场的观察者，避免旧会话写锁泄漏。
      releaseTarget(conn)
    }
    // **第二读者只读**：执行器的写位已被另一窗口占着——本连接绑定为只读
    // 观察，明示占用方；不静默变成旁观者，更不能双写。写位随写者离开移交或释放。
    if (executor.writerConn !== undefined && executor.writerConn !== client.id) {
      conn.readonlyObserver = true
      const occupant = clients.get(executor.writerConn)
      conn.link.send({
        t: 'line',
        text: `这条会话已在别处运行（占用方：${occupant?.source ?? `窗口 #${executor.writerConn}`}）——此处为只读浏览，发不出操作；要接管请先停掉那一处的运行`,
      })
    } else {
      executor.writerConn = client.id
      conn.readonlyObserver = undefined
    }
    conn.target = executor
    // 预热件（run.session=null）**不清**连接刚选的会话目标——retarget 选定会话后起预热件，
    // selectedSession 若被清空，紧随的 input.submit 会被 engine 当空白受理、建出 wandered
    // 新会话。绑到有会话的执行者仍跟执行者走。
    conn.selectedSession = executor.run.session ?? conn.selectedSession
    changed()
    conn.link.send({ t: 'target', gen: executor.gen, session: executor.run.session })

    // 先登记订阅并缓冲，再请求快照，避免交接期间漏事件。
    const pending = snapshots.get(executor) ?? { seq: 0, asking: new Map<number, number>() }
    snapshots.set(executor, pending)
    const seq = ++pending.seq
    conn.awaiting = seq
    conn.buffered = []
    pending.asking.set(seq, conn.id)
    send(executor, { t: 'snapshot', seq })
    // 接回期间挂着的瞬时请求（sudo 认证）要能重放给新窗口——旧窗口可能已经走了。
    onBound?.(executor)
  }

  /**
   * **重发快照请求**——bind 在执行者 ready 前发起的快照握手会被链路
   * 拒发（`send.write-fail`，此刻子进程链路尚未可用），`awaiting` 因此永卡，执行者的
   * 事件流全部停在缓冲里，窗口收到的只剩旁路（pushRuns/notice/detached）。
   * ready 那一拍重发：对所有仍在本执行者上等快照的连接各补一枪（此刻链路必然可用）。
   */
  function retrySnapshot(executor: Executor): void {
    const pending = snapshots.get(executor)
    if (pending === undefined) return
    for (const [seq, connId] of pending.asking) {
      const conn = clients.get(connId)
      if (conn !== undefined && conn.awaiting === seq) send(executor, { t: 'snapshot', seq })
    }
  }

  /** 同一代认领真实会话后同步窗口目标；不重新绑定或重置快照水位。 */
  function syncTarget(executor: Executor): void {    const session = executor.run.session
    for (const conn of clients.values()) {
      if (conn.target !== executor || conn.selectedSession === session) continue
      conn.selectedSession = session
      changed()
      conn.link.send({ t: 'target', gen: executor.gen, session })
    }
  }

  function onSnapshot(executor: Executor, seq: number, snapshot: RunSnapshot): void {
    const asking = snapshots.get(executor)?.asking
    const connId = asking?.get(seq)
    asking?.delete(seq)
    if (connId === undefined) return
    const conn = clients.get(connId)
    if (conn === undefined || conn.awaiting !== seq) return

    conn.awaiting = null
    conn.link.send({ t: 'resumed', gen: executor.gen, snapshot })
    const seen = new Set<number>()
    const rest: KernelEvent[] = []
    for (const event of conn.buffered.sort((left, right) => left.id - right.id)) {
      if (event.id <= snapshot.watermark || seen.has(event.id)) continue
      seen.add(event.id)
      rest.push(event)
    }
    conn.buffered = []
    for (const event of rest) conn.link.send({ t: 'ev', gen: executor.gen, event })
  }

  function publish(executor: Executor, event: KernelEvent): void {
    for (const conn of clients.values()) {
      if (conn.target !== executor) continue
      if (conn.awaiting !== null) {
        // 快照迟迟不回时，等快照的事件不能无限攒内存；丢最旧的，快照/重同步补。
        conn.buffered.push(event)
        if (conn.buffered.length > BUFFERED_EVENT_LIMIT) {
          conn.buffered.splice(0, conn.buffered.length - BUFFERED_EVENT_LIMIT)
        }
      } else conn.link.send({ t: 'ev', gen: executor.gen, event })
    }
  }

  function detach(executor: Executor, reason: string): void {
    snapshots.delete(executor)
    for (const conn of clients.values()) {
      if (conn.target !== executor) continue
      releaseTarget(conn)
      conn.link.send({ t: 'detached', why: reason })
      if (!executor.run.stopping) conn.link.send({ t: 'line', text: `当前会话的执行进程已退出（${reason}）` })
    }
  }

  return {
    clients: clients as ReadonlyMap<number, ClientConn>,
    create(
      input: Pick<ClientConn, 'link' | 'cwd' | 'switch' | 'selectedSession' | 'source' | 'remotePeer' | 'explicitWorkspace'> & {
        readonly localCwd?: string
      },
    ): ClientConn {
      const conn: ConnectionState = {
        ...input,
        localCwd: input.localCwd ?? input.cwd,
        id: nextConn++,
        environment: {},
        localEnvironment: {},
        collaborationMember: undefined,
        target: undefined,
        selectionRevision: 0,
        targetSwitchRevision: 0,
        awaiting: null,
        buffered: [],
        readRevision: 0,
        readingSession: null,
      }
      return conn
    },
    accept(client: ClientConn): void {
      clients.set(client.id, client as ConnectionState)
    },
    dropClient, bind, syncTarget, retrySnapshot, onSnapshot, publish, detach, watching,
    selectionRevision(client: ClientConn): number {
      return (client as ConnectionState).selectionRevision
    },
    targetSwitchRevision(client: ClientConn): number {
      return (client as ConnectionState).targetSwitchRevision
    },
    markTargetSwitched(client: ClientConn): void {
      const conn = client as ConnectionState
      conn.targetSwitchRevision += 1
    },
    updateCwd(client: ClientConn, cwd: string, explicitWorkspace?: string): void {
      const conn = client as ConnectionState
      conn.selectionRevision += 1
      conn.cwd = cwd
      conn.explicitWorkspace = explicitWorkspace
    },
    updateEnvironment(client: ClientConn, environment: Readonly<Record<string, string>>): void {
      const conn = client as ConnectionState
      const frozen = Object.freeze({ ...environment })
      conn.environment = frozen
      if (conn.remotePeer === undefined) {
        conn.localEnvironment = frozen
      }
    },
    selectMember(client: ClientConn, member: string | undefined): void {
      const conn = client as ConnectionState
      conn.collaborationMember = member
    },
    /** 旧执行实例收尾期间保留所选会话，新输入由管理者持有。 */
    unbind(client: ClientConn): void {
      const conn = client as ConnectionState
      conn.selectionRevision += 1
      releaseTarget(conn)
    },
    /** 跨节点/本地目标切换时安静释放本地附着，不终止原会话进程。 */
    detachSelection(client: ClientConn): void {
      const conn = client as ConnectionState
      conn.selectionRevision += 1
      releaseTarget(conn)
      conn.selectedSession = null
      conn.readRevision += 1
      conn.readingSession = null
      changed()
    },
    selectSession(client: ClientConn, session: string | null): void {
      const conn = client as ConnectionState
      conn.selectionRevision += 1
      // **预热件让位**（三期）：目标转向**另一条会话**时，挂着会话的空白预热件请退；
      // 而开新会话（session=null）时**预热件保留配对**——首条消息仍由它接手。
      if (session !== null && conn.target !== undefined && isUnusedPrewarm(conn.target)) {
        if (onRetirePrewarm !== undefined) {
          onRetirePrewarm(conn.target, '连接已转向其它会话，预热件让位')
        } else {
          conn.target.run.stopping = true
          send(conn.target, { t: 'bye', why: '连接已转向其它会话，预热件让位' })
        }
      }
      if (session === null && conn.target !== undefined && isUnusedPrewarm(conn.target)) {
        // 预热件不解绑：选中的会话清空，但连接与预热执行者的配对留着（下一句话还归它）。
        conn.selectedSession = null
        changed()
        conn.readRevision += 1
        conn.readingSession = null
        conn.link.send({ t: 'target', gen: null, session: null })
        return
      }
      releaseTarget(conn)
      conn.selectedSession = session
      changed()
      if (session === null) {
        conn.readRevision += 1
        conn.readingSession = null
      }
      conn.link.send({ t: 'target', gen: null, session })
    },
    beginHistory(client: ClientConn, session: string): number | undefined {
      const conn = client as ConnectionState
      if (conn.readingSession === session) return undefined
      conn.readingSession = session
      return ++conn.readRevision
    },
    historyCurrent(client: ClientConn, revision: number): boolean {
      const conn = client as ConnectionState
      return !conn.link.closed && conn.readRevision === revision
    },
    finishHistory(client: ClientConn, revision: number): void {
      const conn = client as ConnectionState
      if (conn.readRevision === revision) conn.readingSession = null
    },
    close() {
      for (const conn of clients.values()) conn.link.close()
      clients.clear()
    },
  }
}
