/**
 * 终端这一端——把到 Engine 管理者的连接接入 `@magic/tui`。
 * 个人偏好由入口本机 `<magicBase>/preferences.json` 直接读写与热同步；
 * 上下文窗长、模型选择、工作区根、规约/模型提示由 Engine `welcome` 下发。
 */

import { join } from 'node:path'
import {
  ARCHIVED_NOTE,
  CLUSTER_DEFAULT_HOST,
  CLUSTER_DEFAULT_PORT,
  mcpNoticesOf,
  publicVoiceConfig,
  resumeLineText,
  type ClusterNodeId,
  type ClusterProjection,
  type Command,
  type ControlTransport,
  type KernelEvent,
  type MagicHome,
  type ResumeResolution,
  type UserPreferences,
  type WorkContextSnapshot,
} from '@magic/protocol'
import {
  createPreferencesStore,
  prepareClipboardImage,
  saveImageFile,
  startVoice,
  startVoiceHotkey,
  unreadSummaryOf,
  writeClipboardText,
  type ClusterActionResult,
  type ClusterPort,
  type ManagerClient,
  type PreferencesPort,
  type RunTuiOptions,
  type StartupNote,
  type SwitchTargetInput,
  type TargetPort,
  type TargetStatusEvent,
} from '@magic/tui'

export type TerminalInputs = {
  readonly client: ManagerClient
  readonly reopen?: () => Promise<void>
  readonly preferences?: UserPreferences | undefined
  readonly preferencesStore?: PreferencesPort | undefined
  readonly magic: MagicHome
  readonly session?: string | undefined
}

/** 根据服务端权威 `welcome.resume` 收敛实际生效会话 ID（不存在/歧义/未解锁归档一律归零）。 */
export function effectiveResumeSession(
  resume: ResumeResolution | undefined,
  requested: string | undefined,
): string | undefined {
  if (resume === undefined) return requested
  return resume.status === 'matched' ? resume.session : undefined
}

function formatResumeCandidateTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 根据 `welcome.resume` 生成 TUI 首屏页头可见的显性反馈。 */
export function startupResumeNotes(resume: ResumeResolution | undefined): readonly StartupNote[] {
  if (resume === undefined) return []
  switch (resume.status) {
    case 'matched': {
      const nodeLabel = resume.origin?.isRemote ? ` [${resume.origin.nodeName}]` : ''
      if (resume.query === resume.session) {
        if (nodeLabel === '') return []
        return [{
          tone: 'info',
          text: `已接回远端会话 ${resume.session.slice(0, 8)}${nodeLabel}（${resume.title?.trim() || '未命名会话'}）`,
        }]
      }
      return [{
        tone: 'info',
        text: `已按前缀 ${resume.query} 匹配并接回会话 ${resume.session.slice(0, 8)}${nodeLabel}（${resume.title?.trim() || '未命名会话'}）`,
      }]
    }
    case 'missing':
      return [{
        tone: 'warn',
        text: `没有这条会话：${resume.query} —— 已为你开启全新会话（未复用该输入作为会话 ID），可直接开始对话或使用 /resume 选取历史会话。`,
      }]
    case 'ambiguous':
      return [
        {
          tone: 'warn',
          text: `前缀 ${resume.query} 匹配到多条会话，已回退开启全新会话；请补长前缀或使用 /resume 选取：`,
        },
        ...resume.candidates.map((c) => ({
          tone: 'info' as const,
          text: `  ${c.id.slice(0, 8)}${c.origin?.isRemote ? ` [${c.origin.nodeName}]` : ''} · ${c.title?.trim() || '未命名会话'}${c.archived ? ' · 已归档' : ''} · ${formatResumeCandidateTime(c.at)}`,
        })),
      ]
    case 'archived':
      return [{
        tone: 'warn',
        text: `${ARCHIVED_NOTE}；已为你开启全新会话（未接回 ${resume.session.slice(0, 8)}${resume.origin?.isRemote ? ` [${resume.origin.nodeName}]` : ''}${resume.title?.trim() ? `「${resume.title}」` : ''}），可通过 /resume 查看已归档列表。`,
      }]
  }
}

