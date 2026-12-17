import type {
  BoardMessage,
  BoardTask,
  CollaborationMemberView,
  CollaborationUsage,
  CollaborationView,
  SessionId,
} from '@magic/contracts'
import { sanitizeForDisplay } from '@magic/contracts'
import { MARKS } from './marks.ts'
import type { PickerRow, ShellStatus, ShellView } from '../../view.ts'

const clean = (text: string): string => sanitizeForDisplay(text).replace(/\s+/g, ' ').trim()

function tokLabel(usage?: CollaborationUsage): string | undefined {
  if (usage === undefined || usage.reportedCalls === 0) return undefined
  const total = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0))
  if (!Number.isFinite(total) || total <= 0) return undefined
  return total >= 1000 ? `${(total / 1000).toFixed(1).replace(/\.0$/, '')}k tok` : `${total} tok`
}

export const collaborationRow = (
  value: string,
  label: string,
  meta = '',
  tone?: 'run' | 'wait' | 'danger' | 'idle',
): PickerRow => ({
  value,
  label: clean(label),
  meta: clean(meta),
  current: false,
  oneLine: true,
  ...(tone === undefined ? {} : { tone }),
})

export function workTabs(selected: 'background' | 'collaboration'): readonly { readonly label: string; readonly active: boolean }[] {
  return [
    { label: '协作看板', active: selected === 'collaboration' },
    { label: '后台命令', active: selected === 'background' },
  ]
}

export function memberState(member: CollaborationMemberView): string {
  const m = member.member
  if (m.lastError !== undefined) {
    return `${m.state === 'waiting' ? '等待中' : m.state === 'stopped' ? '已停止' : '异常'}：${m.lastError}`
  }
  const merged = member.merged.state
  if (merged === 'stopping') return '正在停止'
  if (merged === 'running' || m.state === 'working') return member.merged.action ?? member.runtime?.action ?? '运行中'
  if (merged === 'waiting' || m.state === 'waiting') return member.merged.reason ?? '等待唤醒'
  if (merged === 'unknown') return '运行情况待核实'
  if (member.runtime?.backgroundWaiting) return '等待后台结果'
  if (m.state === 'stopped') return '已停止'
  return '空闲'
}

function memberMark(member: CollaborationMemberView): string {
  const m = member.member
  if (m.lastError !== undefined) return MARKS.error
  const merged = member.merged.state
  if (merged === 'stopping' || merged === 'running' || m.state === 'working') return MARKS.dot
  if (merged === 'waiting' || m.state === 'waiting') return MARKS.ring
  if (merged === 'unknown') return MARKS.unknown
  if (m.state === 'stopped') return MARKS.warn
  return MARKS.idle
}

function memberTone(member: CollaborationMemberView): 'run' | 'wait' | 'danger' | 'idle' {
  const m = member.member
  if (m.lastError !== undefined) return 'danger'
  const merged = member.merged.state
  if (merged === 'stopping' || merged === 'running' || m.state === 'working') return 'run'
  if (merged === 'waiting' || m.state === 'waiting') return 'wait'
  if (merged === 'unknown') return 'danger'
  return 'idle'
}

function memberBadges(member: CollaborationMemberView): string {
  const m = member.member
  const tags: string[] = []
  if (m.role !== undefined) tags.push(m.role)
  if (m.readonly) tags.push('ro')
  if (m.workspaceMode === 'worktree') tags.push('worktree')
  if (m.model !== undefined) tags.push(m.model.choice)
  if (m.taskId !== undefined) tags.push(`#${m.taskId}`)
  const tok = tokLabel(member.usage)
  if (tok !== undefined) tags.push(tok)
  return tags.join(' · ')
}

export function memberForSession(
  view: CollaborationView | undefined,
  sessionId: SessionId,
): CollaborationMemberView | undefined {
  return view?.members.find(one => one.member.sessionId === sessionId)
}

export function currentMember(
  view: Pick<ShellView, 'collaboration' | 'sessionId'>,
): CollaborationMemberView | undefined {
  const sessionId = view.sessionId
  if (sessionId === null) return undefined
  const found = view.collaboration?.members.find(one => one.member.sessionId === sessionId)
  if (found === undefined || found.member.name === 'coordinator') return undefined
  return found
}

export function collaborationStatus(view: ShellView): ShellStatus {
  const targetOffline = view.targetContext?.origin.isRemote === true
    && view.targetStatus != null
    && (view.targetContext.origin.nodeId === undefined || view.targetStatus.nodeId === view.targetContext.origin.nodeId)
    && (view.targetStatus.state === 'offline' || view.targetStatus.state === 'reconnecting')
  if (view.status.state === 'lost' || targetOffline) return view.status
  const waiting = (view.background?.waiting.length ?? 0) > 0
  const status: ShellStatus = waiting ? { ...view.status, state: 'background', amount: null } : view.status
  if (view.question !== null) return { ...view.status, state: 'waiting', amount: null }
  const collab = view.collaboration
  if (collab?.collabId === undefined) return status
  const alerts = collab.members.filter(m => m.member.lastError !== undefined).length
  if (alerts > 0) {
    return { ...view.status, state: 'waiting', amount: `${alerts} 告警` }
  }
  const anyActiveMember = collab.members.some(m =>
    !m.runtime?.backgroundWaiting && (
      m.merged.state === 'running'
      || m.merged.state === 'stopping'
      || (m.member.name !== 'coordinator' && m.member.state === 'working' && m.runtime === undefined)
    ),
  )
  if (anyActiveMember) {
    return { ...view.status, state: 'working', amount: null }
  }
  return status
}

