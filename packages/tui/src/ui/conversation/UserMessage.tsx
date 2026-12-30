import { Box, Text } from 'ink'
import type { UsedSkill } from '@magic/protocol'
import { wrapColumn } from '../../components/column-wrap.ts'
import { inkWidthBudget } from '../../components/lines.ts'
import type { UserImage } from '../../view.ts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { Badge } from '../primitives/Badge.tsx'
import { useEffectiveWidth } from '../primitives/Viewport.tsx'

export type UserMessageProps = {
  readonly text: string
  readonly columns: number
  readonly images?: readonly UserImage[] | undefined
  readonly skills?: readonly UsedSkill[] | undefined
}

/**
 * Full-width soft tinted user message block (`surface.user`) with `❯` anchor
 * and optional compact attachment badges.
 */
export function UserMessage({ text, columns, images, skills }: UserMessageProps) {
  const theme = useTheme()
  const safeColumns = useEffectiveWidth(columns)
  const trimmed = text.replace(/\r\n/g, '\n').replace(/\r/g, '').replace(/^\n+|\n+$/g, '')
  if (trimmed === '' && (images === undefined || images.length === 0)) return null

  const contentWidth = Math.max(1, safeColumns - 4)
  const visualLines: string[] = []
  for (const rawLine of trimmed.split('\n')) {
    for (const part of wrapColumn(rawLine.normalize(), contentWidth)) visualLines.push(part)
  }

  return (
    <Box flexDirection="column">
      {visualLines.map((line, idx) => (
        <Box
          key={idx}
          flexDirection="row"
          width={inkWidthBudget(safeColumns, line)}
          backgroundColor={theme.surface.user}
          paddingX={1}
        >
          <Box width={2} flexShrink={0}>
            <Text color={theme.accent.brand} bold backgroundColor={theme.surface.user}>
              {idx === 0 ? `${SYMBOLS.cursor} ` : '  '}
            </Text>
          </Box>
          <Text color={theme.text.primary} backgroundColor={theme.surface.user}>
            {line === '' ? ' ' : line}
          </Text>
        </Box>
      ))}
      {(images !== undefined && images.length > 0) || (skills !== undefined && skills.length > 0) ? (
        <Box
          flexDirection="row"
          gap={1}
          width={inkWidthBudget(
            safeColumns,
            ...(images?.map((img) => img.marker) ?? []),
            ...(skills?.map((skill) => `/${skill.name}`) ?? []),
          )}
          backgroundColor={theme.surface.user}
          paddingLeft={3}
          paddingRight={1}
          flexWrap="wrap"
        >
          {images?.map((img) => (
            <Badge key={img.marker} label={img.marker} tone="brand" />
          ))}
          {skills?.map((skill) => (
            <Badge key={skill.name} label={`/${skill.name}`} tone="ref" />
          ))}
        </Box>
      ) : null}
    </Box>
  )
}
