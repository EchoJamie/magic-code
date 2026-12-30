import type { BackgroundCommand, BackgroundFinish, BackgroundTarget, BackgroundView } from '@magic/protocol'
import type { PickerRow } from '../../view.ts'
import { cleanPreservingIndent, cleanSingleLine } from './work-graph-model.ts'

export const backgroundKey = (target: BackgroundTarget): string =>
  JSON.stringify([target.execution, target.session, target.id])

export function backgroundStateLabel(command: BackgroundCommand): string {
  if (command.state === 'stopping') return '停止中'
  if (command.state === 'unconfirmed') return '停止未确认'
  return '运行中'
}

export function isBackgroundTool(command: BackgroundCommand, finish?: BackgroundFinish): boolean {
  return command.kind === 'tool' || finish?.kind === 'tool'
}

export function backgroundToolName(command: BackgroundCommand, finish?: BackgroundFinish): string | undefined {
  return finish?.tool ?? command.tool
}

export function backgroundToolTag(command: BackgroundCommand, finish?: BackgroundFinish): string | undefined {
  if (!isBackgroundTool(command, finish)) return undefined
  const toolName = backgroundToolName(command, finish)
  return toolName ? `工具 ${cleanSingleLine(toolName)}` : '后台工具'
}

export type BackgroundDetailSpec = {
  readonly title: string
  readonly statusText: string
  readonly isTool: boolean
  readonly rows: readonly PickerRow[]
  readonly detail: readonly string[]
}

export function backgroundDetailModel(
  command: BackgroundCommand,
  view: BackgroundView | undefined,
  previous?: BackgroundView['result'],
): BackgroundDetailSpec {
  const current = view?.commands.find((one) => backgroundKey(one) === backgroundKey(command))
  const result = view?.result && backgroundKey(view.result.target) === backgroundKey(command)
    ? view.result
    : previous
  const finish = result?.outcome.ok ? result.outcome.finish : undefined
  const isTool = isBackgroundTool(command, finish)
  const toolName = backgroundToolName(command, finish)
  const label = isTool ? '后台工具' : '后台命令'
  const statusText = result?.outcome.ok
    ? result.outcome.note
    : result?.outcome.ok === false
      ? `停止未确认：${result.outcome.reason}`
      : view?.unknown
        ? '状态待确认'
        : current
          ? backgroundStateLabel(current)
          : '已结束'
  const canStop = current !== undefined && !view?.unknown && current.state !== 'stopping'
  const rows: PickerRow[] = [
    { value: 'copy', label: isTool ? '复制完整结果路径' : '复制完整输出路径', meta: '', current: false },
    ...(canStop
      ? [{
          value: 'stop',
          label: `${current.state === 'unconfirmed' ? '重试停止' : '停止'}${label} ${command.id}`,
          meta: '危险操作',
          current: false,
          tone: 'danger' as const,
        }]
      : []),
  ]
  const cmdLines = command.command.split(/\r?\n/).map(cleanPreservingIndent)
  const firstLine = isTool
    ? `${toolName ? `工具  ${cleanSingleLine(toolName)}  ` : '工具  '}${cmdLines[0] ?? ''}`
    : `命令  ${cmdLines[0] ?? ''}`
  const finishLine = finish
    ? isTool
      ? `结果  ${finish.stopped ? '已停止' : finish.ok ? '已完成' : '执行失败'}${toolName ? ` · 工具 ${cleanSingleLine(toolName)}` : ''}`
      : `结果  ${finish.stopped ? '已停止' : finish.ok ? '正常结束' : '异常退出'} · exit ${finish.exit ?? '未知'}`
    : undefined
  const detail = [
    firstLine,
    ...cmdLines.slice(1).map((line) => `      ${line}`),
    `归属  ${command.member ? `@${cleanSingleLine(command.member)}` : '主会话'}${command.agent ? `  ${cleanSingleLine(command.agent)}` : ''}`,
    `执行编号  ${cleanSingleLine(command.execution)}  会话  ${cleanSingleLine(command.session)}`,
    `${isTool ? '结果路径' : '输出'}  ${cleanSingleLine(command.outputPath)}`,
    ...(current?.reason ? [`原因  ${cleanSingleLine(current.reason)}`] : []),
    ...(finishLine
      ? [
          finishLine,
          ...(finish?.reason ? [cleanSingleLine(finish.reason)] : []),
        ]
      : []),
  ]
  return {
    title: `${label} ${command.id}`,
    statusText,
    isTool,
    rows,
    detail,
  }
}
