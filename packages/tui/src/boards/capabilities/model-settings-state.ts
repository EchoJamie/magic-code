import type {
  AgentId,
  Command,
  ModelCatalogRow,
  ModelInfo,
  ModelRef,
  ModelSwitchRequest,
  ModelsDevMatch,
  ReasoningSetting,
  ReasoningSupport,
} from '@magic/protocol'
import { tokenLabel } from '../../components/lines.ts'
import type { createPrompt } from '../../prompt.ts'
import type { Picker, ShellView } from '../../view.ts'
import { dayLabel } from '../settings/time.ts'
import type { ModelEditor } from './model-editor.ts'
import { protocolDisplay, protocolLabel } from './model-editor.ts'
import type { ModelScope } from './models.ts'
import { modelHint } from './models.ts'

export type ModelNavigation = {
  readonly manageAt: string
  readonly detailAt: ModelRef
  readonly modelScope: ModelScope
  readonly collaborationModel: { readonly member?: AgentId } | null
}

export type ModelPicker = Picker & {
  readonly source:
    | 'model'
    | 'model-choice'
    | 'model-detail'
    | 'model-reasoning'
    | 'model-manual'
    | 'model-editor'
    | 'models-dev'
    | 'provider'
    | 'provider-detail'
    | 'vendor'
}

export type ModelSettingsView = Pick<
  ShellView,
  'models' | 'vendors' | 'modelCurrent' | 'configuredModels' | 'collaboration'
>

export type ModelSettingsUi = {
  readonly view: ModelSettingsView
  readonly picker: Picker | null
  present: (picker: ModelPicker | null) => void
  receipt: (message: string) => void
  toast?: (message: string, tone?: 'ok' | 'warn' | 'danger' | 'info') => void
  send: (command: Command) => void
  enterLayer: () => void
  popLayer: () => void
  readonly prompt: Pick<ReturnType<typeof createPrompt>, 'open' | 'close' | 'clear' | 'note'>
  readonly isConnected?: () => boolean
  readonly isTargetOffline?: () => boolean
  /**
   * **还没有会话时，选择留在窗口自己身上**——返回 `true` 表示已落地、不必发命令。
   * 由外壳决定（它才知道有没有会话）；这里只管「先问一声，没落地才发」。
   */
  readonly chooseInWindow: (request: ModelSwitchRequest) => boolean
}

export type EditorDraft = ModelEditor & { stamp?: string | null }
export type OpeningIntent = 'model' | 'switch' | 'reasoning' | 'connect' | 'manage' | null
export type MappingSaveState = 'start' | 'update' | 'detached' | null

export type ModelSettingsState = {
  // 开页意图与保存回执分离：撤销开页不能丢弃已经送出的保存。
  opening: OpeningIntent
  /** 编辑开始时捕获配置版本；异步回执只结束对应草稿。 */
  catalogStamp: string | null | undefined
  vendorQuery: boolean
  mappingStamp: string | null | undefined
  editor: EditorDraft | null
  savingEditor: { draft: EditorDraft; attached: boolean } | null
  readonly editorDrafts: Map<string, EditorDraft>
  manageAt: string
  detailAt: ModelRef
  modelScope: ModelScope
  collaborationModel: { readonly member?: AgentId } | null
  /** 正在等 Models.dev 检索结果的编辑草稿（答复到了才铺候选）。 */
  modelsDevPending: { readonly draft: EditorDraft; readonly query: string } | null
  /** 上一次检索的候选（挑选按行号回查）。 */
  modelsDevMatches: readonly ModelsDevMatch[]
  // 离开编辑上下文只撤销界面与应用动作；已发出的配置保存仍等待回执。
  mappingSave: MappingSaveState
}