function startupReceipts(inputs: TerminalInputs): readonly string[] {
  const { client } = inputs
  const said: string[] = [...mcpNoticesOf(client.mcp)]
  const remoteOrigin = client.workContext?.origin.isRemote === true ? client.workContext.origin : undefined

  if (remoteOrigin !== undefined && client.workContext !== undefined) {
    said.push(`已连接到远端节点 [${remoteOrigin.nodeName}] · 工作区 ${client.workContext.workspace.join(' ＋ ')}`)
    if (client.workContext.noModelAdvice !== undefined) said.push(client.workContext.noModelAdvice)
    const unread = unreadSummaryOf(client.unread)
    if (unread !== undefined) said.push(unread)
    return said
  }

  if (client.workContext?.noModelAdvice !== undefined) {
    said.push(client.workContext.noModelAdvice)
  }

  const unread = unreadSummaryOf(client.unread)
  if (unread !== undefined) said.push(unread)

  const broken = client.workContext?.brokenProjectRules ?? 0
  if (broken > 0) {
    said.push(`项目规约里有 ${broken} 条没能加载（\`magic doctor\` 看缘由）`)
  }

  return said
}

export async function terminalOptions(inputs: TerminalInputs): Promise<RunTuiOptions> {
  const { client } = inputs
  const effectiveSession = effectiveResumeSession(client.resume, inputs.session)
  const startupNotes: StartupNote[] = [...startupResumeNotes(client.resume)]
  let prefs: UserPreferences
  const preferencesStore: PreferencesPort | undefined =
    inputs.preferencesStore ?? (inputs.preferences === undefined ? createPreferencesStore({ magicBase: inputs.magic.base }) : undefined)
  if (inputs.preferences !== undefined) {
    prefs = inputs.preferences
  } else {
    const loaded = preferencesStore!.read()
    if (loaded.ok) {
      prefs = loaded.preferences
    } else {
      prefs = {}
      startupNotes.push({
        tone: 'warn',
        text: `偏好文件读取失败，已按默认偏好启动：${loaded.error}`,
      })
    }
  }
  let suppressedResumeLine = client.resume === undefined ? undefined : resumeLineText(client.resume)
  const remoteOrigin = client.workContext?.origin.isRemote === true ? client.workContext.origin : undefined
  const workspaceRoots = client.workContext?.workspace

  return {
    copyText: writeClipboardText,
    pasteClipboardImage: prepareClipboardImage,
    saveExportedImage: saveImageFile,
    cluster: clientClusterPort(client),
    target: clientTargetPort(client),
    ...(client.workContext === undefined ? {} : { targetContext: client.workContext }),
    targetStatus: client.targetStatus ?? null,
    transport: clientTransport(client),
    statusLine: prefs.statusLine,
    themePreset: prefs.theme?.preset,
    themeMode: prefs.theme?.mode,
    spinnerStyle: prefs.motion?.style ?? 'starburst',
    turnDuration: prefs.turnDuration ?? 'elapsed',
    inputMode: prefs.inputMode ?? 'queue',
    voiceEnabled: prefs.experimental?.voice === true,
    voiceConfig: publicVoiceConfig(prefs.voice, process.env),
    ...(preferencesStore === undefined ? {} : { preferences: preferencesStore }),
    detached: (listener) => client.onDetached(listener),
    ...(inputs.reopen === undefined ? {} : { reopen: inputs.reopen }),
    contextWindow: client.workContext?.model?.contextWindow ?? null,
    modelChoice: client.workContext?.model?.choice,
    workspaceRoots,
    dataDir: inputs.magic.base,
    home: inputs.magic.home,
    magicBase: inputs.magic.base,
    ...(startupNotes.length === 0 ? {} : { startupNotes }),
    receipts: startupReceipts(inputs),
    runs: {
      current: () => client.runs(),
      subscribe: (listener) => client.onRuns(listener),
    },
    resumed: {
      subscribe: (listener) => client.onResumed(listener),
    },
    stop: (session, scope) => client.stop(session, scope),
    stopped: (listener) => client.onStopped((report) => listener(report)),
    confirmStop: (session) => client.confirmStop(session),
    evidencePaths: remoteOrigin !== undefined ? [join(inputs.magic.base, 'logs')] : client.evidencePaths,
    lines: (listener) =>
      client.onLine((text) => {
        if (suppressedResumeLine !== undefined && text === suppressedResumeLine) {
          suppressedResumeLine = undefined
          return
        }
        listener(text)
      }),
    markRead: (ids) => client.markRead(ids),
    notices: (listener) => client.onNotice((notice) => listener(notice)),
    question: {
      subscribe: (listener) => client.onQuestion(listener),
      answer: (answer) => client.answerQuestion(answer),
    },
    voice: {
      start: (handlers) => {
        // 每次采音前固定本次地址和凭据，避免热更新期间把音频交给另一台服务。
        const current = preferencesStore?.read()
        if (current && !current.ok) {
          handlers.onError('asr', '无法读取语音设置：' + current.error)
          return { stop() {}, cancel() {} }
        }
        return startVoice(handlers, {
          directory: join(inputs.magic.base, 'voice'),
          config: (current?.preferences ?? prefs).voice,
        })
      },
      listen: (onTap) => startVoiceHotkey(onTap, { directory: join(inputs.magic.base, 'voice') }),
    },
    ...(effectiveSession === undefined ? {} : { openingSession: effectiveSession }),
    onGone: (listener: (why?: string) => void) => {
      client.onClose((error?: Error) => listener(error?.message))
    },
  }
}

