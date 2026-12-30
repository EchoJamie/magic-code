import type { PickerRow } from '../../view.ts'
import type { ModelEditor } from './model-editor.ts'
import { providerEditor } from './model-editor.ts'
import { cacheLabelOf, manageMetaOf, vendorRows } from './models.ts'
import {
  connectionProtocolLabel,
  freeIdOf,
  mappedModelsOf,
  offlineGuard,
  type ModelSettingsState,
  type ModelSettingsUi,
} from './model-settings-state.ts'

export type ProviderManageFlow = {
  readonly openVendorPicker: () => void
  readonly openManagePicker: (note: string) => void
  readonly openManageDetail: (who: string) => void
  readonly manageAction: (value: string) => void
  readonly refreshManagePicker: () => void
  readonly selectProvider: (row: PickerRow) => boolean
  readonly selectVendor: (row: PickerRow) => boolean
}

/** 供应商接入（`/model connect`）与连接管理（`/model manage`）视图及动作流。 */
export function createProviderManageFlow(
  ui: ModelSettingsUi,
  state: ModelSettingsState,
  nav: {
    readonly openEditor: (draft: ModelEditor) => void
    readonly openModelEditor: (provider: string, model?: string) => void
  },
): ProviderManageFlow {
  /** 官方名单由适配提供；自定义入口始终可用。 */
  const openVendorPicker = (): void => {
    ui.present({
      source: 'vendor',
      selected: 0,
      rows: [
        ...vendorRows(ui.view.vendors),
        { label: '自定义', meta: '本机、局域网或远端服务', value: 'custom', current: false, oneLine: true },
      ],
      hint: '选择供应商；没有模型列表也可以手动填写原始型号',
    })
  }

  /** `/model manage` 的第一步：**连接一览**（同一份行，取材就是 `ui.view.models`）。 */
  const openManagePicker = (note: string): void => {
    const rows = ui.view.models.map((entry) => ({
      label: entry.name ?? entry.provider,
      meta: manageMetaOf(entry, ui.view.vendors),
      current: false,
      value: entry.provider,
      oneLine: true,
    }))
    const lines = [
      rows.length === 0 ? '还没有接上任何供应商——/model connect 接一条' : '回车＝管理这一条',
      ...(note === '' ? [] : [note]),
    ]
    ui.present({ source: 'provider', selected: 0, rows, hint: lines.join('\n') })
  }

  /**
   * 管理第二步：**这一条能做那几件**（编辑连接 / 手动填写模型 / 刷新 / 移除）。
   *
   * 连接自己的那几格写在下方说明里——它们是查阅用的，不占候选格。
   */
  const openManageDetail = (who: string): void => {
    const entry = ui.view.models.find((one) => one.provider === who)
    if (entry === undefined) return
    state.manageAt = who
    const lines = [`连接 ${entry.provider}`]
    ui.present({
      source: 'provider-detail',
      selected: 0,
      rows: [
        { label: '编辑连接', meta: connectionProtocolLabel(ui.view, entry), current: false, value: 'edit', oneLine: true },
        { label: '手动填写模型', meta: '无需列表或详情接口', current: false, value: 'manual', oneLine: true },
        {
          label: '刷新这一条',
          meta: cacheLabelOf(entry),
          current: false,
          value: 'refresh',
          oneLine: true,
        },
        {
          label: '移除这条连接',
          meta: '已发生的记录不随它删除',
          current: false,
          value: 'remove',
          oneLine: true,
        },
      ],
      hint: lines.join('\n'),
    })
  }

  /** 接入字段集中编辑；刷新与移除仍是独立动作。 */
  const manageAction = (value: string): void => {
    const entry = ui.view.models.find((one) => one.provider === state.manageAt)
    if (entry === undefined) return
    if (value === 'edit') {
      const vendor = ui.view.vendors.find((one) => one.vendor === entry.vendor)
      if (entry.vendor !== undefined && vendor === undefined) {
        ui.receipt('供应商协议资料尚未加载，请重新打开管理连接')
        return
      }
      ui.enterLayer()
      nav.openEditor(providerEditor(entry.provider, vendor, entry, mappedModelsOf(ui.view, entry.provider)))
      return
    }
    if (value === 'manual') {
      ui.enterLayer()
      nav.openModelEditor(entry.provider)
      return
    }
    if (value === 'refresh') {
      if (offlineGuard(ui, '刷新模型列表')) return
      ui.send({ type: 'model.refresh', provider: entry.provider })
      return
    }
    if (value === 'remove') {
      if (offlineGuard(ui, '移除连接')) return
      ui.send({ type: 'provider.remove', provider: entry.provider })
    }
  }

  /**
   * 保存 / 移除 / 刷新之后**照新的读面重铺**（抽屉还开着才动它，收起时就只留那一行回执）。
   *
   * 刚移除掉当前明细对应的连接时直接收起抽屉，退回输入行——避免呈现 0 行不可操作的空一览。
   */
  const refreshManagePicker = (): void => {
    if (ui.picker === null) return
    if (ui.picker.source === 'provider') {
      openManagePicker('')
      return
    }
    if (ui.picker.source === 'provider-detail') {
      if (ui.view.models.some((one) => one.provider === state.manageAt)) {
        openManageDetail(state.manageAt)
        return
      }
      ui.present(null)
    }
  }

  const selectProvider = (row: PickerRow): boolean => {
    ui.enterLayer()
    openManageDetail(row.value)
    return true
  }

  const selectVendor = (row: PickerRow): boolean => {
    const vendor = ui.view.vendors.find((one) => one.vendor === row.value)
    if (row.value !== 'custom' && vendor === undefined) return true
    ui.enterLayer()
    nav.openEditor(providerEditor(freeIdOf(ui.view, row.value), vendor))
    return true
  }

  return {
    openVendorPicker,
    openManagePicker,
    openManageDetail,
    manageAction,
    refreshManagePicker,
    selectProvider,
    selectVendor,
  }
}
