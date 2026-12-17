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
}

/**
 * Compact 1–2 line contextual strip directly above `ActivityBar` / top input divider:
 * queued message pills (`[Queue 1]`), active `/goal`, background count, and active sub-session target.
 */
export function ContextStrip({ view, columns }: ContextStripProps) {
  const theme = useTheme()
  const member = currentMember(view)
  const hasQueue = view.queued.length > 0
  const goal = view.goal
  const hasGoal = goal != null
  const goalActive = goal?.status === 'active'
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!goalActive) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [goalActive])

  const bgCount = view.background?.commands.length ?? 0
  const hasBg = view.background?.unknown === true || bgCount > 0
  const hasCollab = view.collaboration?.collaboration !== undefined &&
    (view.collaboration.members.length > 1 || (view.collaboration.workGraph?.length ?? 0) > 0)

  if (!hasQueue && !hasGoal && !hasBg && !hasCollab) return null

  const goalElapsedText = goal != null ? durationText(goalElapsedMs(goal, nowMs)) : ''
  const goalTone = goal?.status === 'paused' ? 'warn' : goal?.status === 'done' ? 'ok' : 'purple'
  const goalLabel = goal?.status === 'paused' ? 'Goal ⏸' : goal?.status === 'done' ? 'Goal ✓' : 'Goal'
  const goalMeta = goal?.status === 'paused'
    ? `已暂停 ${goalElapsedText} · /goal 恢复 · /goal stop`
    : goal?.status === 'done'
      ? `已完成 ${goalElapsedText} · /goal stop`
      : `${goalElapsedText} · /goal pause · /goal stop`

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

      {hasCollab || hasBg ? (
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row" gap={2} flexGrow={1}>
            {member !== undefined ? (
              <Box flexDirection="row" gap={1}>
                <Badge label={`@${member.agent.name}`} tone="brand" padded={false} />
                <Text color={theme.text.secondary} wrap="truncate-end">{member.agent.role}</Text>
              </Box>
            ) : hasCollab ? (
              <Box flexDirection="row" gap={1}>
                <Badge label="WorkGraph" tone="brand" padded={false} />
                <Text color={theme.text.muted}>
                  {`${view.collaboration?.workGraph?.length ?? 0} nodes`}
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
