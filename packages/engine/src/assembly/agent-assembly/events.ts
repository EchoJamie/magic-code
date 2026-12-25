import type {
  BackgroundChange,
  EventDataOf,
  EventKind,
  KernelEvent,
  SessionId,
  StepId,
  Timestamp,
  TurnId,
} from '@magic/protocol'
import type { EventStamper } from '@magic/agent-core'

export type EngineEventStamper = EventStamper & {
  setGeneration?(generation: number): void
}

export function createStamper(input: {
  readonly records: { nextId(): number }
  readonly session: SessionId
  readonly now: () => Timestamp
}): EngineEventStamper {
  let turn: TurnId | null = null
  let step: StepId | null = null
  let generation = 0

  return {
    stamp: <K extends EventKind>(kind: K, data: EventDataOf[K]): KernelEvent =>
      ({
        id: input.records.nextId(),
        session: input.session,
        turn,
        step,
        ...(generation === 0 ? {} : { generation }),
        at: input.now(),
        kind,
        data,
      }) as KernelEvent,

    beginTurn: (value: TurnId | undefined): void => {
      turn = value ?? null
      step = null
    },
    beginStep: (value: StepId | undefined): void => {
      step = value ?? null
    },
    setGeneration: (value: number): void => {
      generation = value
    },
  }
}

/** 后台事实只带命令、真实结果和输出路径；内部旁注不冒充用户输入。 */
export function backgroundNoticeText(finish: BackgroundChange): string {
  const first = finish.command.split('\n', 1)[0]?.trim() ?? ''
  const shown = first.length > 80 ? `${first.slice(0, 80)}…` : first
  if (finish.kind === 'tool') {
    const toolName = finish.tool ?? 'async'
    if ('state' in finish) {
      return `〔后台工具停止未确认〕${finish.id}（${toolName}）· ${shown}\n${finish.reason}\n完整结果在 ${finish.outputPath}\n工具任务仍需确认，不得另起等效调用。`
    }
    const how =
      finish.stopped === true
        ? '后台工具已停掉'
        : finish.ok
          ? '后台工具完成了'
          : '后台工具失败了'
    return [
      `〔${how}〕${finish.id}（工具 ${toolName}）· ${shown}`,
      `完整结果在 ${finish.outputPath}`,
      ...(finish.reason ? [finish.reason] : []),
      ...(finish.stoppedBy === 'user' ? ['用户主动停止；不得将此当作普通失败立即重启等效调用。'] : []),
    ].join('\n')
  }
  if ('state' in finish) {
    return `〔后台命令停止未确认〕${finish.id} · ${finish.command}\n${finish.reason}\n完整输出在 ${finish.outputPath}\n命令仍需确认，不得另起等效命令。`
  }
  const how =
    finish.stopped === true
      ? '后台命令已停掉'
      : finish.ok
        ? '后台命令跑完了'
        : '后台命令结束了（非正常退出）'
  const code = finish.exit === null ? '退出码读不到' : `exit ${finish.exit}`

  return [
    `〔${how}〕${finish.id}（${code}）· ${shown}`,
    `完整输出在 ${finish.outputPath}`,
    ...(finish.reason ? [finish.reason] : []),
    ...(finish.stoppedBy === 'user' ? ['用户主动停止；不得将此当作普通失败立即重启等效命令。'] : []),
  ].join('\n')
}
