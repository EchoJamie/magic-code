import { describe, expect, test } from 'bun:test'
import type { Command, SessionId } from '@magic/contracts'
import { createComposerController } from '../src/controllers/composer-controller.ts'
import type { DraftRef } from '../src/components/inline.ts'
import {
  buildQueuedRecall,
  computeCompletion,
  nextImageNumber,
  opensPathAt,
  restoreUnackedQueued,
  verticalCaretMove,
} from '../src/store/composerSlice.ts'
import { createView, openPicker, type ShellView } from '../src/view.ts'

describe('store/composerSlice pure state helpers', () => {
  test('opensPathAt only triggers on unescaped word-boundary @', () => {
    expect(opensPathAt('@', 1)).toBe(true)
    expect(opensPathAt('see @', 5)).toBe(true)
    expect(opensPathAt('line1\n@', 7)).toBe(true)
    expect(opensPathAt('foo@', 4)).toBe(false)
    expect(opensPathAt('\\@', 2)).toBe(false)
    expect(opensPathAt('@abc', 1)).toBe(true)
    expect(opensPathAt('@abc', 2)).toBe(false)
  })

  test('computeCompletion suppresses candidates when standing at end of bound ref or browsing history', () => {
    const base = createView()
    const skillRef: DraftRef = {
      kind: 'skill',
      marker: '/review',
      name: 'review',
      source: '/skills/review.md',
      start: 0,
      end: 7,
    }
    const typingSlash = computeCompletion(
      {
        ...base,
        draft: '/rev',
        caret: 4,
        skills: {
          skills: [
            {
              name: 'review',
              description: 'Review diff',
              path: '/skills/review.md',
              label: '项目 .magic/skills',
              source: 'project',
              origin: 'magic',
            },
          ],
          problems: [],
        },
      },
      false,
    )
    expect(typingSlash.completion?.candidates.map((c) => c.name)).toContain('/review')

    const alreadyBound = computeCompletion(
      {
        ...base,
        draft: '/review',
        caret: 7,
        refs: [skillRef],
        skills: {
          skills: [
            {
              name: 'review',
              description: 'Review diff',
              path: '/skills/review.md',
              label: '项目 .magic/skills',
              source: 'project',
              origin: 'magic',
            },
          ],
          problems: [],
        },
      },
      false,
    )
    expect(alreadyBound.completion).toBeNull()

    const browsing = computeCompletion({ ...base, draft: '/help', caret: 5 }, true)
    expect(browsing.completion).toBeNull()
  })

  test('verticalCaretMove navigates wrapped rows while skipping inside inline refs and returns null for single-row input', () => {
    const single = verticalCaretMove('hello', [], 2, 40, -1, null)
    expect(single).toBeNull()

    const fileRef: DraftRef = {
      kind: 'file',
      marker: '@src/index.ts',
      source: '/repo/src/index.ts',
      start: 4,
      end: 17,
    }
    const multiline = 'row0\n1234@src/index.ts tail'
    // Start on row 1 col 10 -> inside/around ref -> moving up should land on row 0 without entering ref bounds
    const movedUp = verticalCaretMove(multiline, [fileRef], 18, 40, -1, null)
    expect(movedUp).not.toBeNull()
    expect(movedUp!.caret).toBeLessThanOrEqual(4)
  })

  test('restoreUnackedQueued restores unacked queued messages with shifted ref offsets and retains acked entries', () => {
    const base = createView()
    const ref: DraftRef = { kind: 'file', marker: '@a.ts', source: '/repo/a.ts', start: 5, end: 10 }
    const view: ShellView = {
      ...base,
      draft: 'current',
      caret: 3,
      refs: [{ kind: 'file', marker: '@cur.ts', source: '/repo/cur.ts', start: 0, end: 7 }],
      queued: [
        { ref: 'ack-1', text: 'already acked', ack: true },
        { ref: 'u-1', text: 'read @a.ts', refs: [ref] },
      ],
    }

    const restored = restoreUnackedQueued(view)
    expect(restored.unacked).toHaveLength(1)
    expect(restored.view.queued.map((one) => one.ref)).toEqual(['ack-1'])
    expect(restored.view.draft).toBe('current\n\nread @a.ts')
    expect(restored.view.caret).toBe(3)
    expect(restored.restoredRefs).toEqual([{ ...ref, start: 14, end: 19 }])
  })

  test('buildQueuedRecall withdraws pending/executing items and shifts restored wire refs', () => {
    const base = createView()
    const view: ShellView = {
      ...base,
      draft: '',
      caret: 0,
      inputMember: 'agent-1',
      queued: [
        { ref: 'q1', text: 'first @f.ts' },
        { ref: 'q2', text: 'second' },
      ],
      pendingInputs: [
        {
          ref: 'q1',
          revision: 4,
          state: 'pending',
          purpose: 'current',
          at: 1,
          input: {
            text: 'first @f.ts',
            ref: 'q1',
            purpose: 'current',
            refs: [{ kind: 'file', at: 6, marker: '@f.ts', source: '/repo/f.ts' }],
          },
        },
      ],
    }

    const recalled = buildQueuedRecall(view, view.inputMember)
    expect(recalled).not.toBeNull()
    expect(recalled!.nextView.queued).toEqual([])
    expect(recalled!.nextView.draft).toBe('first @f.ts\n\nsecond')
    expect(recalled!.nextView.refs).toEqual([
      { kind: 'file', start: 6, end: 11, marker: '@f.ts', source: '/repo/f.ts' },
    ])
    expect(recalled!.commands).toEqual([
      { type: 'input.manage', action: 'withdraw', ref: 'q1', revision: 4, member: 'agent-1' },
    ])
  })

  test('nextImageNumber adopts existing Image#N markers and avoids collisions', () => {
    const map = new Map<string, number>()
    const existingRefs: DraftRef[] = [
      {
        kind: 'image',
        marker: 'Image#3',
        name: 'shot.png',
        mime: 'image/png',
        source: '/tmp/shot.png',
        label: 'shot.png',
        blob: 'blob-3',
        start: 0,
        end: 7,
      },
    ]
    expect(nextImageNumber(map, 'blob-3', existingRefs)).toBe(3)
    expect(nextImageNumber(map, 'blob-new', existingRefs)).toBe(4)
  })
})

