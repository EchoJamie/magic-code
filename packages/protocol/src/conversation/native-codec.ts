import { settingsAction } from '../shared/settings-codec.ts'
import type { HostDiscovery, NativeRequest, NativeResponse } from './native.ts'
import { decodeClusterAction, isClusterNodeId, isClusterProjection, isWorkOrigin } from '../shared/cluster-codec.ts'

type ObjectValue = Record<string, unknown>
const object = (v: unknown): v is ObjectValue => typeof v === 'object' && v !== null && !Array.isArray(v)
const string = (v: unknown): v is string => typeof v === 'string'
const boolean = (v: unknown): v is boolean => typeof v === 'boolean'
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const integer = (v: unknown): v is number => number(v) && Number.isSafeInteger(v)
const background = (v: unknown): boolean => integer(v) && v >= 0
const strings = (v: unknown): boolean => Array.isArray(v) && v.every(string)
const optional = (v: unknown, check: (v: unknown) => boolean): boolean => v === undefined || check(v)

const RUN_STATES = ['running', 'waiting', 'stopping', 'stopped', 'idle', 'unknown']
const COLLAB_STATES = ['working', 'waiting', 'stopped']
const WORKSPACE_MODES = ['inherit', 'worktree']
const BOARD_TASK_STATUSES = ['pending', 'in_progress', 'done']

function identity(v: unknown): boolean {
  return object(v) && integer(v.protocol) && string(v.version) && string(v.source) &&
    string(v.serviceInstance) && string(v.base) && optional(v.nodeId, isClusterNodeId)
}
export function decodeHostDiscovery(value: unknown): HostDiscovery | undefined {
  return object(value) && identity(value) && string(value.socket) && string(value.lifecycle) &&
    ['starting', 'ready', 'stopping', 'stopped', 'unreachable', 'failed'].includes(String(value.state)) &&
    optional(value.pid, integer) && optional(value.startedAt, number) && optional(value.request, string) && optional(value.error, string)
    ? value as HostDiscovery : undefined
}
function source(v: unknown): boolean { return object(v) && string(v.session) && optional(v.event, integer) && optional(v.entry, integer) }
function management(v: unknown): boolean { return object(v) && string(v.session) && ['archive','restore','rename'].includes(String(v.action)) && optional(v.title, string) && (v.action !== 'rename' || string(v.title)) && optional(v.nodeId, isClusterNodeId) }
function session(v: unknown): boolean { return object(v) && optional(v.background,background) && string(v.id) && number(v.at) && boolean(v.archived) && boolean(v.canArchive) && boolean(v.terminalOpen) && optional(v.title,string) && optional(v.workspace,strings) && RUN_STATES.includes(String(v.state)) && optional(v.origin, isWorkOrigin) }
function attention(v: unknown): boolean {
  return object(v) && string(v.id) && string(v.session) && ['done', 'failed', 'needs-you'].includes(String(v.kind)) &&
    number(v.at) && optional(v.detail, string) && boolean(v.unread) && strings(v.deliveredTo) && string(v.fact) && optional(v.source, source)
}
function member(v: unknown): boolean {
  return object(v) && string(v.session) && string(v.name) &&
    RUN_STATES.includes(String(v.state)) &&
    optional(v.elapsedMs, number) && optional(v.activeSince, number) &&
    optional(v.role, string) &&
    optional(v.collabState, s => COLLAB_STATES.includes(String(s))) &&
    optional(v.workspaceMode, m => WORKSPACE_MODES.includes(String(m))) &&
    optional(v.worktreePath, string) &&
    optional(v.model, string) &&
    optional(v.readonly, boolean) &&
    optional(v.taskId, string) &&
    optional(v.lastError, string) &&
    optional(v.action, string) &&
    optional(v.reason, string) &&
    v.retired === undefined
}
function gitContext(v: unknown): boolean {
  return object(v) && (v.branch === null || string(v.branch)) && optional(v.shortSha, string) &&
    string(v.repoName) && boolean(v.isWorktree) && string(v.path)
}
function boardTask(v: unknown): boolean {
  return object(v) && string(v.id) && string(v.title) &&
    BOARD_TASK_STATUSES.includes(String(v.status)) &&
    strings(v.dependsOn) &&
    optional(v.owner, string) &&
    optional(v.note, string) &&
    boolean(v.blocked)
}
function boardMessage(v: unknown): boolean {
  return object(v) && integer(v.seq) && string(v.sender) && string(v.content) &&
    strings(v.mentions) && number(v.createdAt)
}
function board(v: unknown): boolean {
  return object(v) && string(v.collabId) &&
    Array.isArray(v.tasks) && v.tasks.every(boardTask) &&
    Array.isArray(v.messages) && v.messages.every(boardMessage)
}
function goalVerdict(v: unknown): boolean {
  return object(v) && number(v.at) && ['continue', 'end'].includes(String(v.verdict)) &&
    optional(v.cause, c => c === 'done' || c === 'needs-you') && string(v.reason)
}
function goalSummary(v: unknown): boolean {
  return object(v) && string(v.text) && number(v.setAt) &&
    ['active', 'paused', 'done'].includes(String(v.status)) && number(v.elapsedMs) && (v.activeSince === null || number(v.activeSince)) &&
    Array.isArray(v.verdicts) && v.verdicts.every(goalVerdict)
}
function planStep(v: unknown): boolean {
  return object(v) && string(v.text) && ['pending', 'in_progress', 'completed'].includes(String(v.status))
}
function planSummary(v: unknown): boolean {
  return object(v) && optional(v.goal, string) &&
    Array.isArray(v.steps) && v.steps.every(planStep) && string(v.notes)
}
function pendingQuestion(v: unknown): boolean {
  if (!object(v) || !string(v.requestId)) return false
  if (v.kind === 'secret-auth') return string(v.command) && optional(v.session, string) && optional(v.nodeId, isClusterNodeId) && optional(v.nodeName, string)
  if (v.kind === 'choice-input') {
    return string(v.session) && string(v.title) && strings(v.summary) && string(v.approveLabel) && string(v.feedbackLabel) && optional(v.nodeId, isClusterNodeId) && optional(v.nodeName, string)
  }
  return false
}
function questionAnswer(v: unknown): boolean {
  if (!object(v) || !string(v.requestId)) return false
  if (v.kind === 'secret-auth') return optional(v.secret, string) && (v.cancelled === undefined || v.cancelled === true)
  if (v.kind === 'choice-input') {
    if (v.action === 'approve') return true
    if (v.action === 'feedback') return string(v.text)
  }
  return false
}
function work(v: unknown): boolean {
  return object(v) && optional(v.background,background) && string(v.session) && string(v.title) && strings(v.workspace) &&
    RUN_STATES.includes(String(v.state)) &&
    optional(v.action, string) && optional(v.reason, string) && number(v.since) && (v.gen === null || integer(v.gen)) &&
    boolean(v.affected) && boolean(v.archived) && boolean(v.canArchive) && boolean(v.terminalOpen) &&
    optional(v.currentNotice, attention) && optional(v.members, arr => Array.isArray(arr) && arr.every(member)) &&
    optional(v.git, gitContext) && optional(v.board, board) && optional(v.goal, goalSummary) &&
    optional(v.plan, planSummary) && optional(v.pendingQuestion, pendingQuestion) &&
    optional(v.queuedInputs, background) &&
    optional(v.origin, isWorkOrigin) &&
    v.workGraph === undefined && v.pendingDeliveries === undefined
}
function projection(v: unknown): boolean {
  return object(v) && string(v.serviceInstance) && integer(v.revision) && optional(v.mcpRevision, integer) && boolean(v.accepting) &&
    Array.isArray(v.works) && v.works.every(work) && optional(v.configuration, c => object(c) && (c.stamp === null || string(c.stamp)) && optional(c.error, string) && c.preferencesStamp === undefined) &&
    optional(v.evidencePaths, strings) && optional(v.cluster, isClusterProjection)
}

