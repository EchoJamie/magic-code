import type { HostDiscovery, NativeRequest, NativeResponse } from './native.ts'

type ObjectValue = Record<string, unknown>
const object = (v: unknown): v is ObjectValue => typeof v === 'object' && v !== null && !Array.isArray(v)
const string = (v: unknown): v is string => typeof v === 'string'
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const integer = (v: unknown): v is number => number(v) && Number.isSafeInteger(v)
const background = (v: unknown): boolean => integer(v) && v >= 0
const strings = (v: unknown): boolean => Array.isArray(v) && v.every(string)
const optional = (v: unknown, check: (v: unknown) => boolean): boolean => v === undefined || check(v)

function identity(v: unknown): boolean {
  return object(v) && integer(v.protocol) && string(v.version) && string(v.source) && string(v.serviceInstance) && string(v.base)
}
export function decodeHostDiscovery(value: unknown): HostDiscovery | undefined {
  return object(value) && identity(value) && string(value.socket) && string(value.lifecycle) &&
    ['starting', 'ready', 'stopping', 'stopped', 'unreachable', 'failed'].includes(String(value.state)) &&
    optional(value.pid, integer) && optional(value.startedAt, number) && optional(value.request, string) && optional(value.error, string)
    ? value as HostDiscovery : undefined
}
function source(v: unknown): boolean { return object(v) && string(v.session) && optional(v.event, integer) && optional(v.entry, integer) }
function management(v: unknown): boolean { return object(v) && string(v.session) && ['archive','restore','rename'].includes(String(v.action)) && optional(v.title, string) && (v.action !== 'rename' || string(v.title)) }
function session(v: unknown): boolean { return object(v) && optional(v.background,background) && string(v.id) && number(v.at) && typeof v.archived === 'boolean' && typeof v.canArchive === 'boolean' && typeof v.terminalOpen === 'boolean' && optional(v.title,string) && optional(v.workspace,strings) && ['running','waiting','stopping','stopped','idle','unknown'].includes(String(v.state)) }
function attention(v: unknown): boolean {
  return object(v) && string(v.id) && string(v.session) && ['done', 'failed', 'needs-you'].includes(String(v.kind)) &&
    number(v.at) && optional(v.detail, string) && typeof v.unread === 'boolean' && typeof v.delivered === 'boolean' && string(v.fact) && optional(v.source, source)
}
function member(v: unknown): boolean {
  return object(v) && string(v.session) && string(v.name) &&
    ['running', 'waiting', 'stopping', 'stopped', 'idle', 'unknown'].includes(String(v.state)) &&
    optional(v.action, string) && optional(v.reason, string)
}
function gitContext(v: unknown): boolean {
  return object(v) && (v.branch === null || string(v.branch)) && optional(v.shortSha, string) &&
    string(v.repoName) && typeof v.isWorktree === 'boolean' && string(v.path)
}
function work(v: unknown): boolean {
  return object(v) && optional(v.background,background) && string(v.session) && string(v.title) && strings(v.workspace) &&
    ['running', 'waiting', 'stopping', 'stopped', 'idle', 'unknown'].includes(String(v.state)) &&
    optional(v.action, string) && optional(v.reason, string) && number(v.since) && (v.gen === null || integer(v.gen)) &&
    typeof v.affected === 'boolean' && typeof v.archived === 'boolean' && typeof v.canArchive === 'boolean' && typeof v.terminalOpen === 'boolean' && optional(v.currentNotice, attention) && optional(v.members, v => Array.isArray(v) && v.every(member)) &&
    optional(v.git, gitContext)
}
function projection(v: unknown): boolean {
  return object(v) && string(v.serviceInstance) && integer(v.revision) && typeof v.accepting === 'boolean' &&
    Array.isArray(v.works) && v.works.every(work) && optional(v.configuration, c => object(c) && (c.stamp === null || string(c.stamp)) && optional(c.error, string)) &&
    optional(v.evidencePaths, strings)
}

