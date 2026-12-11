/**
 * Entry 侧跨节点无状态网关（U143）。
 *
 * 将本机 UDS 客户端连接（TUI / CLI / App 会话通道）按目标节点路由到本地执行者或
 * 远端 Peer 的 `'client'` 逻辑流：
 * - 维护每个局部客户端连接的逻辑目标（本地 vs `nodeId`），支持 `target.switch` 双向无停机切换；
 * - 无 `--node` 时并发查询在线对端解析远端会话（唯一自动接回 / 多端命中报 `ambiguous`）；
 * - 拦截并仅在 Entry 本机处理 `cluster.*`、`workspace.*` 与 `cmd: prefs.set`，彻底隔离 `environment` 与偏好；
 * - 对端掉线时保持本机 UDS 长连接并推送 `target.status` 降级态，恢复 `'online'` 后自动 `reattach` 接回。
 */

import type {
  ClientToManager,
  ClusterNodeId,
  ClusterPeerConnectionState,
  ClusterPeerStatus,
  ManagerToClient,
  ResumeCandidate,
  ResumeResolution,
  Wire,
  WorkContextSnapshot,
  WorkOrigin,
  WorkspaceCandidate,
} from '@magic/contracts'
import type { ClientConn } from './connections.ts'
import type { ManagerContext } from './manager/context.ts'
import type { Link } from './wire.ts'
import { listNodeWorkspaces, validateTargetWorkspace } from './work-context.ts'

const REMOTE_SWITCH_TIMEOUT_MS = 15_000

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
  streamLink?: Link<Wire>
  lastContext?: WorkContextSnapshot
  reattaching: boolean
  closingManually: boolean
  epoch: number
  openSecretQuestionIds: Set<string>
  onFirstWelcome?: (welcome: Extract<ManagerToClient, { t: 'welcome' }>) => void
  onFirstClose?: (why: string) => void
}