export function createModelSettingsState(): ModelSettingsState {
  return {
    opening: null,
    catalogStamp: undefined,
    vendorQuery: false,
    mappingStamp: undefined,
    editor: null,
    savingEditor: null,
    editorDrafts: new Map(),
    manageAt: '',
    detailAt: { provider: '', model: '' },
    modelScope: 'session',
    collaborationModel: null,
    modelsDevPending: null,
    modelsDevMatches: [],
    mappingSave: null,
  }
}

export function leaveContext(state: ModelSettingsState): void {
  if (state.savingEditor !== null) state.savingEditor.attached = false
  if (state.mappingSave !== null) state.mappingSave = 'detached'
}

export function isLocalOffline(ui: ModelSettingsUi): boolean {
  return ui.isConnected?.() === false
}

export function offlineGuard(ui: ModelSettingsUi, action: string): boolean {
  if (isLocalOffline(ui)) {
    ui.toast?.(`Engine 未连接，无法${action}；请按 Ctrl+R 重连`, 'warn')
    return true
  }
  if (ui.isTargetOffline?.() !== true) return false
  ui.toast?.(`远端节点当前不在线，无法${action}；请按 Ctrl+R 重连或执行 /target 切换`, 'warn')
  return true
}

export function requestVendorInfo(ui: ModelSettingsUi, state: ModelSettingsState, pick: ModelRef): void {
  if (isLocalOffline(ui) || ui.isTargetOffline?.() === true) return
  const vendor = ui.view.models.find((one) => one.provider === pick.provider)?.vendor
  if (!state.vendorQuery && vendor !== undefined && !ui.view.vendors.some((one) => one.vendor === vendor)) {
    state.vendorQuery = true
    ui.send({ type: 'provider.list' })
  }
}

/** 映射编辑取全局配置；工作选择与思考取对应 Agent 的有效组合。 */
export function scopeCurrent(
  view: ModelSettingsView,
  state: Pick<ModelSettingsState, 'modelScope' | 'collaborationModel'>,
): ModelRef | null {
  if (state.modelScope !== 'session') return view.configuredModels[state.modelScope] ?? null
  if (state.collaborationModel === null) return view.modelCurrent
  const targetMember = state.collaborationModel.member
  return (
    (targetMember === undefined
      ? view.collaboration?.members.find((one) => one.member.name === 'coordinator')?.member.model
      : view.collaboration?.members.find(
          (one) => one.member.sessionId === targetMember || one.member.name === targetMember,
        )?.member.model) ?? null
  )
}

export function reasoningOf(
  view: ModelSettingsView,
  state: Pick<ModelSettingsState, 'modelScope' | 'collaborationModel'>,
  pick: ModelRef,
): ReasoningSetting | undefined {
  const current = scopeCurrent(view, state)
  return current?.provider === pick.provider && current.model === pick.model && 'reasoning' in current
    ? (current.reasoning as ReasoningSetting)
    : undefined
}

/** 这一条模型在手上的资料（缓存里那一条；`undefined` ＝ 缓存里没有它）。 */
export function infoOf(view: ModelSettingsView, pick: ModelRef): ModelInfo | undefined {
  const entry = view.models.find((one) => one.provider === pick.provider)
  const info = entry?.cache?.snapshot?.models.find((one) => one.id === pick.model)
  const override = entry?.modelOverrides?.[pick.model]
  if (override === undefined) return info
  return {
    ...info,
    id: pick.model,
    limits: { ...info?.limits, ...override.limits },
    capabilities: { ...info?.capabilities, ...override.capabilities },
    ...(override.reasoningSupport === undefined ? {} : { reasoning: override.reasoningSupport }),
  }
}

export function reasoningSupportOf(view: ModelSettingsView, pick: ModelRef): ReasoningSupport | undefined {
  return view.models.find((one) => one.provider === pick.provider)?.effectiveReasoning?.[pick.model]
}

/** 这条连接上已映射的精确型号——默认协议要按它们的实际支持范围挑。 */
export function mappedModelsOf(view: ModelSettingsView, provider: string): readonly string[] {
  return Object.values(view.configuredModels)
    .filter((mapping) => mapping.provider === provider)
    .map((mapping) => mapping.model)
}

