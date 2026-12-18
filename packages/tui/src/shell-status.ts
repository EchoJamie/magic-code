/**
 * `/status` 面板的**本地账**——渲染分治的静态面（T3.4 SRP 拆分阶段一自 `shell.ts` 搬出；
 * 2026-12-04 重做：输出块 → 输入区只读面板，行数据在开屏时算好存进 picker，`StatusOverlay`
 * 只摆不算）。
 *
 * `/status` **本地就能答**——会话 / 工作区 / 压缩账都在外壳手上，不必问内核。
 *
 * 内容（2026-12-04 用户定稿，**session info 卡**）：会话名 · 完整 id（独占一行，可整段
 * 复制）· 工作区 · 最后一次压缩（时间 · 重点 · 触发方式 Auto/Slash）。
 * 状态行已有的东西（模型、用量、思考档）**不再进这张卡**——它不是状态行的加长版；
 * 「已完成」这类默认态也不说（失败才点名）。
 */
import type { PickerRow } from './view.ts'
import type { ShellView } from './view.ts'

/** `compact.state` 事件信封时间的钟面——同 `roundSummary` 的 `HH:MM` 口径。 */
function clockOf(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function row(label: string, value: string, key: string): PickerRow {
  return { value: key, label, meta: value, current: false, oneLine: true }
}

/** `/status` 面板的行——**开屏时算一次**；新会话时 id 与压缩两行如实省略。 */
export function statusRows(view: ShellView, launchRoots?: readonly string[]): readonly PickerRow[] {
  const { sessionId, catalog, compactions } = view
  const active = catalog.find(one => one.id === sessionId)

  // 会话名：目录里的存值；还没有会话就如实说「新会话」。
  const title = active?.title ?? '新会话'
  const rows = [row('会话名', title, 'title')]

  if (view.targetContext !== undefined) {
    const shortId = view.targetContext.origin.nodeId ? `（${view.targetContext.origin.nodeId.slice(0, 8)}）` : ''
    rows.push(row(
      '目标节点',
      view.targetContext.origin.isRemote
        ? `${view.targetContext.origin.nodeName}${shortId}`
        : `${view.targetContext.origin.nodeName}（本机）`,
      'target',
    ))
    if (view.targetContext.origin.isRemote) {
      const status = view.targetStatus != null
        && (view.targetContext.origin.nodeId === undefined || view.targetStatus.nodeId === view.targetContext.origin.nodeId)
        ? view.targetStatus
        : null
      const stateLabel = status === null || status.state === 'online'
        ? '在线'
        : status.state === 'reconnecting'
          ? '断线重连中'
          : '离线'
      rows.push(row('链路状态', `${stateLabel}${status?.message ? ` · ${status.message}` : ''}`, 'target-status'))
    }
  }

  // 身份：**完整 id 独占一行**（用户 2026-11-22 裁定——要能整段复制）；还没有会话就没有 id。
  if (sessionId !== null) rows.push(row('会话 id', sessionId, 'id'))

  // 工作区：会话**锚定的那组根**（[0]＝默认根；多根＝联合作用域，全列）；
  // 还没有会话 ⇒ 启动目录那组（或跨节点切换后的工作区全路径）。旧账缺席（列加上之前落账的）＝不编，整行省略。
  const roots = active?.workspace ?? (sessionId === null ? (view.targetContext !== undefined && view.targetContext.workspace.length > 0 ? view.targetContext.workspace : launchRoots) : undefined)
  if (roots !== undefined && roots.length > 0) rows.push(row('工作区', roots.join(' ＋ '), 'workspace'))

  // 压缩：**只说最后一次**（时间 · 重点 · 触发方式）。触发方式是契约字段，不猜 requestId
  // 形态；旧账没这个字段就只说时间与重点。成功是默认态不说「已完成」，失败才点名；
  // 没压缩过如实「无」。
  const last = [...compactions].filter(one => one.session === sessionId).at(-1)
  if (last !== undefined) {
    const trigger = last.state.trigger === undefined ? undefined : last.state.trigger === 'auto' ? 'Auto' : 'Slash'
    rows.push(row('压缩', [
      clockOf(last.at),
      `重点 ${last.state.focus === undefined || last.state.focus === '' ? '未指定' : last.state.focus}`,
      trigger,
      ...(last.state.state === 'failed' ? ['失败'] : []),
    ].filter(one => one !== undefined).join(' · '), 'compact'))
  } else if (sessionId !== null) {
    rows.push(row('压缩', '无', 'compact'))
  }

  return rows
}

export const STATUSLINE_TITLE = '状态行放哪几格'
