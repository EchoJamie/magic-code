import type { KernelEvent, ModelSelectionRef, RecordId } from '@magic/protocol'
import { isTurnTimingEvent } from '@magic/protocol'
import { foldRound } from '../boards/conversation/round.ts'
import { modelLabel } from '../boards/capabilities/models.ts'
import {
  addToolOutput,
  appendRow,
  appendText,
  backgroundDoneText,
  clearFlash,
  closeThinking,
  countTool,
  draftRefsFromWire,
  findToolIndex,
  hydrateQueuedFromPending,
  indexOfCall,
  mergeMaterializedRefs,
  patchTool,
  quietTool,
  reduceToolCall,
  secondsLabel,
  textOfLines,
  tierLabel,
  toolNameOf,
  userImages,
} from './row-helpers.ts'
import {
  appendReceipt,
  bannerFirst,
  dirLabelOf,
  foldRunState,
  hintKeepingDock,
  patchStatus,
  pendingInputNotice,
  settle,
  windowBudgetForModel,
  withPlan,
  workspaceLabelOf,
} from './status-helpers.ts'
import type { LogRow, PageTurn, ShellView } from './types.ts'
import { HINT_IDLE, HINT_RETRYING_TAIL, HINT_WORKING } from './types.ts'

/** 退避重试的上限档数（与状态行 `n/m` 展示口径一致）。 */
const RETRY_MAX = 3

function resetRetryingStatus(view: ShellView): ShellView {
  if (view.status.state !== 'retrying') return view
  return patchStatus(view, {
    state: 'working',
    amount: null,
    hint: hintKeepingDock(view, HINT_WORKING),
  })
}

type DeltaData = Extract<KernelEvent, { kind: 'model.delta' }>['data']
type ToolOutputData = Extract<KernelEvent, { kind: 'tool.output.delta' }>['data']
type ToolResultData = Extract<KernelEvent, { kind: 'tool.result' }>['data']
type VerdictData = Extract<KernelEvent, { kind: 'tool.decision' }>['data']
type SessionStateData = Extract<KernelEvent, { kind: 'session.state' }>['data']

