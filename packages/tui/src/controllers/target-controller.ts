import { formatSoftwareVersion, type ClusterNodeId, type ClusterPeerStatus, type ClusterProjection, type WorkContextSnapshot, type WorkspaceCandidate } from '@magic/protocol'
import type { Ask } from '../prompt.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import {
  appendOutput,
  openPicker,
  type ClusterPort,
  type Picker,
  type PickerRow,
  type ShellView,
  type TargetPort,
  type TargetStatusView,
} from '../view.ts'

export type TargetControllerDeps = {
  readonly target: TargetPort | undefined
  readonly cluster: ClusterPort | undefined
  readonly isConnected?: () => boolean
  readonly getView: () => ShellView
  readonly commit: (view: ShellView) => void
  readonly showToast: (message: string, tone: 'ok' | 'info' | 'warn' | 'danger') => void
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly collapseToInput: () => void
  readonly openPrompt: (ask: Ask) => void
  readonly closePrompt: () => void
  readonly onSwitched: (context: WorkContextSnapshot) => void
}

export type TargetController = {
  readonly openTarget: () => void
  readonly selectRow: (value: string) => void
  readonly handleSlash: (from: ShellView, arg: string) => ShellView
  readonly refreshActiveTargetView: (projection: ClusterProjection) => void
}

function peerDisplayName(peer: ClusterPeerStatus): string {
  const label = peer.label?.trim()
  if (label) return label
  const summaryName = peer.summary?.name?.trim()
  if (summaryName) return summaryName
  const name = peer.name?.trim()
  if (name) return name
  return peer.nodeId.slice(0, 8)
}

function peerCandidateNames(peer: ClusterPeerStatus): readonly string[] {
  return [peer.label, peer.summary?.name, peer.name]
    .map((v) => v?.trim().toLowerCase())
    .filter((v): v is string => v !== undefined && v !== '')
}

function contextSummaryLabel(context: WorkContextSnapshot | undefined): string {
  if (context === undefined) return '本机当前工作区'
  const origin = context.origin.isRemote ? `${context.origin.nodeName}（远端）` : `${context.origin.nodeName}（本机）`
  return context.workspace.length > 0 ? `${origin} · ${context.workspace.join(' ＋ ')}` : origin
}

function clearTargetDraft(from: ShellView): ShellView {
  return from.draft.trimStart().startsWith('/target')
    ? { ...from, draft: '', caret: 0, refs: [], completion: null }
    : from
}

function splitNodeAndPath(
  trimmed: string,
  projection: ClusterProjection | undefined,
): { readonly nodeToken: string; readonly pathToken: string } {
  const lower = trimmed.toLowerCase()
  const candidates: string[] = ['local', '本机']
  if (projection?.nodeId) candidates.push(projection.nodeId)
  for (const peer of projection?.peers ?? []) {
    candidates.push(peer.nodeId)
    for (const raw of [peer.label, peer.summary?.name, peer.name]) {
      const name = raw?.trim()
      if (name) candidates.push(name)
    }
  }

  // 最长精确节点名/ID 优先匹配，再切分尾随路径（支持含空格的节点备注或名称）。
  const sorted = [...new Set(candidates)].sort((a, b) => b.length - a.length)
  for (const cand of sorted) {
    const candLower = cand.toLowerCase()
    if (lower === candLower) {
      return { nodeToken: trimmed, pathToken: '' }
    }
    if (lower.startsWith(candLower) && /\s/.test(trimmed[cand.length] ?? '')) {
      return {
        nodeToken: trimmed.slice(0, cand.length),
        pathToken: trimmed.slice(cand.length).trim(),
      }
    }
  }

  // 若无精确命中，但整串可按前缀匹配唯一或歧义节点（例如含空格节点名的前半段），不强拆空格。
  const wholeMatch = resolvePeerQuery(trimmed, projection)
  if (wholeMatch.kind !== 'missing') {
    return { nodeToken: trimmed, pathToken: '' }
  }

  const spaceAt = trimmed.search(/\s+/)
  return {
    nodeToken: spaceAt === -1 ? trimmed : trimmed.slice(0, spaceAt),
    pathToken: spaceAt === -1 ? '' : trimmed.slice(spaceAt).trim(),
  }
}