export function collaborationSummaryText(
  view: Pick<ShellView, 'collaboration' | 'sessionId'>,
): string | undefined {
  const collab = view.collaboration
  if (collab === undefined || collab.collabId === undefined) return undefined
  const current = currentMember(view)
  if (current !== undefined) {
    const badges = memberBadges(current)
    const state = memberState(current)
    return clean(`@${current.member.name}${badges === '' ? '' : ` · ${badges}`} · ${state}`)
  }
  const workers = collab.members.filter(m => m.member.name !== 'coordinator')
  if (workers.length === 0 && collab.tasks.length === 0 && collab.messages.length === 0) return undefined

  const running = workers.filter(m => m.member.state === 'working').length
  const waiting = workers.filter(m => m.member.state === 'waiting').length
  const errored = workers.filter(m => m.member.lastError !== undefined)
  const doneTasks = collab.tasks.filter(t => t.status === 'done').length
  const totalTok = tokLabel(collab.usage)

  const parts = [
    workers.length > 0 ? `成员 ${workers.length}（运行 ${running} · 待命 ${waiting}）` : '',
    collab.tasks.length > 0 ? `任务 ${doneTasks}/${collab.tasks.length}` : '',
    collab.messages.length > 0 ? `看板 #${collab.messages.at(-1)!.seq}` : '',
    errored.length > 0 ? `告警：${errored.map(m => `@${m.member.name}`).join('、')}` : '',
    totalTok ?? '',
  ].filter(Boolean)

  return parts.length === 0 ? undefined : clean(parts.join(' · '))
}

export function graphRows(snapshot: CollaborationView): readonly PickerRow[] {
  const tasks: readonly BoardTask[] = snapshot.tasks ?? []
  if (tasks.length === 0) return []
  const byId = new Map(tasks.map(t => [t.id, t] as const))
  return tasks.map(task => {
    const deps = task.dependsOn.filter(dep => byId.get(dep)?.status !== 'done')
    const mark = task.status === 'done' ? MARKS.ok : task.status === 'in_progress' ? MARKS.dot : deps.length > 0 ? MARKS.idle : MARKS.ring
    const tone = task.status === 'done' ? 'idle' as const : task.status === 'in_progress' ? 'run' as const : 'wait' as const
    const owner = task.owner === undefined ? '' : ` · @${task.owner}`
    const depText = deps.length > 0 ? `（待前置：${deps.join('、')}）` : ''
    return {
      ...collaborationRow(`task:${task.id}`, `${task.id} · ${task.title}${depText}`, owner.replace(/^ · /, ''), tone),
      group: '任务看板',
      mark,
    }
  })
}

export function memberRows(snapshot: CollaborationView, currentSession?: SessionId | null): readonly PickerRow[] {
  const priority = (m: CollaborationMemberView): number => {
    if (m.member.lastError !== undefined) return 0
    if (m.member.state === 'working') return 1
    if (m.member.state === 'waiting') return 2
    return 3
  }

  const members = snapshot.members
    .filter(one => one.member.sessionId !== currentSession && one.member.name !== 'coordinator')
    .slice()
    .sort((a, b) => priority(a) - priority(b) || a.member.name.localeCompare(b.member.name))
    .map(one => {
      const state = memberState(one)
      const badges = memberBadges(one)
      return {
        value: one.member.sessionId,
        label: `@${one.member.name} · ${state}`,
        meta: badges,
        current: false,
        oneLine: true,
        mark: memberMark(one),
        tone: memberTone(one),
        group: '成员',
      } satisfies PickerRow
    })

  const boardMsgs = snapshot.messages.slice(-8).map(msg => {
    const mentions = msg.mentions.length > 0 ? ` → ${msg.mentions.map(m => `@${m}`).join(' ')}` : ''
    const preview = clean(msg.content)
    const clipped = preview.length > 64 ? `${preview.slice(0, 64)}…` : preview
    return {
      value: `msg:${msg.seq}`,
      label: `#${msg.seq} @${msg.sender}${mentions}: ${clipped}`,
      meta: '',
      current: false,
      oneLine: true,
      mark: MARKS.idle,
      tone: 'idle' as const,
      group: '看板消息',
    } satisfies PickerRow
  })

  return [...members, ...boardMsgs]
}

export function messageRows(
  _snapshot: CollaborationView | undefined,
  messages: readonly BoardMessage[],
): readonly { readonly key: string; readonly lines: readonly string[] }[] {
  return messages.map(msg => {
    const lines = msg.content.split('\n').map(sanitizeForDisplay)
    const first = lines.find(line => line.trim() !== '') ?? ''
    const preview = first.length > 72 ? `${first.slice(0, 72)}…` : first
    const mentions = msg.mentions.length > 0 ? ` (${msg.mentions.map(m => `@${m}`).join(' ')})` : ''
    const header = `#${msg.seq} @${msg.sender}${mentions}：${preview}`
    const extra = lines.length > 1 ? lines.slice(1, 5) : []
    return {
      key: `board:${msg.collabId}:${msg.seq}`,
      lines: [header, ...extra],
    }
  })
}
