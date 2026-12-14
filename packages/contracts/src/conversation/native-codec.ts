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
const DISPLAY_STATES = ['pending', 'ready', 'running', 'awaiting-review', 'rework', 'passed']
const DELEGATION_STATES = ['queued', 'clarification', 'accepted', 'rejected', 'delivered', 'received', 'cancelled']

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
    optional(v.action, string) && optional(v.reason, string) && optional(v.retired, boolean)
}
function gitContext(v: unknown): boolean {
  return object(v) && (v.branch === null || string(v.branch)) && optional(v.shortSha, string) &&
    string(v.repoName) && boolean(v.isWorktree) && string(v.path)
}
function nodeDelivery(v: unknown): boolean {
  return object(v) && DELEGATION_STATES.includes(String(v.state)) &&
    optional(v.conclusion, string) && optional(v.artifacts, strings) && optional(v.unresolved, strings) &&
    optional(v.deliveredAt, number) && optional(v.receivedAt, number)
}
function commandCheck(v: unknown): boolean {
  return object(v) && string(v.command) && integer(v.exitCode) && string(v.output)
}
function nodeVerification(v: unknown): boolean {
  return object(v) && number(v.at) && strings(v.satisfied) && strings(v.missing) && strings(v.uncertain) &&
    optional(v.commandChecks, arr => Array.isArray(arr) && arr.every(commandCheck))
}
function nodeUsage(v: unknown): boolean {
  return object(v) && background(v.calls) &&
    optional(v.inputTokens, number) && optional(v.outputTokens, number) && optional(v.totalTokens, number)
}
function workNode(v: unknown): boolean {
  return object(v) && string(v.nodeId) && string(v.scope) && string(v.expects) &&
    ['working', 'pass'].includes(String(v.state)) && DISPLAY_STATES.includes(String(v.displayState)) &&
    strings(v.dependsOn) && strings(v.tools) &&
    optional(v.readPaths, strings) && optional(v.writePaths, strings) && optional(v.verify, strings) &&
    optional(v.assigneeSession, string) && optional(v.assigneeName, string) && optional(v.delegationId, integer) &&
    optional(v.delivery, nodeDelivery) && optional(v.verification, nodeVerification) && optional(v.usage, nodeUsage)
}
function workGraph(v: unknown): boolean {
  return object(v) && string(v.collaborationId) && boolean(v.authorized) &&
    Array.isArray(v.nodes) && v.nodes.every(workNode)
}
function goalVerdict(v: unknown): boolean {
  return object(v) && number(v.at) && ['continue', 'end'].includes(String(v.verdict)) &&
    optional(v.cause, c => c === 'done' || c === 'needs-you') && string(v.reason)
}
function goalSummary(v: unknown): boolean {
  return object(v) && string(v.text) && number(v.setAt) &&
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
function pendingDelivery(v: unknown): boolean {
  return object(v) && integer(v.delegationId) && string(v.memberName) && string(v.memberSession) && string(v.scope) &&
    optional(v.conclusion, string) && optional(v.artifacts, strings) && optional(v.deliveredAt, number) && optional(v.nodeId, string)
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
    optional(v.git, gitContext) && optional(v.workGraph, workGraph) && optional(v.goal, goalSummary) &&
    optional(v.plan, planSummary) && optional(v.pendingQuestion, pendingQuestion) &&
    optional(v.pendingDeliveries, arr => Array.isArray(arr) && arr.every(pendingDelivery)) &&
    optional(v.queuedInputs, background) &&
    optional(v.origin, isWorkOrigin)
}
function projection(v: unknown): boolean {
  return object(v) && string(v.serviceInstance) && integer(v.revision) && boolean(v.accepting) &&
    Array.isArray(v.works) && v.works.every(work) && optional(v.configuration, c => object(c) && (c.stamp === null || string(c.stamp)) && optional(c.preferencesStamp, s => s === null || string(s)) && optional(c.error, string)) &&
    optional(v.evidencePaths, strings) && optional(v.cluster, isClusterProjection)
}

/** 与 Swift 共享 JSON corpus；缺字段、类型不符与未知变体直接拒绝。 */
export function decodeNativeMessage(value: unknown): NativeRequest | NativeResponse | undefined {
  if (!object(value)) return undefined
  let valid = false
  switch (value.t) {
    case 'hello': valid = value.role === 'observer' && integer(value.protocol) && string(value.version) && string(value.source) && string(value.base); break
    case 'native.runtime.read': valid = string(value.request); break
    case 'native.runtime.reconnect': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.nodeId, isClusterNodeId) && integer(value.gen) && string(value.name); break
    case 'native.runtime.result': valid = string(value.request) && string(value.serviceInstance) && optional(value.mcp, Array.isArray) && optional(value.canChangeData, boolean) && optional(value.error, string) && optional(value.note, string); break
    case 'native.sessions': valid = string(value.request) && optional(value.nodeId, isClusterNodeId) && optional(value.archived, boolean) && optional(value.workspace,strings) && optional(value.search,string); break
    case 'native.knowledge': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && optional(value.query, object); break
    case 'native.knowledge.result': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.knowledge, object) && optional(value.error, string); break
    case 'native.memory': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && optional(value.offset, background) && optional(value.path, string) && optional(value.limit, background) && optional(value.cursor, string); break
    case 'native.memory.source': valid = string(value.request) && string(value.session) && optional(value.nodeId, isClusterNodeId) && object(value.source) && string(value.source.session) && background(value.source.entry) && optional(value.source.part, v => Number.isSafeInteger(v) && (v as number) >= -1) && optional(value.source.offset, background) && optional(value.path, string) && optional(value.knowledge, string) && optional(value.inputRef, string) && optional(value.limit, background); break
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
        (value.action === 'clear' || (value.action === 'set' && string(value.text) && value.text.trim().length > 0))
      break
    case 'native.collaboration.resolve':
      valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.nodeId, isClusterNodeId) &&
        integer(value.delegation) && ['receive', 'abandon'].includes(String(value.action))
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
    case 'native.attached': valid = string(value.request) && (value.session === null || string(value.session)); break
    case 'native.error': valid = string(value.reason); break
    case 'native.engine.stop': valid = string(value.request) && identity(value.identity) && optional(value.idleOnly, boolean); break
    case 'native.engine.result': valid = string(value.request) && ['accepted', 'done', 'failed'].includes(String(value.phase)) && optional(value.error, string); break
  }
  return valid ? value as NativeRequest | NativeResponse : undefined
}