/** 连接 → ControlTransport（TUI 订阅与命令收发出口）。 */
export function clientTransport(client: ManagerClient): ControlTransport {
  return {
    send(command: Command): void {
      client.send(command)
    },
    subscribe(listener: (event: KernelEvent) => void): () => void {
      let active = true
      client.onEvent((event) => {
        if (active) listener(event)
      })
      return () => {
        active = false
      }
    },
  }
}

export function clientTargetPort(client: ManagerClient): TargetPort {
  return {
    currentContext: () => client.workContext,
    currentStatus: () => client.targetStatus,
    subscribeContext: (listener: (context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) => void) =>
      client.onWorkContext((context: WorkContextSnapshot, meta?: { readonly switched?: boolean }) =>
        listener(context, meta),
      ),
    subscribeStatus: (listener: (status: TargetStatusEvent) => void) => client.onTargetStatus(listener),
    listWorkspaces: (nodeId?: ClusterNodeId) => client.listWorkspaces(nodeId),
    validateWorkspace: (path: string, nodeId?: ClusterNodeId) => client.validateWorkspace(path, nodeId),
    switchTarget: (input: SwitchTargetInput) => client.switchTarget(input),
  }
}

export function clientClusterPort(client: ManagerClient): ClusterPort {
  let latest: ClusterProjection | undefined
  const subscribers = new Set<(projection: ClusterProjection) => void>()
  const pendingRefreshes = new Set<(projection: ClusterProjection) => void>()
  const pendingActions = new Map<
    string,
    {
      readonly resolve: (res: ClusterActionResult) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()

  const fallbackProjection = (): ClusterProjection =>
    latest ?? {
      listen: { enabled: false, host: CLUSTER_DEFAULT_HOST, port: CLUSTER_DEFAULT_PORT },
      listening: false,
      peers: [],
    }

  client.onClusterState((projection) => {
    latest = projection
    for (const listener of [...subscribers]) listener(projection)
    for (const resolve of [...pendingRefreshes]) {
      pendingRefreshes.delete(resolve)
      resolve(projection)
    }
  })

  client.onClusterResult((res) => {
    latest = res.projection
    for (const listener of [...subscribers]) listener(res.projection)
    const pending = pendingActions.get(res.requestId)
    if (pending !== undefined) {
      clearTimeout(pending.timer)
      pendingActions.delete(res.requestId)
      pending.resolve({
        ok: res.ok,
        projection: res.projection,
        ...(res.encodedInvite === undefined ? {} : { encodedInvite: res.encodedInvite }),
        ...(res.nodeId === undefined ? {} : { nodeId: res.nodeId }),
        ...(res.error === undefined ? {} : { error: res.error }),
      })
    }
  })

  client.onClose(() => {
    for (const [reqId, pending] of pendingActions) {
      clearTimeout(pending.timer)
      pendingActions.delete(reqId)
      pending.resolve({ ok: false, projection: fallbackProjection(), error: 'Magic Engine 连接已断开' })
    }
    for (const resolve of [...pendingRefreshes]) {
      pendingRefreshes.delete(resolve)
      resolve(fallbackProjection())
    }
  })

  client.readCluster()

  return {
    current: () => latest,
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    refresh() {
      if (client.closed) return Promise.resolve(fallbackProjection())
      return new Promise<ClusterProjection>((resolve) => {
        const timer = setTimeout(() => {
          pendingRefreshes.delete(onResolve)
          resolve(fallbackProjection())
        }, 2000)
        const onResolve = (projection: ClusterProjection) => {
          clearTimeout(timer)
          resolve(projection)
        }
        pendingRefreshes.add(onResolve)
        client.readCluster()
      })
    },
    applyAction(action) {
      if (client.closed) {
        return Promise.resolve({ ok: false, projection: fallbackProjection(), error: 'Magic Engine 未连接' })
      }
      return new Promise<ClusterActionResult>((resolve) => {
        const requestId = crypto.randomUUID()
        const timer = setTimeout(() => {
          pendingActions.delete(requestId)
          resolve({ ok: false, projection: fallbackProjection(), error: '集群操作超时' })
        }, 15_000)
        pendingActions.set(requestId, { resolve, timer })
        client.clusterAction(action, requestId)
      })
    },
    running: () => !client.closed,
  }
}

/** 稳定的终端连接出口：重连时切换底层 client，保留 UI 订阅与旧连接消息隔离。 */
export function terminalConnection(
  initial: ManagerClient,
  reconnect: (
    session: string | undefined,
    target?: { readonly nodeId?: ClusterNodeId; readonly workspace?: string },
  ) => Promise<ManagerClient>,
  openingSession?: string,
): { readonly client: ManagerClient; readonly reopen: () => Promise<void> } {
  let current = initial
  let selected = effectiveResumeSession(initial.resume, openingSession)
  let reopening: Promise<void> | undefined
  let closed = false
  const bindings: ((client: ManagerClient) => void)[] = []
  const bindTarget = (client: ManagerClient): void => {
    client.onTarget((session) => {
      if (client === current) selected = session ?? undefined
    })
  }
  bindTarget(initial)

  function feed<A extends unknown[]>(
    subscribe: (client: ManagerClient, listener: (...args: A) => void) => void,
    allowClosed = false,
  ) {
    return (listener: (...args: A) => void): void => {
      const bind = (client: ManagerClient): void =>
        subscribe(client, (...args) => {
          if (current === client && (allowClosed || !client.closed)) listener(...args)
        })
      bindings.push(bind)
      bind(current)
    }
  }

  const client: ManagerClient = {
    get conn() { return current.conn },
    get base() { return current.base },
    get identity() { return current.identity },
    get mcp() { return current.mcp },
    get unread() { return current.unread },
    get closed() { return current.closed },
    gen: () => current.gen(),
    runs: () => current.runs(),
    onRuns: feed((c, listener) => c.onRuns(listener)),
    onResumed: feed((c, listener) => c.onResumed(listener)),
    onTarget: feed((c, listener) => c.onTarget(listener)),
    onDetached: feed((c, listener) => c.onDetached(listener)),
    onEvent: feed((c, listener) => c.onEvent(listener)),
    onStopped: feed((c, listener) => c.onStopped(listener)),
    onNotice: feed((c, listener) => c.onNotice(listener)),
    onLine: feed((c, listener) => c.onLine(listener)),
    onQuestion: feed((c, listener) => c.onQuestion(listener)),
    onClose: feed((c, listener) => c.onClose(listener), true),
    send: (command) => current.send(command),
    stop: (session, scope) => current.stop(session, scope),
    confirmStop: (session) => current.confirmStop(session),
    get evidencePaths() { return current.evidencePaths },
    get resume() { return current.resume },
    get workContext() { return current.workContext },
    get targetStatus() { return current.targetStatus },
    onWorkContext: (listener) => {
      let active = true
      let unsub = current.onWorkContext((ctx, meta) => {
        if (active) listener(ctx, meta)
      })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onWorkContext((ctx, meta) => {
          if (active && current === nextClient) listener(ctx, meta)
        })
      })
      return () => {
        active = false
        unsub()
      }
    },
    onTargetStatus: (listener) => {
      let active = true
      let unsub = current.onTargetStatus((status) => {
        if (active) listener(status)
      })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onTargetStatus((status) => {
          if (active && current === nextClient) listener(status)
        })
      })
      return () => {
        active = false
        unsub()
      }
    },
    switchTarget: (input) => current.switchTarget(input),
    listWorkspaces: (nodeId) => current.listWorkspaces(nodeId),
    validateWorkspace: (path, nodeId) => current.validateWorkspace(path, nodeId),
    markRead: (ids) => current.markRead(ids),
    answerQuestion: (answer) => current.answerQuestion(answer),
    readCluster: () => current.readCluster(),
    clusterAction: (action, requestId) => current.clusterAction(action, requestId),
    onClusterState: (listener) => {
      let active = true
      let unsub = current.onClusterState((cluster) => {
        if (active) listener(cluster)
      })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onClusterState((cluster) => {
          if (active && current === nextClient) listener(cluster)
        })
        nextClient.readCluster()
      })
      return () => {
        active = false
        unsub()
      }
    },
    onClusterResult: (listener) => {
      let active = true
      let unsub = current.onClusterResult((result) => {
        if (active) listener(result)
      })
      bindings.push((nextClient) => {
        if (!active) return
        unsub()
        unsub = nextClient.onClusterResult((result) => {
          if (active && current === nextClient) listener(result)
        })
      })
      return () => {
        active = false
        unsub()
      }
    },
    close: () => {
      closed = true
      current.close()
    },
  }

  return {
    client,
    reopen() {
      if (closed) return Promise.reject(new Error('终端已经关闭'))
      if (reopening !== undefined) return reopening
      if (!current.closed) {
        const remoteCtx = current.workContext?.origin.isRemote === true ? current.workContext : undefined
        const remoteStatus = current.targetStatus
        const remoteTargetOffline =
          remoteCtx !== undefined &&
          remoteStatus !== undefined &&
          (remoteCtx.origin.nodeId === undefined || remoteStatus.nodeId === remoteCtx.origin.nodeId) &&
          (remoteStatus.state === 'offline' || remoteStatus.state === 'reconnecting')
        if (remoteTargetOffline) {
          if (remoteCtx.origin.nodeId !== undefined) {
            current.clusterAction({ type: 'reconnect', nodeId: remoteCtx.origin.nodeId }, crypto.randomUUID())
          }
          return Promise.resolve()
        }
        current.send({ type: 'session.list' })
        return Promise.resolve()
      }
      reopening = (async () => {
        const activeCtx = current.workContext
        const primaryWorkspace = activeCtx?.workspace[0]
        const next = await reconnect(
          selected,
          activeCtx === undefined
            ? undefined
            : {
                ...(activeCtx.origin.isRemote && activeCtx.origin.nodeId !== undefined
                  ? { nodeId: activeCtx.origin.nodeId }
                  : {}),
                ...(primaryWorkspace === undefined ? {} : { workspace: primaryWorkspace }),
              },
        )
        if (closed || next.closed) {
          next.close()
          throw new Error(closed ? '终端已经关闭' : 'Magic Code 在重新连接时已退出')
        }
        current = next
        bindTarget(next)
        for (const bind of bindings) bind(next)
      })().finally(() => {
        reopening = undefined
      })
      return reopening
    },
  }
}