export function reduce(
  view: ShellView,
  event: KernelEvent,
  options: { readonly turn?: PageTurn | null; readonly timing?: boolean } = {},
): ShellView {
  if (options.timing !== false && isTurnTimingEvent(event) && (view.sessionId === null || event.session === view.sessionId)) {
    const round = foldRound(view.round, event)
    view = { ...view, round }
  }
  switch (event.kind) {
    case 'model.delta':
      return reduceDelta(resetRetryingStatus(view), event.id, event.data, event.at)

    case 'tool.call':
      return reduceToolCall(view, event.id, event.data, event.at)
    case 'tool.output.delta':
      return reduceToolOutput(view, event.data)
    case 'tool.result':
      return reduceToolResult(view, event.data, event.at)
    case 'tool.decision':
      return reduceVerdict(view, event.data)

    case 'message.user': {
      const next = resetRetryingStatus(view)
      return promoteQueued(
        {
          ...next,
          taskEntry: event.data.entry,
          sessionId: next.sessionId ?? (event.session || null),
        },
        event.data.entry,
        event.data.refs,
      )
    }
    case 'message.assistant':
      return {
        ...view,
        rows: view.rows.map((row) =>
          row.kind === 'assistant' && row.entry === undefined ? { ...row, entry: event.data.entry } : row,
        ),
      }

    case 'turn.start':
      return patchStatus({ ...clearFlash(view), turnTools: 0, notice: undefined }, {
        state: 'working',
        amount: null,
        hint: hintKeepingDock(view, HINT_WORKING),
      })
    case 'turn.end': {
      const final =
        !event.data.continues &&
        view.round?.end !== null &&
        view.round !== null &&
        ![...view.settled, ...view.rows].some((row) => row.key === view.round?.key)
          ? { ...view, rows: [...view.rows, { kind: 'round' as const, key: view.round.key, timing: view.round }] }
          : view
      const settled = settle(final)
      return patchStatus(settled, {
        state: event.data.continues ? 'working' : event.data.reason === 'error' ? 'error' : 'idle',
        amount: null,
        hint: hintKeepingDock(settled, event.data.continues ? HINT_WORKING : HINT_IDLE),
      })
    }

    case 'agent.state':
    case 'agent.start':
    case 'agent.end':
      return view

    case 'model.call.start': {
      const next = resetRetryingStatus(view)
      return patchStatus(next, {
        model: event.data.choice === undefined ? next.status.model : modelLabel(event.data.choice),
        window: event.data.inputBudget ?? null,
      })
    }
    case 'model.usage':
      return patchStatus(view, { usage: event.data.inputTokens })
    case 'model.call.end':
      return view
    case 'model.retry': {
      const maxAttempts =
        typeof event.data.maxAttempts === 'number' &&
        Number.isInteger(event.data.maxAttempts) &&
        event.data.maxAttempts > 0
          ? event.data.maxAttempts
          : RETRY_MAX
      return patchStatus(view, {
        state: 'retrying',
        amount: `${event.data.attempt}/${maxAttempts}`,
        hint: `${secondsLabel(event.data.delayMs)}${HINT_RETRYING_TAIL}`,
      })
    }

    case 'paths.catalog':
      return { ...view, paths: event.data }

    case 'model.switched': {
      const updated =
        event.data.ok && event.data.model !== undefined
          ? patchStatus(
              {
                ...view,
                modelChoice: {
                  ...(event.data.choice === undefined ? {} : { choice: event.data.choice }),
                  ...(event.data.reasoning === undefined ? {} : { reasoning: event.data.reasoning }),
                },
                modelCurrent:
                  event.data.provider === undefined ||
                  event.data.choice === undefined ||
                  event.data.protocol === undefined ||
                  event.data.endpoint === undefined
                    ? view.modelCurrent
                    : {
                        protocol: event.data.protocol,
                        endpoint: event.data.endpoint,
                        choice: event.data.choice,
                        provider: event.data.provider,
                        model: event.data.model,
                        ...(event.data.reasoning === undefined ? {} : { reasoning: event.data.reasoning }),
                      },
              },
              {
                model: event.data.choice === undefined ? view.status.model : modelLabel(event.data.choice),
                window: event.data.inputBudget ?? null,
              },
            )
          : view

      if (event.data.ok) {
        const label = event.data.choice === undefined ? 'updated' : modelLabel(event.data.choice)
        return { ...updated, toast: { message: `Switched model tier to ${label}`, tone: 'ok' } }
      }
      return { ...updated, toast: { message: event.data.reason ?? 'Model switch failed', tone: 'danger' } }
    }

    case 'model.catalog': {
      const configuredModels = event.data.configuredModels ?? {}
      const pendingChoice = view.sessionId === null ? view.modelChoice?.choice : undefined
      const pendingReasoning = view.sessionId === null ? view.modelChoice?.reasoning : undefined
      const pendingConfigured = pendingChoice === undefined ? undefined : configuredModels[pendingChoice]

      let modelCurrent: ModelSelectionRef | null = event.data.current ?? null
      let nextModelLabel = event.data.current === undefined ? view.status.model : modelLabel(event.data.current.choice)
      let nextWindow = event.data.currentInputBudget ?? null

      if (pendingChoice !== undefined && pendingConfigured !== undefined) {
        const sameAsEventCurrent =
          event.data.current?.provider === pendingConfigured.provider && event.data.current.model === pendingConfigured.model
        const sameAsViewCurrent =
          view.modelCurrent?.provider === pendingConfigured.provider && view.modelCurrent.model === pendingConfigured.model
        const reasoning = pendingReasoning ?? (sameAsEventCurrent ? event.data.current?.reasoning : undefined)
        modelCurrent = {
          protocol: sameAsEventCurrent
            ? event.data.current!.protocol
            : sameAsViewCurrent
              ? view.modelCurrent!.protocol
              : 'chat-completions',
          endpoint: sameAsEventCurrent
            ? event.data.current!.endpoint
            : sameAsViewCurrent
              ? view.modelCurrent!.endpoint
              : '',
          choice: pendingChoice,
          provider: pendingConfigured.provider,
          model: pendingConfigured.model,
          ...(reasoning === undefined ? {} : { reasoning }),
        }
        nextModelLabel = modelLabel(pendingChoice)
        nextWindow =
          windowBudgetForModel(event.data.entries, pendingConfigured) ??
          (sameAsEventCurrent ? (event.data.currentInputBudget ?? null) : view.status.window)
      } else if (pendingReasoning !== undefined && modelCurrent !== null) {
        modelCurrent = { ...modelCurrent, reasoning: pendingReasoning }
      }

      return {
        ...view,
        models: event.data.entries,
        modelCurrent,
        configuredModels,
        status: { ...view.status, model: nextModelLabel, window: nextWindow },
      }
    }

    case 'provider.catalog':
      return {
        ...view,
        models: event.data.entries,
        vendors: event.data.vendors,
      }

    case 'models.search':
      return view

    case 'skills.catalog':
      return { ...view, skills: event.data }

    case 'mcp.catalog':
      return { ...view, mcp: event.data }

    case 'plan.changed':
      if (view.sessionId !== null && event.session !== view.sessionId) return view
      return withPlan(view, event.data.entry, event.data.plan)

    case 'session.managed':
      return view
    case 'session.changed':
      return {
        ...view,
        archived:
          event.data.session === view.sessionId || event.data.session === view.collaboration?.originSession
            ? event.data.archived
            : view.archived,
        catalog: view.catalog.map((one) => (one.id === event.data.session ? { ...one, ...event.data } : one)),
      }
    case 'session.state':
      return reduceSessionState(view, event.data, options.turn ?? null)

    case 'session.history':
      return view

    case 'skill.used':
      return appendReceipt(
        view,
        `本次使用技能：${event.data.skills.map((one) => one.name).join(' · ')}`,
      )

    case 'input.unread':
      return event.data.markers.length === 0
        ? view
        : appendReceipt(view, `本次没读：${event.data.markers.join(' · ')}`)

    case 'input.pending': {
      const withdrawn = new Set(event.data.withdrawnRefs ?? [])
      const remainingQueued = withdrawn.size === 0 ? view.queued : view.queued.filter((one) => !withdrawn.has(one.ref))
      const nextView = {
        ...view,
        pendingInputs: event.data.inputs,
        queued: hydrateQueuedFromPending(remainingQueued, event.data.inputs),
      }
      const notice = event.data.note === undefined ? null : pendingInputNotice(event.data.note)
      if (notice === null) return nextView
      const persisted = notice.persist === true ? appendReceipt(nextView, notice.message) : nextView
      return { ...persisted, toast: { message: notice.message, tone: notice.tone } }
    }
    case 'input.settled': {
      const item = event.data.ref === undefined ? undefined : view.queued.find((one) => one.ref === event.data.ref)
      if (item !== undefined) {
        if (event.data.ok) {
          const pendingRow = view.pendingInputs.find((one) => one.ref === event.data.ref)
          const wireRefs = event.data.refs ?? pendingRow?.input.refs
          view = {
            ...view,
            queued: view.queued.map((one) => {
              if (one.ref !== event.data.ref) return one
              if (wireRefs !== undefined) {
                const nextRefs = mergeMaterializedRefs(one.refs, wireRefs, event.data.stage !== 'included')
                const nextImages = userImages(nextRefs)
                return {
                  ...one,
                  ack: true as const,
                  refs: nextRefs,
                  ...(nextImages.length === 0 ? {} : { images: nextImages }),
                }
              }
              if (event.data.stage !== 'included') return { ...one, ack: true as const }
              const nextRefs = one.refs?.map((ref) => {
                if (ref.kind !== 'image' || ref.data === undefined || ref.blob === undefined) return ref
                const { data: _data, ...rest } = ref
                return rest
              })
              return { ...one, ack: true as const, ...(nextRefs === undefined ? {} : { refs: nextRefs }) }
            }),
          }
        } else {
          view = { ...view, queued: view.queued.filter((one) => one.ref !== event.data.ref) }
          if (event.data.keepDraft !== false && view.draft === '') {
            const text = item.text
            view = {
              ...view,
              draft: text,
              caret: text.length,
              refs: [...view.refs, ...(item.refs ?? []).map((ref) => ({ ...ref }))],
            }
          }
        }
      }
      return event.data.ok ? view : appendReceipt(view, `没送出：${event.data.reason ?? '未说缘由'}`)
    }
    case 'exec.background.done':
      return appendReceipt(view, backgroundDoneText(event.data))

    case 'model.error': {
      const provider = event.data.provider?.trim() || undefined
      const model = event.data.model?.trim() || undefined
      const target = provider && model ? `${provider}/${model}` : (model ?? provider)
      const head =
        target === undefined
          ? `模型错误（${tierLabel(event.data.tier)}）`
          : `模型错误（${tierLabel(event.data.tier)} · ${target}）`
      return patchStatus(
        appendReceipt(view, `${head}：${event.data.message}`, {
          session: event.session,
          event: event.id,
        }),
        { state: 'error', amount: null, hint: HINT_IDLE },
      )
    }
    case 'error':
      return patchStatus(
        appendReceipt(view, `内核异常：${event.data.message}`, { session: event.session, event: event.id }),
        { state: 'error', amount: null, hint: HINT_IDLE },
      )

    case 'context.compacted':
    case 'memory.model':
    case 'session.references':
    case 'memory.state':
    case 'memory.source':
    case 'memory.tidy.state':
      return view
    case 'compact.state': {
      const previous = view.compactions.find(
        (one) => one.session === event.session && one.state.requestId === event.data.requestId,
      )
      if (
        previous &&
        !['pending', 'running', 'unknown'].includes(previous.state.state) &&
        ['pending', 'running', 'unknown'].includes(event.data.state)
      ) {
        return view
      }
      return {
        ...view,
        compactions: [
          ...view.compactions.filter((one) => one !== previous),
          { session: event.session, at: event.at, state: event.data },
        ],
      }
    }

    case 'background.state':
      return { ...view, background: event.data }
    case 'paths.identified':
    case 'collaboration.view':
      return view

    case 'image.exported':
      return event.data.data === undefined
        ? appendReceipt(view, `原图没能导出：${event.data.problem ?? '（没说为什么）'}`)
        : view

    case 'input.local':
      return view

    case 'web.state':
      return { ...view, web: event.data }
    case 'git.state':
      return {
        ...view,
        gitState: event.data,
        workspace:
          view.workspace === null || (view.gitState !== null && view.gitState.primaryRoot !== event.data.primaryRoot)
            ? workspaceLabelOf(event.data.primaryRoot === undefined ? undefined : [event.data.primaryRoot])
            : view.workspace,
      }
    case 'worktree.catalog':
    case 'btw.state':
      return view
    case 'goal.changed': {
      const goalView = { ...view, goal: event.data.goal }
      const gv = event.data.lastVerdict
      if (gv === undefined) return goalView
      const causeText = gv.cause === 'done' ? '目标达成' : '等待你的输入'
      return appendReceipt(goalView, `（/goal：${causeText}——${gv.reason}）`)
    }
    case 'schedule.catalog':
      return {
        ...view,
        schedules: event.data.schedules,
        scheduleUnreadCount: event.data.unreadCount,
      }
    case 'schedule.runs':
      return {
        ...view,
        scheduleRuns: event.data.runs,
      }
    case 'schedule.changed': {
      const prev = view.schedules ?? []
      if (event.data.action === 'deleted') {
        return {
          ...view,
          schedules: prev.filter((one) => one.id !== event.data.scheduleId),
        }
      }
      const nextSchedule = event.data.schedule
      if (nextSchedule === undefined) return view
      const idx = prev.findIndex((one) => one.id === nextSchedule.id)
      const schedules = idx === -1 ? [...prev, nextSchedule] : prev.map((one, i) => (i === idx ? nextSchedule : one))
      return { ...view, schedules }
    }
    case 'schedule.inbox.changed': {
      const prevRuns = view.scheduleRuns ?? []
      const incoming = event.data.run
      const idx = prevRuns.findIndex((one) => one.id === incoming.id)
      const scheduleRuns = idx === -1 ? [incoming, ...prevRuns] : prevRuns.map((one, i) => (i === idx ? incoming : one))
      return {
        ...view,
        scheduleRuns,
        scheduleUnreadCount: event.data.unreadCount,
      }
    }

    default:
      return assertNever(event)
  }
}

