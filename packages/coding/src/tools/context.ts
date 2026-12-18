import type { SudoPlan } from '@magic/protocol'
import type { ToolRunContext } from '@magic/agent-core'
import type { BackgroundRuns, Sandbox, SudoAuth } from '../ports.ts'

export const CODING_EXTENSION_KEYS = {
  sandbox: 'coding.sandbox',
  background: 'coding.background',
  sudo: 'coding.sudo',
  sudoAuth: 'coding.sudoAuth',
} as const

export type CodingToolRuntimeContext = {
  readonly sandbox: Sandbox
  readonly background?: BackgroundRuns | undefined
  readonly sudo?: SudoPlan | undefined
  readonly sudoAuth?: SudoAuth | undefined
}

export function codingToolContext(ctx: ToolRunContext): CodingToolRuntimeContext {
  const ext = ctx.extensions ?? {}
  const sandbox = ext[CODING_EXTENSION_KEYS.sandbox] as Sandbox | undefined
  if (sandbox === undefined) {
    throw new Error('编程工具缺少沙箱上下文（coding.sandbox）')
  }
  return {
    sandbox,
    background: ext[CODING_EXTENSION_KEYS.background] as BackgroundRuns | undefined,
    sudo: ext[CODING_EXTENSION_KEYS.sudo] as SudoPlan | undefined,
    sudoAuth: ext[CODING_EXTENSION_KEYS.sudoAuth] as SudoAuth | undefined,
  }
}
