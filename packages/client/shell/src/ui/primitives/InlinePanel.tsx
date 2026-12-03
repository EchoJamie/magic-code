import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { useTheme } from '../../theme/context.tsx'
import { Divider } from './Divider.tsx'
import { KeyHints, type KeyHintItem } from './KeyHints.tsx'
import { Spinner } from './Spinner.tsx'
import { TabBar, type TabItem } from './TabBar.tsx'

export type InlinePanelProps = {
  readonly title?: string | undefined
  readonly subtitle?: string | undefined
  readonly tabs?: readonly TabItem[] | undefined
  readonly activeTabId?: string | undefined
  readonly rightHeader?: ReactNode
  readonly width: number
  readonly divider?: boolean | undefined
  readonly compact?: boolean | undefined
  readonly loading?: boolean | undefined
  readonly loadingLabel?: string | undefined
  readonly reducedMotion?: boolean | undefined
  readonly hints?: readonly KeyHintItem[] | undefined
  readonly children?: ReactNode
}

/**
 * Borderless mid-tier inline panel container (D8): top hairline divider, header or TabBar,
 * immediate in-place loading indicator (I8), content body, and Flexbox KeyHints footer.
 */
export function InlinePanel({
  title,
  subtitle,
  tabs,
  activeTabId,
  rightHeader,
  width,
  divider = true,
  compact = false,
  loading = false,
  loadingLabel = 'Loading…',
  reducedMotion = false,
  hints,
  children,
}: InlinePanelProps) {
  const theme = useTheme()

  return (
    <Box flexDirection="column" width={width} gap={compact ? 0 : 1}>
      {divider ? <Divider width={width} /> : null}
      {tabs !== undefined && activeTabId !== undefined ? (
        <TabBar tabs={tabs} activeId={activeTabId} rightSlot={rightHeader} />
      ) : (
        <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <Box flexDirection="row" gap={2}>
            {title !== undefined ? (
              <Text bold color={theme.text.primary}>{title}</Text>
            ) : null}
            {subtitle !== undefined && subtitle !== '' ? (
              <Text color={theme.text.muted}>{subtitle}</Text>
            ) : null}
          </Box>
          {rightHeader !== undefined ? <Box flexShrink={0}>{rightHeader}</Box> : null}
        </Box>
      )}
      {loading ? (
        <Box paddingX={1}>
          <Spinner active reducedMotion={reducedMotion} label={loadingLabel} />
        </Box>
      ) : (
        <Box flexDirection="column">{children}</Box>
      )}
      {hints !== undefined && hints.length > 0 ? (
        <Box paddingX={1}>
          <KeyHints items={hints} maxWidth={Math.max(10, width - 2)} />
        </Box>
      ) : null}
    </Box>
  )
}
