import type { BackgroundCommand, BackgroundTarget, BackgroundView } from '@magic/protocol'
import { sanitizeForDisplay } from '@magic/protocol'
import { collaborationRow, workTabs } from './work-graph.ts'
import type { Picker } from '../../view.ts'

export const backgroundKey = (target: BackgroundTarget): string => JSON.stringify([target.execution, target.session, target.id])
const backgroundState = (command: BackgroundCommand): string => command.state === 'stopping' ? '停止中' : command.state === 'unconfirmed' ? '停止未确认' : '运行中'
export function backgroundPicker(view: BackgroundView | undefined, selected?: string): Picker {
  const rows = (view?.commands ?? []).map(command => {
    const kindPrefix = command.kind === 'tool' ? `${command.tool ? `工具 ${command.tool}` : '后台工具'} · ` : ''
    return collaborationRow(backgroundKey(command), command.command,
      `${command.member ? `${command.member} · ` : ''}${kindPrefix}${backgroundState(command)} · ${command.id}`,
      command.state === 'unconfirmed' ? 'danger' : 'run')
  })
  return {
    source: 'background', title: '整件工作 · 按启动顺序', tabs: workTabs('background'), rows,
    selected: Math.max(0, rows.findIndex(row => row.value === selected)),
    // 状态排在**这一屏自己的尾巴**上（元信息），不另占一行；「没有后台命令」是空列表的实话。
    hint: `${view?.unknown ? '状态待确认；保留最近已知命令' : rows.length ? `${rows.length} 条在跑` : '没有后台命令'}\nTab/Shift+Tab 切换 · ↑↓ 选择 · Enter 详情 · Esc 返回`,
  }
}
export function backgroundDetail(command: BackgroundCommand, view: BackgroundView | undefined, previous?: BackgroundView['result']): Picker {
  const current = view?.commands.find(one => backgroundKey(one) === backgroundKey(command))
  const result = view?.result && backgroundKey(view.result.target) === backgroundKey(command) ? view.result : previous
  const finish = result?.outcome.ok ? result.outcome.finish : undefined
  const state = result?.outcome.ok ? result.outcome.note : result?.outcome.ok === false ? `停止未确认：${result.outcome.reason}`
    : view?.unknown ? '状态待确认' : current ? backgroundState(current) : '已经结束'
  const isTool = command.kind === 'tool' || finish?.kind === 'tool'
  const toolName = finish?.tool ?? command.tool
  const label = isTool ? '后台工具' : '后台命令'
  const finishLine = finish
    ? isTool
      ? `结果：${finish.stopped ? '已停止' : finish.ok ? '已完成' : '执行失败'}${toolName ? ` · 工具 ${toolName}` : ''}`
      : `结果：${finish.stopped ? '已停止' : finish.ok ? '正常结束' : '异常退出'} · exit ${finish.exit ?? '未知'}`
    : undefined
  return { source: 'background-detail', title: `${label} ${command.id} · ${state}`, tabs: workTabs('background'), selected: 0,
    rows: [collaborationRow('copy', command.kind === 'tool' ? '复制完整结果路径' : '复制完整输出路径'),
      ...(current && !view?.unknown && current.state !== 'stopping' ? [collaborationRow('stop', `${current.state === 'unconfirmed' ? '重试停止' : '停止'} ${command.id}`, command.command, 'danger')] : []),
      collaborationRow('back', '返回后台命令列表')],
    detail: [command.command, `归属：${command.member ?? '主 Agent'}${command.agent ? ` · ${command.agent}` : ''}`,
      `会话：${command.session}`, `执行编号：${command.execution}`, `后台 id：${command.id}`, `${command.kind === 'tool' ? '结果' : '输出'}：${command.outputPath}`,
      ...(current?.reason ? [current.reason] : []), ...(finishLine ? [finishLine, ...(finish?.reason ? [finish.reason] : [])] : [])].map(sanitizeForDisplay),
    hint: '↑↓ 选择 · Enter 执行 · PgUp/PgDn 阅读详情 · Esc 返回' }
}
