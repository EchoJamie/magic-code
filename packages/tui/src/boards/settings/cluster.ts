import { formatSoftwareVersion, type ClusterPeerConnectionState, type ClusterPeerStatus, type ClusterProjection } from '@magic/protocol'
import type { PickerRow } from '../../view.ts'
import { MARKS } from '../conversation/marks.ts'

export function clusterPeerStateLabel(state: ClusterPeerConnectionState): string {
  switch (state) {
    case 'online':
      return '在线'
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'attention':
      return '需处理'
    case 'offline':
      return '离线'
  }
}

export function clusterPeerIndicator(state: ClusterPeerConnectionState): {
  readonly mark: string
  readonly tone: PickerRow['tone']
} {
  switch (state) {
    case 'online':
      return { mark: MARKS.ok, tone: 'run' }
    case 'connecting':
      return { mark: MARKS.dot, tone: 'run' }
    case 'reconnecting':
      return { mark: MARKS.dot, tone: 'wait' }
    case 'attention':
      return { mark: MARKS.warn, tone: 'danger' }
    case 'offline':
      return { mark: MARKS.idle, tone: 'idle' }
  }
}

export function clusterSummaryLines(projection: ClusterProjection | undefined, running: boolean): readonly string[] {
  if (projection === undefined) {
    return ['正在读取集群状态…']
  }
  const nodeLine = `本机节点：${projection.nodeId ?? '未初始化（启用监听或导出邀请后自动生成）'}`
  const listenState = !projection.listen.enabled
    ? '已关闭'
    : projection.listening
      ? '监听中'
      : projection.listenError
        ? '监听失败'
        : running
          ? '待监听'
          : '离线（未启动 Engine）'
  const listenLine = `固定端口：${projection.listen.host}:${projection.listen.port} · ${listenState} · 对端 ${projection.peers.length} 台`
  const lines = [nodeLine, listenLine]
  if (projection.listenError) {
    lines.push(`监听错误：${projection.listenError}`)
  }
  const attentionCount = projection.peers.filter(p => p.state === 'attention').length
  if (attentionCount > 0) {
    lines.push(`存在 ${attentionCount} 个需处理节点，请进入节点详情核对`)
  }
  return lines
}

export function clusterErrorLabel(code: string): string {
  switch (code) {
    case 'AUTH_FAILED':
      return '接入密钥或签名核验失败，请核对邀请码是否已重置，修正后点击重连'
    case 'IDENTITY_MISMATCH':
      return '对端节点身份或证书公钥不匹配，请移除后重新导入对方最新邀请码'
    case 'SELF_CONNECTION':
      return '检测到正在连接本机自身节点，请检查并修改对端地址或移除该条记录'
    case 'PROTOCOL_ERROR':
      return '集群通信协议校验失败，请确认双方引擎版本兼容'
    case 'TLS_VERIFICATION_FAILED':
      return 'TLS 证书指纹验证失败，请确认端口映射目标未接错设备或重新配对'
    case 'STORE_UNAVAILABLE':
      return '集群配置文件损坏或暂不可读写，请检查 <magic.base>/network.json'
    case 'INVALID_ENDPOINT':
      return '对端地址格式无效，请修正为 host:port'
    case 'DUPLICATE_CONNECTION':
      return '检测到重复连接，已由确定性裁决保留主连接'
    default:
      return code
  }
}

export function clusterPeerDetailLines(peer: ClusterPeerStatus): readonly string[] {
  const lines = [
    `节点标识：${peer.nodeId}`,
    `连接状态：${clusterPeerStateLabel(peer.state)}`,
    `接入地址：${peer.endpoint ?? '未配置出站地址（仅入站）'}`,
    `配对与开关：${peer.paired ? '已配对' : '未配对'} · ${peer.enabled ? '已启用' : '已暂停'}`,
  ]
  if (peer.label) lines.push(`节点备注：${peer.label}`)
  if (peer.direction) lines.push(`连接方向：${peer.direction === 'outbound' ? '出站' : '入站'}`)
  if (peer.summary) {
    lines.push(`对端版本：${formatSoftwareVersion(peer.summary.softwareVersion, 'standard')} · 协议 ${peer.summary.clusterProtocol}`)
    lines.push(`数据落点：${peer.summary.dataLocation}`)
  }
  if (peer.lastError) {
    lines.push(`最近错误：${clusterErrorLabel(peer.lastError)}`)
  }
  return lines
}