function resolvePeerQuery(
  query: string,
  projection: ClusterProjection | undefined,
):
  | { readonly kind: 'local' }
  | { readonly kind: 'peer'; readonly peer: ClusterPeerStatus }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous'; readonly names: readonly string[] } {
  const needle = query.trim()
  const lower = needle.toLowerCase()
  if (lower === 'local' || lower === '本机' || (projection?.nodeId !== undefined && needle === projection.nodeId)) {
    return { kind: 'local' }
  }
  const peers = projection?.peers ?? []
  const exactId = peers.find((p) => p.nodeId === needle)
  if (exactId !== undefined) return { kind: 'peer', peer: exactId }

  const exactNames = peers.filter((p) => peerCandidateNames(p).includes(lower))
  if (exactNames.length === 1) return { kind: 'peer', peer: exactNames[0]! }
  if (exactNames.length > 1) {
    return { kind: 'ambiguous', names: exactNames.map((p) => `${peerDisplayName(p)}(${p.nodeId.slice(0, 8)})`) }
  }

  const prefixMatches = peers.filter((p) =>
    p.nodeId.toLowerCase().startsWith(lower)
    || peerCandidateNames(p).some((n) => n.startsWith(lower)),
  )
  if (prefixMatches.length === 1) return { kind: 'peer', peer: prefixMatches[0]! }
  if (prefixMatches.length > 1) {
    return { kind: 'ambiguous', names: prefixMatches.map((p) => `${peerDisplayName(p)}(${p.nodeId.slice(0, 8)})`) }
  }
  return { kind: 'missing' }
}

function formatTargetStatusLines(
  context: WorkContextSnapshot | undefined,
  status: TargetStatusView | null | undefined,
): readonly string[] {
  if (context === undefined) {
    return ['目标模式：本机默认', '工作区：由当前启动目录确定']
  }
  const idLabel = context.origin.nodeId ? `（${context.origin.nodeId}）` : ''
  const lines = [
    `目标节点：${context.origin.nodeName}${idLabel}`,
    `节点位置：${context.origin.isRemote ? '远端节点（经集群无状态转发）' : '本机节点'}`,
    `当前工作区：${context.workspace.join(' ＋ ') || '未指定'}`,
  ]
  if (status !== undefined && status !== null && status.nodeId === context.origin.nodeId) {
    const label = status.state === 'online' ? '在线' : status.state === 'reconnecting' ? '断线重连中' : '离线'
    lines.push(`链路状态：${label}${status.message ? ` · ${status.message}` : ''}`)
  }
  return lines
}

function peerMetaText(peer: ClusterPeerStatus): string {
  const ver = peer.summary?.softwareVersion ? `${formatSoftwareVersion(peer.summary.softwareVersion, 'vshort')} · ` : ''
  return `${ver}在线`
}

