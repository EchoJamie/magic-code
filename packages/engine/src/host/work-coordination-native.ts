import type {
  CollabMember,
  CollaborationId,
  NativeBoard,
  NativeBoardMessage,
  NativeBoardTask,
  NativeMember,
  NativeWork,
  RunRow,
  RunState,
  SessionId,
} from '@magic/protocol'
import type {
  CollaborationRecords,
} from '@magic/agent-core'
import type { RecordsStore } from '../data/index.ts'
import { boardDiagram } from './rich-diagram.ts'

export type CollaborationNativeGroup = {
  readonly collabId: CollaborationId
  readonly coordinator: CollabMember
  readonly members: readonly CollabMember[]
  readonly board?: NativeBoard | undefined
}

export type CollaborationNativeSnapshot = {
  readonly groups: readonly CollaborationNativeGroup[]
  readonly sessions: readonly SessionId[]
}

export function captureCollaborationNative(
  records: CollaborationRecords,
  roots: readonly SessionId[],
): CollaborationNativeSnapshot {
  const groups = new Map<CollaborationId, CollaborationNativeGroup>()
  const sessions = new Set<SessionId>(roots)

  for (const session of roots) {
    const found = records.collabForSession(session)
    if (found === undefined || groups.has(found.collabId)) continue
    const members = records.listMembers(found.collabId)
    const rawTasks = records.listTasks(found.collabId)
    const rawMessages = records.readMessages(found.collabId)
    if (members.length <= 1 && rawTasks.length === 0 && rawMessages.length === 0) continue

    const coordinator = members.find(m => m.name === 'coordinator') ?? found.self
    const board = projectBoardData(found.collabId, rawTasks, rawMessages)
    groups.set(found.collabId, { collabId: found.collabId, coordinator, members, board })
    for (const member of members) {
      sessions.add(member.sessionId)
    }
  }

  return {
    groups: [...groups.values()],
    sessions: [...sessions],
  }
}

export function mergeMemberState(
  member: CollabMember,
  runtime?: RunRow,
): { readonly state: RunState; readonly action?: string; readonly reason?: string } {
  if (runtime !== undefined && (runtime.state === 'running' || runtime.state === 'waiting' || runtime.state === 'stopping')) {
    const reason = runtime.reason ?? member.lastError
    return {
      state: runtime.state,
      ...(runtime.action === undefined ? {} : { action: runtime.action }),
      ...(reason === undefined ? {} : { reason }),
    }
  }

  if (member.state === 'working') {
    return {
      state: 'running',
      action: runtime?.action ?? '运行中',
      ...(member.lastError === undefined ? {} : { reason: member.lastError }),
    }
  }

  if (member.state === 'waiting') {
    return {
      state: 'waiting',
      ...(member.lastError === undefined ? runtime?.reason === undefined ? {} : { reason: runtime.reason } : { reason: member.lastError }),
    }
  }

  if (member.lastError !== undefined) {
    return {
      state: 'stopped',
      reason: member.lastError,
    }
  }

  return {
    state: runtime?.state ?? 'idle',
    ...(runtime?.action === undefined ? {} : { action: runtime.action }),
    ...(runtime?.reason === undefined ? {} : { reason: runtime.reason }),
  }
}

function projectBoardData(
  collabId: CollaborationId,
  rawTasks: readonly import('@magic/protocol').BoardTask[],
  rawMessages: readonly import('@magic/protocol').BoardMessage[],
): NativeBoard {
  const taskById = new Map(rawTasks.map(t => [t.id, t] as const))
  const tasks: NativeBoardTask[] = rawTasks.map(task => ({
    id: task.id,
    title: task.title,
    status: task.status,
    dependsOn: task.dependsOn,
    ...(task.owner === undefined ? {} : { owner: task.owner }),
    ...(task.note === undefined ? {} : { note: task.note }),
    blocked: task.status === 'pending' && task.dependsOn.some(dep => taskById.get(dep)?.status !== 'done'),
  }))

  const messages: NativeBoardMessage[] = rawMessages.map(msg => ({
    seq: msg.seq,
    sender: msg.sender,
    content: msg.content,
    mentions: msg.mentions,
    createdAt: msg.createdAt,
  }))

  return {
    collabId,
    diagram: boardDiagram(tasks),
    tasks,
    messages,
  }
}

export function buildBoardNative(
  store: RecordsStore,
  group: CollaborationNativeGroup,
): NativeBoard | undefined {
  const rawTasks = store.collaboration.listTasks(group.collabId)
  const rawMessages = store.collaboration.readMessages(group.collabId)
  if (rawTasks.length === 0 && rawMessages.length === 0 && group.members.length <= 1) {
    return undefined
  }
  return projectBoardData(group.collabId, rawTasks, rawMessages)
}