function reduceDelta(view: ShellView, id: RecordId, data: DeltaData, at: number): ShellView {
  if (data.channel === 'text') {
    return appendText(closeThinking(view), id, 'assistant', data.text, at)
  }
  if (data.channel === 'thinking') return appendText(view, id, 'thinking', data.text, at)

  return appendToolFragment(closeThinking(view), id, data.name, data.id, data.text)
}

/** 工具调用增量——按供应商侧调用 id 分组；无 id 时并进最老的未配对工具行。 */
function appendToolFragment(
  view: ShellView,
  id: RecordId,
  name: string | undefined,
  providerId: string | undefined,
  text: string,
): ShellView {
  const target =
    providerId === undefined
      ? findToolIndex(view, (row) => row.call === null)
      : findToolIndex(view, (row) => row.key === `tool:tc:${providerId}`)

  if (target === -1) {
    return countTool(
      appendRow(view, {
        kind: 'tool',
        key: `tool:${providerId === undefined ? `d${id}` : `tc:${providerId}`}`,
        call: null,
        name: name === undefined ? '工具' : toolNameOf(name),
        argsText: text,
        args: null,
        state: 'running',
        elapsedMs: null,
        startedAt: null,
        output: [],
        ...(name !== undefined && quietTool(name) ? { quiet: true as const } : {}),
      }),
    )
  }

  return patchTool(view, target, (row) => ({
    ...row,
    name: name === undefined ? row.name : toolNameOf(name),
    argsText: row.argsText + text,
  }))
}

