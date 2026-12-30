/**
 * Entry 侧跨节点无状态网关。
 *
 * 将本机 UDS 客户端连接（TUI / CLI / App 会话通道）按目标节点路由到本地执行者或
 * 远端 Peer 的 `'client'` 逻辑流：
 * - 维护每个局部客户端连接的逻辑目标（本地 vs `nodeId`），支持原子且串行化的 `target.switch` 双向切换；
 * - 冷启动对端尚在 `'connecting'` 或待拨号时提供有界等待窗，确保 `magic --node` 与无 `--node` 的
 *   `magic resume <remote-id>` 可靠接通；
 * - 拦截并仅在 Entry 本机处理 `cluster.*`、`workspace.*` 与 `cmd: prefs.set`，彻底隔离 `environment` 与偏好，
 *   并保留客户端原始 `localCwd` 与 `localEnvironment` 供 `/target local` 无路径回切使用；
 * - 对端掉线或同态重建连接时保持本机 UDS 长连接并推送 `target.status` 降级态，撤销所有在途远端问题
 *   （`secret-auth` + `choice-input`），待恢复 `'online'` 后按有界退避自动 `reattach` 接回，且在
 *   `reattach` `welcome` 完成前不对外暴露新流，避免旧 `gen` 竞态。
 */

import type {
  ClientToManager,
  ClusterNodeId,
  ClusterPeerConnectionState,
  ClusterPeerStatus,
  MagicHome,
  ManagerToClient,
  ResumeCandidate,
  ResumeResolution,
  RunRow,
  ServiceIdentity,
  Wire,
  WorkContextSnapshot,
  WorkOrigin,
  WorkspaceCandidate,
} from '@magic/protocol'
import type { ClientConn } from './connections.ts'
import type { ClusterRouter } from './cluster-router.ts'
import type { DiagnosticLog } from './diagnostic-log.ts'
import type { Link } from './wire.ts'
import { listNodeWorkspaces, validateTargetWorkspace } from './work-context.ts'

const REMOTE_SWITCH_TIMEOUT_MS = 14_000
const REATTACH_WELCOME_TIMEOUT_MS = 14_000
const RESOLVE_PEER_RPC_TIMEOUT_MS = 5_000
const COLD_START_PEER_WAIT_MS = 4_000
const REATTACH_RETRY_BACKOFF_MS: readonly number[] = [200, 500, 1_000, 2_000, 4_000]

export type ClusterGatewayOptions = {
  readonly switchTimeoutMs?: number
  readonly reattachWelcomeTimeoutMs?: number
  readonly resolvePeerTimeoutMs?: number
  readonly coldStartPeerWaitMs?: number
  readonly reattachRetryBackoffMs?: readonly number[]
}

export type PreClientHelloResult =
  | { readonly action: 'forward-local'; readonly overrideResume?: ResumeResolution }
  | { readonly action: 'remote-attached'; readonly conn: ClientConn }
  | { readonly action: 'intercepted' }

export type ClusterGateway = {
  isRemoteTargeted(connId: number): boolean
  handlePreClientHello(
    link: Link<Wire>,
    message: Extract<ClientToManager, { t: 'hello' }>,
  ): Promise<PreClientHelloResult>
  handleClientMessage(conn: ClientConn, message: ClientToManager): Promise<boolean>
  unregisterLocalConn(connId: number): void
  close(): void
}

type RemoteBtwFork = {
  readonly forkId: string
  readonly session: string
  activeRequestId?: string
  hasStreamedToken: boolean
  hasCommittedTurn: boolean
  previous?: { readonly session: string; readonly hasCommittedTurn: boolean } | undefined
}

type RemoteConnState = {
  readonly conn: ClientConn
  targetNodeId: ClusterNodeId
  nodeName: string
  helloBase: Extract<ClientToManager, { t: 'hello' }>
  remoteWorkspace?: string
  remoteSession: string | null
  remoteGen: number | null
  status: 'online' | 'reconnecting' | 'offline'
  initialWelcomeSent: boolean
  attached: boolean
  streamLink?: Link<Wire>
  pendingStreamLink?: Link<Wire>
  lastContext?: WorkContextSnapshot
  lastRemoteLine?: string
  reattaching: boolean
  reattachAttempt: number
  reattachTimer?: ReturnType<typeof setTimeout>
  reattachWelcomeTimer?: ReturnType<typeof setTimeout>
  closingManually: boolean
  epoch: number
  openQuestionIds: Set<string>
  pendingSessionOpen?: string
  openBtwForks: Map<string, RemoteBtwFork>
  onFirstWelcome?: (welcome: Extract<ManagerToClient, { t: 'welcome' }>) => void
  onFirstClose?: (why: string) => void
}

export type ClusterGatewayContext = {
  readonly identity: ServiceIdentity
  readonly cluster: ReturnType<typeof import('./cluster.ts').createClusterService>
  readonly options: { readonly magic: MagicHome }
  readonly currentRevision: () => number
  readonly now: () => number
  readonly stopped: boolean
  readonly router: ClusterRouter
  readonly store: ReturnType<typeof import('../data/index.ts').createRecordsStore>
  readonly runsView: () => readonly RunRow[]
  readonly connections: ReturnType<typeof import('./connections.ts').createClientConnections>
  readonly diagnosticLog: DiagnosticLog
  readonly switchLocalTarget: (
    conn: ClientConn,
    input: {
      readonly workspace?: string
      readonly session?: string
      readonly environment?: Readonly<Record<string, string>>
      readonly onBeforeAttach?: (context: WorkContextSnapshot) => void
      readonly onAfterAttach?: (context: WorkContextSnapshot) => void
    },
  ) => Promise<{ readonly ok: true; readonly context: WorkContextSnapshot } | { readonly ok: false; readonly error: string }>
  readonly detachForSwitch: (conn: ClientConn) => void
}

