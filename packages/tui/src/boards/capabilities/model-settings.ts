import type { AgentId, Command, KernelEvent, ReasoningSetting } from '@magic/protocol'
import type { PickerRow } from '../../view.ts'
import { createModelEditorFlow } from './model-settings-editor.ts'
import { createModelPickerFlow } from './model-settings-picker.ts'
import { createProviderManageFlow } from './model-settings-providers.ts'
import {
  createModelSettingsState,
  leaveContext,
  reasoningSupportOf,
  scopeCurrent,
  validateReasoningArgValue,
  type ModelNavigation,
  type ModelPicker,
  type ModelSettingsUi,
} from './model-settings-state.ts'

export type { ModelNavigation, ModelPicker }

/** 模型选择、连接编辑及待保存草稿；执行选择仍通过控制协议受理。 */
export function createModelSettings(ui: ModelSettingsUi) {
  const state = createModelSettingsState()

  const request = (action: 'model' | 'connect' | 'manage' | 'refresh', provider?: string): Command => {
    state.opening = action === 'refresh' ? 'model' : action
    if (action === 'refresh') return { type: 'model.refresh', ...(provider ? { provider } : {}) }
    return { type: action === 'model' ? 'model.list' : 'provider.list' }
  }

  const pickerFlow = createModelPickerFlow(ui, state, {
    request,
    openModelEditor: (provider, model) => editorFlow.openModelEditor(provider, model),
  })

  const providersFlow = createProviderManageFlow(ui, state, {
    openEditor: (draft) => editorFlow.openEditor(draft),
    openModelEditor: (provider, model) => editorFlow.openModelEditor(provider, model),
  })

  const editorFlow = createModelEditorFlow(ui, state, {
    openManageDetail: (who) => providersFlow.openManageDetail(who),
    openModelPicker: (note) => pickerFlow.openModelPicker(note),
  })

  const select = (row: PickerRow): boolean => {
    if (ui.picker === null) return false
    switch (ui.picker.source) {
      case 'model-detail':
        return pickerFlow.selectModelDetail(row)
      case 'model-reasoning':
        return pickerFlow.selectReasoning(row)
      case 'models-dev':
        return editorFlow.selectModelsDev(row)
      case 'provider':
        return providersFlow.selectProvider(row)
      case 'provider-detail':
        providersFlow.manageAction(row.value)
        return true
      case 'model-editor':
        editorFlow.editorAction(row.value)
        return true
      case 'model-manual':
        ui.enterLayer()
        editorFlow.openModelEditor(row.value)
        return true
      case 'vendor':
        return providersFlow.selectVendor(row)
      case 'model-choice':
        return pickerFlow.selectModelChoice(row)
      case 'model':
        return pickerFlow.selectModelRow(row)
      default:
        return false
    }
  }

  const receive = (
    event: Extract<KernelEvent, { kind: 'model.catalog' | 'provider.catalog' | 'models.search' }>,
  ): void => {
    if (event.kind === 'models.search') {
      editorFlow.receiveModelsSearch(event)
      return
    }
    const intent = state.opening
    if (
      (event.kind === 'model.catalog' && (intent === 'model' || intent === 'switch' || intent === 'reasoning')) ||
      (event.kind === 'provider.catalog' && (intent === 'connect' || intent === 'manage'))
    ) {
      state.opening = null
    }
    if (event.kind === 'model.catalog') {
      state.catalogStamp = event.data.stamp
      if (state.savingEditor?.draft.kind === 'model' && event.data.saved !== undefined) {
        editorFlow.settleEditor(event.data.saved, event.data.note)
      }
      if (state.mappingSave !== null && event.data.saved !== undefined) {
        const visible =
          state.mappingSave !== 'detached' &&
          ui.picker !== null &&
          ui.picker.source === 'model' &&
          state.modelScope !== 'session'
        const start = visible && state.mappingSave === 'start'
        state.mappingSave = null
        // 映射保存只给回执；首次明确开始在成功回执后应用 Default。
        if (visible && event.data.saved === true) {
          state.modelScope = 'session'
          ui.present(null)
        } else if (!visible) {
          pickerFlow.refreshModelPicker(event.data.note ?? '')
        }
        if (start && event.data.saved === true && !ui.chooseInWindow({ choice: 'cantrip' })) {
          ui.send({ type: 'model.switch', choice: 'cantrip' })
        }
        if (event.data.note !== undefined) ui.receipt(event.data.note)
      } else if (intent === 'model') {
        pickerFlow.openModelPicker(event.data.note ?? '')
      } else if (intent === 'switch') {
        pickerFlow.openSwitcherPicker(event.data.note ?? '')
      } else if (intent === 'reasoning') {
        const pick = scopeCurrent(ui.view, state)
        if (pick === null) ui.receipt('还没有选定模型——先 /config · 模型与连接 配置档位，/model 切到档位')
        else pickerFlow.openReasoningPicker(pick)
      } else {
        // 两处都试：各自只认自己那一扇开着（刷新模型那一屏 / 管理那两屏上刚发起的「刷新这一条」）
        pickerFlow.refreshModelPicker(event.data.note ?? '')
        providersFlow.refreshManagePicker()
      }
    }
    if (event.kind === 'provider.catalog') {
      state.catalogStamp = event.data.stamp
      if (state.editor?.kind === 'model') {
        state.editor.vendor = ui.view.vendors.find((one) => one.vendor === state.editor?.original?.vendor)
        if (ui.picker !== null && ui.picker.source === 'model-editor') editorFlow.showEditor()
      }
      pickerFlow.refreshModelPicker('')
      if (
        state.savingEditor !== null &&
        (state.savingEditor.draft.kind === 'provider' || event.data.saved === false) &&
        event.data.saved !== undefined
      ) {
        editorFlow.settleEditor(event.data.saved, event.data.note)
      }
      if (intent === 'connect') {
        ui.enterLayer()
        providersFlow.openVendorPicker()
      } else if (intent === 'manage') {
        ui.enterLayer()
        providersFlow.openManagePicker(event.data.note ?? '')
      } else {
        if (event.data.note !== undefined) ui.receipt(event.data.note)
        providersFlow.refreshManagePicker()
      }
    }
  }

  return {
    request,
    cancelOpen: () => {
      state.opening = null
    },
    snapshot: (): ModelNavigation => ({
      manageAt: state.manageAt,
      detailAt: state.detailAt,
      modelScope: state.modelScope,
      collaborationModel: state.collaborationModel,
    }),
    restore: (nav: ModelNavigation) => {
      state.opening = null
      leaveContext(state)
      state.manageAt = nav.manageAt
      state.detailAt = nav.detailAt
      state.modelScope = nav.modelScope
      state.collaborationModel = nav.collaborationModel
    },
    clearTarget: () => {
      state.opening = null
      leaveContext(state)
      state.collaborationModel = null
    },
    /** 跨节点/工作区切换时彻底清理旧目标在途保存与草稿，防止锁死后续保存与档位映射。 */
    resetForTargetSwitch: () => {
      state.opening = null
      state.collaborationModel = null
      state.modelScope = 'session'
      state.manageAt = ''
      state.detailAt = { provider: '', model: '' }
      if (state.savingEditor !== null) {
        state.savingEditor.draft.pending = false
        state.savingEditor = null
      }
      state.mappingSave = null
      state.modelsDevPending = null
      state.modelsDevMatches = []
      state.vendorQuery = false
      state.catalogStamp = undefined
      state.mappingStamp = undefined
      state.editor = null
      state.editorDrafts.clear()
    },
    /** 节点断线/重连或本机 Engine 断连时释放未确认的保存与映射锁，保留草稿以便恢复或切换后继续编辑。 */
    onTargetOffline: (reason = '远端节点已离线') => {
      state.opening = null
      state.mappingSave = null
      state.modelsDevPending = null
      state.vendorQuery = false
      if (state.savingEditor !== null) {
        const held = state.savingEditor.draft
        state.savingEditor = null
        held.pending = false
        held.note = `${reason}，保存状态未确认；草稿已保留`
        if (state.editor === held && ui.picker !== null && ui.picker.source === 'model-editor') {
          editorFlow.showEditor()
        }
      }
    },
    sessionScope: () => {
      leaveContext(state)
      state.modelScope = 'session'
    },
    /** /model 的档位切换器：登记开页意图并读目录；选定在 `select` 的 model-choice 分支处理。 */
    openSwitcher: (): Command => {
      state.opening = 'switch'
      return { type: 'model.list' }
    },
    /** /effort 的思考选择器：登记开页意图并读目录（选择器要的那份能力描述随目录下来）。 */
    openReasoning: (): Command => {
      state.opening = 'reasoning'
      return { type: 'model.list' }
    },
    target: (member?: AgentId) => {
      leaveContext(state)
      state.collaborationModel = member === undefined ? {} : { member }
      state.modelScope = 'session'
    },
    /** /effort <值> 直设：对着这个模型声明的能力表校验（纯校验，不发命令、不改视图）。 */
    validateReasoningArg: (
      raw: string,
    ): { ok: true; setting: ReasoningSetting } | { ok: false; note: string } => {
      const pick = scopeCurrent(ui.view, state)
      return validateReasoningArgValue(pick, pick === null ? undefined : reasoningSupportOf(ui.view, pick), raw)
    },
    receive,
    select,
    showEditor: editorFlow.showEditor,
    openDetail: pickerFlow.openModelDetail,
    dispose: () => {
      state.editorDrafts.clear()
      state.editor = null
      state.savingEditor = null
      state.mappingSave = null
      state.modelsDevPending = null
      state.vendorQuery = false
    },
  }
}
