import { Box, Text } from 'ink'
import { isTargetOffline, type LogRow, type ShellView } from '../../view.ts'
import { useTheme } from '../../theme/context.tsx'
import { SYMBOLS } from '../../theme/tokens.ts'
import { KeyHints } from '../primitives/KeyHints.tsx'
import { Spinner } from '../primitives/Spinner.tsx'

function descriptionInFragment(text: string): string | undefined {
  const match = /"description"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  if (match === null) return undefined
  try {
    const decoded = JSON.parse(`"${match[1]}"`)
    return typeof decoded === 'string' && decoded.trim() !== '' ? decoded.trim() : undefined
  } catch {
    return undefined
  }
}

function runningToolAction(row: Extract<LogRow, { readonly kind: 'tool' }>): string {
  const args = row.args
  if (args === null) return descriptionInFragment(row.argsText) ?? row.name
  const description = args['description']
  if (typeof description === 'string' && description.trim() !== '') return description.trim()
  const command = args['command'] ?? args['cmd']
  if (typeof command === 'string') {
    const first = command.split('\n', 1)[0]?.trim() ?? ''
    if (first !== '') return first
  }
  return row.name
}

export type ActivityBarProps = {
  readonly view: ShellView
  readonly columns: number
  readonly now?: number | null | undefined
  readonly hideHints?: boolean | undefined
}

/**
 * THE SINGLE active progress & timer surface on screen (I5):
 * Owns its own 220ms starburst (or 2.4s breathe / reducedMotion) + whole-second clock
 * inside `<Spinner>` so neither the message list nor text editor re-renders on ticks.
 */
export function ActivityBar({ view, columns, now = null, hideHints = false }: ActivityBarProps) {
  const theme = useTheme()

  const voice = view.voice
  const targetOffline = isTargetOffline(view)
  const lost = view.status.state === 'lost' || targetOffline
  const compacting = !lost &&
    view.compactions.some((one) => one.session === view.sessionId && one.state.state === 'running')
  const roundActive = view.round !== null && view.round.end === null

  if (voice == null && !compacting && !roundActive && view.status.state !== 'retrying' && view.status.state !== 'waiting') {
    return null
  }

  if (lost && (roundActive || view.status.state === 'retrying' || view.status.state === 'waiting')) {
    const label = targetOffline
      ? `${SYMBOLS.warn} Remote node ${view.targetStatus?.state === 'reconnecting' ? 'reconnecting' : 'offline'} — turn status unconfirmed`
      : `${SYMBOLS.warn} Turn status unconfirmed`
    return (
      <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
        <Text color={theme.text.muted}>{label}</Text>
      </Box>
    )
  }

  if (lost && voice == null) return null

  if (voice != null) {
    return (
      <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
        <Spinner
          active
          style={view.spinnerStyle}
          label={voice.state === 'recording' ? 'Recording voice…' : 'Transcribing…'}
          now={now}
        />
        {hideHints ? null : <KeyHints items={[{ key: 'Esc', label: 'cancel' }]} />}
      </Box>
    )
  }

  if (compacting) {
    return (
      <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
        <Spinner
          active
          style={view.spinnerStyle}
          label="Compacting conversation…"
          now={now}
        />
      </Box>
    )
  }

  if (view.status.state === 'retrying') {
    const base = view.status.amount ? `Retrying ${view.status.amount}` : 'Retrying'
    const label = view.status.hint ? `${base} (${view.status.hint})` : `${base}…`
    return (
      <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
        <Spinner
          active
          style={view.spinnerStyle}
          color={theme.semantic.warn}
          label={label}
          now={now}
        />
        {hideHints ? null : <KeyHints items={[{ key: 'Esc', label: 'stop' }]} />}
      </Box>
    )
  }

  if (view.status.state === 'waiting' || (view.round?.waiting.length ?? 0) > 0) {
    return (
      <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
        <Box flexDirection="row" gap={1}>
          <Text color={theme.semantic.warn}>{SYMBOLS.attention}</Text>
          <Text color={theme.text.primary}>Waiting for your decision</Text>
        </Box>
      </Box>
    )
  }

  if (!roundActive || view.round === null) return null

  const rawStart = view.round.start + (view.turnDuration === 'active' ? view.round.waited : 0)
  const startedAt = now !== null || Date.now() - rawStart < 86_400_000 ? rawStart : undefined

  const run = view.runs.find((one) => one.session === view.sessionId)
  if (run?.state === 'stopping') {
    return (
      <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
        <Spinner
          active
          style={view.spinnerStyle}
          startedAt={startedAt}
          label="Stopping…"
          now={now}
        />
      </Box>
    )
  }

  const runningTools = view.rows.filter(
    (row): row is Extract<LogRow, { readonly kind: 'tool' }> => row.kind === 'tool' && row.state === 'running',
  )
  const label = runningTools.length > 1
    ? `Running ${runningTools.length} tools…`
    : runningTools[0] !== undefined
      ? `${runningToolAction(runningTools[0])}…`
      : 'Thinking…'

  return (
    <Box flexDirection="row" justifyContent="space-between" paddingX={2} width={columns}>
      <Spinner
        active
        style={view.spinnerStyle}
        startedAt={startedAt}
        label={label}
        now={now}
      />
      {hideHints ? null : <KeyHints items={[{ key: 'Esc', label: 'stop' }]} />}
    </Box>
  )
}
