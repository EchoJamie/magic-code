/** 装配生命周期 —— ready 预热校检、boot 启动对账恢复、shutdown 排空收尾与 close 释放。 */
import type { SessionId } from '@magic/protocol'
import { reapOwned, selectModel, type ProcessLedger } from '@magic/agent-core'
import type { CatalogSettingsDomain } from './catalog-settings.ts'
import type { GitStateDomain } from './git-state.ts'
import type { ModelDomain } from './model-registry.ts'
import type { SessionConversation, SessionRegistry } from './session-runtime.ts'
import type { SharedResources } from './shared-resources.ts'
import type { Assembly } from './types.ts'
import type { WorktreeDomain } from './worktree-domain.ts'

export type AssemblyLifecycleDeps = {
  readonly startup: SessionId | undefined
  readonly explicitActiveWorktreeRoot: string | undefined
  readonly readonlyWake: true | undefined
  readonly ownsNetwork: boolean
  readonly resources: SharedResources
  readonly modelDomain: ModelDomain
  readonly sessions: SessionRegistry
  readonly actions: SessionConversation['actions']
  readonly catalogSettings: CatalogSettingsDomain
  readonly worktree: WorktreeDomain
  readonly gitState: GitStateDomain
}

export type AssemblyLifecycle = Pick<Assembly, 'ready' | 'shutdown' | 'boot' | 'close'>

async function reapLedgerProcesses(
  ledger: ProcessLedger,
  startsClosed: Promise<void> | void,
): Promise<void> {
  const reclaim = async () => {
    const results = await Promise.all(ledger.list().map(owned => reapOwned(owned)))
    for (const result of results) {
      if (result.kind !== 'gone' && result.kind !== 'reaped' && result.kind !== 'stranger') {
        throw new Error(result.note)
      }
    }
  }
  await reclaim()
  await startsClosed
  await reclaim()
}

async function runReady(deps: AssemblyLifecycleDeps): Promise<void> {
  const { modelDomain, resources, catalogSettings } = deps
  await modelDomain.info.warmup()
  const models = modelDomain.modelsOf()
  const selection = models?.current()
  if (models !== undefined && selection !== undefined) {
    const checked = selectModel(
      { providers: modelDomain.source.providers, modelInfoOf: modelDomain.source.knownModel },
      selection,
    )
    if (!checked.ok) throw new Error(`成员模型配置不可用：${checked.reason}`)
  }
  await resources.mcp.ready()
  catalogSettings.syncMcpSignature()
}

async function runShutdown(deps: AssemblyLifecycleDeps): Promise<void> {
  const { resources, sessions, ownsNetwork } = deps
  const startsClosed = resources.ledger.close?.()
  resources.lifetime.abort()
  const results = await Promise.allSettled([
    reapLedgerProcesses(resources.ledger, startsClosed),
    resources.hub.shutdown(),
    ...Array.from(sessions.values(), value => value.service.shutdown().finally(() => value.close())),
    ...(resources.ownsMcp ? [resources.mcp.shutdown()] : []),
  ])
  if (ownsNetwork) await resources.network.close()
  const failures = results.filter((one): one is PromiseRejectedResult => one.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(one => one.reason), '执行实例未完成收尾')
}

async function runBoot(deps: AssemblyLifecycleDeps): Promise<void> {
  const { startup, explicitActiveWorktreeRoot, readonlyWake, actions, sessions, worktree, gitState } = deps
  if (readonlyWake === true) return
  let fallbackNotice: string | undefined
  if (startup !== undefined && explicitActiveWorktreeRoot === undefined) {
    fallbackNotice = await worktree.reconcileStartupWorktree(startup)
  }
  if (startup !== undefined) await actions.recover(sessions.actionPorts())
  gitState.emitGitState(fallbackNotice !== undefined)
  if (fallbackNotice !== undefined) {
    worktree.emitFallbackCatalog(fallbackNotice)
  }
}

export function createAssemblyLifecycle(deps: AssemblyLifecycleDeps): AssemblyLifecycle {
  return {
    ready: () => runReady(deps),
    shutdown: () => runShutdown(deps),
    boot: () => runBoot(deps),
    close: () => {
      deps.modelDomain.suspend()
      deps.sessions.clearCurrent()
      deps.resources.recordsStore.close()
    },
  }
}
