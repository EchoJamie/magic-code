import type { PermissionContext, ResolvedPath } from '@magic/protocol'
import type { PermissionGate, PreparedToolCall, ToolRuntimeExtension, WaitYieldTrigger, WorkingNotes } from '@magic/agent-core'
import { createNoteSandbox } from '../note-sandbox.ts'
import type { BackgroundRuns, Sandbox, SudoAuth, WorkspaceService } from '../ports.ts'
import { CODING_EXTENSION_KEYS } from './context.ts'
import { refusalOutput } from './messages.ts'

export type CodingToolExtensionOptions = {
  readonly workspace: WorkspaceService
  readonly sandbox: Sandbox
  readonly gate?: PermissionGate | undefined
  readonly notes?: WorkingNotes | undefined
  readonly background?: BackgroundRuns | undefined
  readonly sudoAuth?: SudoAuth | undefined
  readonly trashAvailable?: boolean | undefined
  readonly yieldToBackground?: WaitYieldTrigger | undefined
}

const TARGET_PATH_TOOLS = new Set(['read', 'write', 'edit', 'ls', 'grep', 'glob'])

export function createCodingToolExtension(options: CodingToolExtensionOptions): ToolRuntimeExtension {
  const noteSandbox = options.notes === undefined ? undefined : createNoteSandbox(options.notes)
  const permissionContext = (): PermissionContext => ({
    roots: [...options.workspace.roots()],
    declaredRoots: [...options.workspace.declaredRoots()],
    defaultRoot: options.workspace.defaultRoot(),
  })

  return {
    permissionContext,

    formatRefusal(call, context) {
      const refusal = options.gate?.refusalOf?.(call, context)
      if (refusal === undefined) return undefined
      return refusalOutput(refusal, options.trashAvailable ?? false, options.gate?.refusalDetail?.(call, context))
    },

    prepare({ call, definition, opts }): PreparedToolCall {
      let nextCall = call
      let target: ResolvedPath | undefined
      let ownNote = false

      if (definition.external === undefined) {
        const key = nextCall.name === 'exec'
          ? 'cwd'
          : TARGET_PATH_TOOLS.has(nextCall.name)
            ? 'path'
            : undefined
        if (key !== undefined) {
          const given = nextCall.args[key]
          const sessionAware = key === 'cwd' && typeof options.sandbox.sessionCwd === 'function'
          if (!sessionAware) {
            const path = (given as string | undefined) ?? '.'
            const noteTarget = key === 'path' ? options.notes?.resolve(path) : undefined
            ownNote = noteTarget !== undefined
            target = noteTarget ?? options.sandbox.resolve?.(path) ?? options.workspace.resolve(path)
            nextCall = { ...nextCall, args: { ...nextCall.args, [key]: target.absolute } }
          }
        }
      }

      const permCtx = permissionContext()
      const sudo = options.gate?.sudoPlan?.(nextCall, permCtx)
      const background =
        target === undefined || options.background === undefined
          ? options.background
          : {
              ...options.background,
              start: (cmd: string, startOptions?: Parameters<BackgroundRuns['start']>[1]) =>
                options.background!.start(cmd, { ...startOptions, target }),
            }

      const binding =
        target === undefined
          ? undefined
          : ownNote
            ? noteSandbox!.bindTarget(target, nextCall.name, opts.signal)
            : options.sandbox.bindTarget?.(target, nextCall.name)

      return {
        call: nextCall,
        ...(ownNote ? { ownNote: true as const } : {}),
        ...(target === undefined ? {} : { targetPath: target.absolute }),
        context: {
          [CODING_EXTENSION_KEYS.sandbox]: binding?.sandbox ?? options.sandbox,
          ...(background === undefined ? {} : { [CODING_EXTENSION_KEYS.background]: background }),
          ...(sudo === undefined ? {} : { [CODING_EXTENSION_KEYS.sudo]: sudo }),
          ...(options.sudoAuth === undefined ? {} : { [CODING_EXTENSION_KEYS.sudoAuth]: options.sudoAuth }),
          ...(options.yieldToBackground === undefined ? {} : { [CODING_EXTENSION_KEYS.yieldToBackground]: options.yieldToBackground }),
        },
        ...(binding === undefined ? {} : { release: () => binding.release() }),
      }
    },
  }
}
