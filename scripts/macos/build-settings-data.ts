import { vendorCatalog, vendorOf, PROTOCOLS } from '../../packages/agent-core/src/model/vendors.ts'
import { reasoningParams } from '../../packages/agent-core/src/model/vendors.ts'
import { MODELS_DEV_URL, MODELS_DEV_TTL_MS, MODELS_DEV_ALIASES } from '../../packages/agent-core/src/model/models-dev.ts'
import { MODEL_INFO_TTL_MS } from '../../packages/agent-core/src/model/model-info.ts'
import { statusLinePreview } from '../../packages/tui/src/components/status.ts'
import type { StatusLineCell } from '@magic/protocol'

// App 编辑所需的静态资料随同版构建生成；不复制供应商执行适配。
const cells: StatusLineCell[] = ['session', 'branch', 'model', 'reasoning', 'context', 'workspace']
const vendors = vendorCatalog().map(info => {
  const adapter = vendorOf(info.vendor)!
  return { ...info,
    endpoints: Object.fromEntries(info.regions.map(region => [region.id, Object.fromEntries(PROTOCOLS.map(protocol =>
      [protocol.id, adapter.baseURLOf({ vendor: info.vendor, region: region.id }, protocol.id)]))])),
    reasoningControls: Object.fromEntries(info.protocols.map(protocol => [protocol.id, Object.fromEntries((protocol.models ?? ['*']).map(model => {
      const canMap = (setting: Parameters<typeof reasoningParams>[1]) => {
        const result = reasoningParams(adapter, setting, model, protocol.id)
        return result !== undefined && 'params' in result
      }
      return [model, { disable: canMap({ mode: 'off' }), levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter(level => canMap({ mode: 'level', level })) }]
    }))])),
  }
})
const preview = statusLinePreview({ cells, color: true }, 300, false)
const result = { vendors, modelsDev: { url: MODELS_DEV_URL, ttl: MODELS_DEV_TTL_MS, aliases: MODELS_DEV_ALIASES }, modelTTL: MODEL_INFO_TTL_MS,
  preview: { ...preview, cells, reducedColors: statusLinePreview({ cells }, 300, true).colors } }
if (!process.argv[2]) throw new Error('需要输出文件路径')
await Bun.write(process.argv[2], JSON.stringify(result))