function reduceToolOutput(view: ShellView, data: ToolOutputData): ShellView {
  return addToolOutput(view, data.call, data.text)
}

function reduceToolResult(view: ShellView, data: ToolResultData, at: number): ShellView {
  if (typeof data.cwd === 'string' && data.cwd !== '') {
    const root = view.catalog.find((one) => one.id === view.sessionId)?.workspace?.[0]
    view = { ...view, workspace: dirLabelOf(data.cwd, root) }
  }

  const target = indexOfCall(view, data.call)
  if (target === -1) return view

  const bulk = 'blob' in data.output
  const text = 'text' in data.output ? data.output.text : ''
  const unexecuted = data.notExecuted === true

  return patchTool(view, target, (row) => ({
    ...row,
    state: row.state === 'rejected' ? 'rejected' : unexecuted ? 'unexecuted' : data.ok ? 'ok' : 'failed',
    ...(bulk ? { bulk: true as const } : { output: textOfLines(text) }),
    elapsedMs:
      unexecuted || row.state === 'rejected' || row.startedAt === null || at < row.startedAt
        ? null
        : at - row.startedAt,
  }))
}

function reduceVerdict(view: ShellView, data: VerdictData): ShellView {
  const target = indexOfCall(view, data.call)
  const rows =
    target === -1
      ? view.rows
      : view.rows.map((row, index) => {
          if (index !== target || row.kind !== 'tool') return row
          return {
            ...row,
            ...(data.decision === 'reject' ? { state: 'rejected' as const } : {}),
          }
        })

  return { ...view, rows }
}