/**
 * 这一条连接**实际会用到的协议**——直接报官方协议的 label，不报「自动」。
 *
 * 显式选了就报那一个；没选（旧配置）时按已映射型号的实际支持范围取；一个型号都还没
 * 映射时就报供应商支持项里优先级最高的一项（Responses → Messages → Chat）。
 */
export function connectionProtocolLabel(view: ModelSettingsView, entry: ModelCatalogRow): string {
  if (entry.protocol !== undefined) return protocolLabel(entry.protocol)
  const vendor = view.vendors.find((one) => one.vendor === entry.vendor)
  // 自定义连接没写协议＝还没选；官方适配找不到资料才是「尚未核实」。
  if (vendor === undefined) return entry.vendor === undefined ? '请选择协议' : '尚未核实此型号的支持范围'
  const models = mappedModelsOf(view, entry.provider)
  if (models.length === 0) {
    return vendor.protocols[0] === undefined ? '尚未核实此型号的支持范围' : protocolLabel(vendor.protocols[0].id)
  }
  const labels = [...new Set(models.map((model) => protocolDisplay(entry, vendor, model)))]
  return labels.length === 0 ? '尚未核实此型号的支持范围' : labels.join(' / ')
}

export function freeIdOf(view: ModelSettingsView, vendor: string): string {
  const taken = new Set(view.models.map((entry) => entry.provider))
  if (!taken.has(vendor)) return vendor
  for (let at = 2; ; at += 1) {
    const next = `${vendor}-${at}`
    if (!taken.has(next)) return next
  }
}

export function modelTargetLabel(
  view: ModelSettingsView,
  collaborationModel: { readonly member?: AgentId } | null,
): string {
  if (collaborationModel === null) return '当前工作'
  if (collaborationModel.member === undefined) return '协作默认'
  return (
    view.collaboration?.members.find(
      (one) => one.member.sessionId === collaborationModel.member || one.member.name === collaborationModel.member,
    )?.member.name ?? '该成员'
  )
}

export function modelDetailHint(view: ModelSettingsView, pick: ModelRef): string {
  const entry = view.models.find((one) => one.provider === pick.provider)
  const info = infoOf(view, pick)
  const limits = info?.limits
  const protocolText = protocolDisplay(
    entry,
    view.vendors.find((one) => one.vendor === entry?.vendor),
    pick.model,
  )
  const spec =
    limits === undefined
      ? '规格：供应商没给'
      : `规格：${
          [
            limits.maxInputTokens === undefined ? null : `输入 ${tokenLabel(limits.maxInputTokens)}`,
            limits.maxOutputTokens === undefined ? null : `输出 ${tokenLabel(limits.maxOutputTokens)}`,
            limits.maxContextTokens === undefined ? null : `窗口 ${tokenLabel(limits.maxContextTokens)}`,
          ]
            .filter((one): one is string => one !== null)
            .join(' · ') || '供应商没给'
        }`
  const lines = [
    `${pick.model}  @ ${entry?.name ?? pick.provider}`,
    ...(info?.name === undefined ? [] : [`显示名 ${info.name}`]),
    ...(info?.description === undefined ? [] : [info.description]),
    spec,
    `协议：${protocolText}`,
    entry?.modelOverrides?.[pick.model] === undefined
      ? '信息来源：供应商信息；缺项未知'
      : '信息来源：用户填写优先于供应商信息',
    `缓存：${
      entry?.cache?.snapshot === undefined
        ? '还没取过这一条的模型列表'
        : `${dayLabel(entry.cache.snapshot.fetchedAt)} 取的`
    }`,
  ]
  return lines.join('\n')
}

