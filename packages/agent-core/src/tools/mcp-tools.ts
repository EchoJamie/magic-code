/**
 * 外部工具的定义 —— **发现结果 → 工具定义**。
 *
 * 出处：首批功能建设 ·「MCP 外部工具」——「工具域复用注册、审批、调用、取消、记录和结果
 * 回填」。故这一支落在这儿：MCP 的工具**就是工具集里追加的那一类**（`options.tools`），
 * 走的是同一个注册表、同一个闸门、同一条回填路——**没有第二套调度**。
 *
 * 三件事各归各家：
 * - **适配器**（`@magic/agent-core MCP`）说清了「服务器是谁、有哪些工具、调一次回来什么」；
 * - **本文件**把那个结果**翻成工具定义**（注册名 · 规格 · 危险归类 · 执行体）；
 * - **权限检查**照旧按名字与身份判定轻重、出材料（它不认识 MCP，只认 `ToolCall.external`
 *   与名字的形态——见 `@magic/coding` 权限闸门的 `analyze`）。
 *
 * 两条规矩写在这儿：
 *
 * 1. **危险归类一律 `gated` · `reason: 'external'`**——**服务器自报的只读 / 幂等不算数**
 *    （MCP 的 `annotations` 是**服务器自己说的**，与「提示信息不可信」是同一条边界），
 * 故这一支不读它、也不因它放行，且已发出的调用不自动重放（仅 HTTP 404 会话过期拒收、
 *    业务未执行且工具定义未变时单次透明重发；`createPermissionGate`
 *    对非 `exec` 工具默认放行，但外部工具规格仍保持这一分类、不透传/不信任自报标记）。
 * 2. **一件对一件，不筛不挑**——名字合不合规、重不重名，**在发现那一趟就判完了**
 *    （适配器的 `screen`，见契约 `McpToolRejection`）：`connection.tools()` 交出来的
 *    就是「会被注册的那一份」。故这里照单全收——**列表与注册从构造上一致**，
 *    不会出现「查得到两件、只注册了一件」那种账（独立验收的问题 6）。
 */

import type { McpPart, ToolSpec } from '@magic/protocol'
import type { McpConnection } from '../ports.ts'
import { mcpToolName } from '@magic/protocol'
import {
  externalCanceledOutput,
  externalEmptyOutput,
  externalFailedOutput,
  externalNotSentOutput,
  externalPartNote,
  externalRefusedOutput,
} from './messages.ts'
import { defineTool, type ToolDefinition } from './registry.ts'
import { refused } from './toolkit.ts'

/**
 * 一个连接 → 它的全部工具定义。
 *
 * **未连上 / 一件工具都没有** ⇒ 空表（不是错：服务器可以合法地一件工具都不提供）。
 * 名字按 `mcpToolName` 合成（`mcp__<服务器>__<工具>`）——跨服务器同名不碰撞，
 * 服务器身份从此**写在名字里**，记录、审批、模型看到的是同一个。
 */
export function defineMcpTools(connection: McpConnection): readonly ToolDefinition[] {
  const definitions: ToolDefinition[] = []

  for (const tool of connection.tools()) {
    const external = { server: connection.server, tool: tool.name }

    definitions.push(defineTool({
      spec: specOf(external.server, tool.name, tool.description, tool.parameters),
      external,
      backgroundable: {
        detachOnInsert: true,
        describe: () => `${external.server}/${tool.name}`,
      },
      ...(tool.unavailable === undefined ? {} : { unavailable: tool.unavailable }),
      prepare(args) {
        const problem = tool.validate(args)
        if (problem !== undefined) throw new Error(problem)
        return args
      },
      run: (args, ctx) => connection.tools().includes(tool)
        ? call(connection, tool.name, args, ctx.signal)
        : refused(externalNotSentOutput('工具注册或连接已变化，请重新发起调用')),
    }))
  }

  return definitions
}

/**
 * 工具规格——送模型的那四件。
 *
 * `summary` 取服务器给的说明；**没给就是一句实话**（「服务器没给说明」）——不编一句
 * 像样的假摘要：模型据描述选用工具，编出来的描述会把它引到错的地方去。
 *
 * `parameters` 原样带过（MCP 的 `inputSchema` 就是 JSON Schema）。
 */
function specOf(
  server: string,
  tool: string,
  description: string | undefined,
  parameters: ToolSpec['parameters'],
): ToolSpec {
  return {
    name: mcpToolName(server, tool),
    summary: description?.trim() === undefined || description.trim() === ''
      ? `${server} 的 ${tool}（服务器没给说明）`
      : `${description.trim()}（来自 ${server}）`,
    parameters,
    // 静态危险归类仍保持 gated/external（见文件头注 1）——服务器自报的只读 / 幂等不作数；
    // 运行时默认对非 exec 工具直接记 auto 放行，该字段不送给模型。
    danger: { level: 'gated', reason: 'external' },
  }
}

/**
 * 调一次 —— **失败也回来**（超时 / 取消 / 断连各有确定的措辞，见 `messages.ts`）。
 *
 * 执行体**不抛**（抛出去会被分发捕成「工具执行异常」，那是给 bug 用的措辞）：
 * 「没收到结果」与「服务器说这次错了」都是正常结果的一种，模型要据此决定下一步。
 */
async function call(
  connection: McpConnection,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
): Promise<{ ok: boolean; output: string }> {
  const outcome = await connection.call(tool, args, signal === undefined ? {} : { signal })

  if (outcome.kind === 'failed') {
    // 三种失败各说各的（返工 A）：**取消**＝我们主动停的；**没发出去**＝什么都没发生；
    // 其余（超时 / 发出去之后断了）＝**效果未知**，要人核对
    if (outcome.failure === 'canceled') return refused(externalCanceledOutput())
    if (outcome.failure === 'not-sent') return refused(externalNotSentOutput(outcome.reason))
    return refused(externalFailedOutput(outcome.reason))
  }

  const text = outcome.parts.map(renderPart).filter((line) => line !== '').join('\n')

  return outcome.ok
    ? { ok: true, output: text === '' ? externalEmptyOutput() : text }
    : refused(externalRefusedOutput(text))
}

/** 一个部件 → 交回模型的那段文本（非文本部件**说它来过**，不留白也不假装读懂了）。 */
function renderPart(part: McpPart): string {
  switch (part.kind) {
    case 'text':
      return part.text
    case 'structured':
      return part.text
    default:
      return externalPartNote(part.type, part.mimeType, part.bytes)
  }
}
