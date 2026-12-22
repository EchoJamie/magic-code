import { ARCHIVED_NOTE, resumeLineText, type EventDataOf, type SessionManagement, type SessionManagementResult } from '@magic/protocol'
import { summarize } from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { captureCollaborationNative } from './work-coordination-native.ts'
import { canArchiveRun, type RunRecord } from './facts.ts'
import type { EngineHookRegistry } from './manager/hooks.ts'

export { ARCHIVED_NOTE, resumeLineText }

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
  hooks: EngineHookRegistry
  changed: (data: EventDataOf['session.changed']) => void
}) {
  const { store, now, liveOf, lastRuns, accepting, terminalOpen, hooks, changed } = input
  const workRoot = (session: string): string => store.collaboration.collabForSession(session)?.collabId ?? session
  const admissions = new Map<string, number>()
  const isArchived = (session: string): boolean => store.isSessionArchived(workRoot(session))

  hooks.register('guardSessionArchive', {
    id: 'archive.session-state',
    tier: 'builtin',
    order: -300,
    run({ input: { root } }) {
      if (!store.hasSession(root)) {
        return { action: 'stop', status: 'rejected', reason: '会话不存在' }
      }
      if (isArchived(root)) {
        return { action: 'stop', status: 'rejected', reason: '会话已归档' }
      }
      if ((admissions.get(root) ?? 0) > 0) {
        return { action: 'stop', status: 'rejected', reason: '存在进行中的输入准入' }
      }
      return { action: 'continue' }
    },
  })

  hooks.register('guardSessionArchive', {
    id: 'archive.runs-and-inputs',
    tier: 'builtin',
    order: -200,
    run({ input: { members } }) {
      for (const member of members) {
        const executor = liveOf(member)
        const run = executor?.run ?? lastRuns.get(member)
        if (run !== undefined && !canArchiveRun(run)) {
          return { action: 'stop', status: 'rejected', reason: '工作仍在执行或资源状态待确认' }
        }
        if (executor !== undefined && store.serviceFor(member).inputs.list().some(
          row => row.state === 'pending' && row.reason === undefined,
        )) {
          return { action: 'stop', status: 'rejected', reason: '仍有等待消费的输入' }
        }
      }
      return { action: 'continue' }
    },
  })

  hooks.register('guardSessionArchive', {
    id: 'archive.collaboration',
    tier: 'builtin',
    order: -100,
    run({ input: { root } }) {
      const group = captureCollaborationNative(store.collaboration, [root]).groups[0]
      if (group !== undefined) {
        if (group.members.some(member => member.state === 'working')) {
          return { action: 'stop', status: 'rejected', reason: '协作组仍有成员正在执行' }
        }
        if (group.members.some(member => member.state !== 'stopped' && store.collaboration.unreadMessages(member.sessionId).hasMention)) {
          return { action: 'stop', status: 'rejected', reason: '协作组仍有未读 @mention 消息' }
        }
      }
      return { action: 'continue' }
    },
  })

  hooks.register('onSessionArchived', {
    id: 'archive.clear-attention',
    tier: 'builtin',
    order: -100,
    run({ input: { session } }) {
      store.attention.clear(session)
    },
  })

  function canArchive(session: string): boolean {
    const root = workRoot(session)
    const group = captureCollaborationNative(store.collaboration, [root]).groups[0]
    const members = new Set([root, ...(group?.members.map(member => member.sessionId) ?? [])])
    const res = hooks.runSync('guardSessionArchive', {
      sessionId: root,
      input: { root, session, members },
    })
    try {
      return res.status === 'completed'
    } finally {
      res.runFinalliesSync()
    }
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
        const wasArchived = isArchived(session)
        if (wasArchived !== archived) {
          if (archived && !canArchive(session)) throw new Error('工作仍在执行、等待输入消费或资源状态待确认，暂不能归档')
          store.setSessionArchived(session, archived)
          if (archived) {
            hooks.runSync('onSessionArchived', { sessionId: session, input: { session } }).runFinalliesSync()
          } else {
            hooks.runSync('onSessionRestored', { sessionId: session, input: { session } }).runFinalliesSync()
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
