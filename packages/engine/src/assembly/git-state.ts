/** Git 状态快照与工具变更触发的增量推送 —— 装配的 Git 观测域。 */
import type {
  EventDataOf,
  EventKind,
  GitStateEventData,
  KernelEvent,
} from '@magic/protocol'
import type {
  EngineCodingExtension,
  EventSink,
  WorkspaceResolver,
} from '@magic/agent-core'
import type { AgentSession } from './agent-assembly/session.ts'

export type GitStateDeps = {
  readonly coding: EngineCodingExtension
  readonly workspace: WorkspaceResolver
  readonly getActiveRoot: () => string | undefined
  readonly sink: EventSink
  readonly getChain: () => AgentSession | undefined
  readonly stampOrEphemeral: <K extends EventKind>(kind: K, data: EventDataOf[K]) => KernelEvent
}

export type GitStateDomain = {
  readonly emitGitState: (force?: boolean) => void
  readonly emitGitStateForConnection: (force?: boolean) => void
  readonly handleAfterEmit: (event: KernelEvent) => void
  readonly resetLastGitKey: () => void
}

export function createGitStateDomain(deps: GitStateDeps): GitStateDomain {
  let lastGitKey: string | undefined
  const execCallIds = new Set<number>()

  const readCurrentGitState = (): GitStateEventData => {
    const primaryRoot = deps.workspace.defaultRoot()
    const activeRoot = deps.getActiveRoot() ?? primaryRoot
    const git = deps.coding.git.readContext(activeRoot)
    const primaryIsGit = activeRoot === primaryRoot ? git !== null : deps.coding.git.readContext(primaryRoot) !== null
    return { primaryRoot, activeRoot, git, primaryIsGit }
  }

  const emitGitState = (force = false): void => {
    const current = deps.getChain()
    if (current === undefined) return
    const data = readCurrentGitState()
    const key = JSON.stringify(data)
    if (!force) {
      if (lastGitKey === undefined && data.git === null) {
        lastGitKey = key
        return
      }
      if (key === lastGitKey) return
    }
    lastGitKey = key
    deps.sink.emit(current.stamper.stamp('git.state', data))
  }

  const emitGitStateForConnection = (force = false): void => {
    if (deps.getChain() === undefined) {
      const data = readCurrentGitState()
      const key = JSON.stringify(data)
      if (!force && key === lastGitKey) return
      lastGitKey = key
      deps.sink.emit(deps.stampOrEphemeral('git.state', data))
      return
    }
    emitGitState(force)
  }

  const handleAfterEmit = (event: KernelEvent): void => {
    if (event.kind === 'tool.call' && deps.coding.mayAffectGitState?.(event.data.name) === true) {
      execCallIds.add(event.id)
    }
    if (event.kind === 'turn.start' || event.kind === 'turn.end') {
      emitGitState(false)
      return
    }
    if (event.kind === 'tool.result' && (execCallIds.delete(event.data.call) || event.data.cwd !== undefined)) {
      emitGitState(false)
    }
  }

  return {
    emitGitState,
    emitGitStateForConnection,
    handleAfterEmit,
    resetLastGitKey: () => { lastGitKey = undefined },
  }
}
