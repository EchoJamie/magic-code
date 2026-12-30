import { describe, expect, test } from 'bun:test'
import type { Command, SessionId } from '@magic/protocol'
import { createComposerController } from '../src/controllers/composer-controller.ts'
import type { DraftRef } from '../src/components/inline.ts'
import {
  applyConfirmedRecalls,
  computeCompletion,
  nextImageNumber,
  opensPathAt,
  planQueuedRecall,
  restoreUnackedQueued,
  verticalCaretMove,
  type PendingRecallEntry,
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

  test('planQueuedRecall separates pending, executing, and unacked items and deduplicates repeat Alt+Up', () => {
    const base = createView()
    const view: ShellView = {
      ...base,
      sessionId: 's1',
      draft: '',
      caret: 0,
      inputMember: 'agent-1',
      queued: [
        { ref: 'q-exec', text: 'already executing' },
        { ref: 'q-pend', text: 'first @f.ts' },
        { ref: 'q-unacked', text: 'in-flight' },
      ],
      pendingInputs: [
        {
          ref: 'q-exec',
          revision: 2,
          state: 'executing',
          purpose: 'current',
          at: 0,
          input: { text: 'already executing', ref: 'q-exec', purpose: 'current' },
        },
        {
          ref: 'q-pend',
          revision: 4,
          state: 'pending',
          purpose: 'current',
          at: 1,
          input: {
            text: 'first @f.ts',
            ref: 'q-pend',
            purpose: 'current',
            refs: [{ kind: 'file', at: 6, marker: '@f.ts', source: '/repo/f.ts' }],
          },
        },
      ],
    }

    const existing = new Map<string, PendingRecallEntry>()
    const first = planQueuedRecall(view, view.inputMember, existing)
    expect(first.commands).toEqual([
      { type: 'input.manage', action: 'withdraw', ref: 'q-pend', revision: 4, member: 'agent-1' },
    ])
    expect(first.added).toEqual([
      {
        ref: 'q-pend',
        text: 'first @f.ts',
        refs: [{ kind: 'file', start: 6, end: 11, marker: '@f.ts', source: '/repo/f.ts' }],
        sessionId: 's1',
        member: 'agent-1',
        sent: true,
        revision: 4,
      },
      {
        ref: 'q-unacked',
        text: 'in-flight',
        sessionId: 's1',
        member: 'agent-1',
        sent: false,
      },
    ])

    // 重复按 Alt+Up 去重：同 revision 不重发 withdraw，也不重复追加
    for (const entry of first.added) existing.set(entry.ref, entry)
    const repeat = planQueuedRecall(view, view.inputMember, existing)
    expect(repeat.commands).toEqual([])
    expect(repeat.added).toEqual([])

    // 若 pending 条目被编辑致 revision 递增，再次 Alt+Up 使用新 revision 重发 withdraw
    const editedView: ShellView = {
      ...view,
      pendingInputs: view.pendingInputs.map((one) =>
        one.ref === 'q-pend' ? { ...one, revision: 5, input: { ...one.input, text: 'edited @f.ts' } } : one,
      ),
    }
    const afterEdit = planQueuedRecall(editedView, editedView.inputMember, existing)
    expect(afterEdit.commands).toEqual([
      { type: 'input.manage', action: 'withdraw', ref: 'q-pend', revision: 5, member: 'agent-1' },
    ])
  })

  test('applyConfirmedRecalls shifts ref offsets and preserves mid-draft caret while advancing end caret', () => {
    const base = createView()
    const fileRef: DraftRef = { kind: 'file', start: 6, end: 11, marker: '@f.ts', source: '/repo/f.ts' }

    // 空草稿：光标落末尾
    const fromEmpty = applyConfirmedRecalls(base, [
      { text: 'first @f.ts', refs: [fileRef] },
      { text: 'second' },
    ])
    expect(fromEmpty.view.draft).toBe('first @f.ts\n\nsecond')
    expect(fromEmpty.view.caret).toBe('first @f.ts\n\nsecond'.length)
    expect(fromEmpty.restoredRefs).toEqual([fileRef])

    // 已有草稿且光标在末尾：续拼后光标跟到新末尾
    const atEnd = applyConfirmedRecalls({ ...base, draft: 'head', caret: 4 }, [{ text: 'tail @f.ts', refs: [{ ...fileRef, start: 5, end: 10 }] }])
    expect(atEnd.view.draft).toBe('head\n\ntail @f.ts')
    expect(atEnd.view.caret).toBe('head\n\ntail @f.ts'.length)
    expect(atEnd.restoredRefs).toEqual([{ ...fileRef, start: 11, end: 16 }])

    // 已有草稿且光标停在中间：保留用户光标位置
    const midCaret = applyConfirmedRecalls({ ...base, draft: 'hello world', caret: 5 }, [{ text: 'restored' }])
    expect(midCaret.view.draft).toBe('hello world\n\nrestored')
    expect(midCaret.view.caret).toBe(5)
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

  test('restoreQueuedOnOffline and resetForTargetSwitch prune pendingRecalls cleanly', () => {
    const { controller, getView, sent } = setup()
    // 未受理在途项按下 Alt+Up 登记 pendingRecalls，离线还稿后绝不再因迟到 input.pending 补发 withdraw
    const offlineStart: ShellView = {
      ...getView(),
      sessionId: 's1',
      queued: [{ ref: 'u1', text: 'offline-draft' }],
      pendingInputs: [],
    }
    controller.draft(offlineStart)
    controller.recallQueued()
    expect(sent).toEqual([])
    const restored = controller.restoreQueuedOnOffline(getView())
    expect(restored.restoredAny).toBe(true)
    expect(restored.view.draft).toBe('offline-draft')
    controller.draft(restored.view)
    controller.reconcilePendingInputs(
      {
        id: 1,
        at: 1,
        turn: null,
        session: 's1',
        kind: 'input.pending',
        data: {
          inputs: [{ ref: 'u1', input: { text: 'offline-draft', ref: 'u1' }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
        },
      },
      getView(),
    )
    expect(sent).toEqual([])

    // 远端离线时即使队列仅含 ack:true 项（无 unacked 项），restoreQueuedOnOffline 亦须清空已发 pendingRecalls，
    // 确保远端重连恢复在线后再次 Alt+Up 能正常重发 withdraw，不会永久死锁
    const ackedView: ShellView = {
      ...createView(),
      sessionId: 's-remote',
      queued: [{ ref: 'ack-1', text: 'remote-acked', ack: true }],
      pendingInputs: [
        { ref: 'ack-1', input: { text: 'remote-acked', ref: 'ack-1' }, purpose: 'current', at: 1, state: 'pending', revision: 0 },
      ],
    }
    controller.draft(ackedView)
    controller.recallQueued()
    expect(sent.filter((c) => c.type === 'input.manage' && c.action === 'withdraw' && c.ref === 'ack-1')).toHaveLength(1)
    const offlineAcked = controller.restoreQueuedOnOffline(getView())
    expect(offlineAcked.restoredAny).toBe(false)
    // 重连后服务端仍报 ack-1(pending, rev:0)，再次按 Alt+Up 应成功重发 withdraw
    controller.reconcilePendingInputs(
      {
        id: 3,
        at: 3,
        turn: null,
        session: 's-remote',
        kind: 'input.pending',
        data: { inputs: ackedView.pendingInputs },
      },
      getView(),
    )
    controller.recallQueued()
    expect(sent.filter((c) => c.type === 'input.manage' && c.action === 'withdraw' && c.ref === 'ack-1')).toHaveLength(2)

    // 目标切换清空 pendingRecalls：切目标前登记的撤回在切目标后不再回填草稿
    controller.draft({
      ...createView(),
      sessionId: 's1',
      queued: [{ ref: 'p1', text: 'target-old' }],
      pendingInputs: [{ ref: 'p1', input: { text: 'target-old', ref: 'p1' }, purpose: 'current', at: 1, state: 'pending', revision: 0 }],
    })
    const beforeTargetRecall = sent.length
    controller.recallQueued()
    expect(sent).toHaveLength(beforeTargetRecall + 1)
    controller.resetForTargetSwitch()
    controller.draft({ ...createView(), sessionId: 's2' })
    controller.reconcilePendingInputs(
      {
        id: 2,
        at: 2,
        turn: null,
        session: 's2',
        kind: 'input.pending',
        data: { inputs: [], withdrawnRefs: ['p1'] },
      },
      getView(),
    )
    expect(getView().draft).toBe('')
  })

  test('restoreWorkContextAfterSwitch clears stale pendingInputs and unresolvedUserMessages on session switch', () => {
    const { controller, getView } = setup()
    const stalePending = [
      { ref: 'p-old', input: { text: 'old-session', ref: 'p-old' }, purpose: 'current' as const, at: 1, state: 'pending' as const, revision: 0 },
    ]
    const staleUnresolved = [{ entry: 7, refs: ['p-old'] }]

    // 1) 从 s1 切换到 s2（以及从空白被动切入 s1）：清空 pendingInputs 与 unresolvedUserMessages
    const priorS1: ShellView = {
      ...createView(),
      sessionId: 's1',
      pendingInputs: stalePending,
      unresolvedUserMessages: staleUnresolved,
    }
    controller.draft({ ...priorS1, sessionId: 's2' })
    controller.restoreWorkContextAfterSwitch('s1', 's2', priorS1, null)
    expect(getView().pendingInputs).toEqual([])
    expect(getView().unresolvedUserMessages).toEqual([])

    const priorBlank: ShellView = {
      ...createView(),
      sessionId: null,
      pendingInputs: stalePending,
      unresolvedUserMessages: staleUnresolved,
    }
    controller.draft({ ...priorBlank, sessionId: 's3' })
    controller.restoreWorkContextAfterSwitch(null, 's3', priorBlank, null)
    expect(getView().pendingInputs).toEqual([])
    expect(getView().unresolvedUserMessages).toEqual([])

    // 2) 空白页首条提交建新会话（createdFromBlank）：保留刚落到新会话的 pendingInputs
    const blankSubmitView: ShellView = {
      ...createView(),
      sessionId: null,
      queued: [{ ref: 'q-new', text: 'first message' }],
      pendingInputs: [
        { ref: 'q-new', input: { text: 'first message', ref: 'q-new' }, purpose: 'current', at: 2, state: 'pending', revision: 0 },
      ],
    }
    controller.draft({ ...blankSubmitView, sessionId: 's-new' })
    controller.restoreWorkContextAfterSwitch(null, 's-new', blankSubmitView, null)
    expect(getView().pendingInputs.map((one) => one.ref)).toEqual(['q-new'])
  })
})