describe('controllers/composer-controller lifecycle', () => {
  function setup() {
    let view = createView()
    const sent: Command[] = []
    const layers: { tag: string; draft: string }[] = []
    let openPathsCount = 0
    const controller = createComposerController<{ tag: string; draft: string }>({
      isReady: () => true,
      isConnected: () => true,
      getView: () => view,
      commit: (next) => {
        view = next
      },
      send: (cmd) => sent.push(cmd),
      resetImageNames: () => {},
      adoptImageNames: () => {},
      snapshotLayer: () => ({ tag: 'snap', draft: view.draft }),
      restoreLayer: (layer) => {
        view = { ...view, draft: layer.draft, caret: layer.draft.length }
      },
      pushLayer: (layer) => layers.push(layer),
      openPathsAt: () => {
        openPathsCount += 1
      },
      readHistory: (_session: SessionId) => {},
      submitOverlay: () => ({ exit: false }),
    })
    return { controller, getView: () => view, sent, layers, getOpenPathsCount: () => openPathsCount }
  }

  test('history browsing preserves original draft across up/down traversal and clears on new edit', () => {
    const { controller, getView } = setup()
    controller.rememberInput('first prompt', [])
    controller.rememberInput('second prompt', [])
    controller.insertAt('unsent draft')

    controller.recallHistory(-1)
    expect(getView().draft).toBe('second prompt')
    expect(controller.isBrowsingHistory()).toBe(true)

    controller.recallHistory(-1)
    expect(getView().draft).toBe('first prompt')

    controller.recallHistory(1)
    expect(getView().draft).toBe('second prompt')

    controller.recallHistory(1)
    expect(getView().draft).toBe('unsent draft')
    expect(controller.isBrowsingHistory()).toBe(false)
  })

  test('typeChar @ captures pre-@ draft snapshot before opening paths picker', () => {
    const { controller, getView, layers, getOpenPathsCount } = setup()
    controller.insertAt('open ')
    controller.typeChar('@')
    expect(getView().draft).toBe('open @')
    expect(getOpenPathsCount()).toBe(1)
    expect(layers).toEqual([{ tag: 'snap', draft: 'open ' }])
  })

  test('clearDraftToHistory records cleared draft and acceptBatchHistory removes cleared history through threshold', () => {
    const { controller, getView } = setup()
    controller.insertAt('temp note')
    expect(controller.clearDraftToHistory()).toBe(true)
    expect(getView().draft).toBe('')
    expect(controller.getHistory()).toHaveLength(1)
    expect(controller.getHistory()[0]?.cleared).toBe(1)

    controller.acceptBatchHistory(controller.getHistory(), 1)
    expect(controller.getHistory()).toEqual([])
  })

  test('picker open blocks nothing in unit helpers while view dock stays consistent', () => {
    const base = openPicker(createView(), { source: 'status', rows: [], selected: 0 })
    expect(computeCompletion(base, false).completion).toBeNull()
  })
})
