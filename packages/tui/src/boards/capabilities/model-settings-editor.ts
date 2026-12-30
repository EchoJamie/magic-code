import type { Command, KernelEvent, ModelsDevMatch } from '@magic/protocol'
import type { PickerRow } from '../../view.ts'
import type { ModelEditor } from './model-editor.ts'
import {
  editorRows,
  modelEditor,
  modelOverride,
  protocolDisplay,
  providerEditor,
  providerRequest,
} from './model-editor.ts'
import {
  mappedModelsOf,
  modelsDevMetaOf,
  offlineGuard,
  requestVendorInfo,
  type EditorDraft,
  type ModelSettingsState,
  type ModelSettingsUi,
} from './model-settings-state.ts'

export type ModelEditorFlow = {
  readonly openModelEditor: (provider: string, model?: string) => void
  readonly openEditor: (draft: ModelEditor) => void
  readonly showEditor: () => void
  readonly settleEditor: (saved: boolean, note?: string) => void
  readonly editorAction: (key: string) => void
  readonly receiveModelsSearch: (event: Extract<KernelEvent, { kind: 'models.search' }>) => void
  readonly selectModelsDev: (row: PickerRow) => boolean
}

function editorKey(draft: ModelEditor): string {
  return `${draft.kind}:${draft.provider}:${draft.model ?? ''}`
}

/**
 * 把一条 Models.dev 候选的**资料**抄进这份草稿（用户覆盖）。
 *
 * 抄过去的只是规格与能力；**型号名一个字不动**——调用时发的是我们这条连接的原始型号，
 * Models.dev 那串只是资料出处。抄完仍由用户逐项改、再按保存。
 */
function applyModelsDevMatch(draft: EditorDraft, match: ModelsDevMatch): void {
  const limits = match.limits ?? {}
  for (const key of ['maxInputTokens', 'maxOutputTokens', 'maxContextTokens'] as const) {
    draft.values[key] = limits[key] === undefined ? '' : String(limits[key])
    draft.changed?.add(key)
  }
  for (const key of ['image', 'tools'] as const) {
    draft.values[key] = match.capabilities?.[key] === undefined ? '' : String(match.capabilities[key])
    draft.changed?.add(key)
  }
  const support = match.reasoning
  draft.values.default = support?.default ?? ''
  draft.values.disable = support?.disable === undefined ? '' : String(support.disable)
  draft.values.levels = support?.levels?.join(', ') ?? ''
  draft.values.minTokens = support?.budget?.minTokens === undefined ? '' : String(support.budget.minTokens)
  draft.values.maxTokens = support?.budget?.maxTokens === undefined ? '' : String(support.budget.maxTokens)
  for (const key of ['default', 'disable', 'levels', 'minTokens', 'maxTokens']) draft.changed?.add(key)
  draft.expanded = true
  draft.note = `已从 Models.dev「${match.provider} · ${match.model}」填入资料；逐项可改，保存后才生效`
}

