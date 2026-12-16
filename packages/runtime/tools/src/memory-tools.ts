import type { MemorySource, MaterialPage } from '@magic/contracts'
import { isText, receivedKeysOf } from './args.ts'
import { missingRequiredFieldOutput } from './messages.ts'
import { defineTool, type ToolDefinition } from './registry.ts'
import { sourceReadFailedOutput } from './messages.ts'

const sourceProperties = {
  session: { type: 'string', description: '可选来源会话 ID；省略时默认读取当前会话（回查本会话折叠记录时直接给 entry 即可）' },
  entry: { type: 'integer' },
  part: { type: 'integer', minimum: -1, description: '省略读取含引用的完整材料；-1只读真实用户原始正文，非负数只读该引用。保存独立用户要求可用-1避免混入引用依据。' },
  offset: { type: 'integer' },
} as const
const source = { type: 'object', properties: sourceProperties, required: ['entry'], additionalProperties: false }

/** 原始来源读取独立于旧事项模型。 */
export function defineSourceTool(
  read: (source: MemorySource & { limit?: number }) => Promise<MaterialPage>,
  options?: { readonly defaultSession?: string },
): ToolDefinition {
  const required = isText(options?.defaultSession) ? ['entry'] : ['session', 'entry']
  return defineTool({
    spec: { name: 'source_read', summary: '读取本会话或已受理固定引用范围的真实来源正文',
      parameters: { ...source, required, properties: { ...sourceProperties, limit: { type: 'integer', minimum: 1, maximum: 32000 } } }, danger: { level: 'light' }, readOnly: true },
    prepare(args) {
      const rawSession = args['session']
      let session: string
      if (rawSession === undefined) {
        if (isText(options?.defaultSession)) session = options.defaultSession
        else throw new Error(missingRequiredFieldOutput('source_read', 'session', receivedKeysOf(args), required))
      } else if (!isText(rawSession)) {
        throw new Error('参数错误：session 须为非空字符串')
      } else {
        session = rawSession
      }

      const entry = args['entry']
      if (entry === undefined) throw new Error(missingRequiredFieldOutput('source_read', 'entry', receivedKeysOf(args), required))
      if (!Number.isSafeInteger(entry) || (entry as number) < 1) throw new Error('参数错误：entry 须为正整数记录号')

      const part = args['part']
      if (part !== undefined && (!Number.isSafeInteger(part) || (part as number) < -1)) throw new Error('参数错误：part 须为 >= -1 的整数')

      const offset = args['offset']
      if (offset !== undefined && (!Number.isSafeInteger(offset) || (offset as number) < 0)) throw new Error('参数错误：offset 须为非负整数')

      const limit = args['limit']
      if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 32000)) {
        throw new Error('参数错误：limit 须为 1–32000 的整数')
      }

      return {
        session,
        entry: entry as number,
        ...(part === undefined ? {} : { part: part as number }),
        ...(offset === undefined ? {} : { offset: offset as number }),
        ...(limit === undefined ? {} : { limit: limit as number }),
      }
    },
    async run(args) {
      try { return { ok: true, output: JSON.stringify(await read(args as MemorySource & { limit?: number })) } }
      catch (error) { return { ok: false, output: sourceReadFailedOutput(error instanceof Error ? error.message : String(error)) } }
    },
  })
}
