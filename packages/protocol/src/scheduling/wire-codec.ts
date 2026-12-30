import {
  decodeClusterAction,
  isClusterNodeId,
  isClusterProjection,
  isWorkOrigin,
  isWorkspaceCandidate,
} from '../shared/cluster-codec.ts'
import { validDiagnosticsChange } from '../shared/diagnostics.ts'
import { WIRE_IMAGE_MESSAGE_BUDGET_BYTES, WIRE_MESSAGE_BUDGET_BYTES } from '../shared/wire-budget.ts'
import { decodeNativeMessage } from '../conversation/native-codec.ts'
import type { Wire } from './run-wire.ts'

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') return false
  }
  return true
}

/** 收一条线上的帧——解不出来返回 undefined，避免单行坏帧拖断连接。 */
export function wireOf(line: string): Wire | undefined {
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const one = parsed as Record<string, unknown>
    const t = one.t
    if (typeof t !== 'string') return undefined
    if (t.startsWith('native.') || t.startsWith('companion.') || one.role === 'observer') return decodeNativeMessage(one) as Wire | undefined
    if (t === 'hello') {
      if (
        one.role !== 'client' ||
        typeof one.cwd !== 'string' ||
        typeof one.protocol !== 'number' ||
        typeof one.version !== 'string' ||
        typeof one.source !== 'string' ||
        (one.nodeId !== undefined && !isClusterNodeId(one.nodeId)) ||
        (one.workspace !== undefined && typeof one.workspace !== 'string') ||
        (one.diagnostics !== undefined && !validDiagnosticsChange(one.diagnostics))
      ) {
        return undefined
      }
    }
    if (t === 'cmd' && (typeof one.cmd !== 'object' || one.cmd === null || typeof (one.cmd as { type?: unknown }).type !== 'string')) return undefined
    if (t === 'read' && (!Array.isArray(one.ids) || !one.ids.every((id) => typeof id === 'string'))) return undefined
    if (t === 'cluster.read') return Object.keys(one).length === 1 ? (one as Wire) : undefined
    if (t === 'cluster.push') {
      return typeof one.id === 'string' && (one.kind === 'session' || one.kind === 'report' || one.kind === 'failed' || one.kind === 'faulted' || one.kind === 'schedule')
        ? one as Wire : undefined
    }
    if (t === 'cluster.action') {
      return typeof one.requestId === 'string' && decodeClusterAction(one.action) !== undefined ? (one as Wire) : undefined
    }
    if (t === 'cluster.state') return isClusterProjection(one.cluster) ? (one as Wire) : undefined
    if (t === 'cluster.result') {
      return typeof one.requestId === 'string' &&
        typeof one.ok === 'boolean' &&
        isClusterProjection(one.projection) &&
        (one.encodedInvite === undefined || typeof one.encodedInvite === 'string') &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.error === undefined || typeof one.error === 'string')
        ? (one as Wire)
        : undefined
    }
    if (t === 'target.switch') {
      return typeof one.requestId === 'string' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.workspace === undefined || typeof one.workspace === 'string') &&
        (one.session === undefined || typeof one.session === 'string') &&
        (one.mode === undefined || one.mode === 'new' || one.mode === 'resume') &&
        (one.environment === undefined || isStringRecord(one.environment))
        ? (one as Wire)
        : undefined
    }
    if (t === 'workspace.list') {
      return typeof one.requestId === 'string' && (one.nodeId === undefined || isClusterNodeId(one.nodeId))
        ? (one as Wire)
        : undefined
    }
    if (t === 'workspace.validate') {
      return typeof one.requestId === 'string' &&
        typeof one.path === 'string' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId))
        ? (one as Wire)
        : undefined
    }
    if (t === 'target.context') {
      const ctx = one.context as Record<string, unknown> | undefined
      return ctx !== null &&
        typeof ctx === 'object' &&
        !Array.isArray(ctx) &&
        isWorkOrigin(ctx.origin) &&
        Array.isArray(ctx.workspace) &&
        ctx.workspace.every((w) => typeof w === 'string')
        ? (one as Wire)
        : undefined
    }
    if (t === 'target.status') {
      return isClusterNodeId(one.nodeId) &&
        typeof one.nodeName === 'string' &&
        (one.state === 'online' || one.state === 'reconnecting' || one.state === 'offline') &&
        (one.message === undefined || typeof one.message === 'string')
        ? (one as Wire)
        : undefined
    }
    if (t === 'target.switched') {
      const ctx = one.context as Record<string, unknown> | undefined
      const tgt = one.target as Record<string, unknown> | undefined
      const targetOk =
        tgt === undefined ||
        (tgt !== null &&
          typeof tgt === 'object' &&
          !Array.isArray(tgt) &&
          (tgt.gen === null || (typeof tgt.gen === 'number' && Number.isInteger(tgt.gen))) &&
          (tgt.session === null || typeof tgt.session === 'string'))
      return typeof one.requestId === 'string' &&
        typeof one.ok === 'boolean' &&
        (ctx === undefined ||
          (ctx !== null &&
            typeof ctx === 'object' &&
            !Array.isArray(ctx) &&
            isWorkOrigin(ctx.origin) &&
            Array.isArray(ctx.workspace) &&
            ctx.workspace.every((w) => typeof w === 'string'))) &&
        targetOk &&
        (one.error === undefined || typeof one.error === 'string')
        ? (one as Wire)
        : undefined
    }
    if (t === 'workspace.list.result') {
      return typeof one.requestId === 'string' &&
        typeof one.ok === 'boolean' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.workspaces === undefined || (Array.isArray(one.workspaces) && one.workspaces.every(isWorkspaceCandidate))) &&
        (one.error === undefined || typeof one.error === 'string')
        ? (one as Wire)
        : undefined
    }
    if (t === 'workspace.validate.result') {
      return typeof one.requestId === 'string' &&
        typeof one.ok === 'boolean' &&
        (one.nodeId === undefined || isClusterNodeId(one.nodeId)) &&
        (one.resolvedPath === undefined || typeof one.resolvedPath === 'string') &&
        (one.gitRepo === undefined || typeof one.gitRepo === 'string') &&
        (one.error === undefined || typeof one.error === 'string')
        ? (one as Wire)
        : undefined
    }
    return one as Wire
  } catch {
    return undefined
  }
}

