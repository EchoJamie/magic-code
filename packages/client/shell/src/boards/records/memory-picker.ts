import type { Command, KernelEvent, EventDataOf, NoteState, NoteReadQuery, MemorySourceRead } from '@magic/contracts'
import type { Picker, PickerRow } from '../../view.ts'
import type { DraftRef } from '../../components/inline.ts'

export type MemoryPage = {
  readonly session?: string
  readonly mode: 'work' | 'item' | 'source'
  readonly request?: string
  readonly focus?: string
  readonly notes?: NoteState
  readonly query?: NoteReadQuery
  readonly references?: EventDataOf['memory.state']['references']
  readonly reference?: NonNullable<EventDataOf['memory.state']['references']>[number]
  readonly next?: number
  readonly source?: Omit<MemorySourceRead, 'type' | 'requestId'>
}
const row = (value: string, label: string, meta = ''): PickerRow => ({ value, label, meta, current: false })
const materialKind: Record<string, string> = { user: '用户', assistant: '助手', 'tool-call': '工具调用', 'tool-result': '工具结果', 'agent-message': '协作消息', summary: '会话摘要', 'system-notice': '系统通知' }
const materialSpeaker = (speaker: string) => materialKind[speaker] ?? (speaker.startsWith('agent:') ? `协作成员 ${speaker.slice(6)}` : speaker)