export function clusterMainRows(projection: ClusterProjection | undefined, running: boolean): readonly PickerRow[] {
  const listen = projection?.listen
  const listenText = listen === undefined
    ? '读取中…'
    : `${listen.enabled ? '已开启' : '已关闭'} · ${listen.host}:${listen.port}${projection?.listening ? '（监听中）' : ''}`

  const baseRows: PickerRow[] = [
    {
      value: 'listen.toggle',
      label: listen?.enabled ? '关闭本机监听' : '开启本机监听',
      meta: listenText,
      current: Boolean(projection?.listening),
      group: '本机节点与操作',
    },
    {
      value: 'listen.port',
      label: '设置监听端口与地址',
      meta: listen === undefined ? '固定端口' : `${listen.host}:${listen.port}`,
      current: false,
      group: '本机节点与操作',
    },
    {
      value: 'invite.export',
      label: '生成并复制本机邀请码',
      meta: '导出一次性配对邀请（不含私钥）',
      current: false,
      group: '本机节点与操作',
    },
    {
      value: 'invite.import',
      label: '添加对端节点（导入邀请码）',
      meta: '输入对端 host:port 与邀请码',
      current: false,
      group: '本机节点与操作',
    },
    {
      value: 'reconnect.all',
      label: '立即重连全部已启用节点',
      meta: running ? '触发出站重连' : '仅在线服务支持',
      current: false,
      group: '本机节点与操作',
    },
    {
      value: 'pairing.reset',
      label: '重置全部配对凭据',
      meta: '轮换本机接入密钥并断开所有已配对连接',
      current: false,
      group: '本机节点与操作',
    },
  ]

  const peerRows: PickerRow[] = (projection?.peers ?? []).map((peer) => {
    const indicator = clusterPeerIndicator(peer.state)
    const stateText = clusterPeerStateLabel(peer.state)
    const displayName = peer.label ? `${peer.label} · ${peer.name}` : peer.name
    const metaParts = [
      stateText,
      peer.endpoint ?? '仅入站',
      peer.paired ? '已配对' : '未配对',
      ...(peer.enabled ? [] : ['已暂停']),
      ...(peer.lastError ? [`错误：${clusterErrorLabel(peer.lastError)}`] : []),
    ]
    return {
      value: `peer:${peer.nodeId}`,
      label: `${displayName} (${peer.nodeId.slice(0, 8)})`,
      meta: metaParts.join(' · '),
      current: peer.state === 'online',
      mark: indicator.mark,
      tone: indicator.tone,
      group: '对端节点',
      detail: clusterPeerDetailLines(peer),
    }
  })

  return [...peerRows, ...baseRows]
}

export function clusterPeerActionRows(peer: ClusterPeerStatus, running: boolean): readonly PickerRow[] {
  return [
    {
      value: `peer.toggle:${peer.nodeId}`,
      label: peer.enabled ? '暂停连接该节点' : '恢复连接该节点',
      meta: peer.enabled ? '关闭出站重连与自动连接' : '启用并立即尝试连接',
      current: peer.enabled,
    },
    {
      value: `peer.edit:${peer.nodeId}`,
      label: '修改对端地址与备注',
      meta: peer.endpoint ?? '尚未配置出站地址',
      current: false,
    },
    {
      value: `peer.reconnect:${peer.nodeId}`,
      label: '立即重连此节点',
      meta: running ? '清零退避并立即发起握手' : '仅在线服务支持',
      current: false,
    },
    {
      value: `peer.remove:${peer.nodeId}`,
      label: '移除此节点',
      meta: '断开连接并从 network.json 删除',
      current: false,
    },
  ]
}

export function clusterStatusOutputLines(projection: ClusterProjection, running: boolean): readonly string[] {
  const lines: string[] = [
    `运行状态：${running ? 'Engine 在线' : '离线模式（未启动 Engine）'}`,
    ...clusterSummaryLines(projection, running),
  ]
  if (projection.peers.length === 0) {
    lines.push('对端节点：无')
  } else {
    lines.push('对端节点：')
    for (const peer of projection.peers) {
      const indicator = clusterPeerIndicator(peer.state).mark
      const stateText = clusterPeerStateLabel(peer.state)
      const label = peer.label ? `${peer.label} (${peer.name})` : peer.name
      lines.push(
        `  ${indicator} ${label} [${peer.nodeId.slice(0, 12)}] · ${stateText} · ${peer.endpoint ?? '仅入站'}` +
          `${peer.paired ? ' · 已配对' : ' · 未配对'}${peer.enabled ? '' : ' · 已暂停'}` +
          `${peer.lastError ? ` · 错误：${clusterErrorLabel(peer.lastError)}` : ''}`,
      )
    }
  }
  return lines
}
