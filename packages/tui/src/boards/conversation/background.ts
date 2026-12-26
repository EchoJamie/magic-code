import type { BackgroundCommand, BackgroundTarget } from '@magic/protocol'

export const backgroundKey = (target: BackgroundTarget): string =>
  JSON.stringify([target.execution, target.session, target.id])

export function backgroundStateLabel(command: BackgroundCommand): string {
  if (command.state === 'stopping') return '停止中'
  if (command.state === 'unconfirmed') return '停止未确认'
  return '运行中'
}
