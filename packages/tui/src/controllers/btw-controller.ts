import type {
  Command,
  EventDataOf,
  KernelEvent,
  PreparedClipboardImage,
  SessionId,
  UsedSkill,
} from '@magic/protocol'
import {
  decodeBase64Strict,
  IMAGE_TOTAL_MAX_BYTES,
  messageBudgetOf,
} from '@magic/protocol'
import { resolveSkill } from '../boards/capabilities/materials.ts'
import {
  activeInFlightBtwTurn,
  createBtwSessionState,
  reduceBtwEvent,
  stepBtwKey,
  syncBtwPathCandidates,
  syncBtwSkills,
  terminateBtwSession,
  type BtwKey,
  type BtwSessionState,
  type BtwTurn,
} from '../boards/conversation/btw.ts'
import { markerOf, putRef, refStartingAt, replaceWith, wire, type DraftRef } from '../components/inline.ts'
import { adoptImageNumbers, nextImageNumber } from '../store/composerSlice.ts'
import { SYMBOLS } from '../theme/tokens.ts'
import { COMMANDS, isTargetOffline, userImages, type ShellView } from '../view.ts'

export type BtwControllerDeps = {
  readonly isDisposed: () => boolean
  readonly isConnected: () => boolean
  readonly getView: () => ShellView
  readonly send: (command: Command) => void
  readonly notify: (streaming?: boolean) => void
  readonly copyText?: ((text: string) => Promise<void>) | undefined
  readonly pasteClipboardImage?: (() => Promise<PreparedClipboardImage>) | undefined
}

const RESERVED_COMMANDS: ReadonlySet<string> = new Set(COMMANDS.map((c) => c.name))

function extractTurnSkills(refs: readonly DraftRef[], view: ShellView): readonly UsedSkill[] {
  const skills: UsedSkill[] = []
  for (const ref of refs) {
    if (ref.kind !== 'skill') continue
    const found = view.skills?.skills.find((s) => s.path === ref.source || s.name === ref.name)
    skills.push({
      name: ref.name,
      source: ref.source,
      label: found?.label ?? '技能',
    })
  }
  return skills
}

function autoBindLeadingSkill(
  text: string,
  refs: readonly DraftRef[],
  view: ShellView,
): readonly DraftRef[] {
  if (!text.startsWith('/') || refStartingAt(refs, 0) !== undefined) return refs
  const firstWord = text.split(/\s+/)[0] ?? ''
  if (firstWord.length <= 1 || RESERVED_COMMANDS.has(firstWord)) return refs
  const hit = resolveSkill(firstWord.slice(1), view.skills?.skills ?? [])
  if (hit.kind !== 'one') return refs
  return putRef(refs, {
    kind: 'skill',
    marker: `/${hit.skill.name}`,
    name: hit.skill.name,
    source: hit.skill.path,
    start: 0,
    end: firstWord.length,
  })
}

function payloadWithinBudget(
  session: SessionId,
  forkId: string,
  text: string,
  refs: readonly DraftRef[],
): boolean {
  const wireRefs = refs.length === 0 ? undefined : wire(refs)
  const envelope = {
    t: 'cmd' as const,
    gen: 0,
    cmd: {
      type: 'btw.ask' as const,
      session,
      forkId,
      requestId: '00000000-0000-0000-0000-000000000000',
      text,
      ...(wireRefs === undefined ? {} : { refs: wireRefs }),
    },
  }
  const frameBytes = new TextEncoder().encode(`${JSON.stringify(envelope)}\n`).byteLength
  const budget = messageBudgetOf(envelope)
  return frameBytes <= Math.max(0, budget - 64 * 1024)
}

