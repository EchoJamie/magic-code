import { SOFTWARE_BUILD, SOFTWARE_VERSION, formatSoftwareVersion } from '@magic/protocol'
import { Box, Text } from 'ink'
import { useTheme } from '../../theme/context.tsx'
import { MAGIC_WORDMARK, SYMBOLS } from '../../theme/tokens.ts'

export type WelcomeHeaderProps = {
  readonly columns: number
  readonly version?: string | undefined
  readonly build?: string | undefined
  readonly modelLabel?: string | null | undefined
  readonly workspace?: string | null | undefined
  readonly home?: string | undefined
  readonly branch?: string | null | undefined
}

function shortenPath(path: string, home: string | undefined): string {
  if (home === undefined || home === '') return path
  const normalized = home.replace(/\/+$/u, '')
  if (normalized === '') return path
  if (path === normalized) return '~'
  return path.startsWith(`${normalized}/`) ? `~${path.slice(normalized.length)}` : path
}

/**
 * Left-aligned refined rounded half-block `MAGIC` wordmark + right-side environment summary.
 * Retains the full 3-line wordmark down to 60 columns (Scenario 1 & Scenario 8).
 */
export function WelcomeHeader({
  columns,
  version,
  build,
  modelLabel,
  workspace,
  home,
  branch,
}: WelcomeHeaderProps) {
  const theme = useTheme()

  if (columns < 12) return null

  const effectiveBuild = (build ?? SOFTWARE_BUILD).trim()
  const displayVersion = version ?? (
    columns >= 72 && effectiveBuild !== ''
      ? formatSoftwareVersion({ version: SOFTWARE_VERSION, build: effectiveBuild }, 'vstandard')
      : formatSoftwareVersion({ version: SOFTWARE_VERSION }, 'vshort')
  )
  const shortWorkspace = workspace != null && workspace !== '' ? shortenPath(workspace, home) : null
  const cleanBranch = branch != null && branch !== '' ? branch.replace(/^[⎇⑂]\s*/u, '') : null
  const gap = columns >= 72 ? 4 : 2

  if (columns < 44) {
    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Box flexDirection="row" gap={2}>
          <Text color={theme.accent.brand} bold>MAGIC</Text>
          <Text color={theme.text.primary} bold>Magic Code</Text>
          <Text color={theme.text.muted}>{displayVersion}</Text>
        </Box>
        {modelLabel != null && modelLabel !== '' ? (
          <Text color={theme.text.secondary} wrap="truncate-end">{modelLabel}</Text>
        ) : null}
      </Box>
    )
  }

  const hasModel = modelLabel != null && modelLabel !== ''
  const hasEnv = shortWorkspace !== null || cleanBranch !== null
  const rightLineCount = 1 + (hasModel ? 1 : 0) + (hasEnv ? 1 : 0)
  const rightTopPad = rightLineCount >= 3 ? 0 : 1

  return (
    <Box flexDirection="row" paddingLeft={2} paddingRight={1} paddingY={1} gap={gap}>
      <Box flexDirection="column" flexShrink={0}>
        {MAGIC_WORDMARK.map((line, idx) => (
          <Text key={idx} color={theme.accent.brand}>
            {line}
          </Text>
        ))}
      </Box>
      <Box flexDirection="column" flexGrow={1} marginTop={rightTopPad}>
        <Box flexDirection="row" gap={2}>
          <Text color={theme.text.primary} bold>Magic Code</Text>
          <Text color={theme.text.muted}>{displayVersion}</Text>
        </Box>
        {hasModel ? (
          <Text color={theme.text.secondary} wrap="truncate-end">{modelLabel}</Text>
        ) : null}
        {hasEnv ? (
          <Box flexDirection="row" gap={2}>
            {shortWorkspace !== null ? (
              <Text color={theme.text.muted} wrap="truncate-end">{shortWorkspace}</Text>
            ) : null}
            {cleanBranch !== null ? (
              <Text color={theme.accent.purple} wrap="truncate-end">{`${SYMBOLS.branch} ${cleanBranch}`}</Text>
            ) : null}
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}
