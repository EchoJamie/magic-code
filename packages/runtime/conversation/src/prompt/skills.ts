/**
 * 技能目录块 —— **送到模型手上的那一份**（U33）：只有名称与描述。
 *
 * 上游是执行域给的 `SkillCatalog`（有什么、在哪儿）；本文件只做**装配**：摆成块、
 * 按优先级排序、带上来源。
 *
 * ## 为什么挂在系统提示词上（同规约块那一条）
 *
 * 目录是**常驻清单**，不是这次对话里谁说的话；混进消息流的话它会随会话历史漂
 * （压缩、重放、切会话都得重新解释它算谁说的）。追加块的做法与**环境块**、
 * **项目规约块**同一条先例（`./assembly.ts`：四段冻结，追加块殿后）——只增不改。
 *
 * ## 块里写的三句（都不是装饰）
 *
 * 1. **正文还没送进来**——这是这份材料的**事实**，也是「按需加载」对模型的那一半：
 *    不说清的话，模型会以为手上握着的这一行描述就是全部，凭它直接干活；
 * 2. **怎么取正文**——`skill` 工具就是为这件事存在的（自主选用取主文、需要时再取里面的引用），
 *    说明书必须在这儿，模型没有别的地方知道它；
 * 3. **用户点名的那个会直接展开**——用户显式 `/技能名` 触发时，正文随那次交代直接
 *    展开在消息里；只有正文提到的配套文件（`references/*` 等）再用 `skill` 工具带 `relative` 取。
 *
 * ## 为什么**不带**路径与来源
 *
 * 路径与本机来源标签对模型选用技能没有信息量——一个名字对应发现结果里留下来的唯一一份，
 * 模型用名字取就够了。真实路径与来源标签保留在回执账（`UsedSkill`）、日志和 `magic --check` 中。
 */

import type { Skill, SkillCatalog, SkillProblem } from '@magic/contracts'
import { BLOCK_SEPARATOR, SKILLS_BLOCK_ID, SKILLS_HEADING } from './assembly.ts'
import type { PromptBlock } from './assembly.ts'

const PREAMBLE = [
  '以下技能是可用的专项做法，来自这个项目与这台机器上的技能目录。',
  '- 这里只有名称与描述，正文还没有送进来；自行选用时，调 `skill` 工具取它的正文',
  '  （`{"name": "技能名"}`）；正文里提到的引用再用同一个工具带 `relative` 取',
  '  （`{"name": "技能名", "relative": "references/x.md"}`）。',
  '- 用户以 `/技能名` 显式点名时，该技能的正文会直接随那次交代展开在用户消息里，无需再调 `skill` 取主文；若需读目录内的配套文件，仍用 `skill` 带 `relative` 取。',
  '- 技能是说明，不是权限：里面的脚本、它引用的文件照旧走各自的边界。',
].join('\n')

/**
 * 摆一个技能目录块——**过滤掉 `disableModelInvocation === true` 后若无可见项且无错误就返回 `undefined`**。
 *
 * 由头同规约块：「没有技能时原行为一字不动」是验收头一条。给一个空块递上去，
 * 等于每轮都告诉模型「这儿有技能，只是没有」，那不是没有，是一句假话。
 */
export function renderSkillsBlock(input: {
  readonly skills: readonly Skill[]
  readonly problems: readonly SkillProblem[]
}): PromptBlock | undefined {
  const { skills, problems } = input
  const visible = skills.filter((skill) => skill.disableModelInvocation !== true)
  // **只说「坏了」的那一类**（`error`）——取舍那类（原生顶掉兼容、项目顶掉用户）
  // 是产品按设计做的选择，对模型没有信息。同规约块那一条。
  const broken = problems.filter((problem) => problem.kind === 'error')
  if (visible.length === 0 && broken.length === 0) return undefined

  const parts: string[] = []

  if (visible.length > 0) {
    parts.push(PREAMBLE)
    for (const skill of visible) parts.push(entryOf(skill))
  }

  if (broken.length > 0) {
    parts.push(
      '〔没能读进来的技能〕\n' + broken.map((problem) => `- ${problem.path}：${problem.message}`).join('\n'),
    )
  }

  const body = parts.join('\n\n')

  return { id: SKILLS_BLOCK_ID, heading: SKILLS_HEADING, body, text: `${SKILLS_HEADING}\n${body}` }
}

/**
 * 一行一个技能——**名称 ＋ 描述**（不带来源后缀）。
 *
 * 描述**原样照抄**（不折行、不截断）：它是模型判断「该不该用」的唯一依据，
 * 动一个字都是我替作者改了说明。
 */
function entryOf(skill: Skill): string {
  return `- \`${skill.name}\`：${skill.description}`
}

/**
 * 把技能目录块接到系统提示词末尾——**没有可说的就原样交回**（一个技能都没有）。
 *
 * 追加在**项目规约块之后**：规约说「这个项目怎么做事」（约束），技能说「有哪些专项做法
 * 可以取用」（材料）——两者都是「这个环境里额外要读的东西」，摆在一起，
 * 越往后越具体那一条次序在这儿仍然成立。
 */
export function withSkillsCatalog(base: string, catalog: SkillCatalog): string {
  const block = renderSkillsBlock(catalog)
  return block === undefined ? base : `${base}${BLOCK_SEPARATOR}${block.text}`
}
