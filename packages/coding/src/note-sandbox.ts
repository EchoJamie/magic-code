import type { ResolvedPath, ToolCall } from '@magic/protocol'
import type { WorkingNotes } from '@magic/agent-core'
import type { Sandbox } from './ports.ts'
import { listDir } from './resources/files.ts'
import { matchIn } from './resources/match.ts'

const PAGE_CHARS = 8000
const NOTE_TOOL_NAMES = new Set(['read', 'write', 'edit', 'ls', 'grep', 'glob'])

export function isNoteToolName(name: string): boolean {
  return NOTE_TOOL_NAMES.has(name)
}

export type NoteSandbox = {
  bindTarget(target: ResolvedPath, tool: string, signal?: AbortSignal): { sandbox: Sandbox; release(): Promise<void> }
}

export function ownNoteCall(notes: WorkingNotes): (call: ToolCall) => boolean {
  return (call) =>
    call.external === undefined &&
    NOTE_TOOL_NAMES.has(call.name) &&
    typeof call.args['path'] === 'string' &&
    notes.resolve(call.args['path']) !== undefined
}

export function createNoteSandbox(notes: WorkingNotes): NoteSandbox {
  return {
    bindTarget(target, tool, signal) {
      const same = (path: string): void => {
        if (path !== target.absolute) throw new Error('笔记目标与裁决不一致')
      }
      const sandbox: Sandbox = {
        async exec() {
          throw new Error('笔记范围不授予命令执行权限')
        },
        async read(path, opts) {
          same(path)
          if (!notes.readTarget) throw new Error('工作笔记端口未提供 readTarget')
          return notes.readTarget(target, {
            ...(opts?.from === undefined ? {} : { from: opts.from }),
            ...(opts?.lines === undefined ? {} : { lines: opts.lines }),
            pageLimit: tool === 'edit' ? (notes.pageLimit ?? 32000) : PAGE_CHARS,
          })
        },
        async write(path, data, opts) {
          same(path)
          if (!notes.writeTarget) throw new Error('工作笔记端口未提供 writeTarget')
          return notes.writeTarget(target, data, {
            ...(opts?.expectedContent === undefined ? {} : { expectedContent: opts.expectedContent }),
            ...(signal === undefined ? {} : { signal }),
          })
        },
        async edit(path, old, replacement) {
          same(path)
          if (!notes.editTarget) throw new Error('工作笔记端口未提供 editTarget')
          return notes.editTarget(target, old, replacement, signal === undefined ? undefined : { signal })
        },
        async list(path) {
          same(path)
          await notes.checkTarget?.(target)
          return listDir(path).catch((error) => {
            if (target.identity === null) return []
            throw error
          })
        },
        async match(pattern, opts) {
          const path = opts.path ?? target.absolute
          same(path)
          await notes.checkTarget?.(target)
          return target.identity === null ? [] : matchIn(path, pattern, opts)
        },
      }
      return { sandbox, release: async () => {} }
    },
  }
}