function mcpState(v: unknown): boolean {
  if (!object(v)) return false
  if (v.status === 'idle' || v.status === 'connecting' || v.status === 'available') return true
  return v.status === 'unavailable' && string(v.reason)
}
function mcpCatalogRow(v: unknown): boolean {
  return object(v) && string(v.server) && (v.transport === 'stdio' || v.transport === 'http') &&
    mcpState(v.state) && strings(v.tools) &&
    Array.isArray(v.rejected) && v.rejected.every(r => object(r) && string(r.tool) && string(r.reason))
}

/** 与 Swift 共享 JSON corpus；缺字段、类型不符与未知变体直接拒绝。 */
export function decodeNativeMessage(value: unknown): NativeRequest | NativeResponse | undefined {
  if (!object(value)) return undefined
  let valid = false
  switch (value.t) {
    case 'companion.settings.apply':
      valid = string(value.request) && settingsAction(value.action) && (value.stamp === null || string(value.stamp))
      break
    case 'companion.report':
      valid = string(value.request) && string(value.runId)
      break
    case 'companion.schedule':
      valid = string(value.request) && object(value.command) && string(value.command.type) &&
        (value.command.type !== 'schedule.inbox.setStatus' || value.command.status === 'unread' || value.command.status === 'archived')
      break
    case 'companion.session.create': case 'companion.session.submit':
      valid = string(value.request) && string(value.t === 'companion.session.create' ? value.workspace : value.session) && object(value.input) && string(value.input.text) &&
        (value.input.text.trim() !== '' || (Array.isArray(value.input.refs) && value.input.refs.length > 0))
      break
    case 'companion.push.register':
      valid = string(value.request) && (value.token === undefined || string(value.token))
      break
    case 'companion.compact': case 'companion.history': case 'companion.turn.interrupt': case 'companion.model.switch':
      valid = string(value.request) && string(value.session)
      break
    case 'companion.paths.list': case 'companion.skills.list':
      valid = string(value.request) && string(value.workspace)
      break
    case 'companion.model.list': case 'companion.settings.read': case 'companion.settings.search': case 'companion.workspace.list': case 'companion.result':
      valid = string(value.request)
      break
    case 'hello': valid = value.role === 'observer' && integer(value.protocol) && string(value.version) && string(value.source) && string(value.base); break
    case 'native.runtime.read': valid = string(value.request); break
    case 'native.runtime.result': valid = string(value.request) && string(value.serviceInstance) && optional(value.mcp, v => Array.isArray(v) && v.every(mcpCatalogRow)) && optional(value.canChangeData, boolean) && optional(value.error, string) && optional(value.note, string); break
    case 'native.sessions': valid = string(value.request) && optional(value.nodeId, isClusterNodeId) && optional(value.archived, boolean) && optional(value.workspace,strings) && optional(value.search,string); break
    case 'native.memory': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && optional(value.offset, background) && optional(value.path, string) && optional(value.limit, background) && optional(value.cursor, string); break
    case 'native.memory.source': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && object(value.source) && string(value.source.session) && background(value.source.entry) && optional(value.source.part, v => Number.isSafeInteger(v) && (v as number) >= -1) && optional(value.source.offset, background) && optional(value.path, string) && optional(value.inputRef, string) && optional(value.limit, background); break
    case 'native.memory.result': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.notes, object) && optional(value.material, object) && optional(value.error, string); break
    case 'native.history': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && optional(value.after,integer) && optional(value.source,source); break
    case 'native.session.manage': valid = string(value.request) && string(value.serviceInstance) && Array.isArray(value.items) && value.items.every(management); break
    case 'native.sessions.result': valid = string(value.request) && string(value.serviceInstance) && optional(value.sessions,v=>Array.isArray(v)&&v.every(session)) && optional(value.total, background) && optional(value.truncated, v => v === true) && optional(value.error,string); break
    case 'native.history.result': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && boolean(value.done) && optional(value.entries,Array.isArray) && optional(value.next,integer) && optional(value.truncated, v => v === true) && optional(value.error,string); break
    case 'native.session.managed': valid = string(value.request) && string(value.serviceInstance) && Array.isArray(value.results) && value.results.every(v=>management(v)&&object(v)&&boolean(v.ok)&&optional(v.archived, boolean)&&optional(v.error,string)); break
    case 'native.refresh': valid = true; break
    case 'native.inspect': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && optional(value.notice, string); break
    case 'native.stop': valid = string(value.request) && string(value.serviceInstance) && optional(value.targetServiceInstance, v => string(v) && v.trim().length > 0) && string(value.session) && optional(value.nodeId, isClusterNodeId) && integer(value.gen); break
    case 'native.read': valid = string(value.serviceInstance) && optional(value.nodeId, isClusterNodeId) && strings(value.ids); break
    case 'native.delivered': valid = string(value.serviceInstance) && optional(value.nodeId, isClusterNodeId) && optional(value.receiver, string) && strings(value.ids); break
    case 'native.question.answer': valid = string(value.request) && string(value.serviceInstance) && optional(value.nodeId, isClusterNodeId) && questionAnswer(value.answer); break
    case 'native.goal.toggle':
      valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.nodeId, isClusterNodeId) &&
        (['pause', 'resume', 'stop'].includes(String(value.action)) || (value.action === 'set' && string(value.text) && value.text.trim().length > 0))
      break
    case 'native.cluster.action':
      valid = string(value.request) && string(value.serviceInstance) && decodeClusterAction(value.action) !== undefined
      break
    case 'native.cluster.result':
      valid = string(value.request) && string(value.serviceInstance) && boolean(value.ok) && isClusterProjection(value.projection) &&
        optional(value.encodedInvite, string) && optional(value.nodeId, isClusterNodeId) && optional(value.error, string)
      break
    case 'native.action.result':
      valid = string(value.request) && string(value.serviceInstance) && boolean(value.ok) &&
        optional(value.note, string) && optional(value.error, string)
      break
    case 'native.welcome': valid = identity(value.identity) && projection(value.projection); break
    case 'native.projection': valid = projection(value.projection); break
    case 'native.inspected': valid = string(value.request) && optional(value.work, work) && optional(value.error, string) && ((value.work === undefined) !== (value.error === undefined)); break
    case 'native.stopped': valid = string(value.request) && string(value.session) && ['accepted', 'done', 'unconfirmed'].includes(String(value.phase)) && optional(value.note, string); break
    case 'native.error': valid = string(value.reason); break
    case 'native.engine.stop': valid = string(value.request) && identity(value.identity) && optional(value.idleOnly, boolean); break
    case 'native.engine.result': valid = string(value.request) && ['accepted', 'done', 'failed'].includes(String(value.phase)) && optional(value.error, string); break
  }
  return valid ? value as NativeRequest | NativeResponse : undefined
}
