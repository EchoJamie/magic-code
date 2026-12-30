import { Box, Text } from 'ink'
import type { ReactNode } from 'react'
import { useTheme } from '../../theme/context.tsx'

export type TabItem = {
  readonly id: string
  readonly label: string
  readonly count?: number | undefined
}

export type TabBarProps = {
  readonly tabs: readonly TabItem[]
  readonly activeId: string
  readonly rightSlot?: ReactNode
  readonly width?: number | undefined
}

/** Borderless panel tab bar using inverted accent fill for the active tab. */
export function TabBar({ tabs, activeId, rightSlot, width }: TabBarProps) {
  const theme = useTheme()

  return (
    <Box flexDirection="row" justifyContent="space-between" paddingX={1} width={width}>
      <Box flexDirection="row" gap={2}>
        {tabs.map((tab) => {
          const active = tab.id === activeId
          const text = tab.count !== undefined ? `${tab.label} (${tab.count})` : tab.label
          if (active) {
            return (
              <Text
                key={tab.id}
                bold
                inverse={theme.tabActiveInverse}
                backgroundColor={theme.tabActiveInverse ? undefined : theme.surface.tabActive}
                color={theme.tabActiveInverse ? undefined : theme.text.onAccent}
              >
                {` ${text} `}
              </Text>
            )
          }
          return (
            <Text key={tab.id} color={theme.text.muted}>
              {` ${text} `}
            </Text>
          )
        })}
      </Box>
      {rightSlot !== undefined ? <Box flexShrink={0}>{rightSlot}</Box> : null}
    </Box>
  )
}
