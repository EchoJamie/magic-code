import { Box, useStdout, useWindowSize } from 'ink'
import type { ReactNode } from 'react'

export type ViewportSize = {
  readonly columns: number
  readonly rows: number
}

/** Safe terminal dimensions with minimum floor to prevent Ink layout collapse. */
export function useViewportSize(): ViewportSize {
  const { columns, rows } = useWindowSize()
  return {
    columns: Math.max(20, columns || 80),
    rows: Math.max(8, rows || 24),
  }
}

/**
 * Clamp layout width to injected TTY streams (`FakeTty` in `record()`) without overriding
 * explicit `columns` passed into `renderToString(...)` (whose default `StdoutContext` points to `process.stdout`).
 */
export function useEffectiveWidth(columns: number): number {
  const { stdout } = useStdout()
  const ttyCols = stdout !== undefined && stdout !== process.stdout && stdout.isTTY === true && typeof stdout.columns === 'number' && stdout.columns > 0
    ? stdout.columns
    : undefined
  return ttyCols !== undefined ? Math.min(Math.max(1, columns), ttyCols) : Math.max(1, columns)
}

export type ViewportProps = {
  readonly columns?: number | undefined
  readonly rows?: number | undefined
  readonly maxHeight?: number | undefined
  readonly children?: ReactNode
}

/**
 * Single inline viewport boundary container (I4): clamps dynamic height to `rows - 1`
 * to prevent Ink full-screen overflow without duplicate manual line-height accounting.
 */
export function Viewport({ columns, rows, maxHeight, children }: ViewportProps) {
  const detected = useViewportSize()
  const width = useEffectiveWidth(columns ?? detected.columns)
  const height = maxHeight ?? Math.max(1, (rows ?? detected.rows) - 1)

  return (
    <Box flexDirection="column" width={width} maxHeight={height} overflowY="hidden">
      {children}
    </Box>
  )
}
