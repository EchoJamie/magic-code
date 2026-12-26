import type { Command, KernelEvent, SkillCatalogRow } from '@magic/protocol'
import { pathHint, pathRows, sessionReferenceRows, skillHint, skillRows } from '../boards/capabilities/materials.ts'
import { insertText, markerOf, removeRange, replaceWith, retype, type DraftRef } from '../components/inline.ts'
import { isOverlayRoute } from '../store/overlaySlice.ts'
import { closePicker, isTargetOffline, openPicker, picked, type PickerRow, type ShellView, type ToastState } from '../view.ts'

export type PathsSkillsControllerDeps = {
  readonly getView: () => ShellView
  readonly commit: (next: ShellView) => void
  readonly send: (command: Command) => void
  readonly showToast?: (message: string, tone?: ToastState['tone']) => void
  readonly withCompletion: (next: ShellView) => ShellView
  readonly caretAt: () => number
  readonly editAt: (draft: string, caret: number, refs: readonly DraftRef[]) => void
  readonly imageNumberOf: (blob: string, refs: readonly DraftRef[]) => number
}

function isBtwSlashDraft(draft: string): boolean {
  return /^\s*\/btw(?:\s|$)/u.test(draft)
}

/**
 * `@` path/session reference completion & `/skills` inline picker controller.
 */
