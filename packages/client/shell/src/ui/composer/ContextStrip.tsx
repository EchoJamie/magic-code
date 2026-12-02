import { Box, Text } from 'ink'
import type { ShellView } from '../../view.ts'
import { useTheme } from '../../theme/context.tsx'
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
  const hasGoal = view.goal != null
  const bgCount = view.background?.commands.length ?? 0
  const hasBg = view.background?.unknown === true || bgCount > 0
  const hasCollab = view.collaboration?.collaboration !== undefined &&
    (view.collaboration.members.length > 1 || (view.collaboration.workGraph?.length ?? 0) > 0)

  if (!hasQueue && !hasGoal && !hasBg && !hasCollab) return null

  return (
    <Box flexDirection="column" width={columns} paddingX={1}>
      {hasGoal && view.goal != null ? (
        <Box flexDirection="row" justifyContent="space-between">
          <Box flexDirection="row" gap={1} flexGrow={1}>
            <Badge label="Goal" tone="purple" padded={false} />
            <Text color={theme.text.secondary} wrap="truncate-end">{view.goal.text}</Text>
          </Box>
          <Box flexShrink={0}>
            <Text color={theme.text.muted}>/goal clear</Text>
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
