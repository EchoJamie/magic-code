import type { Command, ModelChoice, ModelRef, ReasoningSetting } from '@magic/protocol'
import type { PickerRow } from '../../view.ts'
import {
  modelChoiceRows,
  modelLabel,
  modelRows,
  modelSettingsRows,
  reasoningHint,
  reasoningRows,
} from './models.ts'
import {
  modelDetailHint,
  modelPickerHint,
  modelTargetLabel,
  offlineGuard,
  reasoningOf,
  reasoningSupportOf,
  requestVendorInfo,
  scopeCurrent,
  type ModelSettingsState,
  type ModelSettingsUi,
} from './model-settings-state.ts'

export type ModelPickerFlow = {
  readonly openModelDetail: (pick: ModelRef) => void
  readonly openReasoningPicker: (pick: ModelRef) => void
  readonly openModelPicker: (note: string) => void
  readonly openSwitcherPicker: (note: string) => void
  readonly refreshModelPicker: (note: string) => void
  readonly selectModelDetail: (row: PickerRow) => boolean
  readonly selectReasoning: (row: PickerRow) => boolean
  readonly selectModelChoice: (row: PickerRow) => boolean
  readonly selectModelRow: (row: PickerRow) => boolean
}

/** 模型列表、三档切换器、模型详情与思考等级选择流。 */
export function createModelPickerFlow(
  ui: ModelSettingsUi,
  state: ModelSettingsState,
  nav: {
    readonly request: (action: 'model' | 'connect' | 'manage' | 'refresh', provider?: string) => Command
    readonly openModelEditor: (provider: string, model?: string) => void
  },
): ModelPickerFlow {
  /**
   * **模型详情那一屏**——资料都是手上有才报（规格 / 描述 / 缓存时间），拿不到的不编。
   */
  const openModelDetail = (pick: ModelRef): void => {
    state.detailAt = pick
    ui.present({
      source: 'model-detail',
      selected: 0,
      rows: [
        { label: '编辑模型信息', meta: '用户填写优先；留空恢复来源', value: 'edit-info', current: false, oneLine: true },
        { label: '返回型号列表', meta: '', value: 'back', current: false, oneLine: true },
      ],
      hint: modelDetailHint(ui.view, pick),
    })
    requestVendorInfo(ui, state, pick)
  }

  /** 思考那一屏——**行由能力描述长出来**（见 `reasoningRows`），说明照实说清它声明了什么。 */
  const openReasoningPicker = (pick: ModelRef): void => {
    state.detailAt = pick
    const support = reasoningSupportOf(ui.view, pick)
    const rows = reasoningRows(support, reasoningOf(ui.view, state, pick) ?? null)
    ui.present({
      source: 'model-reasoning',
      selected: Math.max(0, rows.findIndex((row) => row.current)),
      rows,
      hint: [
        reasoningHint(support),
        state.collaborationModel === null
          ? '回车＝把这一条用到当前模型上'
          : `回车＝保存到${modelTargetLabel(ui.view, state.collaborationModel)}`,
      ].join('\n'),
    })
  }

  const applyReasoning = (setting: ReasoningSetting): void => {
    if (offlineGuard(ui, '调整思考设置')) {
      ui.prompt.close()
      return
    }
    const target = state.collaborationModel
    state.collaborationModel = null
    ui.present(null)
    if (target !== null) ui.send({ type: 'collaboration.configure', ...target, model: { reasoning: setting } })
    else if (!ui.chooseInWindow({ reasoning: setting })) ui.send({ type: 'model.switch', reasoning: setting })
  }

  const openModelPicker = (note: string): void => {
    // 设置视图只管三档映射与思考；实际型号只在映射编辑层出现，切换当前工作在 /model。
    const rows =
      state.modelScope === 'session'
        ? modelSettingsRows(ui.view.models, ui.view.configuredModels)
        : modelRows(ui.view.models, scopeCurrent(ui.view, state), ui.view.configuredModels)
    ui.present({
      source: 'model',
      // 落在**此刻会走的那一条**上（没有去向就从头起——不拿首项冒充当前）
      selected: Math.max(0, rows.findIndex((row) => row.current)),
      rows,
      hint: modelPickerHint(ui.view, state, note),
    })
  }

  /** `/model` 的档位切换器：三档直选，选定即切（记录更新在宿主侧）。 */
  const openSwitcherPicker = (note: string): void => {
    const rows = modelChoiceRows(ui.view.configuredModels, scopeCurrent(ui.view, state))
    // 协作目标（成员 / 派生默认）是「只影响此对象」；当前工作才是「此后新会话也从它开始」。
    const scope =
      state.collaborationModel === null
        ? '选定即切到该档；此后新会话也从它开始。'
        : `作用对象：${modelTargetLabel(ui.view, state.collaborationModel)}；选定只影响此对象，思考等级独立。`
    ui.present({
      source: 'model-choice',
      selected: Math.max(0, rows.findIndex((row) => row.current)),
      rows,
      hint: [scope, note].filter(Boolean).join('\n'),
    })
  }

  const refreshModelPicker = (note: string): void => {
    if (ui.picker === null) return
    // 详情 / 思考两屏的资料也来自这一份读数（规格 · 缓存时间 · 思考能力）——照新读数重铺
    if (ui.picker.source === 'model-detail') {
      openModelDetail(state.detailAt)
      return
    }
    if (ui.picker.source === 'model-reasoning') {
      openReasoningPicker(state.detailAt)
      return
    }
    if (ui.picker.source === 'model-choice') {
      const rows = modelChoiceRows(ui.view.configuredModels, scopeCurrent(ui.view, state))
      ui.present({ ...ui.picker, source: 'model-choice', rows })
      return
    }
    if (ui.picker.source !== 'model') return
    const held = ui.picker.rows[ui.picker.selected]?.pick
    const rows =
      state.modelScope === 'session'
        ? modelSettingsRows(ui.view.models, ui.view.configuredModels)
        : modelRows(ui.view.models, scopeCurrent(ui.view, state), ui.view.configuredModels)
    const hint = modelPickerHint(ui.view, state, note)
    const at =
      held === undefined
        ? ui.picker.selected
        : rows.findIndex((row) => row.pick?.provider === held.provider && row.pick.model === held.model)
    ui.present({
      ...ui.picker,
      source: 'model',
      rows,
      // 认不回来（那条模型从列表里没了）⇒ 夹回范围内，不跳远、也不越界
      selected: Math.min(Math.max(0, at === -1 ? ui.picker.selected : at), rows.length - 1),
      hint,
    })
  }

  const selectModelDetail = (row: PickerRow): boolean => {
    if (row.value === 'back') {
      ui.popLayer()
      return true
    }
    if (row.value === 'edit-info') {
      ui.enterLayer()
      nav.openModelEditor(state.detailAt.provider, state.detailAt.model)
    }
    return true
  }

  const selectReasoning = (row: PickerRow): boolean => {
    if (row.value === 'budget') {
      if (offlineGuard(ui, '调整思考设置')) return true
      const budget = reasoningSupportOf(ui.view, state.detailAt)?.budget
      if (budget === undefined) return true
      const current = reasoningOf(ui.view, state, state.detailAt)
      const value = current?.mode === 'budget' ? String(current.budgetTokens) : ''
      ui.enterLayer()
      ui.prompt.open({
        label: '思考 token 预算',
        secret: false,
        value,
        caret: value.length,
        placeholder: '正整数',
        note: `范围：${budget.minTokens ?? '未声明下限'} ～ ${budget.maxTokens ?? '未声明上限'}；回车应用到${modelTargetLabel(ui.view, state.collaborationModel)}`,
        submit: () => null,
        local: (text) => {
          const tokens = Number(text)
          if (
            !Number.isSafeInteger(tokens) ||
            tokens <= 0 ||
            (budget.minTokens !== undefined && tokens < budget.minTokens) ||
            (budget.maxTokens !== undefined && tokens > budget.maxTokens)
          ) {
            ui.prompt.note('预算须为支持范围内的正整数；输入已保留')
            return
          }
          if (offlineGuard(ui, '调整思考设置')) return
          ui.prompt.clear()
          applyReasoning({ mode: 'budget', budgetTokens: tokens })
        },
      })
      return true
    }
    if (row.reasoning !== undefined) applyReasoning(row.reasoning)
    return true
  }

  // 工作选择只发档位；实际组合由执行侧读取配置解析。
  const selectModelChoice = (row: PickerRow): boolean => {
    const choice = row.value as ModelChoice
    if (ui.view.configuredModels[choice] === undefined) {
      const message = `${modelLabel(choice)} 尚未配置；请在 /config · 模型与连接 中设置`
      ui.receipt(message)
      ui.toast?.(message, 'warn')
      return true
    }
    if (offlineGuard(ui, '切换模型档位')) return true
    if (state.collaborationModel !== null) {
      ui.send({ type: 'collaboration.configure', ...state.collaborationModel, model: { choice } })
    } else if (!ui.chooseInWindow({ choice })) {
      ui.send({ type: 'model.switch', choice })
    }
    state.collaborationModel = null
    state.modelScope = 'session'
    ui.present(null)
    return true
  }

  const selectModelRow = (row: PickerRow): boolean => {
    if (row.value.startsWith('edit:')) {
      ui.enterLayer()
      state.mappingStamp = state.catalogStamp
      state.modelScope = row.value.slice(5) as ModelChoice
      openModelPicker('')
      return true
    }
    if (row.value === 'reasoning') {
      const chosen = scopeCurrent(ui.view, state)
      if (chosen === null) {
        ui.receipt('请先在 /config · 模型与连接 配置模型档位')
        return true
      }
      state.detailAt = chosen
      ui.enterLayer()
      openReasoningPicker(chosen)
      return true
    }
    if (row.value === 'manual') {
      ui.enterLayer()
      ui.present({
        source: 'model-manual',
        selected: 0,
        rows: ui.view.models.map((one) => ({
          label: one.name ?? one.provider,
          value: one.provider,
          meta: '手动填写原始型号',
          current: false,
          oneLine: true,
        })),
        hint: '选择模型所属连接',
      })
      return true
    }
    if (row.pick === undefined) {
      if (row.value === 'connect' || row.value === 'manage' || row.value === 'refresh') {
        const actionLabel =
          row.value === 'refresh' ? '刷新模型列表' : row.value === 'connect' ? '接入模型连接' : '管理连接'
        if (offlineGuard(ui, actionLabel)) return true
        ui.send(nav.request(row.value))
      }
      return true
    }
    // 保存配置与应用工作选择是两个动作；首次明确开始才同时应用 Default。
    if (state.modelScope !== 'session') {
      if (offlineGuard(ui, '保存模型档位映射')) return true
      if (state.mappingSave !== null) return true
      const choice = state.modelScope
      const first = Object.keys(ui.view.configuredModels).length === 0
      state.mappingSave = first ? 'start' : 'update'
      ui.send({
        type: 'model.configure',
        expectedStamp: state.mappingStamp,
        choice,
        provider: row.pick.provider,
        model: row.pick.model,
        ...(first ? { initialize: true } : {}),
      })
      // 保存回执到达前保留选择与页面。
    }
    return true
  }

  return {
    openModelDetail,
    openReasoningPicker,
    openModelPicker,
    openSwitcherPicker,
    refreshModelPicker,
    selectModelDetail,
    selectReasoning,
    selectModelChoice,
    selectModelRow,
  }
}
