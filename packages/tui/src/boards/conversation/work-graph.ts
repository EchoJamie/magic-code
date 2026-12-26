import type {
  BoardMessage,
  CollaborationMemberView,
  CollaborationUsage,
  CollaborationView,
  SessionId,
} from '@magic/protocol'
import { sanitizeForDisplay } from '@magic/protocol'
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
