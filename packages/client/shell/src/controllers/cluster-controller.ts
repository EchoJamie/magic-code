import {
  decodeClusterInvite,
  isClusterNodeId,
  isClusterPort,
  parseClusterEndpoint,
  type ClusterAction,
  type ClusterProjection,
} from '@magic/contracts'
import {
  clusterMainRows,
  clusterPeerActionRows,
  clusterPeerDetailLines,
  clusterStatusOutputLines,
  clusterSummaryLines,
} from '../boards/settings/cluster.ts'
import type { Ask } from '../prompt.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import { appendOutput, appendReceipt, openPicker, picked, type ClusterPort, type ShellView, type ToastState } from '../view.ts'

export type ClusterControllerDeps = {
  readonly cluster: ClusterPort | undefined
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly showToast: (message: string, tone?: ToastState['tone']) => void
  readonly copyText?: ((text: string) => Promise<void>) | undefined
  readonly enterLayer: () => void
  readonly popLayer: () => void
  readonly openPrompt: (ask: Ask) => void
  readonly closePrompt: () => void
}

export function createClusterController(deps: ClusterControllerDeps) {
  let activePeerId: string | undefined
  let latestInviteNote: string | undefined

  const running = (): boolean => deps.cluster?.running() ?? false

  const buildMainPicker = (projection: ClusterProjection | undefined, selected = 0, extraNote?: string) => {
    const detail = [
      ...clusterSummaryLines(projection, running()),
      ...(extraNote ? [extraNote] : []),
    ]
    return {
      source: 'cluster' as const,
      title: `引擎集群互联${running() ? '' : '（离线）'}`,
      detail,
      rows: clusterMainRows(projection, running()),
      selected,
      hint: '↑↓ 选择 · Enter 执行或进入节点 · Esc 返回',
    }
  }

  const openCluster = (preserveLayer = false): void => {
    if (deps.cluster === undefined) {
      deps.showToast('当前入口未提供集群管理端口', 'warn')
      return
    }
    if (preserveLayer) deps.enterLayer()
    const current = deps.cluster.current()
    deps.commit(openPicker(deps.getView(), buildMainPicker(current, 0, latestInviteNote)))
    void deps.cluster.refresh().then((next) => {
      const view = deps.getView()
      if (isOverlayRoute(view.dock, 'cluster')) {
        const held = picked(view)?.value
        const picker = buildMainPicker(next, 0, latestInviteNote)
        const at = held === undefined ? 0 : picker.rows.findIndex(r => r.value === held)
        deps.commit(openPicker(view, { ...picker, selected: at === -1 ? 0 : at }))
      }
    })
  }

  const refreshActiveClusterView = (projection: ClusterProjection): void => {
    const view = deps.getView()
    if (!isOverlayRoute(view.dock, 'cluster', 'cluster-peer')) return
    const held = picked(view)?.value
    if (view.dock.kind !== 'picker') return
    if (view.dock.picker.source === 'cluster') {
      const picker = buildMainPicker(projection, 0, latestInviteNote)
      const at = held === undefined ? 0 : picker.rows.findIndex(r => r.value === held)
      deps.commit(openPicker(view, { ...picker, selected: at === -1 ? 0 : at }))
      return
    }
    if (view.dock.picker.source === 'cluster-peer' && activePeerId !== undefined) {
      const peer = projection.peers.find(p => p.nodeId === activePeerId)
      if (peer === undefined) {
        activePeerId = undefined
        deps.popLayer()
        return
      }
      const rows = clusterPeerActionRows(peer, running())
      const at = held === undefined ? 0 : rows.findIndex(r => r.value === held)
      deps.commit(openPicker(view, {
        source: 'cluster-peer',
        title: `节点：${peer.label ?? peer.name}`,
        detail: clusterPeerDetailLines(peer),
        rows,
        selected: at === -1 ? 0 : at,
        hint: '↑↓ 选择动作 · Enter 执行 · ←/Esc 返回',
      }))
    }
  }

  const runAction = async (
    action: ClusterAction,
    options: { readonly successMessage?: string; readonly copyInvite?: boolean; readonly onOk?: () => void } = {},
  ): Promise<void> => {
    if (deps.cluster === undefined) {
      deps.showToast('当前入口未提供集群管理端口', 'warn')
      return
    }
    const res = await deps.cluster.applyAction(action)
    if (!res.ok) {
      deps.showToast(res.error ?? '集群操作失败', 'danger')
      refreshActiveClusterView(res.projection)
      return
    }
    if (action.type === 'pairing.reset') {
      latestInviteNote = undefined
    }
    if (res.encodedInvite !== undefined) {
      latestInviteNote = `最新邀请码（已含一次性接入凭据）：${res.encodedInvite.slice(0, 48)}…`
      if (options.copyInvite !== false && deps.copyText !== undefined) {
        void deps.copyText(res.encodedInvite).then(
          () => deps.showToast('已生成并复制本机邀请码', 'ok'),
          () => deps.showToast('已生成本机邀请码（剪贴板不可用）', 'ok'),
        )
      } else {
        deps.showToast(options.successMessage ?? '已生成本机邀请码', 'ok')
      }
    } else if (options.successMessage) {
      deps.showToast(options.successMessage, 'ok')
    }
    refreshActiveClusterView(res.projection)
    options.onOk?.()
  }

  const openPortPrompt = (projection: ClusterProjection | undefined): void => {
    const current = projection?.listen
    const initial = current ? `${current.host}:${current.port}` : '0.0.0.0:47471'
    deps.enterLayer()
    deps.openPrompt({
      label: '集群监听端口或 host:port',
      secret: false,
      value: initial,
      caret: initial.length,
      placeholder: '例如 47471 或 0.0.0.0:47471',
      note: '固定端口变更后将立即尝试重建监听（不回退到随机端口）',
      submit: () => null,
      local: (raw) => {
        const text = raw.trim()
        let host = current?.host ?? '0.0.0.0'
        let port: number
        if (/^[1-9][0-9]*$/.test(text)) {
          port = Number(text)
        } else {
          const colon = text.lastIndexOf(':')
          if (colon <= 0) {
            deps.showToast('格式无效：请输入端口号或 host:port', 'warn')
            return
          }
          let rawHost = text.slice(0, colon)
          if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
            rawHost = rawHost.slice(1, -1)
          }
          host = rawHost
          const portRaw = text.slice(colon + 1)
          if (!/^[1-9][0-9]*$/.test(portRaw)) {
            deps.showToast('端口号必须是 1..65535 整数', 'warn')
            return
          }
          port = Number(portRaw)
        }
        if (!isClusterPort(port)) {
          deps.showToast('端口号必须在 1..65535 之间', 'warn')
          return
        }
        deps.closePrompt()
        deps.popLayer()
        void runAction(
          { type: 'listen.set', enabled: current?.enabled ?? false, host, port },
          { successMessage: `已更新集群监听为 ${host}:${port}` },
        )
      },
    })
  }

  const openAddPeerPrompt = (): void => {
    deps.enterLayer()
    deps.openPrompt({
      label: '步骤 1/3 · 对端地址（host:port）',
      secret: false,
      value: '',
      caret: 0,
      placeholder: '例如 192.168.1.10:47471',
      submit: () => null,
      local: (endpointRaw) => {
        const parsed = parseClusterEndpoint(endpointRaw.trim())
        if (parsed === undefined) {
          deps.showToast('地址格式无效，请输入 host:port（如 192.168.1.10:47471）', 'warn')
          return
        }
        deps.openPrompt({
          label: '步骤 2/3 · 对端邀请码',
          secret: true,
          value: '',
          caret: 0,
          placeholder: '粘贴对方导出的邀请码',
          note: '邀请码含接入凭据，输入已遮罩且不写入日志',
          submit: () => null,
          local: (inviteRaw) => {
            const invite = inviteRaw.trim()
            if (decodeClusterInvite(invite) === undefined) {
              deps.showToast('邀请码格式无效', 'warn')
              return
            }
            deps.openPrompt({
              label: '步骤 3/3 · 节点备注（可留空）',
              secret: false,
              value: '',
              caret: 0,
              placeholder: '例如 gpu-server（可留空直接回车）',
              submit: () => null,
              local: (labelRaw) => {
                const label = labelRaw.trim()
                deps.closePrompt()
                deps.popLayer()
                void runAction(
                  {
                    type: 'invite.import',
                    invite,
                    endpoint: parsed.endpoint,
                    ...(label === '' ? {} : { label }),
                  },
                  { successMessage: `已添加对端节点（${parsed.endpoint}）` },
                )
              },
            })
          },
        })
      },
    })
  }

  const openEditPeerPrompt = (nodeId: string, currentEndpoint?: string, currentLabel?: string): void => {
    const initialEndpoint = currentEndpoint ?? ''
    deps.enterLayer()
    deps.openPrompt({
      label: '对端接入地址（host:port）',
      secret: false,
      value: initialEndpoint,
      caret: initialEndpoint.length,
      placeholder: '例如 192.168.1.10:47471',
      submit: () => null,
      local: (endpointRaw) => {
        const parsed = parseClusterEndpoint(endpointRaw.trim())
        if (parsed === undefined) {
          deps.showToast('地址格式无效，请输入 host:port', 'warn')
          return
        }
        const initialLabel = currentLabel ?? ''
        deps.openPrompt({
          label: '节点备注（留空保持不变）',
          secret: false,
          value: initialLabel,
          caret: initialLabel.length,
          placeholder: '可选备注名称',
          submit: () => null,
          local: (labelRaw) => {
            const trimmedLabel = labelRaw.trim()
            deps.closePrompt()
            deps.popLayer()
            void runAction(
              {
                type: 'peer.endpoint',
                nodeId,
                endpoint: parsed.endpoint,
                ...(trimmedLabel === '' ? {} : { label: trimmedLabel }),
              },
              { successMessage: `已更新节点地址为 ${parsed.endpoint}` },
            )
          },
        })
      },
    })
  }

  const openResetPairingPrompt = (): void => {
    deps.enterLayer()
    deps.openPrompt({
      label: '确认重置全部配对凭据',
      secret: false,
      value: '',
      caret: 0,
      placeholder: '输入 reset 后回车确认；Esc 取消',
      note: '将轮换本机接入密钥、断开全部对端并将节点标记为未配对',
      submit: () => null,
      local: (raw) => {
        if (raw.trim().toLowerCase() !== 'reset') {
          deps.showToast('请输入 reset 确认，或按 Esc 取消', 'warn')
          return
        }
        deps.closePrompt()
        deps.popLayer()
        void runAction({ type: 'pairing.reset' }, { successMessage: '已重置集群配对凭据' })
      },
    })
  }

  const selectRow = (value: string): void => {
    const projection = deps.cluster?.current()
    if (value === 'listen.toggle') {
      const enabled = !(projection?.listen.enabled ?? false)
      void runAction(
        { type: 'listen.set', enabled },
        { successMessage: enabled ? '已开启本机集群监听' : '已关闭本机集群监听' },
      )
      return
    }
    if (value === 'listen.port') {
      openPortPrompt(projection)
      return
    }
    if (value === 'invite.export') {
      void runAction({ type: 'invite.export' })
      return
    }
    if (value === 'invite.import') {
      openAddPeerPrompt()
      return
    }
    if (value === 'reconnect.all') {
      void runAction({ type: 'reconnect' }, { successMessage: '已触发全部节点重连' })
      return
    }
    if (value === 'pairing.reset') {
      openResetPairingPrompt()
      return
    }
    if (value.startsWith('peer:')) {
      const nodeId = value.slice('peer:'.length)
      const peer = projection?.peers.find(p => p.nodeId === nodeId)
      if (peer === undefined) return
      activePeerId = nodeId
      deps.enterLayer()
      deps.commit(openPicker(deps.getView(), {
        source: 'cluster-peer',
        title: `节点：${peer.label ?? peer.name}`,
        detail: clusterPeerDetailLines(peer),
        rows: clusterPeerActionRows(peer, running()),
        selected: 0,
        hint: '↑↓ 选择动作 · Enter 执行 · ←/Esc 返回',
      }))
      return
    }
    if (value.startsWith('peer.toggle:')) {
      const nodeId = value.slice('peer.toggle:'.length)
      const peer = projection?.peers.find(p => p.nodeId === nodeId)
      if (peer === undefined) return
      void runAction(
        { type: 'peer.enabled', nodeId, enabled: !peer.enabled },
        { successMessage: peer.enabled ? '已暂停连接该节点' : '已恢复连接该节点' },
      )
      return
    }
    if (value.startsWith('peer.edit:')) {
      const nodeId = value.slice('peer.edit:'.length)
      const peer = projection?.peers.find(p => p.nodeId === nodeId)
      openEditPeerPrompt(nodeId, peer?.endpoint, peer?.label)
      return
    }
    if (value.startsWith('peer.reconnect:')) {
      const nodeId = value.slice('peer.reconnect:'.length)
      void runAction({ type: 'reconnect', nodeId }, { successMessage: '已触发重连' })
      return
    }
    if (value.startsWith('peer.remove:')) {
      const nodeId = value.slice('peer.remove:'.length)
      void runAction(
        { type: 'peer.remove', nodeId },
        {
          successMessage: '已移除对端节点',
          onOk: () => {
            if (activePeerId === nodeId && isOverlayRoute(deps.getView().dock, 'cluster-peer')) {
              activePeerId = undefined
              deps.popLayer()
            } else if (activePeerId === nodeId) {
              activePeerId = undefined
            }
          },
        },
      )
    }
  }

  const handleSlash = (from: ShellView, rawArg: string): ShellView => {
    const arg = rawArg.trim()
    const isClusterDraft = from.draft.trimStart().startsWith('/cluster')
    const baseView: ShellView = {
      ...from,
      draft: isClusterDraft ? '' : from.draft,
      caret: isClusterDraft ? 0 : from.caret,
      refs: isClusterDraft ? [] : from.refs,
      completion: null,
    }
    if (deps.cluster === undefined) {
      return { ...baseView, toast: { message: '当前入口未提供集群管理端口', tone: 'warn' } }
    }

    const parts = arg === '' ? [] : arg.split(/\s+/)
    const sub = parts[0]
    if (sub === undefined) {
      deps.commit(openPicker(baseView, buildMainPicker(deps.cluster.current(), 0, latestInviteNote)))
      void deps.cluster.refresh().then((next) => {
        const view = deps.getView()
        if (isOverlayRoute(view.dock, 'cluster')) refreshActiveClusterView(next)
      })
      return deps.getView()
    }

    if (sub === 'status') {
      const current = deps.cluster.current()
      if (current !== undefined) {
        return appendOutput(baseView, '引擎集群状态', clusterStatusOutputLines(current, running()))
      }
      void deps.cluster.refresh().then((next) => {
        deps.commit(appendOutput(deps.getView(), '引擎集群状态', clusterStatusOutputLines(next, running())))
      })
      return baseView
    }

    if (sub === 'enable') {
      let host: string | undefined
      let port: number | undefined
      for (let i = 1; i < parts.length; i += 1) {
        const tok = parts[i]!
        if (/^[1-9][0-9]*$/.test(tok)) {
          const p = Number(tok)
          if (!isClusterPort(p)) return { ...baseView, toast: { message: '端口号必须在 1..65535 之间', tone: 'warn' } }
          port = p
        } else {
          host = tok
        }
      }
      void runAction(
        { type: 'listen.set', enabled: true, ...(host ? { host } : {}), ...(port !== undefined ? { port } : {}) },
        { successMessage: '已开启本机集群监听' },
      )
      return baseView
    }

    if (sub === 'disable') {
      void runAction({ type: 'listen.set', enabled: false }, { successMessage: '已关闭本机集群监听' })
      return baseView
    }

    if (sub === 'port') {
      const rawPort = parts[1]
      if (!rawPort || !/^[1-9][0-9]*$/.test(rawPort) || !isClusterPort(Number(rawPort))) {
        return { ...baseView, toast: { message: '用法：/cluster port <1..65535>', tone: 'warn' } }
      }
      void runAction(
        {
          type: 'listen.set',
          enabled: deps.cluster.current()?.listen.enabled ?? false,
          port: Number(rawPort),
        },
        { successMessage: `已设置集群端口为 ${rawPort}` },
      )
      return baseView
    }

    if (sub === 'export') {
      const endpoint = parts[1]
      if (endpoint !== undefined && parseClusterEndpoint(endpoint) === undefined) {
        return { ...baseView, toast: { message: '建议地址格式无效，请使用 host:port', tone: 'warn' } }
      }
      void runAction({
        type: 'invite.export',
        ...(endpoint === undefined ? {} : { suggestedEndpoint: endpoint }),
      })
      return baseView
    }

    if (sub === 'add') {
      deps.commit(baseView)
      openAddPeerPrompt()
      return deps.getView()
    }

    if (sub === 'edit') {
      const nodeId = parts[1]
      const endpoint = parts[2]
      const label = parts.slice(3).join(' ').trim()
      if (!nodeId || !isClusterNodeId(nodeId) || !endpoint || parseClusterEndpoint(endpoint) === undefined) {
        return { ...baseView, toast: { message: '用法：/cluster edit <nodeId> <host:port> [label]', tone: 'warn' } }
      }
      void runAction(
        { type: 'peer.endpoint', nodeId, endpoint, ...(label ? { label } : {}) },
        { successMessage: `已更新节点地址为 ${endpoint}` },
      )
      return baseView
    }

    if (sub === 'pause' || sub === 'resume' || sub === 'remove') {
      const nodeId = parts[1]
      if (!nodeId || !isClusterNodeId(nodeId)) {
        return { ...baseView, toast: { message: `用法：/cluster ${sub} <64位节点id>`, tone: 'warn' } }
      }
      if (sub === 'remove') {
        void runAction({ type: 'peer.remove', nodeId }, { successMessage: '已移除对端节点' })
      } else {
        const enabled = sub === 'resume'
        void runAction({ type: 'peer.enabled', nodeId, enabled }, { successMessage: enabled ? '已恢复连接该节点' : '已暂停连接该节点' })
      }
      return baseView
    }

    if (sub === 'reconnect') {
      const nodeId = parts[1]
      if (nodeId !== undefined && !isClusterNodeId(nodeId)) {
        return { ...baseView, toast: { message: '节点标识无效', tone: 'warn' } }
      }
      void runAction(
        { type: 'reconnect', ...(nodeId === undefined ? {} : { nodeId }) },
        { successMessage: '已触发重连' },
      )
      return baseView
    }

    if (sub === 'reset-pairing') {
      deps.commit(baseView)
      openResetPairingPrompt()
      return deps.getView()
    }

    return appendReceipt(
      baseView,
      '用法：/cluster · /cluster status|enable|disable|port <n>|export|add|edit|pause|resume|remove|reconnect|reset-pairing',
    )
  }

  return {
    openCluster,
    refreshActiveClusterView,
    selectRow,
    handleSlash,
  }
}