export function createClusterGateway(ctx: ClusterGatewayContext, options?: ClusterGatewayOptions): ClusterGateway {
  const switchTimeoutMs = options?.switchTimeoutMs ?? REMOTE_SWITCH_TIMEOUT_MS
  const reattachWelcomeTimeoutMs = options?.reattachWelcomeTimeoutMs ?? REATTACH_WELCOME_TIMEOUT_MS
  const resolvePeerTimeoutMs = options?.resolvePeerTimeoutMs ?? RESOLVE_PEER_RPC_TIMEOUT_MS
  const coldStartPeerWaitMs = options?.coldStartPeerWaitMs ?? COLD_START_PEER_WAIT_MS
  const reattachRetryBackoffMs = options?.reattachRetryBackoffMs ?? REATTACH_RETRY_BACKOFF_MS
  const remoteStates = new Map<number, RemoteConnState>()
  const switchQueues = new Map<number, Promise<void>>()

  const selfNodeId = (): ClusterNodeId | undefined => ctx.identity.nodeId ?? ctx.cluster.getSelfNodeId()

  const identityWithNode = () => ({
    ...ctx.identity,
    ...(selfNodeId() === undefined ? {} : { nodeId: selfNodeId()! }),
  })

  const normalizeRemoteNode = (nodeId?: ClusterNodeId): ClusterNodeId | undefined => {
    if (nodeId === undefined || nodeId === '') return undefined
    const self = selfNodeId()
    if (self !== undefined && nodeId === self) return undefined
    return nodeId
  }

  const peerNameOf = (nodeId: ClusterNodeId, peer?: ClusterPeerStatus): string => {
    const resolved = peer ?? ctx.cluster.getPeer(nodeId)
    return resolved?.label ?? resolved?.name ?? resolved?.summary?.name ?? nodeId.slice(0, 8)
  }

  const sendWelcomeRefusal = (link: Link<Wire>, refuse: string): void => {
    if (link.closed) return
    link.send({
      t: 'welcome',
      identity: identityWithNode(),
      conn: 0,
      base: ctx.options.magic.base,
      mcp: [],
      revision: ctx.currentRevision(),
      runs: [],
      notices: [],
      refuse,
    })
    link.close()
  }

  const emitOfflineInputSettled = (
    conn: ClientConn,
    session: string,
    ref: string | undefined,
    reason: string,
  ): void => {
    if (conn.link.closed) return
    conn.link.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: ctx.now(),
        session,
        kind: 'input.settled',
        data: {
          ok: false,
          ...(ref === undefined ? {} : { ref }),
          reason,
        },
      },
    })
  }

  const stampOriginRemote = (origin: WorkOrigin, nodeId: ClusterNodeId, nodeName: string): WorkOrigin => ({
    ...origin,
    nodeId: origin.nodeId ?? nodeId,
    nodeName: origin.nodeName || nodeName,
    isRemote: true,
  })

  const stampWorkContextRemote = (
    context: WorkContextSnapshot,
    nodeId: ClusterNodeId,
    nodeName: string,
  ): WorkContextSnapshot => ({
    ...context,
    origin: stampOriginRemote(context.origin, nodeId, nodeName),
  })

  const stampResumeRemote = (
    resume: ResumeResolution,
    nodeId: ClusterNodeId,
    nodeName: string,
  ): ResumeResolution => {
    const fallbackOrigin: WorkOrigin = {
      nodeId,
      nodeName,
      dataLocation: '',
      serviceInstance: '',
      isRemote: true,
    }
    switch (resume.status) {
      case 'matched':
      case 'archived':
        return {
          ...resume,
          origin: stampOriginRemote(resume.origin ?? fallbackOrigin, nodeId, nodeName),
        }
      case 'ambiguous':
        return {
          ...resume,
          candidates: resume.candidates.map((candidate) => ({
            ...candidate,
            origin: stampOriginRemote(candidate.origin ?? fallbackOrigin, nodeId, nodeName),
          })),
        }
      case 'missing':
        return resume
    }
  }

  const buildSanitizedRemoteHello = (
    base: Extract<ClientToManager, { t: 'hello' }>,
    overrides: {
      readonly cwd: string
      readonly workspace?: string
      readonly session?: string
      readonly reattach?: boolean
    },
  ): Extract<ClientToManager, { t: 'hello' }> => {
    const copy: Record<string, unknown> = {
      t: 'hello',
      role: 'client',
      protocol: ctx.identity.protocol,
      version: ctx.identity.version,
      source: base.source,
      cwd: overrides.cwd,
      ...(base.label === undefined ? {} : { label: base.label }),
      ...(base.switch === undefined ? {} : { switch: base.switch }),
      ...(overrides.workspace === undefined ? {} : { workspace: overrides.workspace }),
      ...(overrides.session === undefined ? {} : { session: overrides.session }),
      ...(overrides.reattach === undefined ? {} : { reattach: overrides.reattach }),
    }
    return copy as Extract<ClientToManager, { t: 'hello' }>
  }

  const clearReattachTimer = (state: RemoteConnState): void => {
    if (state.reattachTimer !== undefined) {
      clearTimeout(state.reattachTimer)
      state.reattachTimer = undefined
    }
  }

  const clearReattachWelcomeTimer = (state: RemoteConnState): void => {
    if (state.reattachWelcomeTimer !== undefined) {
      clearTimeout(state.reattachWelcomeTimer)
      state.reattachWelcomeTimer = undefined
    }
  }

  const emitRemoteBtwFailed = (
    conn: ClientConn,
    session: string,
    forkId: string,
    requestId: string,
    beforeFirstToken: boolean | undefined,
    reason: string,
    forkTerminated?: boolean,
  ): void => {
    if (conn.link.closed) return
    conn.link.send({
      t: 'ev',
      gen: null,
      event: {
        id: 0,
        turn: null,
        at: ctx.now(),
        session,
        kind: 'btw.state',
        data: {
          forkId,
          requestId,
          state: 'failed',
          ...(beforeFirstToken === undefined ? {} : { beforeFirstToken }),
          ...(forkTerminated === true ? { forkTerminated: true } : {}),
          reason,
        },
      },
    } as unknown as Wire)
  }

  const settleOpenRemoteQuestions = (state: RemoteConnState): void => {
    if (state.openBtwForks.size > 0) {
      const forks = [...state.openBtwForks.values()]
      state.openBtwForks.clear()
      for (const fork of forks) {
        emitRemoteBtwFailed(
          state.conn,
          fork.session,
          fork.forkId,
          fork.activeRequestId ?? '',
          fork.activeRequestId === undefined ? undefined : !fork.hasStreamedToken,
          `与远端节点「${state.nodeName}」的会话通道已断开，旁路快问上下文已释放`,
          true,
        )
      }
    }
    if (state.openQuestionIds.size === 0) return
    for (const requestId of state.openQuestionIds) {
      if (!state.conn.link.closed) {
        state.conn.link.send({ t: 'question.settled', requestId })
      }
    }
    state.openQuestionIds.clear()
  }

  const emitTargetStatus = (
    state: RemoteConnState,
    status: 'online' | 'reconnecting' | 'offline',
    message?: string,
  ): void => {
    if (state.status === status && message === undefined) return
    state.status = status
    if (!state.conn.link.closed) {
      state.conn.link.send({
        t: 'target.status',
        nodeId: state.targetNodeId,
        nodeName: state.nodeName,
        state: status,
        ...(message === undefined ? {} : { message }),
      })
    }
  }

  /**
   * 有界等待单个目标对端完成冷启动建链 / 立即重拨：
   * - 已在线、未知、`attention` 或未启用的纯入站离线节点立即返回，零额外延迟；
   * - `connecting` 等待离开 `connecting` 态；启用但尚在 `offline`/`reconnecting` 时主动触发一次
   *   `reconnectNow` 并等待本次建链落定或超时。
   */
  const waitForPeerOnline = async (
    targetNodeId: ClusterNodeId,
    isCancelled: () => boolean,
    maxWaitMs = coldStartPeerWaitMs,
  ): Promise<ClusterPeerStatus | undefined> => {
    const initial = ctx.cluster.getPeer(targetNodeId)
    if (initial === undefined || initial.state === 'online' || initial.state === 'attention') {
      return initial
    }
    if (!initial.enabled && initial.state === 'offline') {
      return initial
    }
    if (isCancelled() || ctx.stopped || maxWaitMs <= 0) return initial

    let sawConnecting = initial.state === 'connecting'
    const kickedDial = initial.state !== 'connecting' && initial.enabled

    return new Promise<ClusterPeerStatus | undefined>((resolve) => {
      let finished = false
      const finish = (peer: ClusterPeerStatus | undefined): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        clearInterval(cancelCheck)
        unsub()
        resolve(peer)
      }

      const unsub = ctx.cluster.onPeerState((nodeId, state, peer) => {
        if (nodeId !== targetNodeId) return
        if (state === 'online' || state === 'attention' || (state === 'offline' && !peer.enabled)) {
          finish(peer)
          return
        }
        if (state === 'connecting') {
          sawConnecting = true
          return
        }
        if (sawConnecting) {
          finish(peer)
        }
      })

      const timer = setTimeout(() => {
        finish(ctx.cluster.getPeer(targetNodeId))
      }, maxWaitMs)
      timer.unref?.()

      const cancelCheck = setInterval(() => {
        if (isCancelled() || ctx.stopped) {
          finish(ctx.cluster.getPeer(targetNodeId))
          return
        }
        const cur = ctx.cluster.getPeer(targetNodeId)
        if (cur === undefined || cur.state === 'online' || cur.state === 'attention' || (cur.state === 'offline' && !cur.enabled)) {
          finish(cur)
        }
      }, 40)
      cancelCheck.unref?.()

      if (kickedDial) {
        void ctx.cluster.reconnectNow(targetNodeId).then(() => {
          if (finished) return
          const cur = ctx.cluster.getPeer(targetNodeId)
          if (cur === undefined || cur.state === 'online' || cur.state === 'attention') {
            finish(cur)
          } else if (cur.state === 'connecting') {
            sawConnecting = true
          } else if (cur.state === 'reconnecting' && cur.enabled) {
            // 活跃重连拨号或退避重连正在进行中：留在有界宽限窗内等待进入 online，不 0ms 中止。
          } else if (!sawConnecting) {
            finish(cur)
          }
        })
      }
    })
  }

  /**
   * 冷启动无 `--node` 跨节点 `resume` 时，等待仍在初次建链中的启用对端落定（有界宽限），
   * 热态无 `connecting` 对端时零延迟直接返回。
   */
  const waitForConnectingPeersToSettle = async (
    isCancelled: () => boolean,
    maxWaitMs = coldStartPeerWaitMs,
  ): Promise<void> => {
    const initialPeers = ctx.cluster.getProjection().peers
    const pendingIds = new Set<ClusterNodeId>()
    const sawConnecting = new Set<ClusterNodeId>()
    const toKick: ClusterNodeId[] = []

    for (const peer of initialPeers) {
      if (peer.state === 'connecting') {
        pendingIds.add(peer.nodeId)
        sawConnecting.add(peer.nodeId)
      } else if (peer.enabled && peer.state === 'offline') {
        pendingIds.add(peer.nodeId)
        toKick.push(peer.nodeId)
      }
    }
    if (pendingIds.size === 0 || isCancelled() || ctx.stopped) return

    await new Promise<void>((resolve) => {
      let finished = false
      const finish = (): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        clearInterval(cancelCheck)
        unsub()
        resolve()
      }

      const checkDone = (): void => {
        if (pendingIds.size === 0 || isCancelled() || ctx.stopped) finish()
      }

      const unsub = ctx.cluster.onPeerState((nodeId, state) => {
        if (!pendingIds.has(nodeId)) return
        if (state === 'connecting') {
          sawConnecting.add(nodeId)
          return
        }
        if (state === 'online' || state === 'attention' || sawConnecting.has(nodeId)) {
          pendingIds.delete(nodeId)
          checkDone()
        }
      })

      const timer = setTimeout(finish, maxWaitMs)
      timer.unref?.()

      const cancelCheck = setInterval(() => {
        if (isCancelled() || ctx.stopped) {
          finish()
          return
        }
        for (const id of [...pendingIds]) {
          const cur = ctx.cluster.getPeer(id)
          if (cur === undefined || cur.state === 'online' || cur.state === 'attention') {
            pendingIds.delete(id)
          } else if (cur.state === 'connecting') {
            sawConnecting.add(id)
          } else if (sawConnecting.has(id)) {
            pendingIds.delete(id)
          }
        }
        checkDone()
      }, 40)
      cancelCheck.unref?.()

      for (const id of toKick) {
        void ctx.cluster.reconnectNow(id).then(() => {
          if (finished || !pendingIds.has(id)) return
          const cur = ctx.cluster.getPeer(id)
          if (cur === undefined || cur.state === 'online' || cur.state === 'attention') {
            pendingIds.delete(id)
            checkDone()
          } else if (cur.state === 'connecting') {
            sawConnecting.add(id)
          } else if (!sawConnecting.has(id)) {
            pendingIds.delete(id)
            checkDone()
          }
        })
      }
    })
  }

  const scheduleReattachRetry = (state: RemoteConnState, epoch: number): void => {
    if (state.closingManually || !state.attached || state.conn.link.closed || ctx.stopped) return
    if (state.epoch !== epoch) return
    if (state.reattachTimer !== undefined) return
    if (state.streamLink !== undefined && !state.streamLink.closed) return
    if (state.pendingStreamLink !== undefined && !state.pendingStreamLink.closed) return
    if (ctx.cluster.getPeer(state.targetNodeId)?.state !== 'online') return
    if (state.reattachAttempt >= reattachRetryBackoffMs.length) {
      emitTargetStatus(
        state,
        'offline',
        `节点「${state.nodeName}」会话通道重连多次失败，请重新切换或检查远端服务`,
      )
      return
    }

    const delay = reattachRetryBackoffMs[state.reattachAttempt]!
    state.reattachAttempt += 1
    clearReattachTimer(state)
    state.reattachTimer = setTimeout(() => {
      state.reattachTimer = undefined
      if (state.closingManually || !state.attached || state.conn.link.closed || ctx.stopped) return
      if (state.epoch !== epoch) return
      if (ctx.cluster.getPeer(state.targetNodeId)?.state !== 'online') return
      void reattachRemoteStream(state)
    }, delay)
    state.reattachTimer.unref?.()
  }

  const bindRemoteStream = (
    state: RemoteConnState,
    streamLink: Link<Wire>,
    epoch: number,
    opts: { readonly promoteOnWelcome: boolean },
  ): void => {
    if (opts.promoteOnWelcome) {
      state.pendingStreamLink = streamLink
    } else {
      state.streamLink = streamLink
    }

    streamLink.onMessage((raw) => {
      if (state.closingManually || state.epoch !== epoch || state.conn.link.closed) return
      const msg = raw as ManagerToClient
      if (msg.t === 'ev' && msg.event.kind === 'prefs.state') return

      if (!state.initialWelcomeSent && msg.t === 'line') {
        state.lastRemoteLine ??= msg.text
        return
      }

      if (msg.t === 'welcome') {
        if (msg.resume?.status === 'matched') {
          state.remoteSession = msg.resume.session
        } else if (msg.resume !== undefined) {
          state.remoteSession = null
        }
        const stampedContext = msg.workContext
          ? stampWorkContextRemote(msg.workContext, state.targetNodeId, state.nodeName)
          : undefined
        if (stampedContext !== undefined) state.lastContext = stampedContext

        const welcome: Extract<ManagerToClient, { t: 'welcome' }> = {
          ...msg,
          ...(msg.resume === undefined
            ? {}
            : { resume: stampResumeRemote(msg.resume, state.targetNodeId, state.nodeName) }),
          ...(stampedContext === undefined ? {} : { workContext: stampedContext }),
        }

        const firstWelcome = state.onFirstWelcome
        if (firstWelcome !== undefined) {
          state.onFirstWelcome = undefined
          state.onFirstClose = undefined
          if (welcome.refuse === undefined) {
            state.streamLink = streamLink
            if (state.pendingStreamLink === streamLink) state.pendingStreamLink = undefined
            state.initialWelcomeSent = true
          }
          firstWelcome(welcome)
          return
        }

        if (!state.attached) return
        clearReattachWelcomeTimer(state)
        if (welcome.refuse !== undefined) {
          if (state.pendingStreamLink === streamLink) state.pendingStreamLink = undefined
          streamLink.close()
          emitTargetStatus(state, 'offline', `远端重连被拒绝：${welcome.refuse}`)
          return
        }

        // 重连恢复（reattach）：仅在 welcome 完成后才对外暴露 streamLink，防旧 gen 竞态。
        state.streamLink = streamLink
        if (state.pendingStreamLink === streamLink) state.pendingStreamLink = undefined
        state.reattachAttempt = 0
        clearReattachTimer(state)
        state.status = 'online'
        if (!state.conn.link.closed) {
          state.conn.link.send({
            t: 'target.status',
            nodeId: state.targetNodeId,
            nodeName: state.nodeName,
            state: 'online',
          })
          if (stampedContext !== undefined) {
            state.conn.link.send({ t: 'target.context', context: stampedContext })
          }
          state.conn.link.send({ t: 'runs', revision: msg.revision, rows: msg.runs })
          if (state.remoteSession === null) {
            state.conn.link.send({ t: 'target', gen: null, session: null })
          }
        }
        return
      }

      if (!state.attached) {
        if (msg.t === 'target') {
          const prevSession = state.remoteSession
          const matchedExplicitOpen =
            state.pendingSessionOpen !== undefined && msg.session === state.pendingSessionOpen
          state.pendingSessionOpen = undefined
          state.remoteSession = msg.session
          state.remoteGen = msg.gen
          if (msg.session === null || msg.session !== prevSession || matchedExplicitOpen) {
            for (const [forkId, fork] of state.openBtwForks) {
              if (fork.session !== msg.session) state.openBtwForks.delete(forkId)
            }
          }
        }
        return
      }

      if (msg.t === 'target') {
        const prevSession = state.remoteSession
        const matchedExplicitOpen =
          state.pendingSessionOpen !== undefined && msg.session === state.pendingSessionOpen
        state.pendingSessionOpen = undefined
        state.remoteSession = msg.session
        state.remoteGen = msg.gen
        if (msg.session === null || msg.session !== prevSession || matchedExplicitOpen) {
          for (const [forkId, fork] of state.openBtwForks) {
            if (fork.session !== msg.session) state.openBtwForks.delete(forkId)
          }
        }
      } else if (msg.t === 'resumed') {
        state.remoteGen = msg.gen
      } else if (msg.t === 'detached') {
        state.remoteGen = null
      } else if (msg.t === 'target.context') {
        const stamped = stampWorkContextRemote(msg.context, state.targetNodeId, state.nodeName)
        state.lastContext = stamped
        state.conn.link.send({ t: 'target.context', context: stamped })
        return
      } else if (msg.t === 'ev' && msg.event.kind === 'session.state') {
        const data = msg.event.data
        const fallbackOrigin: WorkOrigin = {
          nodeId: state.targetNodeId,
          nodeName: state.nodeName,
          dataLocation: state.lastContext?.origin.dataLocation ?? '',
          serviceInstance: state.lastContext?.origin.serviceInstance ?? '',
          isRemote: true,
        }
        const stampedSessions = data.sessions.map((row) => ({
          ...row,
          origin: stampOriginRemote(row.origin ?? fallbackOrigin, state.targetNodeId, state.nodeName),
        }))
        state.conn.link.send({
          ...msg,
          event: {
            ...msg.event,
            data: {
              ...data,
              sessions: stampedSessions,
            },
          },
        } as unknown as Wire)
        return
      } else if (msg.t === 'question.request') {
        state.openQuestionIds.add(msg.question.requestId)
      } else if (msg.t === 'question.settled') {
        state.openQuestionIds.delete(msg.requestId)
      } else if (msg.t === 'ev' && msg.event.kind === 'btw.state') {
        const btwData = msg.event.data
        const fork = state.openBtwForks.get(btwData.forkId)
        if (fork !== undefined) {
          const isCurrentTurn =
            msg.event.session === fork.session && btwData.requestId === fork.activeRequestId
          if (
            isCurrentTurn &&
            (btwData.state === 'thinking' ||
              btwData.state === 'streaming' ||
              btwData.state === 'completed')
          ) {
            fork.previous = undefined
            for (const id of [...state.openBtwForks.keys()]) {
              if (id !== btwData.forkId) state.openBtwForks.delete(id)
            }
          }
          if (
            isCurrentTurn &&
            btwData.state === 'streaming' &&
            btwData.delta !== undefined &&
            btwData.delta.trim() !== ''
          ) {
            fork.hasStreamedToken = true
          } else if (
            isCurrentTurn &&
            (btwData.state === 'completed' ||
              btwData.state === 'cancelled' ||
              btwData.state === 'failed')
          ) {
            if (
              btwData.state === 'completed' ||
              (btwData.beforeFirstToken !== true && fork.hasStreamedToken)
            ) {
              fork.hasCommittedTurn = true
            }
            fork.activeRequestId = undefined
            fork.hasStreamedToken = false
          }
          const droppedUncommittedFirstTurn =
            (btwData.state === 'failed' || btwData.state === 'cancelled') &&
            btwData.beforeFirstToken === true &&
            !fork.hasCommittedTurn &&
            fork.activeRequestId === undefined
          if (
            btwData.forkTerminated === true ||
            (btwData.requestId === '' && btwData.state === 'failed')
          ) {
            if (
              fork.previous !== undefined &&
              msg.event.session === fork.previous.session &&
              fork.session !== msg.event.session
            ) {
              fork.previous = undefined
            } else {
              state.openBtwForks.delete(btwData.forkId)
            }
          } else if (droppedUncommittedFirstTurn) {
            if (fork.previous !== undefined) {
              state.openBtwForks.set(btwData.forkId, {
                forkId: btwData.forkId,
                session: fork.previous.session,
                hasStreamedToken: false,
                hasCommittedTurn: fork.previous.hasCommittedTurn,
              })
            } else {
              state.openBtwForks.delete(btwData.forkId)
            }
          }
        }
      }

      state.conn.link.send(msg as unknown as Wire)
    })

    streamLink.onClose((err) => {
      if (state.epoch !== epoch) return
      if (state.streamLink === streamLink) state.streamLink = undefined
      if (state.pendingStreamLink === streamLink) {
        state.pendingStreamLink = undefined
        clearReattachWelcomeTimer(state)
      }
      if (state.attached) settleOpenRemoteQuestions(state)

      const firstClose = state.onFirstClose
      if (firstClose !== undefined) {
        state.onFirstWelcome = undefined
        state.onFirstClose = undefined
        firstClose(state.lastRemoteLine ?? err?.message ?? '远端连接已断开')
        return
      }

      if (state.closingManually || !state.attached || state.conn.link.closed || ctx.stopped) return
      const peerState = ctx.cluster.getPeer(state.targetNodeId)?.state
      const nextStatus: 'reconnecting' | 'offline' =
        peerState === 'offline' || peerState === 'attention' ? 'offline' : 'reconnecting'
      emitTargetStatus(
        state,
        nextStatus,
        nextStatus === 'offline'
          ? `节点「${state.nodeName}」已离线，等待恢复后自动接回`
          : `与节点「${state.nodeName}」的会话通道中断，正在重连`,
      )
      if (peerState === 'online') {
        scheduleReattachRetry(state, epoch)
      }
    })
  }

  const reattachRemoteStream = async (state: RemoteConnState): Promise<void> => {
    if (state.reattaching || state.closingManually || !state.attached || state.conn.link.closed || ctx.stopped) return
    if (state.streamLink !== undefined && !state.streamLink.closed) return
    if (state.pendingStreamLink !== undefined && !state.pendingStreamLink.closed) return
    clearReattachTimer(state)
    clearReattachWelcomeTimer(state)
    const targetNodeId = state.targetNodeId
    const epoch = state.epoch
    state.reattaching = true
    try {
      const opened = await ctx.router.openStream(targetNodeId, 'client')
      if (!opened.ok) {
        scheduleReattachRetry(state, epoch)
        return
      }
      if (state.closingManually || !state.attached || state.conn.link.closed || state.epoch !== epoch || ctx.stopped) {
        opened.link.close()
        return
      }
      // reattach 完成 welcome 前不把流暴露给 handleClientMessage，避免旧 gen 竞态。
      bindRemoteStream(state, opened.link, epoch, { promoteOnWelcome: true })
      const explicitWorkspace = state.remoteWorkspace
      const hello = buildSanitizedRemoteHello(state.helloBase, {
        cwd: explicitWorkspace ?? '',
        ...(explicitWorkspace === undefined ? {} : { workspace: explicitWorkspace }),
        ...(state.remoteSession === null ? {} : { session: state.remoteSession }),
        reattach: true,
      })
      const sent = opened.link.send(hello as unknown as Wire)
      if (!sent) {
        if (state.pendingStreamLink === opened.link) state.pendingStreamLink = undefined
        clearReattachWelcomeTimer(state)
        opened.link.close()
        scheduleReattachRetry(state, epoch)
        return
      }
      if (state.pendingStreamLink === opened.link && !opened.link.closed) {
        const welcomeTimer = setTimeout(() => {
          if (state.reattachWelcomeTimer === welcomeTimer) state.reattachWelcomeTimer = undefined
          if (state.closingManually || !state.attached || state.epoch !== epoch || ctx.stopped) return
          if (state.pendingStreamLink !== opened.link) return
          state.pendingStreamLink = undefined
          opened.link.close()
          scheduleReattachRetry(state, epoch)
        }, reattachWelcomeTimeoutMs)
        welcomeTimer.unref?.()
        state.reattachWelcomeTimer = welcomeTimer
      }
    } finally {
      state.reattaching = false
    }
  }

  const closeRemoteState = (state: RemoteConnState): void => {
    state.closingManually = true
    state.attached = false
    state.epoch += 1
    clearReattachTimer(state)
    clearReattachWelcomeTimer(state)
    state.onFirstWelcome = undefined
    state.onFirstClose = undefined
    settleOpenRemoteQuestions(state)
    const streamLink = state.streamLink
    const pendingStreamLink = state.pendingStreamLink
    state.streamLink = undefined
    state.pendingStreamLink = undefined
    if (streamLink !== undefined && !streamLink.closed) {
      try {
        streamLink.send({ t: 'bye', why: '客户端切换或断开' } as unknown as Wire)
      } catch { /* 关闭中忽略写失败。 */ }
      streamLink.close()
    }
    if (pendingStreamLink !== undefined && pendingStreamLink !== streamLink && !pendingStreamLink.closed) {
      pendingStreamLink.close()
    }
    if (remoteStates.get(state.conn.id) === state) {
      remoteStates.delete(state.conn.id)
    }
  }

  const resolveAcrossPeers = async (
    query: string,
    isCancelled: () => boolean,
  ): Promise<
    | { readonly kind: 'none' }
    | { readonly kind: 'matched'; readonly nodeId: ClusterNodeId }
    | { readonly kind: 'ambiguous'; readonly resolution: Extract<ResumeResolution, { status: 'ambiguous' }> }
  > => {
    await waitForConnectingPeersToSettle(isCancelled)
    if (isCancelled() || ctx.stopped) return { kind: 'none' }

    const onlinePeers = ctx.cluster.getProjection().peers.filter((peer) => peer.state === 'online')
    if (onlinePeers.length === 0) return { kind: 'none' }

    const settled = await Promise.allSettled(
      onlinePeers.map(async (peer) => ({
        peer,
        res: await ctx.router.callRpc<{ readonly resolution: ResumeResolution; readonly at?: number }>(
          peer.nodeId,
          'session.resolve',
          { query },
          resolvePeerTimeoutMs,
        ),
      })),
    )

    const matchedPeers: { readonly nodeId: ClusterNodeId; readonly resolution: ResumeResolution }[] = []
    const candidates: ResumeCandidate[] = []

    for (const entry of settled) {
      if (entry.status !== 'fulfilled') continue
      const { peer, res } = entry.value
      if (!res.ok) continue
      const resolution = res.result.resolution
      const peerName = peerNameOf(peer.nodeId, peer)
      const stamped = stampResumeRemote(resolution, peer.nodeId, peerName)
      if (stamped.status === 'missing') continue
      matchedPeers.push({ nodeId: peer.nodeId, resolution: stamped })
      if (stamped.status === 'matched' || stamped.status === 'archived') {
        candidates.push({
          id: stamped.session,
          at: typeof res.result.at === 'number' && Number.isFinite(res.result.at) ? res.result.at : 0,
          archived: stamped.status === 'archived' || ('archived' in stamped && stamped.archived),
          ...(stamped.title === undefined ? {} : { title: stamped.title }),
          ...(stamped.origin === undefined ? {} : { origin: stamped.origin }),
        })
      } else if (stamped.status === 'ambiguous') {
        candidates.push(...stamped.candidates)
      }
    }

    if (candidates.length === 0) return { kind: 'none' }
    if (
      candidates.length === 1
      && matchedPeers.length === 1
      && matchedPeers[0]!.resolution.status !== 'ambiguous'
    ) {
      return { kind: 'matched', nodeId: matchedPeers[0]!.nodeId }
    }
    return {
      kind: 'ambiguous',
      resolution: { status: 'ambiguous', query, candidates },
    }
  }

  const unsubPeerState = ctx.cluster.onPeerState(
    (nodeId: ClusterNodeId, peerState: ClusterPeerConnectionState, peer: ClusterPeerStatus) => {
      for (const state of remoteStates.values()) {
        if (state.targetNodeId !== nodeId || state.closingManually || !state.attached) continue
        state.nodeName = peerNameOf(nodeId, peer)
        if (peerState === 'online') {
          state.reattachAttempt = 0
          clearReattachTimer(state)
          if (state.streamLink === undefined && state.pendingStreamLink === undefined) {
            void reattachRemoteStream(state)
          }
          continue
        }
        clearReattachTimer(state)
        clearReattachWelcomeTimer(state)
        const nextStatus: 'reconnecting' | 'offline' =
          peerState === 'offline' || peerState === 'attention' ? 'offline' : 'reconnecting'
        emitTargetStatus(
          state,
          nextStatus,
          nextStatus === 'offline'
            ? `节点「${state.nodeName}」已离线`
            : `节点「${state.nodeName}」重连中`,
        )
      }
    },
  )

  const unsubPeerReplaced = ctx.cluster.onPeerConnectionReplaced(
    (nodeId: ClusterNodeId, peer: ClusterPeerStatus) => {
      for (const state of remoteStates.values()) {
        if (state.targetNodeId !== nodeId || state.closingManually || !state.attached) continue
        state.nodeName = peerNameOf(nodeId, peer)
        state.reattachAttempt = 0
        clearReattachTimer(state)
        clearReattachWelcomeTimer(state)
        if (state.streamLink !== undefined && !state.streamLink.closed) {
          state.streamLink.close()
        }
        if (state.pendingStreamLink !== undefined && !state.pendingStreamLink.closed) {
          state.pendingStreamLink.close()
        }
        if (peer.state === 'online') {
          void reattachRemoteStream(state)
        }
      }
    },
  )

  const handleWorkspaceList = async (
    conn: ClientConn,
    message: Extract<ClientToManager, { t: 'workspace.list' }>,
  ): Promise<void> => {
    const target = normalizeRemoteNode(message.nodeId)
    if (target === undefined) {
      const workspaces = listNodeWorkspaces(ctx.options.magic, ctx.store)
      conn.link.send({
        t: 'workspace.list.result',
        requestId: message.requestId,
        ...(selfNodeId() === undefined ? {} : { nodeId: selfNodeId()! }),
        ok: true,
        workspaces,
      })
      return
    }
    const res = await ctx.router.callRpc<{ readonly workspaces: readonly WorkspaceCandidate[] }>(
      target,
      'workspace.list',
      {},
    )
    if (conn.link.closed) return
    conn.link.send(
      res.ok
        ? { t: 'workspace.list.result', requestId: message.requestId, nodeId: target, ok: true, workspaces: res.result.workspaces }
        : { t: 'workspace.list.result', requestId: message.requestId, nodeId: target, ok: false, error: res.error },
    )
  }

  const handleWorkspaceValidate = async (
    conn: ClientConn,
    message: Extract<ClientToManager, { t: 'workspace.validate' }>,
  ): Promise<void> => {
    const target = normalizeRemoteNode(message.nodeId)
    if (target === undefined) {
      const check = validateTargetWorkspace(ctx.options.magic, message.path, conn.cwd)
      conn.link.send(
        check.ok
          ? {
              t: 'workspace.validate.result',
              requestId: message.requestId,
              ...(selfNodeId() === undefined ? {} : { nodeId: selfNodeId()! }),
              ok: true,
              resolvedPath: check.resolvedPath,
              ...(check.gitRepo === undefined ? {} : { gitRepo: check.gitRepo }),
            }
          : {
              t: 'workspace.validate.result',
              requestId: message.requestId,
              ...(selfNodeId() === undefined ? {} : { nodeId: selfNodeId()! }),
              ok: false,
              error: check.error,
            },
      )
      return
    }
    const res = await ctx.router.callRpc<{ readonly ok: true; readonly resolvedPath: string; readonly gitRepo?: string }>(
      target,
      'workspace.validate',
      { path: message.path },
    )
    if (conn.link.closed) return
    conn.link.send(
      res.ok
        ? {
            t: 'workspace.validate.result',
            requestId: message.requestId,
            nodeId: target,
            ok: true,
            resolvedPath: res.result.resolvedPath,
            ...(res.result.gitRepo === undefined ? {} : { gitRepo: res.result.gitRepo }),
          }
        : { t: 'workspace.validate.result', requestId: message.requestId, nodeId: target, ok: false, error: res.error },
    )
  }

  const executeTargetSwitch = async (
    conn: ClientConn,
    message: Extract<ClientToManager, { t: 'target.switch' }>,
  ): Promise<void> => {
    if (conn.link.closed) return
    const failSwitch = (error: string) => {
      if (!conn.link.closed) {
        conn.link.send({ t: 'target.switched', requestId: message.requestId, ok: false, error })
      }
    }

    const targetNode = normalizeRemoteNode(message.nodeId)
    if (targetNode === undefined) {
      const prevRemote = remoteStates.get(conn.id)
      let committed = false
      let flushed = false
      const capturedAttachFrames: Wire[] = []
      let restoringSend: ((wire: Wire) => boolean) | undefined
      const restoreLinkSend = (): void => {
        if (restoringSend !== undefined) {
          ;(conn.link as { send: (wire: Wire) => boolean }).send = restoringSend
          restoringSend = undefined
        }
      }
      const resolveBoundTarget = (): { readonly gen: number | null; readonly session: string | null } | undefined => {
        if (conn.target !== undefined) {
          return { gen: conn.target.run.gen, session: conn.target.run.session }
        }
        for (let i = capturedAttachFrames.length - 1; i >= 0; i -= 1) {
          const frame = capturedAttachFrames[i]!
          if (frame.t === 'target') {
            return { gen: frame.gen, session: frame.session }
          }
        }
        if (conn.selectedSession !== null) {
          return { gen: null, session: conn.selectedSession }
        }
        return undefined
      }
      const flushLocalSwitched = (context: WorkContextSnapshot): void => {
        restoreLinkSend()
        const boundTarget = resolveBoundTarget()
        if (!conn.link.closed) {
          conn.link.send({
            t: 'target.switched',
            requestId: message.requestId,
            ok: true,
            context,
            ...(boundTarget === undefined ? {} : { target: boundTarget }),
          })
          conn.link.send({ t: 'target.context', context })
          for (const frame of capturedAttachFrames) {
            if (!conn.link.closed) conn.link.send(frame)
          }
          if (!conn.link.closed) {
            conn.link.send({ t: 'runs', revision: ctx.currentRevision(), rows: ctx.runsView() })
          }
        }
        capturedAttachFrames.length = 0
      }

      try {
        const switched = await ctx.switchLocalTarget(conn, {
          ...(message.workspace === undefined ? {} : { workspace: message.workspace }),
          ...(message.session === undefined ? {} : { session: message.session }),
          ...(message.environment === undefined ? {} : { environment: message.environment }),
          onBeforeAttach: () => {
            committed = true
            ctx.connections.markTargetSwitched(conn)
            if (prevRemote !== undefined) closeRemoteState(prevRemote)
            else ctx.detachForSwitch(conn)
            // 暂存本拍同步 retarget / spawnFresh 写入的新目标帧（target / line / question），
            // 在 onAfterAttach 中把 boundTarget 原子附带在 target.switched 上，再按严格因果序冲刷。
            if (!conn.link.closed && restoringSend === undefined) {
              restoringSend = conn.link.send
              ;(conn.link as { send: (wire: Wire) => boolean }).send = (wire: Wire): boolean => {
                if (conn.link.closed) return false
                capturedAttachFrames.push(wire)
                return true
              }
            }
          },
          onAfterAttach: (context) => {
            flushed = true
            flushLocalSwitched(context)
          },
        })
        if (!switched.ok) {
          restoreLinkSend()
          if (!committed) failSwitch(switched.error)
          return
        }
        if (!committed) {
          ctx.connections.markTargetSwitched(conn)
          if (prevRemote !== undefined) closeRemoteState(prevRemote)
        }
        if (!flushed) {
          flushLocalSwitched(switched.context)
        }
      } finally {
        restoreLinkSend()
      }
      return
    }

    const deadline = Date.now() + switchTimeoutMs
    const remainingMs = (): number => deadline - Date.now()

    const waitBudget = Math.min(coldStartPeerWaitMs, remainingMs())
    if (waitBudget <= 0) {
      failSwitch('切换远端目标超时')
      return
    }
    const peer = await waitForPeerOnline(
      targetNode,
      () => conn.link.closed || remainingMs() <= 0,
      waitBudget,
    )
    if (conn.link.closed) return
    if (peer === undefined || peer.state !== 'online') {
      if (remainingMs() <= 0 && peer !== undefined) {
        failSwitch('切换远端目标超时')
        return
      }
      failSwitch(peer === undefined ? `未知目标节点：${targetNode}` : `目标节点「${peerNameOf(targetNode, peer)}」当前不在线（${peer.state}）`)
      return
    }

    let validatedPath = message.workspace
    if (validatedPath !== undefined) {
      const validateBudget = remainingMs()
      if (validateBudget <= 0) {
        failSwitch('切换远端目标超时')
        return
      }
      const check = await ctx.router.callRpc<{ readonly resolvedPath: string }>(
        targetNode,
        'workspace.validate',
        { path: validatedPath },
        validateBudget,
      )
      if (conn.link.closed) return
      if (!check.ok) {
        failSwitch(check.code === 'TIMEOUT' ? '切换远端目标超时' : check.error)
        return
      }
      validatedPath = check.result.resolvedPath
    }

    const openBudget = remainingMs()
    if (openBudget <= 0) {
      failSwitch('切换远端目标超时')
      return
    }
    const opened = await ctx.router.openStream(targetNode, 'client', undefined, openBudget)
    if (!opened.ok) {
      failSwitch(opened.code === 'TIMEOUT' ? '切换远端目标超时' : opened.error)
      return
    }
    if (conn.link.closed || remainingMs() <= 0) {
      opened.link.close()
      if (!conn.link.closed) failSwitch('切换远端目标超时')
      return
    }

    // 原子切换：先暂存新目标并在新流上等待 welcome 成功后再拆除旧目标，失败绝不搁浅用户。
    const nodeName = peerNameOf(targetNode, peer)
    const helloBase: Extract<ClientToManager, { t: 'hello' }> = {
      t: 'hello',
      role: 'client',
      protocol: ctx.identity.protocol,
      version: ctx.identity.version,
      source: conn.source ?? ctx.identity.source,
      cwd: validatedPath ?? '',
      ...(validatedPath === undefined ? {} : { workspace: validatedPath }),
      ...(conn.switch === undefined ? {} : { switch: conn.switch }),
    }
    const nextState: RemoteConnState = {
      conn,
      targetNodeId: targetNode,
      nodeName,
      helloBase,
      ...(validatedPath === undefined ? {} : { remoteWorkspace: validatedPath }),
      remoteSession: message.session ?? null,
      remoteGen: null,
      status: 'online',
      initialWelcomeSent: false,
      attached: false,
      reattaching: false,
      reattachAttempt: 0,
      closingManually: false,
      epoch: 1,
      openQuestionIds: new Set(),
      openBtwForks: new Map(),
    }

    const welcomeBudget = remainingMs()
    if (welcomeBudget <= 0) {
      opened.link.close()
      failSwitch('切换远端目标超时')
      return
    }

    let cancelWelcomeWait: ((error: string) => void) | undefined
    const welcomePromise = new Promise<
      | { readonly ok: true; readonly welcome: Extract<ManagerToClient, { t: 'welcome' }> }
      | { readonly ok: false; readonly error: string }
    >((resolve) => {
      let settled = false
      const finish = (
        res:
          | { readonly ok: true; readonly welcome: Extract<ManagerToClient, { t: 'welcome' }> }
          | { readonly ok: false; readonly error: string },
      ): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        nextState.onFirstWelcome = undefined
        nextState.onFirstClose = undefined
        resolve(res)
      }
      cancelWelcomeWait = (error) => finish({ ok: false, error })
      const timer = setTimeout(() => {
        finish({ ok: false, error: '切换远端目标超时' })
      }, welcomeBudget)
      timer.unref?.()
      nextState.onFirstWelcome = (welcome) => {
        if (welcome.refuse !== undefined) {
          finish({ ok: false, error: welcome.refuse })
          return
        }
        if (conn.link.closed) {
          finish({ ok: false, error: '客户端已断开' })
          return
        }
        if (remainingMs() <= 0) {
          finish({ ok: false, error: '切换远端目标超时' })
          return
        }

        // welcome 已确认有效：同步提交切换（拆除旧目标 → 挂入新目标 → 下发 switched）。
        ctx.connections.markTargetSwitched(conn)
        const prevRemote = remoteStates.get(conn.id)
        if (prevRemote !== undefined) {
          closeRemoteState(prevRemote)
        } else {
          ctx.detachForSwitch(conn)
        }
        nextState.attached = true
        remoteStates.set(conn.id, nextState)

        const context: WorkContextSnapshot = welcome.workContext ?? {
          origin: {
            nodeId: targetNode,
            nodeName,
            dataLocation: welcome.base,
            serviceInstance: welcome.identity.serviceInstance,
            isRemote: true,
          },
          workspace: validatedPath === undefined ? [] : [validatedPath],
          projectRules: [],
        }
        nextState.lastContext = context
        const remoteBoundTarget =
          nextState.remoteGen !== null || nextState.remoteSession !== null
            ? { gen: nextState.remoteGen, session: nextState.remoteSession }
            : undefined
        conn.link.send({
          t: 'target.switched',
          requestId: message.requestId,
          ok: true,
          context,
          ...(remoteBoundTarget === undefined ? {} : { target: remoteBoundTarget }),
        })
        conn.link.send({ t: 'target.context', context })
        conn.link.send({ t: 'target.status', nodeId: targetNode, nodeName, state: 'online' })
        conn.link.send({ t: 'runs', revision: welcome.revision, rows: welcome.runs })
        if (welcome.resume !== undefined && welcome.resume.status !== 'matched') {
          conn.link.send({ t: 'target', gen: null, session: null })
          if (welcome.resume.status === 'ambiguous') {
            conn.link.send({ t: 'line', text: `前缀 ${welcome.resume.query} 匹配到多条会话` })
          } else {
            conn.link.send({ t: 'line', text: `未能直接恢复会话：${welcome.resume.query}` })
          }
        }
        finish({ ok: true, welcome })
      }
      nextState.onFirstClose = (why) => {
        finish({ ok: false, error: why })
      }
    })

    bindRemoteStream(nextState, opened.link, nextState.epoch, { promoteOnWelcome: true })
    const sent = opened.link.send(
      buildSanitizedRemoteHello(helloBase, {
        cwd: validatedPath ?? '',
        ...(validatedPath === undefined ? {} : { workspace: validatedPath }),
        ...(message.session === undefined ? {} : { session: message.session }),
        ...(message.mode === 'resume' ? { reattach: false } : {}),
      }) as unknown as Wire,
    )
    if (!sent) {
      cancelWelcomeWait?.('发送远端握手失败')
    }

    const outcome = await welcomePromise
    if (!outcome.ok) {
      closeRemoteState(nextState)
      failSwitch(outcome.error)
      return
    }
  }

  const handleTargetSwitch = (
    conn: ClientConn,
    message: Extract<ClientToManager, { t: 'target.switch' }>,
  ): Promise<void> => {
    const prev = switchQueues.get(conn.id) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(() => executeTargetSwitch(conn, message))
    const tracked = next.finally(() => {
      if (switchQueues.get(conn.id) === tracked) {
        switchQueues.delete(conn.id)
      }
    })
    switchQueues.set(conn.id, tracked)
    return tracked
  }

  return {
    isRemoteTargeted: (connId) => remoteStates.has(connId),

    async handlePreClientHello(link, message): Promise<PreClientHelloResult> {
      if (ctx.stopped) {
        link.send({ t: 'line', text: 'Magic Code 正在退出' })
        link.close()
        return { action: 'intercepted' }
      }
      if (
        message.protocol !== ctx.identity.protocol
        || message.source !== ctx.identity.source
      ) {
        ctx.diagnosticLog.write('warn', 'client.refused', { ...ctx.identity, reason: 'identity-mismatch' })
        link.send({
          t: 'line',
          text: message.protocol !== ctx.identity.protocol
            ? 'App 与终端协议不兼容，请升级组件后重试'
            : 'App 与终端来源不同，请退出原版后重试',
        })
        link.close()
        return { action: 'intercepted' }
      }

      let targetNodeId = normalizeRemoteNode(message.nodeId)
      if (targetNodeId === undefined && message.nodeId === undefined && message.session !== undefined) {
        const localRaw = ctx.store.resolveSession(message.session)
        if (localRaw.status !== 'missing') {
          return { action: 'forward-local' }
        }
        const remoteResolved = await resolveAcrossPeers(message.session, () => link.closed)
        if (link.closed) return { action: 'intercepted' }
        if (remoteResolved.kind === 'none') {
          return { action: 'forward-local' }
        }
        if (remoteResolved.kind === 'ambiguous') {
          return { action: 'forward-local', overrideResume: remoteResolved.resolution }
        }
        targetNodeId = remoteResolved.nodeId
      }

      if (targetNodeId === undefined) {
        return { action: 'forward-local' }
      }

      const peer = await waitForPeerOnline(targetNodeId, () => link.closed)
      if (link.closed) return { action: 'intercepted' }
      if (peer === undefined || peer.state !== 'online') {
        sendWelcomeRefusal(
          link,
          peer === undefined
            ? `未知目标节点：${targetNodeId}`
            : `目标节点「${peerNameOf(targetNodeId, peer)}」当前不在线（${peer.state}）`,
        )
        return { action: 'intercepted' }
      }

      let validatedWorkspace = message.workspace
      if (validatedWorkspace !== undefined) {
        const check = await ctx.router.callRpc<{ readonly resolvedPath: string }>(
          targetNodeId,
          'workspace.validate',
          { path: validatedWorkspace },
        )
        if (link.closed) return { action: 'intercepted' }
        if (!check.ok) {
          sendWelcomeRefusal(link, `工作区不可用：${check.error}`)
          return { action: 'intercepted' }
        }
        validatedWorkspace = check.result.resolvedPath
      }

      const opened = await ctx.router.openStream(targetNodeId, 'client')
      if (!opened.ok) {
        sendWelcomeRefusal(link, `连接远端节点失败：${opened.error}`)
        return { action: 'intercepted' }
      }
      if (link.closed) {
        opened.link.close()
        return { action: 'intercepted' }
      }

      // 保留 Entry 本地原始 cwd/localCwd 与 localEnvironment（绝不转发到远端节点，仅留作本地回切兜底）。
      const conn = ctx.connections.create({
        link: link as unknown as Link<ClientToManager>,
        selectedSession: null,
        cwd: message.cwd,
        localCwd: message.cwd,
        switch: message.switch,
        source: message.source,
      })
      if (message.environment !== undefined) {
        ctx.connections.updateEnvironment(conn, message.environment)
      }
      const nodeName = peerNameOf(targetNodeId, peer)
      const state: RemoteConnState = {
        conn,
        targetNodeId,
        nodeName,
        helloBase: message,
        ...(validatedWorkspace === undefined ? {} : { remoteWorkspace: validatedWorkspace }),
        remoteSession: null,
        remoteGen: null,
        status: 'online',
        initialWelcomeSent: false,
        attached: true,
        reattaching: false,
        reattachAttempt: 0,
        closingManually: false,
        epoch: 1,
        openQuestionIds: new Set(),
        openBtwForks: new Map(),
      }
      remoteStates.set(conn.id, state)
      ctx.connections.accept(conn)

      let cancelInitialWelcome: ((error: string) => void) | undefined
      const welcomePromise = new Promise<
        | { readonly ok: true; readonly welcome: Extract<ManagerToClient, { t: 'welcome' }> }
        | { readonly ok: false; readonly error: string }
      >((resolve) => {
        let settled = false
        const finish = (
          res:
            | { readonly ok: true; readonly welcome: Extract<ManagerToClient, { t: 'welcome' }> }
            | { readonly ok: false; readonly error: string },
        ): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          state.onFirstWelcome = undefined
          state.onFirstClose = undefined
          resolve(res)
        }
        cancelInitialWelcome = (error) => finish({ ok: false, error })
        const timer = setTimeout(() => {
          finish({ ok: false, error: '等待远端握手响应超时' })
        }, switchTimeoutMs)
        timer.unref?.()
        state.onFirstWelcome = (welcome) => {
          if (welcome.refuse !== undefined) {
            finish({ ok: false, error: welcome.refuse })
            return
          }
          if (!link.closed) {
            link.send(welcome as unknown as Wire)
            link.send({ t: 'target.status', nodeId: targetNodeId, nodeName, state: 'online' })
          }
          finish({ ok: true, welcome })
        }
        state.onFirstClose = (why) => {
          finish({ ok: false, error: why })
        }
      })

      bindRemoteStream(state, opened.link, state.epoch, { promoteOnWelcome: true })
      const sent = opened.link.send(
        buildSanitizedRemoteHello(message, {
          cwd: validatedWorkspace ?? '',
          ...(validatedWorkspace === undefined ? {} : { workspace: validatedWorkspace }),
          ...(message.session === undefined ? {} : { session: message.session }),
          ...(message.reattach === undefined ? {} : { reattach: message.reattach }),
        }) as unknown as Wire,
      )
      if (!sent) {
        cancelInitialWelcome?.('发送远端握手失败')
      }

      const outcome = await welcomePromise
      if (!outcome.ok) {
        closeRemoteState(state)
        sendWelcomeRefusal(link, outcome.error)
        ctx.connections.dropClient(conn.id)
        return { action: 'intercepted' }
      }
      return { action: 'remote-attached', conn }
    },

    async handleClientMessage(conn, message): Promise<boolean> {
      if (message.t === 'workspace.list') {
        await handleWorkspaceList(conn, message)
        return true
      }
      if (message.t === 'workspace.validate') {
        await handleWorkspaceValidate(conn, message)
        return true
      }
      if (message.t === 'target.switch') {
        await handleTargetSwitch(conn, message)
        return true
      }
      if (message.t === 'cluster.read' || message.t === 'cluster.action') {
        return false
      }
      if (message.t === 'cmd' && message.cmd.type === 'prefs.set') {
        return false
      }
      if (message.t === 'bye') {
        const state = remoteStates.get(conn.id)
        if (state !== undefined) closeRemoteState(state)
        return false
      }

      const state = remoteStates.get(conn.id)
      if (state === undefined) return false

      if (state.streamLink === undefined || state.streamLink.closed) {
        const reason = `远端节点「${state.nodeName}」当前处于${state.status === 'offline' ? '离线' : '重连中'}状态，暂无法发送请求`
        if (message.t === 'cmd' && (message.cmd.type === 'input.submit' || message.cmd.type === 'collaboration.input')) {
          const input = message.cmd.type === 'input.submit' ? message.cmd : message.cmd.input
          emitOfflineInputSettled(conn, state.remoteSession ?? '', input.ref, reason)
          return true
        }
        if (message.t === 'cmd' && message.cmd.type === 'btw.ask') {
          emitRemoteBtwFailed(conn, message.cmd.session, message.cmd.forkId, message.cmd.requestId, true, reason)
          return true
        }
        if (message.t === 'cmd' && message.cmd.type === 'btw.close') {
          state.openBtwForks.delete(message.cmd.forkId)
          return true
        }
        conn.link.send({ t: 'line', text: reason })
        return true
      }

      if (message.t === 'cmd') {
        if (message.cmd.type === 'btw.ask') {
          const existing = state.openBtwForks.get(message.cmd.forkId)
          if (
            existing !== undefined &&
            existing.activeRequestId !== undefined &&
            existing.activeRequestId === message.cmd.requestId
          ) {
            emitRemoteBtwFailed(
              conn,
              message.cmd.session,
              message.cmd.forkId,
              message.cmd.requestId,
              true,
              '当前旁路视窗上一轮回答仍在生成中，请先按 Esc 停止后再追问',
            )
            return true
          }
        }
        // Entry → Worker 绝不透传本机 environment 或 prefs.set。
        const ok = state.streamLink.send({ t: 'cmd', gen: message.gen, cmd: message.cmd } as unknown as Wire)
        if (!ok) {
          const reason = `发送请求到远端节点「${state.nodeName}」失败，请检查连接状态或载荷大小后重试`
          if (message.cmd.type === 'input.submit' || message.cmd.type === 'collaboration.input') {
            const input = message.cmd.type === 'input.submit' ? message.cmd : message.cmd.input
            emitOfflineInputSettled(conn, state.remoteSession ?? '', input.ref, reason)
          } else if (message.cmd.type === 'btw.ask') {
            emitRemoteBtwFailed(conn, message.cmd.session, message.cmd.forkId, message.cmd.requestId, true, reason)
          } else {
            conn.link.send({ t: 'line', text: reason })
          }
        } else if (message.cmd.type === 'btw.close') {
          state.openBtwForks.delete(message.cmd.forkId)
        } else if (message.cmd.type === 'session.new') {
          state.openBtwForks.clear()
          state.pendingSessionOpen = undefined
        } else if (message.cmd.type === 'session.open') {
          state.pendingSessionOpen = message.cmd.session
        } else if (message.cmd.type === 'btw.ask') {
          const existing = state.openBtwForks.get(message.cmd.forkId)
          const isReentrantOnActiveFork =
            existing !== undefined &&
            existing.activeRequestId !== undefined &&
            existing.activeRequestId !== message.cmd.requestId
          if (!isReentrantOnActiveFork) {
            const previous =
              existing !== undefined && existing.session !== message.cmd.session
                ? existing.hasCommittedTurn
                  ? { session: existing.session, hasCommittedTurn: existing.hasCommittedTurn }
                  : existing.previous
                : undefined
            state.openBtwForks.set(message.cmd.forkId, {
              forkId: message.cmd.forkId,
              session: message.cmd.session,
              activeRequestId: message.cmd.requestId,
              hasStreamedToken: false,
              hasCommittedTurn:
                existing !== undefined && existing.session === message.cmd.session
                  ? existing.hasCommittedTurn
                  : false,
              ...(previous === undefined ? {} : { previous }),
            })
          }
        }
        return true
      }

      const ok = state.streamLink.send(message as unknown as Wire)
      if (!ok && !conn.link.closed) {
        conn.link.send({ t: 'line', text: `向远端节点「${state.nodeName}」发送控制消息失败` })
      }
      return true
    },

    unregisterLocalConn(connId: number): void {
      switchQueues.delete(connId)
      const state = remoteStates.get(connId)
      if (state !== undefined) closeRemoteState(state)
    },

    close(): void {
      unsubPeerState()
      unsubPeerReplaced()
      switchQueues.clear()
      for (const state of [...remoteStates.values()]) {
        closeRemoteState(state)
      }
    },
  }
}