/** `/target` 控制器：负责跨节点与远端工作区选择、路径校验及无缝热切换。 */
export function createTargetController(deps: TargetControllerDeps): TargetController {
  let activeNodeId: ClusterNodeId | undefined
  let activeNodeLabel = '本机'
  let switchInFlight = false
  let customPromptToken = 0
  let customRequestSeq = 0
  let inFlightCustomReq: number | null = null

  const entryConnected = (): boolean => deps.isConnected?.() ?? true

  const buildNodePicker = (projection: ClusterProjection | undefined, selected = 0): Picker => {
    const currentContext = deps.target?.currentContext() ?? deps.getView().targetContext
    const selfName = currentContext?.origin.isRemote === false ? currentContext.origin.nodeName : '本机'
    const selfId = projection?.nodeId ?? (currentContext?.origin.isRemote === false ? currentContext.origin.nodeId : undefined)
    const rows: PickerRow[] = [
      {
        value: 'local',
        label: selfName === '本机' ? '本机' : `${selfName}（本机）`,
        meta: 'local',
        current: currentContext?.origin.isRemote !== true,
        oneLine: true,
        detail: [
          `本机节点：${selfName}`,
          ...(selfId ? [`节点 ID：${selfId}`] : []),
          '选择后可挑选本机近期工作区或手动输入路径',
        ],
      },
    ]

    const peers = projection?.peers ?? []
    const onlinePeers = peers.filter((p) => p.state === 'online')
    const inactivePeers = peers.filter((p) => p.state !== 'online')

    for (const peer of onlinePeers) {
      const name = peerDisplayName(peer)
      rows.push({
        value: `peer:${peer.nodeId}`,
        label: name,
        meta: peerMetaText(peer),
        current: currentContext?.origin.isRemote === true && currentContext.origin.nodeId === peer.nodeId,
        oneLine: true,
        detail: [
          `远端节点：${name}`,
          `节点 ID：${peer.nodeId}`,
          `接入地址：${peer.endpoint ?? '未知'}`,
          ...(peer.summary?.softwareVersion ? [`引擎版本：${formatSoftwareVersion(peer.summary.softwareVersion, 'standard')}`] : []),
          '按 Enter 拉取该节点的近期工作区',
        ],
      })
    }

    const note: string[] = []
    if (onlinePeers.length === 0) {
      note.push('暂无在线远端节点；可先执行 /cluster 添加或恢复连接')
    }
    if (inactivePeers.length > 0) {
      note.push(`另有 ${inactivePeers.length} 个未在线节点（${inactivePeers.map(peerDisplayName).join('、')}），请到 /cluster 查看`)
    }

    return {
      source: 'target-node',
      title: '切换工作节点与工作区',
      detail: [`当前工作目标：${contextSummaryLabel(currentContext)}`],
      rows,
      selected: Math.max(0, Math.min(selected, rows.length - 1)),
      ...(note.length > 0 ? { hint: note.join('；') } : {}),
    }
  }

  const buildWorkspacePicker = (
    nodeId: ClusterNodeId | undefined,
    nodeLabel: string,
    workspaces: readonly WorkspaceCandidate[],
    options: { readonly loading?: boolean; readonly error?: string } = {},
  ): Picker => {
    const currentContext = deps.target?.currentContext() ?? deps.getView().targetContext
    const sameNode = nodeId === undefined
      ? currentContext?.origin.isRemote !== true
      : currentContext?.origin.isRemote === true && currentContext.origin.nodeId === nodeId

    const rows: PickerRow[] = workspaces.map((ws) => {
      const metaParts: string[] = []
      if (ws.label && ws.label !== ws.path) metaParts.push(ws.label)
      if (ws.sessionCount !== undefined && ws.sessionCount > 0) metaParts.push(`${ws.sessionCount} 会话`)
      const sourceText = ws.source === 'configured' ? '默认配置' : ws.source === 'home' ? '主目录' : '近期工作区'
      return {
        value: `ws:${ws.path}`,
        label: ws.path,
        meta: metaParts.join(' · ') || sourceText,
        current: sameNode && (currentContext?.workspace.includes(ws.path) ?? false),
        oneLine: true,
      }
    })

    rows.push({
      value: 'custom',
      label: '手动输入工作区路径…',
      meta: nodeId === undefined ? '本机目录' : '远端目录（校验后切换）',
      current: false,
      oneLine: true,
    })

    const note: string[] = []
    if (options.loading) note.push('正在加载近期工作区列表…')
    if (options.error) note.push(options.error)

    return {
      source: 'target-workspace',
      title: `${nodeLabel} · 选择工作区`,
      detail: [nodeId === undefined ? '目标节点：本机' : `目标节点：${nodeLabel}（${nodeId.slice(0, 8)}）`],
      rows,
      selected: 0,
      ...(note.length > 0 ? { hint: note.join('；') } : {}),
    }
  }

  const performSwitch = async (
    nodeId: ClusterNodeId | undefined,
    workspace: string | undefined,
  ): Promise<boolean> => {
    if (deps.target === undefined) {
      deps.showToast('当前连接不支持工作目标切换', 'warn')
      return false
    }
    if (!entryConnected()) {
      deps.showToast('Engine 未连接；草稿保留，按 Ctrl+R 重连', 'warn')
      return false
    }
    if (switchInFlight) {
      deps.showToast('正在切换工作目标，请稍候…', 'info')
      return false
    }
    switchInFlight = true
    try {
      const res = await deps.target.switchTarget({
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(workspace === undefined ? {} : { workspace }),
        mode: 'new',
      })
      if (!res.ok) {
        deps.showToast(res.error, 'warn')
        return false
      }
      // Engine 已提交该次切换：无论期间用户是否按 Esc 或编辑输入，都必须同步收口 UI，绝不丢弃已提交结果导致前后端失步。
      deps.closePrompt()
      deps.collapseToInput()
      deps.onSwitched(res.context)
      deps.showToast(
        `已切换到 ${res.context.origin.isRemote ? `[${res.context.origin.nodeName}] ` : '本机 '}${res.context.workspace.join(' ＋ ')}`,
        'ok',
      )
      return true
    } catch (error) {
      deps.showToast(error instanceof Error ? error.message : String(error), 'warn')
      return false
    } finally {
      switchInFlight = false
    }
  }

  const openWorkspacesFor = (nodeId: ClusterNodeId | undefined, nodeLabel: string): void => {
    if (deps.target === undefined) {
      deps.showToast('当前连接不支持工作目标切换', 'warn')
      return
    }
    activeNodeId = nodeId
    activeNodeLabel = nodeLabel
    deps.enterLayer()
    deps.commit(openPicker(deps.getView(), buildWorkspacePicker(nodeId, nodeLabel, [], { loading: true })))

    void deps.target.listWorkspaces(nodeId).then((res) => {
      const view = deps.getView()
      if (!isOverlayRoute(view.dock, 'target-workspace') || activeNodeId !== nodeId) return
      if (!res.ok) {
        deps.showToast(res.error, 'warn')
        deps.commit(openPicker(view, buildWorkspacePicker(nodeId, nodeLabel, [], { error: res.error })))
        return
      }
      deps.commit(openPicker(view, buildWorkspacePicker(nodeId, nodeLabel, res.workspaces)))
    })
  }

  const openCustomPathPrompt = (): void => {
    if (deps.target === undefined) return
    const targetNodeId = activeNodeId
    const targetLabel = activeNodeLabel
    const promptToken = ++customPromptToken
    inFlightCustomReq = null
    deps.enterLayer()
    deps.openPrompt({
      label: `${targetLabel} · 输入工作区路径`,
      secret: false,
      value: '',
      caret: 0,
      placeholder: targetNodeId === undefined ? '例如 /Users/name/project' : '输入远端节点上的工作区目录路径',
      submit: () => null,
      change: () => {
        // 用户修改路径后仅作废提交前的路径校验（validateWorkspace），不作废已进入 Engine 的 switchTarget。
        if (customPromptToken === promptToken) inFlightCustomReq = null
      },
      local: (raw: string) => {
        if (switchInFlight) {
          deps.showToast('正在切换工作目标，请稍候…', 'info')
          return
        }
        if (inFlightCustomReq !== null) return
        const candidate = raw.trim()
        if (candidate === '') {
          deps.showToast('工作区路径不能为空', 'warn')
          return
        }
        const reqToken = ++customRequestSeq
        inFlightCustomReq = reqToken
        const isValidateCancelled = (): boolean =>
          inFlightCustomReq !== reqToken
          || customPromptToken !== promptToken
          || deps.getView().dock.kind !== 'prompt'

        void (async () => {
          try {
            const check = await deps.target?.validateWorkspace(candidate, targetNodeId)
            if (isValidateCancelled() || check === undefined) return
            if (!check.ok) {
              deps.showToast(check.error, 'warn')
              return
            }
            // 进入提交态：Engine 收到 switchTarget 后将实际切目标，不再受后续 Esc/编辑静默丢弃。
            await performSwitch(targetNodeId, check.resolvedPath)
          } catch (error) {
            if (!isValidateCancelled()) {
              deps.showToast(error instanceof Error ? error.message : String(error), 'warn')
            }
          } finally {
            if (inFlightCustomReq === reqToken) inFlightCustomReq = null
          }
        })()
      },
    })
  }

  const refreshActiveTargetView = (projection: ClusterProjection): void => {
    const latest = deps.getView()
    if (!isOverlayRoute(latest.dock, 'target-node') || latest.dock.kind !== 'picker') return
    const heldValue = latest.dock.picker.rows[latest.dock.picker.selected]?.value
    const nextPicker = buildNodePicker(projection, latest.dock.picker.selected)
    const heldIndex = heldValue === undefined ? -1 : nextPicker.rows.findIndex((row) => row.value === heldValue)
    deps.commit(openPicker(latest, {
      ...nextPicker,
      selected: heldIndex !== -1 ? heldIndex : nextPicker.selected,
    }))
  }

  const openNodePicker = (): void => {
    if (deps.target === undefined) {
      deps.showToast('当前连接不支持 /target 工作节点切换', 'warn')
      return
    }
    if (!entryConnected()) {
      deps.showToast('Engine 未连接；草稿保留，按 Ctrl+R 重连', 'warn')
      return
    }
    const baseView = clearTargetDraft(deps.getView())
    deps.commit(openPicker(baseView, buildNodePicker(deps.cluster?.current())))
    if (deps.cluster !== undefined) {
      void deps.cluster.refresh().then((next) => {
        refreshActiveTargetView(next)
      }).catch(() => undefined)
    }
  }

  return {
    openTarget: () => openNodePicker(),
    refreshActiveTargetView,

    selectRow: (value: string) => {
      const view = deps.getView()
      if (isOverlayRoute(view.dock, 'target-node')) {
        if (value === 'local') {
          openWorkspacesFor(undefined, '本机')
          return
        }
        if (value.startsWith('peer:')) {
          const nodeId = value.slice('peer:'.length)
          const peer = deps.cluster?.current()?.peers.find((p) => p.nodeId === nodeId)
          openWorkspacesFor(nodeId, peer ? peerDisplayName(peer) : nodeId.slice(0, 8))
          return
        }
        deps.popLayer()
        return
      }

      if (isOverlayRoute(view.dock, 'target-workspace')) {
        if (value === 'custom') {
          openCustomPathPrompt()
          return
        }
        if (value.startsWith('ws:')) {
          const workspace = value.slice('ws:'.length)
          void performSwitch(activeNodeId, workspace)
          return
        }
      }
    },

    handleSlash: (from: ShellView, arg: string): ShellView => {
      const trimmed = arg.trim()
      if (trimmed !== 'status' && !entryConnected()) {
        return { ...from, toast: { message: 'Engine 未连接；草稿保留，按 Ctrl+R 重连', tone: 'warn' } }
      }
      const baseView = clearTargetDraft(from)
      if (deps.target === undefined) {
        return { ...baseView, toast: { message: '当前运行模式不支持跨节点目标切换', tone: 'warn' } }
      }
      if (trimmed === '') {
        const opened = openPicker(baseView, buildNodePicker(deps.cluster?.current()))
        if (deps.cluster !== undefined) {
          void deps.cluster.refresh().then((next) => {
            refreshActiveTargetView(next)
          }).catch(() => undefined)
        }
        return opened
      }

      if (trimmed === 'status') {
        const ctx = deps.target.currentContext() ?? baseView.targetContext
        const status = deps.target.currentStatus() ?? baseView.targetStatus
        return appendOutput(baseView, '当前工作目标', formatTargetStatusLines(ctx, status))
      }

      const applyResolved = (projection: ClusterProjection | undefined): void => {
        const { nodeToken, pathToken } = splitNodeAndPath(trimmed, projection)
        const match = resolvePeerQuery(nodeToken, projection)
        if (match.kind === 'local') {
          void performSwitch(undefined, pathToken === '' ? undefined : pathToken)
          return
        }
        if (match.kind === 'missing') {
          deps.showToast(`未找到节点「${nodeToken}」；可执行 /target 选择节点或 /cluster 添加`, 'warn')
          return
        }
        if (match.kind === 'ambiguous') {
          deps.showToast(`节点名「${nodeToken}」匹配多个对端（${match.names.join('、')}），请给出更精确名称`, 'warn')
          return
        }
        if (!match.peer.enabled && match.peer.state !== 'online') {
          deps.showToast(`节点「${peerDisplayName(match.peer)}」已暂停；请先到 /cluster 恢复连接`, 'warn')
          return
        }
        if (match.peer.state !== 'online') {
          deps.showToast(`节点「${peerDisplayName(match.peer)}」当前状态为 ${match.peer.state}；请先到 /cluster 恢复连接`, 'warn')
          return
        }
        if (pathToken === '') {
          openWorkspacesFor(match.peer.nodeId, peerDisplayName(match.peer))
          return
        }
        void performSwitch(match.peer.nodeId, pathToken)
      }

      const projection = deps.cluster?.current()
      if (projection !== undefined || deps.cluster === undefined) {
        deps.commit(baseView)
        applyResolved(projection)
        return deps.getView()
      }
      void deps.cluster.refresh().then((next) => {
        deps.commit(clearTargetDraft(deps.getView()))
        applyResolved(next)
      }).catch((error) => {
        deps.showToast(error instanceof Error ? error.message : String(error), 'warn')
      })
      return baseView
    },
  }
}
