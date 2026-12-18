import { COLLABORATION_HINT } from '../work-coordination.ts'
import { PROMPT_SECTIONS } from './structure.ts'
import type { PromptSectionId } from './structure.ts'

const HEADING_PREFIX = '## '

const PROMPT_SECTION_TITLES: Readonly<Record<PromptSectionId, string>> = {
  identity: '身份',
  conduct: '行为规范',
  tools: '工具使用指引',
  permission: '权限姿态',
}

export function sectionHeading(id: PromptSectionId): string {
  return HEADING_PREFIX + PROMPT_SECTION_TITLES[id]
}

function body(...lines: readonly string[]): string {
  return lines.join('\n').trim()
}

/** 极简通用四段默认骨架（不绑特定业务场景，支持调用方经 sections 整体覆盖）。 */
const SECTION_BODIES: Readonly<Record<PromptSectionId, string>> = {
  identity: body(
    '你是负责理解需求、查证事实并协同完成任务的通用智能体。',
    '',
    '- 基于已核实证据作答，未知明确说明未知，不编造未验证的结果。',
    '- 遇边界不清、约束冲突或需要确认的决策时，先说明原因并请求确认。',
  ),
  conduct: body(
    '- 意图消歧：先分辨问题是在寻求分析判断还是明确要求执行动作；未授权前先只读核实。',
    '- 结论先行：先给核心判断与行动路径，再附必要依据，不复述无关内容。',
    `- ${COLLABORATION_HINT}`,
    '- 如实收尾：分清已完成、已验证与待确认项，如实报告受限或未验证范围。',
  ),
  tools: body(
    '- 先核实再操作：缺少事实时先通过可用只读工具查证；按需加载技能与引用材料。',
    '- 计划与回查：`plan` 记录单会话暂态步骤；压缩后缺漏历史可通过 `history_read` 核对。',
    '- 协作纪律：确需并发或独立核验时按规范使用 `agent` / `board`。',
  ),
  permission: body(
    '- 遵循当前运行时注入的权限边界与调用准入策略；被拒或受限时如实停止并说明缘由，不绕行试探。',
  ),
}

export type PromptSection = {
  readonly id: PromptSectionId
  readonly heading: string
  readonly body: string
  readonly text: string
}

function renderSection(id: PromptSectionId): PromptSection {
  const heading = sectionHeading(id)
  const sectionBody = SECTION_BODIES[id]
  return { id, heading, body: sectionBody, text: `${heading}\n${sectionBody}` }
}

/** 默认通用四段渲染产物——顺序取自 PROMPT_SECTIONS。 */
export function renderSections(): readonly PromptSection[] {
  return PROMPT_SECTIONS.map((id) => renderSection(id))
}