/** 与 Swift 共享 JSON corpus；缺字段、类型不符与未知变体直接拒绝。 */
export function decodeNativeMessage(value: unknown): NativeRequest | NativeResponse | undefined {
  if (!object(value)) return undefined
  let valid = false
  switch (value.t) {
    case 'hello': valid = value.role === 'observer' && integer(value.protocol) && string(value.version) && string(value.source) && string(value.base); break
    case 'native.runtime.read': valid = string(value.request); break
    case 'native.runtime.reconnect': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && integer(value.gen) && string(value.name); break
    case 'native.runtime.result': valid = string(value.request) && string(value.serviceInstance) && optional(value.mcp, Array.isArray) && optional(value.canChangeData, v => typeof v === 'boolean') && optional(value.error, string) && optional(value.note, string); break
    case 'native.sessions': valid = string(value.request) && optional(value.archived,v=>typeof v === 'boolean') && optional(value.workspace,strings) && optional(value.search,string); break
    case 'native.knowledge': valid = string(value.request) && string(value.session) && optional(value.query, object); break
    case 'native.knowledge.result': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.knowledge, object) && optional(value.error, string); break
    case 'native.memory': valid = string(value.request) && string(value.session) && optional(value.offset, background) && optional(value.path, string) && optional(value.limit, background) && optional(value.cursor, string); break
    case 'native.memory.source': valid = string(value.request) && string(value.session) && object(value.source) && string(value.source.session) && background(value.source.entry) && optional(value.source.part, v => Number.isSafeInteger(v) && (v as number) >= -1) && optional(value.source.offset, background) && optional(value.path, string) && optional(value.knowledge, string) && optional(value.inputRef, string) && optional(value.limit, background); break
    case 'native.memory.result': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && optional(value.notes, object) && optional(value.material, object) && optional(value.error, string); break
    case 'native.history': valid = string(value.request) && string(value.session) && optional(value.after,integer) && optional(value.source,source); break
    case 'native.session.manage': valid = string(value.request) && string(value.serviceInstance) && Array.isArray(value.items) && value.items.every(management); break
    case 'native.sessions.result': valid = string(value.request) && string(value.serviceInstance) && optional(value.sessions,v=>Array.isArray(v)&&v.every(session)) && optional(value.error,string); break
    case 'native.history.result': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && typeof value.done === 'boolean' && optional(value.entries,Array.isArray) && optional(value.next,integer) && optional(value.error,string); break
    case 'native.session.managed': valid = string(value.request) && string(value.serviceInstance) && Array.isArray(value.results) && value.results.every(v=>management(v)&&object(v)&&typeof v.ok==='boolean'&&optional(v.archived,v=>typeof v==='boolean')&&optional(v.error,string)); break
    case 'native.refresh': valid = true; break
    case 'native.inspect': valid = string(value.request) && string(value.session) && optional(value.notice, string); break
    case 'native.stop': valid = string(value.request) && string(value.serviceInstance) && string(value.session) && integer(value.gen); break
    case 'native.read': case 'native.delivered': valid = string(value.serviceInstance) && strings(value.ids); break
    case 'native.welcome': valid = identity(value.identity) && projection(value.projection); break
    case 'native.projection': valid = projection(value.projection); break
    case 'native.inspected': valid = string(value.request) && optional(value.work, work) && optional(value.error, string) && ((value.work === undefined) !== (value.error === undefined)); break
    case 'native.stopped': valid = string(value.request) && string(value.session) && ['accepted', 'done', 'unconfirmed'].includes(String(value.phase)) && optional(value.note, string); break
    case 'native.attached': valid = string(value.request) && (value.session === null || string(value.session)); break
    case 'native.error': valid = string(value.reason); break
    case 'native.engine.stop': valid = string(value.request) && identity(value.identity) && optional(value.idleOnly, v => typeof v === 'boolean'); break;
    case 'native.engine.result': valid = string(value.request) && ['accepted', 'done', 'failed'].includes(String(value.phase)) && optional(value.error, string); break;
  }
  return valid ? value as NativeRequest | NativeResponse : undefined
}