export function modelPickerHint(
  view: ModelSettingsView,
  state: Pick<ModelSettingsState, 'modelScope' | 'collaborationModel'>,
  note: string,
): string {
  if (Object.keys(view.configuredModels).length === 0) {
    return ['使用此模型开始：设为默认，并先用于尚未配置的三个能力档位，之后可分别调整', note]
      .filter(Boolean)
      .join('\n')
  }
  const same =
    state.modelScope === 'session' &&
    view.configuredModels.cantrip !== undefined &&
    view.configuredModels.spell?.provider === view.configuredModels.cantrip.provider &&
    view.configuredModels.spell?.model === view.configuredModels.cantrip.model &&
    view.configuredModels.arcane?.provider === view.configuredModels.cantrip.provider &&
    view.configuredModels.arcane?.model === view.configuredModels.cantrip.model
  return [
    modelHint(view.models, note || undefined, state.modelScope),
    state.modelScope === 'session'
      ? `思考设置作用于：${modelTargetLabel(view, state.collaborationModel)}；切换当前工作用 /model，映射编辑是全局配置`
      : '',
    same ? '当前三个档位使用同一模型' : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** 候选那一行的一句话说清它是什么：供应商 · 显示名 · 窗口 · 思考档位。 */
export function modelsDevMetaOf(match: ModelsDevMatch): string {
  const limits = match.limits
  return [
    match.provider,
    match.name === undefined || match.name === match.model ? null : match.name,
    limits?.maxContextTokens === undefined ? null : `窗口 ${tokenLabel(limits.maxContextTokens)}`,
    match.reasoning?.levels === undefined
      ? null
      : `思考 ${match.reasoning.levels.length === 0 ? '无档位' : match.reasoning.levels.join('/')}`,
  ]
    .filter((one): one is string => one !== null)
    .join(' · ')
}

/**
 * `/effort <值>` 直设校验：对着该模型声明的能力表校验（未声明的不发送假参数）。
 * 纯校验——不发命令、不改视图。
 */
export function validateReasoningArgValue(
  pick: ModelRef | null,
  support: ReasoningSupport | undefined,
  raw: string,
): { ok: true; setting: ReasoningSetting } | { ok: false; note: string } {
  if (pick === null) return { ok: false, note: '还没有选定模型——先 /model 切到档位' }
  const value = raw.trim()
  const lower = value.toLowerCase()
  if (lower === 'default' || value === '默认') return { ok: true, setting: { mode: 'default' } }
  if (lower === 'off') {
    if (support?.disable !== true) {
      return {
        ok: false,
        note: `这个模型没有声明可明确关闭；声明的档位：${support?.levels?.join(' / ') ?? '（无）'}`,
      }
    }
    return { ok: true, setting: { mode: 'off' } }
  }
  if (/^\d+$/.test(value)) {
    const tokens = Number(value)
    const budget = support?.budget
    if (budget === undefined) {
      return {
        ok: false,
        note: `这个模型没有声明 token 预算；声明的档位：${support?.levels?.join(' / ') ?? '（无）'}`,
      }
    }
    if (
      (budget.minTokens !== undefined && tokens < budget.minTokens) ||
      (budget.maxTokens !== undefined && tokens > budget.maxTokens)
    ) {
      return {
        ok: false,
        note: `预算须在 ${budget.minTokens ?? '未声明下限'} ～ ${budget.maxTokens ?? '未声明上限'} 之间`,
      }
    }
    return { ok: true, setting: { mode: 'budget', budgetTokens: tokens } }
  }
  const levels = support?.levels
  if (levels === undefined || levels.length === 0) {
    return { ok: false, note: '这个模型没有声明思考档位——只能按模型默认用' }
  }
  const hit = levels.find((one) => one.toLowerCase() === lower)
  if (hit === undefined) {
    return { ok: false, note: `这台模型声明的档位：${levels.join(' / ')}；没有「${value}」` }
  }
  return { ok: true, setting: { mode: 'level', level: hit } }
}
