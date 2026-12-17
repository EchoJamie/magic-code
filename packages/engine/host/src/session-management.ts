import type { EventDataOf, ResumeResolution, SessionManagement, SessionManagementResult } from '@magic/contracts'
import { summarize } from '@magic/conversation'
import type { RecordsStore } from '@magic/data'
import { captureCollaborationNative } from '@magic/host'
import { canArchiveRun, type RunRecord } from '@magic/host'

export const ARCHIVED_NOTE = '会话已归档，请在会话管理或 /resume 的已归档列表中恢复'

export function resumeLineText(resolution: ResumeResolution): string | undefined {
  switch (resolution.status) {
    case 'missing':
      return `没有这条会话：${resolution.query} —— 已为你开启全新会话（未复用该输入作为会话 ID），可直接开始对话或使用 /resume 选取历史会话。`
    case 'ambiguous':
      return `前缀 ${resolution.query} 匹配到多条会话，已回退开启全新会话；请补长前缀或使用 /resume 选取：${resolution.candidates.map((c) => `${c.origin?.nodeName ? `[${c.origin.nodeName}] ` : ''}${c.id.slice(0, 8)}${c.title ? `（${c.title}）` : ''}`).join(' · ')}`
    case 'archived':
      return `${ARCHIVED_NOTE}；已为你开启全新会话。`
    case 'matched':
      return undefined
  }
}

/** 独占输入准入计数；运行事实只读借用原对象，不建立另一份运行状态。
 * 资格判断和持久提交之间不让出事件循环。
 */
export function createSessionManagement(input: {
  store: RecordsStore
  now: () => number
  liveOf: (session: string) => { readonly run: Readonly<RunRecord> } | undefined
  lastRuns: ReadonlyMap<string, Readonly<RunRecord>>
  accepting: () => boolean
  terminalOpen: (session: string) => boolean
  onArchived: (session: string) => void
  changed: (data: EventDataOf['session.changed']) => void
}) {
  const { store, now, liveOf, lastRuns, accepting, terminalOpen, onArchived, changed } = input
  const workRoot = (session: string): string => store.collaboration.collabForSession(session)?.collabId ?? session
  const admissions = new Map<string, number>()
  const isArchived = (session: string): boolean => store.isSessionArchived(workRoot(session))
  function canArchive(session: string): boolean {
    const root = workRoot(session)
    if (!store.hasSession(root) || isArchived(root) || (admissions.get(root) ?? 0) > 0) return false
    const group = captureCollaborationNative(store.collaboration, [root]).groups[0]
    const members = new Set([root, ...(group?.members.map(member => member.sessionId) ?? [])])
    for (const member of members) {
      const executor = liveOf(member)
      const run = executor?.run ?? lastRuns.get(member)
      if (run !== undefined && !canArchiveRun(run)) return false
      if (executor !== undefined && store.serviceFor(member).inputs.list().some(
        input => input.state === 'pending' && input.reason === undefined,
      )) return false
    }
    if (group !== undefined) {
      if (group.members.some(member => member.state === 'working')) return false
      if (group.members.some(member => member.state !== 'stopped' && store.collaboration.unreadMessages(member.sessionId).hasMention)) return false
    }
    return true
  }
  function manageSession(item: SessionManagement): SessionManagementResult {
    const session = workRoot(item.session)
    try {
      if (!accepting()) throw new Error('Engine 正在停止，请稍后重试')
      if (!store.hasSession(item.session) || !store.hasSession(session)) throw new Error('会话已不可达')
      if (item.action === 'rename') {
        if (isArchived(session)) throw new Error('会话已归档，请先恢复后再改名')
        const title = summarize(item.title ?? '')
        if (title === undefined) throw new Error('会话名称不能为空')
        store.setSessionTitle(session, title, now())
      } else {
        const archived = item.action === 'archive'
        if (isArchived(session) !== archived) {
          if (archived && !canArchive(session)) throw new Error('工作仍在执行、等待输入消费或资源状态待确认，暂不能归档')
          store.setSessionArchived(session, archived)
          if (archived) {
            store.attention.clear(session)
            onArchived(session)
          }
        }
      }
      const data = { session, archived: isArchived(session), canArchive: canArchive(session), terminalOpen: terminalOpen(session) }
      changed(data)
      return { ...item, session, ok: true, archived: data.archived }
    } catch (error) { return { ...item, session, ok: false, error: error instanceof Error ? error.message : String(error) } }
  }

  return {
    workRoot, isArchived, canArchive, manageSession,
    admit(root: string): () => void {
      admissions.set(root, (admissions.get(root) ?? 0) + 1)
      return () => {
        const count = (admissions.get(root) ?? 1) - 1
        if (count === 0) admissions.delete(root)
        else admissions.set(root, count)
      }
    },
  }
}
