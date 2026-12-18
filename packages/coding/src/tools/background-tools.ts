import { defineTool, type ToolDefinition } from '@magic/agent-core'
import { codingToolContext } from './context.ts'

export const BACKGROUND_TOOL_NAME = 'background' as const

type BackgroundArgs =
  | { readonly action: 'wait'; readonly ids: readonly string[] }
  | { readonly action: 'stop'; readonly id: string }

/** 造单个 `background` 控制工具（`action: "wait" | "stop"`）。参数准备先于归属查询；会话由装配绑定，模型不能传入其他会话或 PID。 */
export function defineBackgroundTool(): ToolDefinition {
  return defineTool<BackgroundArgs>({
    access: { coordinatorOnly: true },
    spec: {
      name: BACKGROUND_TOOL_NAME,
      summary: '控制本会话后台命令：wait 等待指定命令结果并让出循环；stop 停止指定命令并保留输出（无需查 PID）。',
      danger: { level: 'light' },
      parameters: {
        type: 'object',
        description:
          '控制本会话启动的后台命令。wait 等待指定命令变化并让出模型循环（常驻服务不必加入，不要轮询）；' +
          'stop 停止一条命令并保留输出（无需查 PID 或 kill）。',
        properties: {
          action: { type: 'string', enum: ['wait', 'stop'], description: '操作：wait 等待结果；stop 停止命令' },
          ids: {
            type: 'array',
            minItems: 1,
            uniqueItems: true,
            items: { type: 'string', minLength: 1 },
            description: 'action="wait" 必填：要等待的后台命令编号列表',
          },
          id: {
            type: 'string',
            minLength: 1,
            description: 'action="stop" 必填：要停止的后台命令编号',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    prepare(args) {
      const action = typeof args.action === 'string' ? args.action.trim() : args.action
      if (action === 'wait') {
        if (args.id !== undefined) throw new Error('action="wait" 不接受 id，请只传 ids')
        if (!Array.isArray(args.ids) || !args.ids.length || args.ids.some(id => typeof id !== 'string' || !id.trim())) {
          throw new Error('ids 须为非空后台命令编号数组')
        }
        const ids = args.ids.map(id => (id as string).trim())
        if (new Set(ids).size !== ids.length) throw new Error('ids 不得重复')
        return { action: 'wait', ids }
      }
      if (action === 'stop') {
        if (args.ids !== undefined) throw new Error('action="stop" 不接受 ids，请只传 id')
        if (typeof args.id !== 'string' || !args.id.trim()) {
          throw new Error('id 须为非空后台命令编号')
        }
        return { action: 'stop', id: args.id.trim() }
      }
      throw new Error('action 须为 wait 或 stop')
    },
    async run(args, ctx) {
      const { background } = codingToolContext(ctx)
      if (args.action === 'stop') {
        if (!background) return { ok: false, output: '本会话未接入后台命令控制\n需要用户：确认装配接了后台能力' }
        const result = await background.stop(args.id)
        return {
          ok: result.ok,
          output: result.ok ? JSON.stringify(result) : result.reason,
          ...(result.ok && result.finish ? { background: result.finish } : {}),
        }
      }
      if (!background?.wait) return { ok: false, output: '本会话未接入后台等待\n需要用户：确认装配接了后台能力' }
      const result = background.wait(args.ids)
      return {
        ok: result.ok,
        output: JSON.stringify(result),
        background: result,
        ...(result.ok && result.state === 'waiting' ? { halt: true as const } : {}),
      }
    },
  })
}

export function defineBackgroundTools(): readonly ToolDefinition[] {
  return [defineBackgroundTool()]
}