/** 连接与模型编辑草稿、保存结算以及 Models.dev 手动检索流。 */
export function createModelEditorFlow(
  ui: ModelSettingsUi,
  state: ModelSettingsState,
  nav: {
    readonly openManageDetail: (who: string) => void
    readonly openModelPicker: (note: string) => void
  },
): ModelEditorFlow {
  const showEditor = (): void => {
    if (state.editor === null) return
    const focused =
      ui.picker !== null && ui.picker.source === 'model-editor'
        ? ui.picker.rows[ui.picker.selected]?.value
        : undefined
    const rows = editorRows(state.editor)
    const selected = Math.max(0, rows.findIndex((one) => one.value === focused))
    ui.present({
      source: 'model-editor',
      selected,
      rows,
      hint: [
        state.editor.kind === 'provider'
          ? `连接 ${state.editor.provider} · 确认后一次保存`
          : `连接 ${state.editor.provider} · 原始型号原样发送；信息可留空`,
        state.editor.kind === 'model'
          ? `协议：${protocolDisplay(state.editor.original, state.editor.vendor, state.editor.values.model ?? '')}；填写能力不代表调用已验证`
          : '',
        state.editor.kind === 'provider' &&
        !state.editor.vendor &&
        state.editor.original &&
        state.editor.values.baseURL !== state.editor.original.baseURL
          ? '地址已改变：请重新填服务凭据或选择无需认证'
          : '',
        state.editor.note ?? '',
      ]
        .filter(Boolean)
        .join('\n'),
    })
  }

  const openEditor = (draft: ModelEditor): void => {
    state.editor = state.editorDrafts.get(editorKey(draft)) ?? { ...draft, stamp: state.catalogStamp }
    state.editor.models = [
      ...new Set([
        ...Object.values(ui.view.configuredModels)
          .filter((one) => one.provider === draft.provider)
          .map((one) => one.model),
        ...Object.keys(draft.original?.modelOverrides ?? {}),
        ...(draft.original?.cache?.snapshot?.models.map((one) => one.id) ?? []),
      ]),
    ]
    state.editorDrafts.set(editorKey(state.editor), state.editor)
    showEditor()
  }

  const openModelEditor = (provider: string, model = ''): void => {
    const entry = ui.view.models.find((one) => one.provider === provider)
    openEditor(
      modelEditor(
        provider,
        model,
        entry?.modelOverrides?.[model],
        entry,
        ui.view.vendors.find((one) => one.vendor === entry?.vendor),
      ),
    )
    requestVendorInfo(ui, state, { provider, model })
  }

  const settleEditor = (saved: boolean, note?: string): void => {
    const pending = state.savingEditor
    if (pending === null) return
    const held = pending.draft
    state.savingEditor = null
    held.pending = false
    held.note = note ?? (saved ? '已保存' : '保存失败；草稿已保留')
    const visible = state.editor === held && ui.picker !== null && ui.picker.source === 'model-editor'
    if (!saved) {
      if (visible) showEditor()
      return
    }
    state.editorDrafts.delete(editorKey(held))
    held.values.apiKey = ''
    if (!visible) return
    if (!pending.attached) {
      // 继续编辑的是已保存配置的新草稿，版本和认证/覆盖基线一起更新。
      const entry = ui.view.models.find((one) => one.provider === held.provider)
      const vendor = ui.view.vendors.find((one) => one.vendor === entry?.vendor)
      const fresh =
        held.kind === 'provider'
          ? providerEditor(held.provider, vendor, entry, mappedModelsOf(ui.view, held.provider))
          : modelEditor(
              held.provider,
              held.values.model ?? '',
              entry?.modelOverrides?.[held.values.model ?? ''],
              entry,
              vendor,
            )
      Object.assign(held, fresh, { stamp: state.catalogStamp })
      state.editorDrafts.set(editorKey(held), held)
      showEditor()
      return
    }
    state.editor = null
    ui.popLayer()
    if (held.kind === 'provider') nav.openManageDetail(held.provider)
    else nav.openModelPicker(note ?? '已保存模型信息；选择型号以设置映射')
  }

  const editorAction = (key: string): void => {
    const held = state.editor
    if (held === null || held.pending) return
    if (key === 'cancel') {
      ui.popLayer()
      return
    }
    if (key === 'expand') {
      held.expanded = !held.expanded
      showEditor()
      return
    }
    if (key === 'models-dev') {
      // 检索 Models.dev（手动对位）——先问一句型号名，答复到了才铺候选。
      ui.enterLayer()
      ui.prompt.open({
        label: '检索 Models.dev 型号',
        secret: false,
        value: '',
        caret: 0,
        placeholder: '型号名或供应商，如 qwen-flash',
        note: '回车检索；选中只把资料填进用户覆盖，型号名与供应商缓存都不动',
        submit: () => null,
        local: (text) => {
          const query = text.trim()
          if (query === '') {
            ui.prompt.note('请输入型号名或供应商')
            return
          }
          if (offlineGuard(ui, '检索 Models.dev 型号')) return
          state.modelsDevPending = { draft: held, query }
          ui.popLayer()
          showEditor()
          ui.send({ type: 'models.search', query })
        },
      })
      return
    }
    if (key === 'save' || key === 'remove-override') {
      if (offlineGuard(ui, key === 'remove-override' ? '清除模型覆盖' : '保存配置')) return
      if (state.savingEditor !== null) {
        held.note = '上一笔保存尚未完成，请稍后重试'
        showEditor()
        return
      }
      try {
        const command: Command =
          held.kind === 'provider'
            ? { type: 'provider.save', ...providerRequest(held), expectedStamp: held.stamp }
            : {
                type: 'model.override',
                provider: held.provider,
                model: held.values.model!,
                override: key === 'remove-override' ? null : modelOverride(held),
                expectedStamp: held.stamp,
              }
        state.savingEditor = { draft: held, attached: true }
        held.pending = true
        held.note = '正在保存…'
        showEditor()
        ui.send(command)
      } catch (error) {
        held.note = error instanceof Error ? error.message : '保存失败'
        showEditor()
      }
      return
    }
    const field = held.fields.find((one) => one.key === key)
    if (field === undefined) return
    if (field.choices !== undefined) {
      held.changed?.add(key)
      const at = field.choices.findIndex((one) => one.id === held.values[key])
      held.values[key] = field.choices[(at + 1) % field.choices.length]!.id
      if (
        key === 'protocol' &&
        held.vendor === undefined &&
        !held.changed?.has('auth') &&
        held.original?.auth === undefined
      ) {
        held.values.auth = held.values.protocol === 'messages' ? 'api-key' : 'bearer'
      }
      showEditor()
      return
    }
    ui.enterLayer()
    ui.prompt.open({
      label: field.label,
      secret: field.secret ?? false,
      value: held.values[key] ?? '',
      caret: (held.values[key] ?? '').length,
      placeholder:
        field.key === 'model'
          ? '服务要求的原始 model 标识'
          : field.key === 'baseURL'
            ? 'http://localhost:端口/服务前缀'
            : '留空保持未知或恢复来源',
      note: field.secret ? '隐藏输入；不进入会话或输入历史' : '回车返回编辑页；最后点击保存',
      submit: () => null,
      change: (value) => {
        held.changed?.add(key)
        held.values[key] = value
      },
      local: (value) => {
        held.changed?.add(key)
        held.values[key] = value
        ui.popLayer()
        showEditor()
      },
    })
  }

  const receiveModelsSearch = (event: Extract<KernelEvent, { kind: 'models.search' }>): void => {
    const pending = state.modelsDevPending
    state.modelsDevPending = null
    // 迟到的答复只认**当时那一份草稿**还与屏上那扇编辑器同物
    if (pending === null || state.editor !== pending.draft) return
    if (ui.picker === null || ui.picker.source !== 'model-editor') return
    state.modelsDevMatches = event.data.matches
    if (state.modelsDevMatches.length === 0) {
      ui.receipt(event.data.note ?? `没有匹配「${pending.query}」的型号`)
      return
    }
    ui.enterLayer()
    ui.present({
      source: 'models-dev',
      selected: 0,
      rows: state.modelsDevMatches.map((match, index) => ({
        label: match.model,
        value: String(index),
        current: false,
        oneLine: true,
        meta: modelsDevMetaOf(match),
      })),
      hint: [
        `检索「${pending.query}」：选中把那条的资料填入「${pending.draft.values.model ?? ''}」的用户覆盖`,
        event.data.note ?? '',
        '型号名、协议与供应商缓存都不动；保存后才生效',
      ]
        .filter(Boolean)
        .join('\n'),
    })
  }

  const selectModelsDev = (row: PickerRow): boolean => {
    const match = state.modelsDevMatches[Number(row.value)]
    if (match === undefined) return true
    if (state.editor !== null) applyModelsDevMatch(state.editor, match)
    // 回编辑屏：那一层恢复时会照**此刻的草稿**重铺（见外壳 `restoreLayer` 的 model-editor 一支）
    ui.popLayer()
    return true
  }

  return {
    openModelEditor,
    openEditor,
    showEditor,
    settleEditor,
    editorAction,
    receiveModelsSearch,
    selectModelsDev,
  }
}