/** 诊断用：提取帧的短类型标识（不含正文）。 */
export function frameKindOf(message: Wire): string {
  const record = message as { t?: unknown; event?: { kind?: unknown } }
  const t = typeof record.t === 'string' ? record.t : 'unknown'
  const kind = typeof record.event?.kind === 'string' ? record.event.kind : undefined
  return (kind === undefined ? t : `${t}:${kind}`).slice(0, 48)
}

function imageBudgetForRefs(refs: unknown): number | undefined {
  if (!Array.isArray(refs)) return undefined
  let imageDataBytes = 0
  for (const ref of refs) {
    if (typeof ref === 'object' && ref !== null && (ref as { kind?: unknown }).kind === 'image') {
      const data = (ref as { data?: unknown }).data
      if (typeof data === 'string') imageDataBytes += data.length
    }
  }
  return imageDataBytes > 0
    ? Math.min(WIRE_IMAGE_MESSAGE_BUDGET_BYTES, WIRE_MESSAGE_BUDGET_BYTES + imageDataBytes)
    : undefined
}

/** 计算单条控制帧的字节预算，仅对携带图片数据的大输入放宽至图片帧上限。 */
export function messageBudgetOf(message: Wire | undefined): number {
  if (message === undefined) return WIRE_MESSAGE_BUDGET_BYTES
  const record = message as Record<string, unknown>
  if (record.t === 'btw.ask') {
    return imageBudgetForRefs(record.refs) ?? WIRE_MESSAGE_BUDGET_BYTES
  }
  if (record.t === 'cmd' && typeof record.cmd === 'object' && record.cmd !== null) {
    const cmd = record.cmd as Record<string, unknown>
    const input =
      cmd.type === 'input.submit' || cmd.type === 'btw.ask'
        ? cmd
        : cmd.type === 'collaboration.input' && typeof cmd.input === 'object' && cmd.input !== null
          ? (cmd.input as Record<string, unknown>)
          : cmd.type === 'input.manage' && cmd.action === 'edit' && typeof cmd.input === 'object' && cmd.input !== null
            ? (cmd.input as Record<string, unknown>)
            : undefined
    if (input !== undefined) {
      const budget = imageBudgetForRefs(input.refs)
      if (budget !== undefined) return budget
    }
  }
  return WIRE_MESSAGE_BUDGET_BYTES
}