/** 目录回执确认当前会话：按页切换意图清屏或更新目录。 */
function reduceSessionState(view: ShellView, data: SessionStateData, turn: PageTurn | null): ShellView {
  const active = data.active || null
  const switched = view.sessionId !== null && view.sessionId !== active
  const turned = data.note === undefined && (turn === 'new' || (turn === 'open' ? view.sessionId !== active : switched))
  const member = view.collaboration?.members.find(
    (one) =>
      one.member.sessionId === active && one.member.name !== 'coordinator',
  )
  const title =
    data.sessions.find((row) => row.id === data.active)?.title ??
    member?.member.name ??
    (active === view.sessionId ? view.status.session : null)

  const usage = turn === 'new' ? 0 : null

  const base: ShellView = {
    ...view,
    sessionId: active,
    notice: active === view.sessionId ? view.notice : undefined,
    archived: data.sessions.find((row) => row.id === active)?.archived ?? (active === view.sessionId && view.archived),
    catalog: data.sessions,
    status: { ...view.status, session: title, ...(turned ? { usage } : {}) },
  }

  const after = turned
    ? {
        ...base,
        round: null,
        rows: [],
        settled: turn === 'new' ? bannerFirst([]) : [],
        page: view.page + 1,
        plan: { entry: null, plan: null },
        planCollapsed: false,
        goal: null,
      }
    : base

  return foldRunState(after)
}