/** 管理当前终端连接唯一的内存态 `/btw` 旁路会话生命周期、追问交互与退出即焚。 */
export function createBtwController(deps: BtwControllerDeps) {
  let current: BtwSessionState | null = null
  let backendClosed = false
  let imageNames = new Map<string, number>()
  let referenceCatalog: EventDataOf['session.references'] | null = null
  let referenceRequestId: string | undefined

  const buildTurn = (text: string, rawRefs: readonly DraftRef[], view: ShellView): BtwTurn => {
    const boundRefs = autoBindLeadingSkill(text, rawRefs, view)
    return {
      requestId: crypto.randomUUID(),
      questionText: text,
      images: userImages(boundRefs),
      skills: extractTurnSkills(boundRefs, view),
      submittedDraft: { text, refs: boundRefs },
      status: 'thinking',
      answerText: '',
    }
  }

  const queryPathsAndSessions = (query: string): void => {
    const view = deps.getView()
    if (!deps.isConnected() || isTargetOffline(view)) return
    deps.send({ type: 'paths.list', query })
    referenceRequestId = crypto.randomUUID()
    deps.send({
      type: 'session.references',
      requestId: referenceRequestId,
      query,
    })
  }

  const close = (): void => {
    if (current === null) return
    const { session, forkId } = current
    const shouldNotifyBackend = !backendClosed
    current = null
    backendClosed = false
    imageNames = new Map()
    referenceCatalog = null
    referenceRequestId = undefined
    if (shouldNotifyBackend && !deps.isDisposed() && deps.isConnected()) {
      deps.send({ type: 'btw.close', session, forkId })
    }
    deps.notify()
  }

  const open = (input: {
    readonly session: SessionId
    readonly initialQuestion?: { readonly text: string; readonly refs: readonly DraftRef[] } | undefined
  }): void => {
    if (current !== null) close()
    const view = deps.getView()
    const forkId = crypto.randomUUID()
    backendClosed = false
    imageNames = new Map()
    referenceCatalog = null
    referenceRequestId = undefined

    const initialTurn =
      input.initialQuestion === undefined
        ? undefined
        : buildTurn(input.initialQuestion.text, input.initialQuestion.refs, view)

    if (initialTurn !== undefined) {
      adoptImageNumbers(imageNames, initialTurn.submittedDraft.refs)
    }

    current = createBtwSessionState({
      session: input.session,
      forkId,
      model: view.status.model,
      initialTurn,
    })
    deps.notify()

    if (initialTurn !== undefined) {
      const wireRefs =
        initialTurn.submittedDraft.refs.length === 0
          ? undefined
          : wire(initialTurn.submittedDraft.refs)
      deps.send({
        type: 'btw.ask',
        session: input.session,
        forkId,
        requestId: initialTurn.requestId,
        text: initialTurn.questionText,
        ...(wireRefs === undefined ? {} : { refs: wireRefs }),
      })
    }
  }

  const submitFollowUp = (text: string, rawRefs: readonly DraftRef[]): void => {
    if (current === null) return
    const view = deps.getView()
    if (!deps.isConnected()) {
      current = { ...current, note: 'Engine 未连接；草稿已保留，按 Esc 返回主屏重连' }
      deps.notify()
      return
    }
    if (isTargetOffline(view)) {
      current = { ...current, note: '远端节点离线；草稿已保留，按 Esc 返回主屏处理' }
      deps.notify()
      return
    }
    if (current.terminated === true) {
      current = {
        ...current,
        note: current.note ?? '当前旁路分支已结束，请按 Esc 返回主界面后重新打开 /btw',
      }
      deps.notify()
      return
    }
    if (view.archived) {
      current = { ...current, note: '会话已归档，无法继续旁路快问（按 Esc 退出）' }
      deps.notify()
      return
    }
    const boundRefs = autoBindLeadingSkill(text, rawRefs, view)
    if (!payloadWithinBudget(current.session, current.forkId, text, boundRefs)) {
      current = {
        ...current,
        note: '这一句（含附件）太长，单条消息装不下——请精简或压缩图片后再试',
      }
      deps.notify()
      return
    }

    const turn = buildTurn(text, boundRefs, view)
    current = {
      ...current,
      mode: 'browse',
      turns: [...current.turns, turn],
      followBottom: true,
      draft: '',
      caret: 0,
      refs: [],
      verticalColumn: null,
      pathPicker: null,
      skillCompletion: null,
      note: null,
    }
    deps.notify()

    const wireRefs =
      turn.submittedDraft.refs.length === 0 ? undefined : wire(turn.submittedDraft.refs)
    deps.send({
      type: 'btw.ask',
      session: current.session,
      forkId: current.forkId,
      requestId: turn.requestId,
      text: turn.questionText,
      ...(wireRefs === undefined ? {} : { refs: wireRefs }),
    })
  }

  const handlePasteClipboardImage = (): void => {
    if (
      current === null ||
      current.terminated === true ||
      current.mode !== 'compose' ||
      activeInFlightBtwTurn(current) !== undefined
    ) {
      return
    }
    if (deps.pasteClipboardImage === undefined) {
      current = { ...current, note: '当前环境不支持本地剪贴板取图' }
      deps.notify()
      return
    }
    const activeForkId = current.forkId
    void deps.pasteClipboardImage().then(
      (result) => {
        if (
          deps.isDisposed() ||
          current === null ||
          current.forkId !== activeForkId ||
          current.terminated === true ||
          current.mode !== 'compose' ||
          activeInFlightBtwTurn(current) !== undefined
        ) {
          return
        }
        if (!result.ok) {
          current = { ...current, note: result.reason }
          deps.notify()
          return
        }
        const { image } = result
        let existingBytes = 0
        for (const ref of current.refs) {
          if (ref.kind === 'image' && ref.data !== undefined) {
            existingBytes += decodeBase64Strict(ref.data)?.byteLength ?? 0
          }
        }
        if (existingBytes + image.bytes > IMAGE_TOTAL_MAX_BYTES) {
          current = {
            ...current,
            note: `图片合计已超过 ${Math.round(IMAGE_TOTAL_MAX_BYTES / 1024 / 1024)} MiB，请移除部分图片后再试`,
          }
          deps.notify()
          return
        }
        const at = Math.max(0, Math.min(current.caret, current.draft.length))
        const n = nextImageNumber(imageNames, image.fingerprint, current.refs)
        const next = replaceWith(
          current.draft,
          current.refs,
          { from: at, to: at },
          {
            kind: 'image',
            marker: markerOf({ kind: 'image', n }),
            source: image.label,
            label: image.label,
            name: image.name,
            mime: image.mime,
            fingerprint: image.fingerprint,
            data: image.dataBase64,
          },
          at,
        )
        current = {
          ...current,
          mode: 'compose',
          draft: next.draft,
          caret: next.caret,
          refs: next.refs,
          pathPicker: null,
          skillCompletion: null,
          note: null,
        }
        deps.notify()
      },
      (error) => {
        if (
          deps.isDisposed() ||
          current === null ||
          current.forkId !== activeForkId ||
          current.terminated === true ||
          current.mode !== 'compose' ||
          activeInFlightBtwTurn(current) !== undefined
        ) {
          return
        }
        current = {
          ...current,
          note: `剪贴板取图失败：${error instanceof Error ? error.message : String(error)}`,
        }
        deps.notify()
      },
    )
  }

  const handleCopy = (scope: 'latest' | 'all', text: string): void => {
    if (current === null) return
    if (deps.copyText === undefined) {
      current = { ...current, note: '当前环境未配置剪贴板复制能力' }
      deps.notify()
      return
    }
    const activeForkId = current.forkId
    void deps.copyText(text).then(
      () => {
        if (
          deps.isDisposed() ||
          current === null ||
          current.forkId !== activeForkId ||
          current.terminated === true
        ) {
          return
        }
        current = {
          ...current,
          note: scope === 'latest' ? `${SYMBOLS.ok} 已复制最新回答` : `${SYMBOLS.ok} 已复制全部旁路问答`,
        }
        deps.notify()
      },
      (error) => {
        if (
          deps.isDisposed() ||
          current === null ||
          current.forkId !== activeForkId ||
          current.terminated === true ||
          activeInFlightBtwTurn(current) !== undefined
        ) {
          return
        }
        current = {
          ...current,
          note: `复制失败：${error instanceof Error ? error.message : String(error)}`,
        }
        deps.notify()
      },
    )
  }

  /** 处理一次 `/btw` 视窗按键；返回 `'close'` 表示应当退出备用屏并销毁分叉。 */
  const handleKey = (
    key: BtwKey,
    viewport: { readonly columns: number; readonly screenRows: number },
  ): 'stay' | 'close' => {
    if (current === null) return 'close'
    const view = deps.getView()
    const outcome = stepBtwKey(current, key, {
      columns: viewport.columns,
      screenRows: viewport.screenRows,
      skills: view.skills?.skills ?? [],
      reservedCommands: RESERVED_COMMANDS,
    })
    current = outcome.state

    let shouldClose = false
    for (const effect of outcome.effects) {
      switch (effect.type) {
        case 'close':
          shouldClose = true
          break
        case 'cancel':
          if (deps.isConnected()) {
            deps.send({
              type: 'btw.cancel',
              session: current.session,
              forkId: current.forkId,
              requestId: effect.requestId,
            })
          }
          break
        case 'submit':
          submitFollowUp(effect.text, effect.refs)
          break
        case 'queryPaths':
          queryPathsAndSessions(effect.query)
          break
        case 'querySkills':
          if (deps.isConnected() && !isTargetOffline(view)) {
            deps.send({ type: 'skills.list' })
          }
          break
        case 'pasteImage':
          handlePasteClipboardImage()
          break
        case 'copy':
          handleCopy(effect.scope, effect.text)
          break
      }
    }

    if (shouldClose) {
      close()
      return 'close'
    }
    deps.notify()
    return 'stay'
  }

  const receiveEvent = (event: Extract<KernelEvent, { readonly kind: 'btw.state' }>): void => {
    if (current === null) return
    const next = reduceBtwEvent(current, event)
    if (next === current) return
    if (next.terminated === true) backendClosed = true
    current = next
    deps.notify(event.data.state === 'streaming')
  }

  const onPathsCatalog = (data: EventDataOf['paths.catalog']): void => {
    if (current === null || current.pathPicker === null) return
    if (data.query !== current.pathPicker.query) return
    current = syncBtwPathCandidates(current, data, referenceCatalog)
    deps.notify()
  }

  const onSessionReferences = (data: EventDataOf['session.references']): boolean => {
    if (current === null || data.requestId !== referenceRequestId) return false
    referenceCatalog = data
    if (current.pathPicker !== null && current.pathPicker.query === data.query) {
      current = syncBtwPathCandidates(current, deps.getView().paths, referenceCatalog)
      deps.notify()
    }
    return true
  }

  const onSkillsCatalog = (data: EventDataOf['skills.catalog']): void => {
    if (current === null) return
    const next = syncBtwSkills(current, data.skills, RESERVED_COMMANDS)
    if (next !== current) {
      current = next
      deps.notify()
    }
  }

  const onDisconnected = (reason = 'Engine 连接已断开'): void => {
    if (current === null) return
    backendClosed = true
    const next = terminateBtwSession(
      current,
      `${reason}，旁路快问上下文已释放（按 Esc 返回主屏后可重开）`,
    )
    if (next !== current) {
      current = next
      deps.notify()
    }
  }

  const onSessionChanged = (view: ShellView, data: EventDataOf['session.changed']): void => {
    if (current === null) return
    if (!view.archived && !(data.archived && data.session === current.session)) return
    backendClosed = true
    const next = terminateBtwSession(
      current,
      '当前会话已归档，旁路快问已停止（按 Esc 返回）',
    )
    if (next !== current) {
      current = next
      deps.notify()
    }
  }

  const onSessionSwitched = (view: ShellView): void => {
    if (current === null) return
    if (view.archived) {
      backendClosed = true
      const next = terminateBtwSession(
        current,
        '当前会话已归档，旁路快问已停止（按 Esc 返回）',
      )
      if (next !== current) {
        current = next
        deps.notify()
      }
      return
    }
    const stillActive =
      current.session === view.sessionId ||
      view.collaboration?.members.some((one) => one.member.sessionId === current?.session) === true
    if (stillActive) return
    if (!backendClosed && !deps.isDisposed() && deps.isConnected()) {
      deps.send({ type: 'btw.close', session: current.session, forkId: current.forkId })
    }
    backendClosed = true
    const next = terminateBtwSession(
      current,
      '主界面已切换会话，当前旁路分支已停止（按 Esc 返回）',
    )
    if (next !== current) {
      current = next
      deps.notify()
    }
  }

  return {
    getState: () => current,
    open,
    close,
    handleKey,
    receiveEvent,
    onPathsCatalog,
    onSessionReferences,
    onSkillsCatalog,
    onDisconnected,
    onSessionChanged,
    onSessionSwitched,
  }
}
