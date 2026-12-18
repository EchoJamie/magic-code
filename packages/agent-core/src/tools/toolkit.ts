import type { ToolRunResult } from './registry.ts'

export function refused(output: string): ToolRunResult {
  return { ok: false, output }
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
