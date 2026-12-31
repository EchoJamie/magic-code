/** 控制路由接线 —— 将 ControlHub 命令映射到会话、模型、目录与工作树域。 */
import type { Timestamp } from '@magic/protocol'
import { pendingViews } from '@magic/protocol'
import { materializeInputImages } from '@magic/agent-core'
import type { ControlRoutes } from '../transport/index.ts'
import type { CatalogSettingsDomain } from './catalog-settings.ts'
import type { GitStateDomain } from './git-state.ts'
import type { ModelDomain } from './model-registry.ts'
import type { SessionConversation, SessionRegistry } from './session-runtime.ts'
import type { SharedResources } from './shared-resources.ts'
import type { WorktreeDomain } from './worktree-domain.ts'

export type ControlBindingDeps = {
  readonly executionId: string
  readonly now: () => Timestamp
  readonly resources: SharedResources
  readonly sessions: SessionRegistry
  readonly conversation: SessionConversation['conversation']
  readonly modelDomain: ModelDomain
  readonly catalogSettings: CatalogSettingsDomain
  readonly worktree: WorktreeDomain
  readonly gitState: GitStateDomain
}

type BackgroundCommand = Parameters<NonNullable<ControlRoutes['onBackground']>>[0]
type InputManageCommand = Parameters<NonNullable<ControlRoutes['onInputManage']>>[0]
type InputSubmitPayload = Parameters<NonNullable<ControlRoutes['onInput']>>[0]

function hasInlineImageRefs(refs: InputSubmitPayload['refs']): boolean {
  return refs?.some(ref => ref.kind === 'image' && (ref.data !== undefined || ref.blob === undefined)) === true
}

async function handleBackgroundCommand(
  deps: ControlBindingDeps,
  command: BackgroundCommand,
): Promise<void> {
  const { executionId, resources, sessions } = deps
  if (command.type === 'background.list') {
    const current = sessions.current()
    if (current !== undefined) resources.sink.emit(current.stamper.stamp('background.state', current.backgroundView()))
    return
  }
  const outcome = command.target.execution !== executionId
    ? { ok: false as const, reason: '执行实例已重启或切换' }
    : await sessions.get(command.target.session)?.stopBackground(command.target.id) ?? { ok: false as const, reason: '目标会话不存在' }
  const current = sessions.current()
  if (current !== undefined) {
    resources.sink.emit(current.stamper.stamp('background.state', { ...current.backgroundView(), result: { target: command.target, outcome } }))
  }
}

function handleInputManage(deps: ControlBindingDeps, command: InputManageCommand): void | Promise<void> {
  const { resources, sessions, conversation } = deps
  if (command.action === 'edit' && hasInlineImageRefs(command.input.refs)) {
    return (async () => {
      const materialized = await materializeInputImages(command.input, resources.recordsStore.blobs)
      if (!materialized.ok) {
        const activeSession = conversation.active()
        const inputs = activeSession === undefined ? [] : pendingViews(resources.recordsStore.serviceFor(activeSession).inputs.list())
        resources.sink.emit(sessions.stampOrEphemeral('input.pending', { inputs, note: `未修改输入：${materialized.reason}` }))
        return
      }
      conversation.manage({ ...command, input: materialized.input })
    })()
  }
  conversation.manage(command)
}

function handleInputSubmit(deps: ControlBindingDeps, input: InputSubmitPayload): void | Promise<void> {
  const { now, resources, sessions, conversation, modelDomain } = deps
  modelDomain.source.sync()
  resources.mcp.refreshIfStale()
  if (input.local !== true && hasInlineImageRefs(input.refs)) {
    return (async () => {
      const materialized = await materializeInputImages(input, resources.recordsStore.blobs)
      if (!materialized.ok) {
        const activeSession = conversation.active()
        const current = sessions.current()
        const settledData = { ...(input.ref === undefined ? {} : { ref: input.ref }), ok: false, reason: materialized.reason }
        resources.sink.emit(
          activeSession !== undefined && current !== undefined
            ? current.stamper.stamp('input.settled', settledData)
            : { id: 0, session: activeSession ?? '', turn: null, at: now(), kind: 'input.settled', data: settledData },
        )
        return
      }
      conversation.submit(materialized.input)
    })()
  }
  conversation.submit(input)
}

export function bindControlHub(deps: ControlBindingDeps): void {
  const { resources, conversation, modelDomain, catalogSettings, worktree, gitState } = deps
  resources.hub.bind({
    onBackground: (command) => handleBackgroundCommand(deps, command),
    onInputManage: (command) => handleInputManage(deps, command),
    onInput: (input) => handleInputSubmit(deps, input),
    onInterrupt: () => conversation.interrupt(),
    onModelSwitch: (request) => modelDomain.switchModel(request),
    onSession: (command) => conversation.handle(command),
    onGoal: (command) => conversation.goal(command),
    onHistoryRead: (session) => conversation.readHistory(session),
    onPlanRead: (session, requestId) => conversation.readPlanSnapshot(session, requestId),
    onModelList: () => modelDomain.listModels(),
    onModelRefresh: (provider) => modelDomain.refreshModels(provider),
    onModelConfigure: (request) => modelDomain.saveModelSettings({ ...request, type: 'model.configure' }),
    onModelOverride: (request) => modelDomain.saveModelSettings(request),
    onWebList: () => modelDomain.listWeb(),
    onWebConfigure: (provider) => modelDomain.configureWebCommand(provider),
    onProviderList: () => modelDomain.listProviders(),
    onProviderSave: (request) => modelDomain.saveModelSettings({ ...request, type: 'provider.save' }),
    onProviderRemove: (provider) => modelDomain.removeProviderCommand(provider),
    onSkillList: () => catalogSettings.listSkills(),
    onPathList: (query) => catalogSettings.listPaths(query),
    onPathIdentify: (path, external) => catalogSettings.identifyPath(path, external),
    onImageExport: (blob, name, mime, session) => conversation.exportImage(blob, name, mime, session),
    onMcpList: () => catalogSettings.listMcp(),
    onGitRefresh: () => gitState.emitGitStateForConnection(true),
    onWorktreeList: (requestId) => worktree.listWorktrees(requestId),
    onWorktreeLeave: (targetSession) => worktree.leaveWorktree(targetSession),
  })
}