export function createPathsSkillsController(deps: PathsSkillsControllerDeps) {
  let referenceCatalog: Extract<KernelEvent, { kind: 'session.references' }>['data'] | null = null
  let referenceRequest: string | undefined
  let referenceFocus: string | undefined

  const openSkillsPicker = (
    filter: string,
    anchor: { readonly start: number; readonly end: number },
  ): void => {
    const view = deps.getView()
    const catalog = view.skills
    const rows = skillRows(catalog?.skills ?? [], filter)

    deps.commit(
      openPicker(view, {
        source: 'skills',
        title: '技能 · 选择后加入草稿',
        selected: 0,
        rows,
        filter,
        filterCaret: filter.length,
        anchor,
        hint: skillHint({ catalog, filter, shown: rows.length }),
      }),
    )
  }

  const bindSkill = (skill: SkillCatalogRow, anchor: { readonly start: number; readonly end: number }): void => {
    const view = deps.getView()
    const marker = `/${skill.name}`
    deps.commit(
      deps.withCompletion({
        ...closePicker(view),
        ...replaceWith(
          view.draft,
          view.refs,
          { from: anchor.start, to: anchor.end },
          { kind: 'skill', marker, name: skill.name, source: skill.path },
          view.caret,
        ),
      }),
    )
  }

  const askReferenceSessions = (query: string, offset?: number): void => {
    if (isTargetOffline(deps.getView())) return
    referenceRequest = crypto.randomUUID()
    deps.send({
      type: 'session.references',
      requestId: referenceRequest,
      query,
      ...(offset === undefined ? {} : { offset }),
    })
  }

  const askPaths = (query: string): void => {
    if (isTargetOffline(deps.getView())) return
    deps.send({ type: 'paths.list', query })
    askReferenceSessions(query)
  }

  const openPaths = (
    anchor: { readonly start: number; readonly end: number },
    query: string,
    overrideCatalog?: KernelEvent extends never ? never : ShellView['paths'],
  ): void => {
    const view = deps.getView()
    const catalog = overrideCatalog !== undefined ? overrideCatalog : view.paths
    const pending = catalog === null || catalog.query !== query

    const opened = openPicker(view, {
      source: 'paths',
      title: '引用文件、目录或会话',
      selected: view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'paths') ? view.dock.picker.selected : 0,
      rows: pathRows(catalog?.rows ?? []),
      filter: query,
      filterCaret: query.length,
      anchor,
      hint: pathHint({
        filter: query,
        shown: pending ? 0 : (catalog?.rows.length ?? 0),
        pending,
        ...(pending || catalog?.note === undefined ? {} : { note: catalog.note }),
      }),
    })
    deps.commit(overrideCatalog !== undefined ? { ...opened, paths: overrideCatalog } : opened)
  }

  const openPathsAt = (): void => {
    if (isTargetOffline(deps.getView())) return
    const at = deps.caretAt()
    const anchor = { start: Math.max(0, at - 1), end: at }
    referenceFocus = undefined
    referenceCatalog = null
    openPaths(anchor, '', null)
    askPaths('')
  }

  const reopenPaths = (anchor: { readonly start: number; readonly end: number }, query: string): void => {
    const view = deps.getView()
    const picker = view.dock.kind === 'picker' && isOverlayRoute(view.dock, 'paths') ? view.dock.picker : undefined
    if (picker === undefined) return
    const catalog = view.paths
    const pending = catalog === null || catalog.query !== query

    deps.commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...picker,
          filter: query,
          rows: pending ? [] : picker.rows,
          selected: query === picker.filter ? picker.selected : 0,
          anchor,
          hint: pathHint({
            filter: query,
            shown: picker.rows.length,
            ...(pending ? { pending: true } : {}),
            ...(pending || catalog?.note === undefined ? {} : { note: catalog.note }),
          }),
        },
      },
    })
  }

  const tabPath = (): void => {
    const view = deps.getView()
    if (isTargetOffline(view)) {
      const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
      const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
      deps.showToast?.(`远端节点 ${nodeName} ${stateText}，无法补全远端路径；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
      return
    }
    const anchor = view.dock.kind === 'picker' ? view.dock.picker.anchor : undefined
    const row = picked(view)
    const found = view.paths?.rows.find((one) => one.path === row?.value)
    const session = referenceCatalog?.rows.find((one) => `session:${one.id}` === row?.value)
    if (anchor === undefined || view.dock.kind !== 'picker') return
    if (session === undefined && (found === undefined || view.paths?.query !== view.dock.picker.filter)) return
    if (session !== undefined && referenceCatalog?.query !== view.dock.picker.filter) return

    const text = session === undefined
      ? found!.kind === 'directory'
        ? `${found!.display}/`
        : found!.display
      : session.title ?? session.member?.name ?? '未命名会话'
    const from = anchor.start + 1
    const refs = insertText(removeRange(view.refs, from, anchor.end), from, text.length)

    deps.editAt(view.draft.slice(0, from) + text + view.draft.slice(anchor.end), from + text.length, refs)
    reopenPaths({ start: anchor.start, end: from + text.length }, text)
    referenceFocus = session === undefined ? undefined : `session:${session.id}`
    askPaths(text)
  }

  const pickPath = (): void => {
    const view = deps.getView()
    const anchor = view.dock.kind === 'picker' ? view.dock.picker.anchor : undefined
    const row = picked(view)
    if (row?.value === 'session:more' || row?.value === 'session:retry') {
      if (isTargetOffline(view)) {
        const nodeName = view.targetContext?.origin.nodeName ?? '远端节点'
        const stateText = view.targetStatus?.state === 'reconnecting' ? '断线重连中' : '已离线'
        deps.showToast?.(`远端节点 ${nodeName} ${stateText}，无法读取远端会话；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
        return
      }
      askReferenceSessions(
        view.dock.kind === 'picker' ? view.dock.picker.filter ?? '' : '',
        row.value === 'session:more' ? referenceCatalog?.next : undefined,
      )
      return
    }
    const session = referenceCatalog?.rows.find((one) => `session:${one.id}` === row?.value)
    if (session !== undefined && anchor !== undefined && view.dock.kind === 'picker' && referenceCatalog?.query === view.dock.picker.filter) {
      deps.commit(
        deps.withCompletion({
          ...closePicker(view),
          ...replaceWith(
            view.draft,
            view.refs,
            { from: anchor.start, to: anchor.end },
            { kind: 'session', source: session.id, marker: markerOf({ kind: 'session', name: session.title ?? session.member?.name ?? '未命名会话' }) },
            view.caret,
          ),
        }),
      )
      referenceFocus = undefined
      return
    }
    const found = view.paths?.rows.find((one) => one.path === row?.value)
    if (anchor === undefined || found === undefined || view.dock.kind !== 'picker' || view.paths?.query !== view.dock.picker.filter) return

    const kind = found.kind === 'directory' ? 'dir' : 'file'
    const nextView = deps.withCompletion({
      ...closePicker(view),
      ...replaceWith(
        view.draft,
        view.refs,
        { from: anchor.start, to: anchor.end },
        {
          kind,
          marker: markerOf({ kind, name: found.display }),
          source: found.path,
          ...(found.external ? { external: true as const } : {}),
        },
        view.caret,
      ),
    })
    deps.commit(nextView)

    if (kind === 'file' && !isBtwSlashDraft(nextView.draft) && !isTargetOffline(view)) {
      deps.send({
        type: 'paths.identify',
        path: found.path,
        ...(found.external ? { external: true as const } : {}),
      })
    }
  }

  const refreshPaths = (): void => {
    const view = deps.getView()
    if (view.dock.kind !== 'picker' || !isOverlayRoute(view.dock, 'paths')) return

    const query = view.dock.picker.filter ?? ''
    const catalog = view.paths
    const picker = view.dock.picker
    const paths = catalog?.query === query ? catalog.rows : []
    const sessions = referenceCatalog?.query === query ? referenceCatalog : null
    const rows: readonly PickerRow[] = [
      ...pathRows(paths).map((row) => ({ ...row, group: '文件与目录' })),
      ...sessionReferenceRows(sessions?.rows ?? []),
      ...(sessions?.next === undefined ? [] : [{ value: 'session:more', label: '继续读取会话', meta: '', current: false, group: '会话' }]),
      ...(sessions?.error === undefined ? [] : [{ value: 'session:retry', label: '重新读取会话', meta: sessions.error, current: false, group: '会话' }]),
    ]
    const selectedIdentity = referenceFocus ?? picker.rows[picker.selected]?.value
    const selected = selectedIdentity === undefined
      ? picker.selected < 0 ? -1 : 0
      : rows.findIndex((row) => row.value === selectedIdentity)
    if (selected >= 0) referenceFocus = undefined

    deps.commit({
      ...view,
      dock: {
        kind: 'picker',
        picker: {
          ...picker,
          rows,
          selected,
          hint: selected < 0 && referenceFocus === undefined
            ? '原候选已不在列表中 · ↑↓ 重新选择 · Esc 返回'
            : [
                pathHint({ filter: query, shown: paths.length, pending: catalog?.query !== query, ...(catalog?.query === query ? { note: catalog.note } : {}) }),
                sessions === null ? '正在读取会话…' : sessions.rows.length === 0 && sessions.error === undefined ? '没有匹配会话' : '',
                '↑↓ 选择 · Tab 补全 · Enter 选入 · Esc 返回',
              ].filter(Boolean).join('\n'),
        },
      },
    })
  }

  const receiveSessionReferences = (data: Extract<KernelEvent, { kind: 'session.references' }>['data']): void => {
    if (data.requestId !== referenceRequest) return
    const previous = referenceCatalog
    referenceCatalog = data.offset > 0 && previous?.query === data.query
      ? { ...data, rows: [...previous.rows, ...data.rows.filter((row) => !previous.rows.some((one) => one.id === row.id))] }
      : data
    refreshPaths()
  }

  const identifyPicked = (data: Extract<KernelEvent, { kind: 'paths.identified' }>['data']): void => {
    const view = deps.getView()
    if (view.archived || isBtwSlashDraft(view.draft)) return
    const image = data.image
    if (image === undefined) return
    if (!view.refs.some((ref) => ref.kind === 'file' && ref.source === data.path)) return

    const marker = markerOf({ kind: 'image', n: deps.imageNumberOf(image.blob, view.refs) })
    const renamed = retype(view.draft, view.refs, deps.caretAt(), (ref) =>
      ref.kind === 'file' && ref.source === data.path
        ? {
            marker,
            ref: {
              kind: 'image',
              source: ref.source,
              label: image.label,
              name: image.name,
              mime: image.mime,
              blob: image.blob,
              ...(ref.external === true ? { external: true as const } : {}),
            },
          }
        : undefined,
    )
    if (renamed.refs === view.refs) return
    deps.editAt(renamed.draft, renamed.caret, renamed.refs)
  }

  const resetForTargetSwitch = (): void => {
    referenceCatalog = null
    referenceRequest = undefined
    referenceFocus = undefined
  }

  return {
    openSkillsPicker,
    bindSkill,
    openPaths,
    openPathsAt,
    reopenPaths,
    tabPath,
    pickPath,
    refreshPaths,
    askPaths,
    receiveSessionReferences,
    identifyPicked,
    resetForTargetSwitch,
  }
}
