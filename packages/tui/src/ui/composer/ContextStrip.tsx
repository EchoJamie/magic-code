import { useEffect, useState } from 'react'
import { Box, Text } from 'ink'
import type { ShellView } from '../../view.ts'
import { useTheme } from '../../theme/context.tsx'
import { durationText, goalElapsedMs } from '../../boards/conversation/round.ts'
import { currentMember } from '../../boards/conversation/work-graph.ts'
import { Badge } from '../primitives/Badge.tsx'

export type ContextStripProps = {
  readonly view: ShellView
  readonly columns: number
  readonly hideCollabStrip?: boolean | undefined
}

/** Exact line count matching `<ContextStrip />` (I4 single height truth). */
export function contextStripLinesOf(
  view: ShellView,
  options: { readonly hideCollabStrip?: boolean | undefined } = {},
): number {
  const hasGoal = view.goal != null
  const bgCount = view.background?.commands.length ?? 0
  const hasBg = view.background?.unknown === true || bgCount > 0
  const tasks = view.collaboration?.tasks ?? []
  const workers = (view.collaboration?.members ?? []).filter((m) => m.member.name !== 'coordinator')
  const hasCollab = view.collaboration?.collabId !== undefined &&
    (workers.length > 0 || tasks.length > 0 || (view.collaboration?.messages.length ?? 0) > 0)
  const showCollabOrBg = options.hideCollabStrip === true ? false : (hasCollab || hasBg)
  return (hasGoal ? 1 : 0) + (showCollabOrBg ? 1 : 0) + view.queued.length
}

export function ContextStrip({ view, columns, hideCollabStrip = false }: ContextStripProps) {
  const theme = useTheme()
  const goal = view.goal
  const hasGoal = goal != null
  const goalActive = goal?.status === 'active'
  const hasQueue = view.queued.length > 0
  const member = currentMember(view)

  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!goalActive) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [goalActive])

  const bgCount = view.background?.commands.length ?? 0
  const hasBg = view.background?.unknown === true || bgCount > 0
  const tasks = view.collaboration?.tasks ?? []
  const workers = (view.collaboration?.members ?? []).filter((m) => m.member.name !== 'coordinator')
  const hasCollab = view.collaboration?.collabId !== undefined &&
    (workers.length > 0 || tasks.length > 0 || (view.collaboration?.messages.length ?? 0) > 0)
  const showCollabOrBg = !hideCollabStrip && (hasCollab || hasBg)

  if (!hasQueue && !hasGoal && !showCollabOrBg) return null

  const goalElapsedText = goal != null ? durationText(goalElapsedMs(goal, nowMs)) : ''
  const goalTone = goal?.status === 'paused' ? 'warn' : goal?.status === 'done' ? 'ok' : 'purple'
  const goalLabel = goal?.status === 'paused' ? 'Goal ⏸' : goal?.status === 'done' ? 'Goal ✓' : 'Goal'
  const goalMeta = goal?.status === 'paused'
    ? `已暂停 ${goalElapsedText} · /goal 恢复 · /goal stop`
    : goal?.status === 'done'
      ? `已完成 ${goalElapsedText} · /goal stop`
      : `${goalElapsedText} · /goal pause · /goal stop`

  const doneTasks = tasks.filter((t) => t.status === 'done').length
  const runningWorkers = workers.filter((m) => m.member.state === 'working').length

  return (
    <Box flexDirection="column" width={columns} paddingX={1}>
      {hasGoal && goal != null ? (
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row" gap={1} flexGrow={1}>
            <Badge label={goalLabel} tone={goalTone} padded={false} />
            <Text color={theme.text.secondary} wrap="truncate-end">{goal.text}</Text>
          </Box>
          <Box flexShrink={0}>
            <Text color={theme.text.muted}>{goalMeta}</Text>
          </Box>
        </Box>
      ) : null}

      {showCollabOrBg ? (
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row" gap={2} flexGrow={1}>
            {member !== undefined ? (
              <Box flexDirection="row" gap={1}>
                <Badge label={`@${member.member.name}`} tone={member.member.lastError ? 'danger' : 'brand'} padded={false} />
                <Text color={theme.text.secondary} wrap="truncate-end">
                  {[
                    member.member.role,
                    member.member.readonly ? 'ro' : undefined,
                    member.member.workspaceMode === 'worktree' ? 'worktree' : undefined,
                    member.member.model?.choice,
                    member.member.state,
                  ].filter(Boolean).join(' · ')}
                </Text>
              </Box>
            ) : hasCollab ? (
              <Box flexDirection="row" gap={1}>
                <Badge label="Swarm" tone="brand" padded={false} />
                <Text color={theme.text.muted}>
                  {[
                    workers.length > 0 ? `${workers.length} workers (${runningWorkers} running)` : '',
                    tasks.length > 0 ? `${doneTasks}/${tasks.length} tasks` : '',
                    (view.collaboration?.messages.length ?? 0) > 0 ? `#${view.collaboration!.messages.at(-1)!.seq} board` : '',
                  ].filter(Boolean).join(' · ')}
                </Text>
              </Box>
            ) : null}
            {hasBg ? (
              <Text color={theme.text.muted}>
                {view.background?.unknown ? 'Background tasks pending' : `${bgCount} background`}
              </Text>
            ) : null}
          </Box>
          <Box flexShrink={0}>
            <Text color={theme.text.muted}>/ps</Text>
          </Box>
        </Box>
      ) : null}

      {view.queued.map((item, idx) => (
        <Box key={`${item.ref}:${idx}`} flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row" gap={1} flexGrow={1}>
            <Badge label={`Queue ${idx + 1}`} tone="brand" />
            <Text color={theme.text.secondary} wrap="truncate-end">{item.text}</Text>
          </Box>
          {idx === 0 ? (
            <Box flexShrink={0}>
              <Text color={theme.text.muted}>Alt+↑ recall</Text>
            </Box>
          ) : null}
        </Box>
      ))}
    </Box>
  )
}
