import { Box, Text } from 'ink'
import { useEffect, useState } from 'react'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'

export type SpinnerStyle = 'starburst' | 'breathe' | 'dots'

export type SpinnerProps = {
  readonly active?: boolean | undefined
  readonly reducedMotion?: boolean | undefined
  readonly style?: SpinnerStyle | undefined
  readonly startedAt?: number | undefined
  readonly now?: number | null | undefined
  readonly label?: string | undefined
  readonly color?: string | undefined
}

/** Pure frame selector for deterministic tests and static renders. */
export function spinnerFrameAt(
  now: number,
  style: SpinnerStyle = 'starburst',
  reducedMotion = false,
): string {
  if (reducedMotion || style === 'breathe') return SYMBOLS.dot
  const frames = style === 'dots' ? SYMBOLS.dotsFrames : SYMBOLS.spinnerFrames
  const interval = style === 'dots' ? SYMBOLS.dotsIntervalMs : SYMBOLS.spinnerIntervalMs
  const index = Math.floor(Math.max(0, now) / interval) % frames.length
  return frames[index] ?? SYMBOLS.dot
}

/** Whole-second elapsed readout (`0s`, `4s`) — avoids jittery tenth-second pressure. */
export function formatWholeSeconds(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000))
  return `${seconds}s`
}

/**
 * Self-timed calm progress indicator (I5): owns its own 220ms/1000ms timer so
 * neither the message list nor editor re-renders on spinner ticks.
 */
export function Spinner({
  active = true,
  reducedMotion = false,
  style = 'starburst',
  startedAt,
  now = null,
  label,
  color,
}: SpinnerProps) {
  const theme = useTheme()
  const [tickNow, setTickNow] = useState<number>(() => now ?? startedAt ?? 0)

  useEffect(() => {
    if (!active || now !== null) return
    const staticGlyph = reducedMotion || style === 'breathe'
    if (staticGlyph && startedAt === undefined) return

    const intervalMs = staticGlyph
      ? 1000
      : style === 'dots'
        ? SYMBOLS.dotsIntervalMs
        : SYMBOLS.spinnerIntervalMs

    const timer = setInterval(() => {
      setTickNow(Date.now())
    }, intervalMs)
    return () => clearInterval(timer)
  }, [active, reducedMotion, style, startedAt, now])

  const effectiveNow = now ?? tickNow
  const glyph = active
    ? spinnerFrameAt(effectiveNow, style, reducedMotion)
    : SYMBOLS.dot
  const elapsed = startedAt !== undefined ? formatWholeSeconds(effectiveNow - startedAt) : null

  return (
    <Box flexDirection="row" gap={1}>
      <Text color={color ?? theme.accent.brand}>{glyph}</Text>
      {label !== undefined && label !== '' ? (
        <Text color={theme.text.primary}>{label}</Text>
      ) : null}
      {elapsed !== null ? (
        <Text color={theme.text.muted}>{elapsed}</Text>
      ) : null}
    </Box>
  )
}