/** `message.user` 到来时将排队条整组上屏。 */
function promoteQueued(view: ShellView, entry: RecordId, refs?: readonly string[]): ShellView {
  const wanted: ReadonlySet<string> = refs === undefined ? new Set<string>() : new Set(refs)
  const taken = wanted.size === 0 ? view.queued.slice(0, 1) : view.queued.filter((one) => wanted.has(one.ref))
  if (taken.length === 0) return promoteWatched(view, entry, wanted)

  const rest = view.queued.filter((one) => !taken.includes(one))
  const row: LogRow = {
    kind: 'user',
    key: `user.${entry}`,
    text: taken.map((one) => one.text).join('\n\n'),
    inputRef: taken[0]!.ref,
    entry,
    echoed: false,
    ...(taken.some((one) => one.images !== undefined && one.images.length > 0)
      ? { images: taken.flatMap((one) => one.images ?? []) }
      : {}),
  }
  return { ...view, queued: rest, rows: [...view.rows, row] }
}

/**
 * 监听端上屏——这一条是**别处**提交的：本端没有对应的排队行，事件也只带条目号与 refs。
 * 正文随 `input.pending` 的账本视图扇出到每个接回这一代的连接，按 ref（其次按 entry）取回；
 * 取不到就仍不编行（重建那条路会按条目补上）。同一条目已在屏上不再重复铺行。
 *
 * `notice` 那几支是内核自己的投递（后台跑完、/goal 恢复），不是用户说的话——重建侧把它
 * 们记成回执（`noticeOf`），这里也照旧不当用户行上屏。
 */
function promoteWatched(view: ShellView, entry: RecordId, wanted: ReadonlySet<string>): ShellView {
  const shown = [...view.rows, ...view.settled].some((one) => one.kind === 'user' && one.entry === entry)
  if (shown) return view
  const rows = view.pendingInputs.filter(
    (one) => one.input.notice !== true && (wanted.has(one.ref) || one.entry === entry),
  )
  if (rows.length === 0) return view

  const images = userImages(draftRefsFromWire(rows.flatMap((one) => one.input.refs ?? [])))
  const row: LogRow = {
    kind: 'user',
    key: `user.${entry}`,
    text: rows.map((one) => one.input.text).join('\n\n'),
    entry,
    echoed: false,
    ...(images.length === 0 ? {} : { images }),
  }
  return appendRow(view, row)
}

function assertNever(event: never): ShellView {
  throw new Error(`未处理的事件：${JSON.stringify(event)}`)
}