function projectMember(member: CollabMember, work?: NativeWork): NativeMember {
  const merged = mergeMemberState(member, work === undefined ? undefined : {
    session: member.sessionId,
    workspace: work.workspace,
    state: work.state,
    startedAt: work.since,
    since: work.since,
    holds: work.affected,
    ...(work.action === undefined ? {} : { action: work.action }),
    ...(work.reason === undefined ? {} : { reason: work.reason }),
  })
  const modelText = member.model === undefined
    ? undefined
    : `${member.model.choice}: ${member.model.provider}/${member.model.model}`

  return {
    session: member.sessionId,
    name: member.name,
    state: merged.state,
    ...(member.role === undefined ? {} : { role: member.role }),
    collabState: member.state,
    workspaceMode: member.workspaceMode,
    ...(member.worktreePath === undefined ? {} : { worktreePath: member.worktreePath }),
    ...(modelText === undefined ? {} : { model: modelText }),
    readonly: member.readonly,
    ...(member.taskId === undefined ? {} : { taskId: member.taskId }),
    ...(member.lastError === undefined ? {} : { lastError: member.lastError }),
    ...(merged.action === undefined ? {} : { action: merged.action }),
    ...(merged.reason === undefined ? {} : { reason: merged.reason }),
  }
}

function mergeGroup(
  group: CollaborationNativeGroup,
  bySession: ReadonlyMap<SessionId, NativeWork>,
): NativeWork {
  const root = group.collabId
  const rootWork = bySession.get(root)
  const projectedMembers = group.members.map(m => projectMember(m, bySession.get(m.sessionId)))
  const hasLiveRuns = bySession.size > 0

  let state: RunState = rootWork?.state ?? 'idle'
  let affected = rootWork?.affected ?? false
  let since = rootWork?.since ?? group.coordinator.updatedAt
  let action = rootWork?.action
  let reason = rootWork?.reason

  const memberWorks: NativeWork[] = []
  for (const member of group.members) {
    const memberWork = bySession.get(member.sessionId)
    if (memberWork !== undefined) {
      memberWorks.push(memberWork)
      if (memberWork.affected) affected = true
    } else if (!hasLiveRuns && member.state === 'working') {
      affected = true
    }
  }
  const background = memberWorks.length > 0 && memberWorks.every(w => w.background !== undefined)
    ? memberWorks.reduce((sum, w) => sum + w.background!, 0)
    : undefined

  const activeWorker = projectedMembers.find(m => m.name !== 'coordinator' && (m.state === 'running' || m.state === 'stopping'))
  const waitingWorker = projectedMembers.find(m => m.name !== 'coordinator' && m.state === 'waiting')
  const erroredWorker = projectedMembers.find(m => m.lastError !== undefined)

  if (state === 'idle') {
    if (activeWorker !== undefined) {
      state = activeWorker.state
      since = bySession.get(activeWorker.session)?.since ?? since
      action = activeWorker.action ?? `@${activeWorker.name} 处理中`
    } else if (waitingWorker !== undefined && group.coordinator.state === 'working') {
      state = 'waiting'
      since = bySession.get(waitingWorker.session)?.since ?? since
    } else if (erroredWorker !== undefined) {
      state = 'stopped'
      since = bySession.get(erroredWorker.session)?.since ?? since
      reason = erroredWorker.lastError
    }
  }

  const base: NativeWork = rootWork ?? {
    session: root,
    title: '未命名工作',
    workspace: [],
    state,
    since,
    gen: null,
    affected,
    archived: false,
    canArchive: false,
    terminalOpen: false,
  }

  return {
    ...base,
    state,
    since,
    affected,
    ...(background === undefined ? { background: undefined } : { background }),
    ...(action === undefined ? {} : { action }),
    ...(reason === undefined ? {} : { reason }),
    members: projectedMembers,
    ...(group.board === undefined ? {} : { board: group.board }),
  }
}

export function mergeCollaborationNative(
  works: readonly NativeWork[],
  snapshot: CollaborationNativeSnapshot,
): readonly NativeWork[] {
  const bySession = new Map<SessionId, NativeWork>(works.map(work => [work.session, work] as const))
  const groupFor = new Map<SessionId, CollaborationNativeGroup>()
  for (const group of snapshot.groups) {
    groupFor.set(group.collabId, group)
    for (const member of group.members) {
      groupFor.set(member.sessionId, group)
    }
  }

  const emitted = new Set<CollaborationNativeGroup>()
  const result: NativeWork[] = []

  for (const work of works) {
    const group = groupFor.get(work.session)
    if (group === undefined) {
      result.push(work)
    } else if (!emitted.has(group)) {
      emitted.add(group)
      result.push(mergeGroup(group, bySession))
    }
  }

  for (const group of snapshot.groups) {
    if (!emitted.has(group)) {
      emitted.add(group)
      result.push(mergeGroup(group, bySession))
    }
  }

  return result
}