export function createClusterGateway(ctx: ManagerContext): ClusterGateway {
  const remoteStates = new Map<number, RemoteConnState>()

  const selfNodeId = (): ClusterNodeId | undefined => ctx.identity.nodeId ?? ctx.cluster.getSelfNodeId()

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
      readonly clearOpenRequest?: boolean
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
      ...(!overrides.clearOpenRequest && base.openRequest !== undefined ? { openRequest: base.openRequest } : {}),
      ...(overrides.workspace === undefined ? {} : { workspace: overrides.workspace }),
      ...(overrides.session === undefined ? {} : { session: overrides.session }),
      ...(overrides.reattach === undefined ? {} : { reattach: overrides.reattach }),
    }
    return copy as Extract<ClientToManager, { t: 'hello' }>
  }

  const settleOpenRemoteQuestions = (state: RemoteConnState): void => {
    if (state.openSecretQuestionIds.size === 0) return
    for (const requestId of state.openSecretQuestionIds) {
      if (!state.conn.link.closed) {
        state.conn.link.send({ t: 'question.settled', requestId })
      }
    }
    state.openSecretQuestionIds.clear()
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

  const bindRemoteStream = (
    state: RemoteConnState,
    streamLink: Link<Wire>,
    epoch: number,
  ): void => {
    state.streamLink = streamLink

    streamLink.onMessage((raw) => {
      if (state.closingManually || state.epoch !== epoch || state.conn.link.closed) return
      const msg = raw as ManagerToClient
      if (msg.t === 'ev' && msg.event.kind === 'prefs.state') return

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
          state.initialWelcomeSent = true
          firstWelcome(welcome)
          return
        }

        // 重连恢复（reattach）：不重复下发 welcome，改为推送状态恢复 + target.context + runs。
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

      if (msg.t === 'target') {
        state.remoteSession = msg.session
        state.remoteGen = msg.gen
      } else if (msg.t === 'resumed') {
        state.remoteGen = msg.gen
      } else if (msg.t === 'detached') {
        state.remoteGen = null
      } else if (msg.t === 'target.context') {
        const stamped = stampWorkContextRemote(msg.context, state.targetNodeId, state.nodeName)
        state.lastContext = stamped
        state.conn.link.send({ t: 'target.context', context: stamped })
        return
      } else if (msg.t === 'question.request' && msg.question.kind === 'secret-auth') {
        state.openSecretQuestionIds.add(msg.question.requestId)
      } else if (msg.t === 'question.settled') {
        state.openSecretQuestionIds.delete(msg.requestId)
      }

      state.conn.link.send(msg as unknown as Wire)
    })

    streamLink.onClose((err) => {
      if (state.epoch !== epoch) return
      if (state.streamLink === streamLink) state.streamLink = undefined
      settleOpenRemoteQuestions(state)

      const firstClose = state.onFirstClose
      if (firstClose !== undefined) {
        state.onFirstWelcome = undefined
        state.onFirstClose = undefined
        firstClose(err?.message ?? '远端连接已断开')
        return
      }

      if (state.closingManually || state.conn.link.closed || ctx.stopped) return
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
    })
  }

  const reattachRemoteStream = async (state: RemoteConnState): Promise<void> => {
    if (state.reattaching || state.closingManually || state.conn.link.closed || ctx.stopped) return
    if (state.streamLink !== undefined && !state.streamLink.closed) return
    const targetNodeId = state.targetNodeId
    const epoch = state.epoch
    state.reattaching = true
    try {
      const opened = await ctx.router.openStream(targetNodeId, 'client')
      if (!opened.ok) return
      if (state.closingManually || state.conn.link.closed || state.epoch !== epoch || ctx.stopped) {
        opened.link.close()
        return
      }
      bindRemoteStream(state, opened.link, epoch)
      const workspace = state.remoteWorkspace ?? state.lastContext?.workspace[0]
      const hello = buildSanitizedRemoteHello(state.helloBase, {
        cwd: workspace ?? state.helloBase.cwd,
        ...(workspace === undefined ? {} : { workspace }),
        ...(state.remoteSession === null ? {} : { session: state.remoteSession }),
        reattach: true,
        clearOpenRequest: true,
      })
      opened.link.send(hello as unknown as Wire)
    } finally {
      state.reattaching = false
    }
  }

  const closeRemoteState = (state: RemoteConnState): void => {
    state.closingManually = true
    state.epoch += 1
    state.onFirstWelcome = undefined
    state.onFirstClose = undefined
    settleOpenRemoteQuestions(state)
    const streamLink = state.streamLink
    state.streamLink = undefined
    if (streamLink !== undefined && !streamLink.closed) {
      try {
        streamLink.send({ t: 'bye', why: '客户端切换或断开' } as unknown as Wire)
      } catch { /* 关闭中忽略写失败。 */ }
      streamLink.close()
    }
    remoteStates.delete(state.conn.id)
  }

  const resolveAcrossPeers = async (
    query: string,
  ): Promise<
    | { readonly kind: 'none' }
    | { readonly kind: 'matched'; readonly nodeId: ClusterNodeId }
    | { readonly kind: 'ambiguous'; readonly resolution: Extract<ResumeResolution, { status: 'ambiguous' }> }
  > => {
    const onlinePeers = ctx.cluster.getProjection().peers.filter((peer) => peer.state === 'online')
    if (onlinePeers.length === 0) return { kind: 'none' }

    const settled = await Promise.allSettled(
      onlinePeers.map(async (peer) => ({
        peer,
        res: await ctx.router.callRpc<{ readonly resolution: ResumeResolution }>(
          peer.nodeId,
          'session.resolve',
          { query },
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
          at: 0,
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
        if (state.targetNodeId !== nodeId || state.closingManually) continue
        state.nodeName = peerNameOf(nodeId, peer)
        if (peerState === 'online') {
          if (state.streamLink === undefined) void reattachRemoteStream(state)
          continue
        }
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
      const check = validateTargetWorkspace(ctx.options.magic, message.path)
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

  const handleTargetSwitch = async (
    conn: ClientConn,
    message: Extract<ClientToManager, { t: 'target.switch' }>,
  ): Promise<void> => {
    const failSwitch = (error: string) => {
      if (!conn.link.closed) {
        conn.link.send({ t: 'target.switched', requestId: message.requestId, ok: false, error })
      }
    }

    const targetNode = normalizeRemoteNode(message.nodeId)
    if (targetNode === undefined) {
      const prevRemote = remoteStates.get(conn.id)
      const switched = await ctx.switchLocalTarget(conn, {
        ...(message.workspace === undefined ? {} : { workspace: message.workspace }),
        ...(message.session === undefined ? {} : { session: message.session }),
      })
      if (!switched.ok) {
        failSwitch(switched.error)
        return
      }
      if (prevRemote !== undefined) closeRemoteState(prevRemote)
      if (!conn.link.closed) {
        conn.link.send({ t: 'target.switched', requestId: message.requestId, ok: true, context: switched.context })
        conn.link.send({ t: 'target.context', context: switched.context })
        conn.link.send({ t: 'runs', revision: ctx.currentRevision(), rows: ctx.runsView() })
      }
      return
    }

    const peer = ctx.cluster.getPeer(targetNode)
    if (peer === undefined || peer.state !== 'online') {
      failSwitch(peer === undefined ? `未知目标节点：${targetNode}` : `目标节点「${peerNameOf(targetNode, peer)}」当前不在线（${peer.state}）`)
      return
    }

    let validatedPath = message.workspace
    if (validatedPath !== undefined) {
      const check = await ctx.router.callRpc<{ readonly resolvedPath: string }>(
        targetNode,
        'workspace.validate',
        { path: validatedPath },
      )
      if (!check.ok) {
        failSwitch(check.error)
        return
      }
      validatedPath = check.result.resolvedPath
    }

    const opened = await ctx.router.openStream(targetNode, 'client')
    if (!opened.ok) {
      failSwitch(opened.error)
      return
    }
    if (conn.link.closed) {
      opened.link.close()
      return
    }

    // 确认远端通道可用后再拆除旧目标；切换不停止旧执行者。
    const prevRemote = remoteStates.get(conn.id)
    if (prevRemote !== undefined) {
      closeRemoteState(prevRemote)
    } else {
      ctx.detachForSwitch(conn)
    }

    const nodeName = peerNameOf(targetNode, peer)
    const helloBase: Extract<ClientToManager, { t: 'hello' }> = {
      t: 'hello',
      role: 'client',
      protocol: ctx.identity.protocol,
      version: ctx.identity.version,
      source: conn.source ?? ctx.identity.source,
      cwd: validatedPath ?? conn.cwd,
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
      initialWelcomeSent: true,
      reattaching: false,
      closingManually: false,
      epoch: 1,
      openSecretQuestionIds: new Set(),
    }
    remoteStates.set(conn.id, nextState)

    const welcomePromise = new Promise<
      | { readonly ok: true; readonly welcome: Extract<ManagerToClient, { t: 'welcome' }> }
      | { readonly ok: false; readonly error: string }
    >((resolve) => {
      const timer = setTimeout(() => {
        nextState.onFirstWelcome = undefined
        nextState.onFirstClose = undefined
        resolve({ ok: false, error: '切换远端目标超时' })
      }, REMOTE_SWITCH_TIMEOUT_MS)
      timer.unref?.()
      nextState.onFirstWelcome = (welcome) => {
        clearTimeout(timer)
        if (!conn.link.closed && remoteStates.get(conn.id) === nextState) {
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
          conn.link.send({ t: 'target.switched', requestId: message.requestId, ok: true, context })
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
        }
        resolve({ ok: true, welcome })
      }
      nextState.onFirstClose = (why) => {
        clearTimeout(timer)
        resolve({ ok: false, error: why })
      }
    })

    bindRemoteStream(nextState, opened.link, nextState.epoch)
    opened.link.send(
      buildSanitizedRemoteHello(helloBase, {
        cwd: validatedPath ?? conn.cwd,
        ...(validatedPath === undefined ? {} : { workspace: validatedPath }),
        ...(message.session === undefined ? {} : { session: message.session }),
        ...(message.mode === 'resume' ? { reattach: false } : {}),
        clearOpenRequest: true,
      }) as unknown as Wire,
    )

    const outcome = await welcomePromise
    if (!outcome.ok) {
      if (remoteStates.get(conn.id) === nextState) closeRemoteState(nextState)
      failSwitch(outcome.error)
      return
    }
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
        || message.version !== ctx.identity.version
        || message.source !== ctx.identity.source
      ) {
        ctx.diagnosticLog.write('warn', 'client.refused', { ...ctx.identity, reason: 'identity-mismatch' })
        link.send({ t: 'line', text: 'App 与终端版本或来源不同，请退出原版后重试' })
        link.close()
        return { action: 'intercepted' }
      }

      let targetNodeId = normalizeRemoteNode(message.nodeId)
      if (targetNodeId === undefined && message.nodeId === undefined && message.session !== undefined) {
        const localRaw = ctx.store.resolveSession(message.session)
        if (localRaw.status !== 'missing') {
          return { action: 'forward-local' }
        }
        const remoteResolved = await resolveAcrossPeers(message.session)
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

      const peer = ctx.cluster.getPeer(targetNodeId)
      if (peer === undefined || peer.state !== 'online') {
        link.send({
          t: 'line',
          text: peer === undefined
            ? `未知目标节点：${targetNodeId}`
            : `目标节点「${peerNameOf(targetNodeId, peer)}」当前不在线（${peer.state}）`,
        })
        link.close()
        return { action: 'intercepted' }
      }

      let validatedWorkspace = message.workspace
      if (validatedWorkspace !== undefined) {
        const check = await ctx.router.callRpc<{ readonly resolvedPath: string }>(
          targetNodeId,
          'workspace.validate',
          { path: validatedWorkspace },
        )
        if (!check.ok) {
          link.send({ t: 'line', text: `工作区不可用：${check.error}` })
          link.close()
          return { action: 'intercepted' }
        }
        validatedWorkspace = check.result.resolvedPath
      }

      const opened = await ctx.router.openStream(targetNodeId, 'client')
      if (!opened.ok) {
        link.send({ t: 'line', text: `连接远端节点失败：${opened.error}` })
        link.close()
        return { action: 'intercepted' }
      }
      if (link.closed) {
        opened.link.close()
        return { action: 'intercepted' }
      }

      const conn = ctx.connections.create({
        link: link as unknown as Link<ClientToManager>,
        selectedSession: null,
        cwd: validatedWorkspace ?? message.cwd,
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
        reattaching: false,
        closingManually: false,
        epoch: 1,
        openSecretQuestionIds: new Set(),
      }
      remoteStates.set(conn.id, state)
      ctx.connections.accept(conn)

      const welcomePromise = new Promise<
        | { readonly ok: true; readonly welcome: Extract<ManagerToClient, { t: 'welcome' }> }
        | { readonly ok: false; readonly error: string }
      >((resolve) => {
        const timer = setTimeout(() => {
          state.onFirstWelcome = undefined
          state.onFirstClose = undefined
          resolve({ ok: false, error: '等待远端握手响应超时' })
        }, REMOTE_SWITCH_TIMEOUT_MS)
        timer.unref?.()
        state.onFirstWelcome = (welcome) => {
          clearTimeout(timer)
          if (!link.closed) {
            link.send(welcome as unknown as Wire)
            link.send({ t: 'target.status', nodeId: targetNodeId, nodeName, state: 'online' })
          }
          resolve({ ok: true, welcome })
        }
        state.onFirstClose = (why) => {
          clearTimeout(timer)
          resolve({ ok: false, error: why })
        }
      })

      bindRemoteStream(state, opened.link, state.epoch)
      opened.link.send(
        buildSanitizedRemoteHello(message, {
          cwd: validatedWorkspace ?? message.cwd,
          ...(validatedWorkspace === undefined ? {} : { workspace: validatedWorkspace }),
          ...(message.session === undefined ? {} : { session: message.session }),
          ...(message.reattach === undefined ? {} : { reattach: message.reattach }),
        }) as unknown as Wire,
      )

      const outcome = await welcomePromise
      if (!outcome.ok) {
        closeRemoteState(state)
        ctx.connections.dropClient(conn.id)
        if (!link.closed) {
          link.send({ t: 'line', text: `远端握手失败：${outcome.error}` })
          link.close()
        }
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
        conn.link.send({
          t: 'line',
          text: `远端节点「${state.nodeName}」当前处于${state.status === 'offline' ? '离线' : '重连中'}状态，暂无法发送请求`,
        })
        return true
      }

      if (message.t === 'cmd') {
        // Entry → Worker 绝不透传本机 environment 或 prefs.set。
        state.streamLink.send({ t: 'cmd', gen: message.gen, cmd: message.cmd } as unknown as Wire)
        return true
      }

      state.streamLink.send(message as unknown as Wire)
      return true
    },

    unregisterLocalConn(connId: number): void {
      const state = remoteStates.get(connId)
      if (state !== undefined) closeRemoteState(state)
    },

    close(): void {
      unsubPeerState()
      for (const state of [...remoteStates.values()]) {
        closeRemoteState(state)
      }
    },
  }
}