/** 阅读层只保留已读投影与操作身份；文件身份与读取状态来自 Engine。 */
export function createMemoryPicker(ui: {
  readonly picker: Picker | null
  readonly session: string | null
  readonly archived: boolean
  readonly title: string
  present(picker: Picker): void
  push(): void
  back(): void
  correct(ref: Omit<Extract<DraftRef, { kind: 'note' }>, 'start' | 'end'>): void
  send(command: Command): void
}) {
  const show = (page: MemoryPage, rows: readonly PickerRow[], options: Partial<Picker> = {}) => ui.present({ source: 'memory', memory: page, title: '工作笔记 · 只读查看', rows, selected: page.focus === undefined ? 0 : rows.findIndex(row => row.value === page.focus), hint: 'Enter 查看 · Esc 返回', ...options })
  const readNote = (page: MemoryPage, input: NoteReadQuery = {}) => {
    const requestId = crypto.randomUUID(), previous = ui.picker
    const same = previous?.memory?.mode === 'work' && previous.memory.session === page.session && (previous.memory.notes?.page?.path ?? previous.memory.query?.path ?? 'MEMORY.md') === (input.path ?? 'MEMORY.md')
    show({ ...page, mode: 'work', request: requestId, query: input }, [row('refresh', '重新读取'), row('back', '返回')], {
      title: `工作笔记 · ${ui.title}`, detail: same ? previous.detail : undefined,
      hint: `正在读取 ${input.path ?? 'MEMORY.md'} · Esc 返回`,
    })
    ui.send({ type: 'memory.read', requestId, session: page.session, ...input })
  }
  const open = () => readNote({ mode: 'work', ...(ui.session === null ? {} : { session: ui.session }) })
  const notes = (page: MemoryPage, result?: NoteState) => {
    const previous = ui.picker, content = result?.page
    const stale = !content && previous?.detail !== undefined
    const status = !result ? '尚无当前会话笔记' : ({ ready: content?.complete ? content.from === 1 ? '本文件已读完整' : '已读至文件末尾，当前显示节选' : '当前为节选，可继续阅读', empty: '尚无笔记', 'entry-missing': '尚无入口笔记，可选择已有主题', missing: `文件已不存在：${result.path}`, changed: '内容已变化，请重新读取；此前已读内容不再代表当前全文' })[result.status]
    show({ ...page, request: undefined, notes: result, references: page.references }, [
      ...(content ? [row('correct-note', '纠正这份笔记', ui.archived ? '已归档，需明确恢复后交代' : '加入普通交代草稿，尚不发送'),
        ...(content.next === undefined ? [] : [row('next-note', '继续阅读')]),
        ...content.links.map((link, index) => row(`link:${index}`, link.label, link.kind === 'note' ? link.path : link.kind === 'source' ? `来源 · ${link.source.session} · 记录 ${link.source.entry}` : link.reason))] : []),
      ...(result?.status === 'entry-missing' ? result.files.map(path => row(`file:${path}`, path)) : []),
      ...(page.references ?? []).map((ref, index) => row(`reference:${index}`, ref.title, `已受理引用 · 截至记录 ${ref.through}`)),
      row('refresh', '重新读取'), row('back', '返回'),
    ], { title: `工作笔记 · ${ui.title}`, detail: content ? [content.path, content.absolute, content.text] : stale ? previous?.detail : undefined,
      hint: `${status}${stale ? '；此前已读内容保留，可能已过期' : ''} · PgUp/PgDn 滚动 · Esc 返回` })
  }
  const source = (page: MemoryPage, request: NonNullable<MemoryPage['source']>) => {
    const requestId = crypto.randomUUID()
    show({ ...page, mode: 'source', source: request, request: requestId }, [row('retry-source', '重新读取'), row('back', '返回')], { title: '来源原文', hint: '正在读取 · Esc 返回', detail: ui.picker?.memory?.mode === 'source' ? ui.picker.detail : undefined })
    ui.send({ type: 'memory.source', requestId, ...request })
  }
  return {
    open,
    filter(_text: string) {},
    select(value: string): void {
      const picker = ui.picker, page = picker?.memory
      if (!picker || !page) return
      if (value === 'back') { ui.back(); return }
      if (value === 'refresh') { readNote(page, { path: page.query?.path }); return }
      if (value.startsWith('reference:')) {
        const reference = page.references?.[Number(value.slice(10))]
        if (reference) { ui.push(); show({ ...page, mode: 'item', reference }, [
          ...reference.sources.map((source, index) => row(`reference-source:${index}`, `记录 ${source.entry}`, source.session)), row('back', '返回'),
        ], { title: reference.title, detail: [`固定读取到记录 ${reference.through}；最近材料入口，原说话人身份保持不变。`, `来源会话 ${reference.source}`] }) }
        return
      }
      if (value.startsWith('reference-source:') && page.reference) {
        const entry = page.reference.sources[Number(value.slice(17))]
        if (entry) { ui.push(); source(page, { session: page.session, inputRef: page.reference.inputRef, source: entry }) }
        return
      }
      if (value.startsWith('file:')) { ui.push(); readNote({ session: page.session, mode: 'work' }, { path: value.slice(5) }); return }
      if (value === 'next-note' && page.notes?.page?.next !== undefined) {
        const content = page.notes.page
        ui.push(); readNote(page, { path: content.path, from: content.next, cursor: content.cursor }); return
      }
      if (value.startsWith('link:')) {
        const link = page.notes?.page?.links[Number(value.slice(5))]
        if (!link) return
        if (link.kind === 'unavailable') { ui.present({ ...picker, hint: `${link.target}：${link.reason}` }); return }
        ui.push()
        if (link.kind === 'note') readNote({ session: page.session, mode: 'work' }, { path: link.path })
        else source(page, { session: page.session, ...(link.inputRef === undefined ? { path: page.notes!.page!.path } : { inputRef: link.inputRef }), source: link.source })
        return
      }
      if (value === 'correct-note' && page.notes?.page) {
        if (ui.archived) { ui.present({ ...picker, hint: '已归档；请先沿原会话入口明确恢复，再交代纠正。' }); return }
        const content = page.notes.page
        ui.correct({ kind: 'note', source: content.path, session: content.session, marker: `@纠正[${content.path}]` }); return
      }
      if (value === 'retry-source' && page.source) source(page, page.source)
      if (value === 'next-source' && page.source && page.next !== undefined) { ui.push(); source(page, { ...page.source, source: { ...page.source.source, offset: page.next } }) }
    },
    receive(event: KernelEvent): boolean {
      const picker = ui.picker, page = picker?.memory
      if (!picker || !page || (event.kind !== 'memory.state' && event.kind !== 'memory.source')) return false
      if (!('requestId' in event.data) || event.data.requestId !== page.request) return false
      if ('session' in event.data && event.data.session !== undefined && event.data.session !== page.session) return false
      if ('error' in event.data && event.data.error) { ui.present({ ...picker, memory: { ...page, request: undefined }, hint: `读取失败：${event.data.error} · 已保留已读内容` }); return true }
      if (event.kind === 'memory.state') {
        notes({ ...page, references: event.data.references }, event.data.notes)
      } else if (event.kind === 'memory.source' && event.data.page) {
        const material = event.data.page
        show({ ...page, next: material.next }, [...(material.next === undefined ? [] : [row('next-source', '继续阅读')]), row('retry-source', '重新读取'), row('back', '返回')], { title: `来源 · ${[...new Set([materialSpeaker(material.speaker), materialKind[material.kind] ?? material.kind])].join(' · ')}`, detail: [material.text], hint: `${material.complete ? '材料已读至末尾' : '当前为节选，可继续阅读'} · PgUp/PgDn 滚动 · Esc 返回` })
      }
      return true
    },
    reconnected(): void {},
    disconnected(): void { const picker = ui.picker; if (picker?.source === 'memory') ui.present({ ...picker, memory: picker.memory ? { ...picker.memory, request: undefined } : undefined, hint: '连接已断开；已读内容可能过期。恢复连接后可刷新或查询原请求。' }) },
  }
}
