import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { renderToString } from 'ink'
import { createElement as h } from 'react'
import { matchesOf, screenKey, screenLayout, screenOpened, type ScreenState } from '../src/boards/conversation/transcript.ts'
import { runScreen } from '../src/screen.ts'
import { ThemeProvider } from '../src/theme/context.tsx'
import { resolveTheme } from '../src/theme/tokens.ts'
import {
  InlineTranscriptReader,
  inlineReaderHeightOf,
  renderTranscriptScreenAnsi,
} from '../src/ui/reader/TranscriptScreen.tsx'
import type { LogRow, Picker } from '../src/view.ts'
import { plain } from './screen.ts'

function sampleRows(): readonly LogRow[] {
  return [
    {
      kind: 'user',
      key: 'u:1',
      text: 'Inspect ![shot.png]',
      echoed: true,
      images: [
        {
          marker: 'Image#1',
          name: 'shot.png',
          mime: 'image/png',
          blob: 'blob-1',
          source: '/tmp/shot.png',
          label: 'shot.png',
        },
      ],
    },
    { kind: 'thinking', key: 'th:1', text: 'Checking full details in expanded mode', flowing: false, startedAt: 0, lastAt: 1000 },
    { kind: 'assistant', key: 'a:1', text: 'First response paragraph with keyword needle' },
    { kind: 'user', key: 'u:2', text: 'Follow up question', echoed: true },
    { kind: 'assistant', key: 'a:2', text: 'Final summary line' },
  ]
}

describe('T5 · TranscriptScreen UI and Alt-Screen integration', () => {
  test('renders Crisp Obsidian, Light, and no-color modes cleanly across 100 and 60 columns', () => {
    const layout = screenLayout(sampleRows(), { columns: 100, screenRows: 24 })
    const state = screenOpened(0)

    for (const themeMode of ['dark', 'light', 'no-color'] as const) {
      for (const columns of [100, 60]) {
        const ansi = renderTranscriptScreenAnsi({
          title: 'Refactor TUI Reader',
          layout,
          state,
          hits: [],
          columns,
          bodyHeight: 12,
          themeMode,
        })
        const text = plain(ansi)
        expect(text).not.toMatch(/[┌┐└┘╭╮╰╯├┤┬┴┼]/u)
        expect(text).not.toContain('\u3000')
        expect(text).not.toContain(' · / search')
        expect(text).toContain('Transcript')
        expect(text).toContain('lines 1-')
        expect(text).toContain('[ ]')
        expect(text).toContain('{ }')
        expect(text).toContain('$EDITOR')
      }
    }
  })

  test('turn jump [], material selection {} actions, / search highlight, and v note work together', () => {
    const layout = screenLayout(sampleRows(), { columns: 100, screenRows: 24 })
    let state: ScreenState = screenOpened(0)

    // Without material picked, attach/export actions are absent
    const idleText = plain(renderTranscriptScreenAnsi({ layout, state, hits: [], columns: 100, bodyHeight: 10 }))
    expect(idleText).not.toContain('加入本次输入')
    expect(idleText).not.toContain('导出原图')

    // '{' / '}' selects material spot -> actions appear
    const pickedStep = screenKey(state, { kind: 'materialNext' }, layout)
    expect(pickedStep.kind).toBe('state')
    if (pickedStep.kind !== 'state') return
    state = pickedStep.state
    const pickedText = plain(renderTranscriptScreenAnsi({ layout, state, hits: [], columns: 100, bodyHeight: 10 }))
    expect(pickedText).toContain('Image#1')
    expect(pickedText).toContain('shot.png')
    expect(pickedText).toContain('加入本次输入')
    expect(pickedText).toContain('导出原图')

    // Clear selection by moving cursor down, then search '/' and accept
    const scrolled = screenKey(state, { kind: 'turnDown' }, layout)
    if (scrolled.kind === 'state') state = { ...scrolled.state, picked: null }
    state = { ...state, asking: 'needle' }
    const typingText = plain(renderTranscriptScreenAnsi({ layout, state, hits: [], columns: 100, bodyHeight: 10 }))
    expect(typingText).toContain('/ needle▏')

    const acceptedStep = screenKey(state, { kind: 'accept' }, layout)
    expect(acceptedStep.kind).toBe('state')
    if (acceptedStep.kind === 'state') state = acceptedStep.state
    const hits = matchesOf(layout.lines, state.term)
    expect(hits.length).toBe(1)
    const searchAnsi = renderTranscriptScreenAnsi({ layout, state, hits, columns: 100, bodyHeight: 10 })
    expect(plain(searchAnsi)).toContain('/needle 1/1')

    // Transient note on footer when e.g. missing editor
    const noteText = plain(
      renderTranscriptScreenAnsi({
        layout,
        state: { ...state, note: '没有 $VISUAL / $EDITOR——这一份看不了别的' },
        hits,
        columns: 100,
        bodyHeight: 10,
      }),
    )
    expect(noteText).toContain('没有 $VISUAL / $EDITOR')
  })

  test('runScreen enters and cleanly exits Alt-Screen without pausing stdin', async () => {
    const chunks: string[] = []
    let paused = false
    const rawModes: boolean[] = []

    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(mode: boolean) {
        rawModes.push(mode)
      },
      pause() {
        paused = true
        return this
      },
    }) as unknown as NodeJS.ReadStream

    const stdout = Object.assign(new EventEmitter(), {
      columns: 100,
      rows: 24,
      write(data: string | Uint8Array) {
        chunks.push(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'))
        return true
      },
    }) as unknown as NodeJS.WriteStream

    const rows = sampleRows()
    const running = runScreen({
      stdin,
      stdout,
      title: 'Alt Screen Test',
      startTop: 0,
      read: () => ({ rows, columns: 100, screenRows: 24, title: 'Alt Screen Test' }),
    })

    await Promise.resolve()
    stdin.write('q')
    const exitTop = await running

    const combined = chunks.join('')
    expect(exitTop).toBe(0)
    expect(combined).toContain('\u001b[?1049h')
    expect(combined).toContain('\u001b[?1049l')
    expect(rawModes).toEqual([true, false])
    expect(paused).toBe(false)
  })

  test('InlineTranscriptReader matches inlineReaderHeightOf across widths', () => {
    const reader: NonNullable<Picker['reader']> = {
      key: 'session:s1',
      title: 'Archived Preview · s1',
      rows: sampleRows(),
      top: 0,
    }
    const theme = resolveTheme({ mode: 'dark', preset: 'crisp-obsidian' })

    for (const columns of [100, 60]) {
      const raw = renderToString(
        h(
          ThemeProvider,
          { theme, children: undefined },
          h(InlineTranscriptReader, { reader, columns, rows: 30 }),
        ),
        { columns },
      )
      const text = plain(raw)
      expect(text).toContain('Archived Preview · s1')
      expect(text).toContain('← back')
      expect(text).not.toContain(' · Esc 收起')
      expect(raw.split('\n').length).toBe(inlineReaderHeightOf(reader, columns, 30))
    }
  })
})
