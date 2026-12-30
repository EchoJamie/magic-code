import type { EventDataOf, MemorySourceRead, NoteReadQuery, NoteState, SessionReferenceList } from '@magic/protocol'
import { createMaterialReader, createWorkingNotes, readSessionCatalog } from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { dirname } from 'node:path'

export async function memoryWorkspace(store: RecordsStore, session: string | undefined, fallback: readonly string[]): Promise<readonly string[]> {
  if (session === undefined) return fallback
  const metadata = (await store.listSessions({ ids: [session] }))[0]
  if (metadata === undefined) throw new Error('会话已不可读取')
  return metadata.workspace ?? []
}

type Reference = NonNullable<EventDataOf['memory.state']['references']>[number]

function acceptedReferences(store: RecordsStore, session: string) {
  const references: Omit<Reference, 'sources'>[] = []
  for (const input of store.serviceFor(session).inputs.list()) {
    if (input.state !== 'consumed' && input.state !== 'included') continue
    for (const ref of input.input.refs ?? []) {
      if (ref.kind !== 'session' || ref.through === undefined) continue
      references.push({ inputRef: input.ref, title: ref.marker, source: ref.source, through: ref.through })
    }
  }
  return references
}

export async function readNotes(store: RecordsStore, session: string, query: NoteReadQuery, references?: Omit<Reference, 'sources'>[]): Promise<NoteState> {
  if (!store.hasSession(session)) throw new Error('会话已不可读取')
  if ((query.from ?? 1) > 1 && query.cursor === undefined) throw new Error('续读缺少原读取身份；请从头重新读取')
  const notes = await createWorkingNotes(dirname(store.paths.database), session).read(query)
  if (!notes.page) return notes
  const links = notes.page.links.map(link => {
    if (link.kind !== 'source' || link.source.session === session) return link
    references ??= acceptedReferences(store, session)
    return references.some(ref => ref.source === link.source.session && link.source.entry <= ref.through)
      ? link : { kind: 'unavailable' as const, label: link.label, target: `${link.source.session}#${link.source.entry}`, reason: '该来源不在当前会话或已受理固定引用范围内' }
  })
  return { ...notes, page: { ...notes.page, links } }
}

/** 只有终端的引用目录需要列出已受理会话中的记录。 */
export async function readMemory(store: RecordsStore, session: string | undefined, workspace: readonly string[] = [], query: NoteReadQuery = {}): Promise<Omit<EventDataOf['memory.state'], 'requestId'>> {
  if (session === undefined) return { workspace }
  const metadata = (await store.listSessions({ ids: [session] }))[0]
  const accepted = acceptedReferences(store, session)
  const notes = await readNotes(store, session, query, accepted)
  const references: Reference[] = []
  for (const ref of accepted) {
    const entries = await store.readEntriesBack(ref.source, ref.through + 1, 12)
    references.push({ ...ref, sources: entries.filter(entry => entry.kind !== 'tool-call').map(entry => ({ session: ref.source, entry: entry.id })) })
  }
  return { session, workspace: metadata?.workspace ?? workspace, notes, references }
}

export async function readMemorySource(store: RecordsStore, command: Omit<MemorySourceRead, 'type' | 'requestId'>): Promise<NonNullable<EventDataOf['memory.source']['page']>> {
  if (command.session !== undefined && !store.hasSession(command.session)) throw new Error('浏览会话已不可读取')
  const records = command.session === undefined ? undefined : store.serviceFor(command.session)
  const source = command.source
  if ([command.path, command.inputRef].filter(value => value !== undefined).length !== 1) throw new Error('请指定一份明确的来源依据')
  let allowed = false
  if (command.path !== undefined) {
    if (!command.session) throw new Error('笔记来源缺少会话身份')
    const note = await createWorkingNotes(dirname(store.paths.database), command.session).read({ path: command.path })
    if (!note.page) throw new Error('来源所属笔记已不可读取')
    allowed = source.session === command.session || records?.inputs.list().some(row =>
      ['consumed', 'included'].includes(row.state) && row.input.refs?.some(ref => ref.kind === 'session' && ref.source === source.session && ref.through !== undefined && source.entry <= ref.through)) === true
  } else if (command.inputRef !== undefined && command.path === undefined) {
    const input = records?.inputs.get(command.inputRef)
    allowed = input !== undefined && ['consumed', 'included'].includes(input.state) && input.input.refs?.some(ref => ref.kind === 'session' && ref.source === source.session && ref.through !== undefined && source.entry <= ref.through) === true
  }
  if (!allowed) throw new Error('该来源不在所选笔记会话或已受理引用的允许范围内')
  if (!store.hasSession(source.session)) throw new Error('来源会话已不可读取')
  return createMaterialReader({ records: records ?? store.serviceFor(source.session), session: command.session ?? '', allowedSources: [source] })({ ...source, ...(command.limit === undefined ? {} : { limit: command.limit }) })
}

export async function readReferenceSessions(store: RecordsStore, command: SessionReferenceList): Promise<EventDataOf['session.references']> {
  const catalog = await readSessionCatalog(store, undefined, { kinds: ['user', 'worker'] })
  const needle = command.query.trim().toLocaleLowerCase()
  const matches = catalog.flatMap(session => {
    const collab = store.collaboration.collabForSession(session.id)
    // 历史孤儿 worker（未登记在 collab_members）不进入 @ 引用目录，仅保留已登记协作成员与用户主会话。
    if (collab === undefined && store.sessionKind(session.id) === 'worker') return []
    const member = collab === undefined || session.id === collab.collabId ? undefined : {
      name: collab.self.name,
      originSession: collab.collabId,
      originTitle: catalog.find(one => one.id === collab.collabId)?.title ?? '未命名工作',
    }
    return [{ ...session, ...(member === undefined ? {} : { member }) }]
  }).filter(session => needle === '' || [session.title ?? '', ...(session.workspace ?? []), session.member?.name ?? '', session.member?.originTitle ?? ''].some(value => value.toLocaleLowerCase().includes(needle)))
  const offset = command.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('会话目录分页位置无效')
  const rows = matches.slice(offset, offset + 40)
  return { requestId: command.requestId, query: command.query, offset, rows, ...(offset + rows.length < matches.length ? { next: offset + rows.length } : {}) }
}
