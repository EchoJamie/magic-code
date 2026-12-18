import { PROMPT_SECTIONS } from './structure.ts'
import type { PromptRuntimeVar, PromptSectionId } from './structure.ts'
import { renderSections, sectionHeading, type PromptSection } from './sections.ts'

export const ENVIRONMENT_BLOCK_ID = 'environment'
export const ENVIRONMENT_HEADING = '## 环境'

export const PROJECT_RULES_BLOCK_ID = 'project-rules'
export const PROJECT_RULES_HEADING = '## 项目规约'

export const SKILLS_BLOCK_ID = 'skills'
export const SKILLS_HEADING = '## 可用技能'

export const BACKGROUND_BLOCK_ID = 'background'
export const BACKGROUND_HEADING = '## 还在跑的后台命令'

export const WORKTREE_BLOCK_ID = 'worktree'
export const WORKTREE_HEADING = '## 当前工作树'

export type PromptBlockId =
  | PromptSectionId
  | typeof ENVIRONMENT_BLOCK_ID
  | typeof PROJECT_RULES_BLOCK_ID
  | typeof SKILLS_BLOCK_ID
  | typeof BACKGROUND_BLOCK_ID
  | typeof WORKTREE_BLOCK_ID
  | (string & {})

export type PromptBlock = {
  readonly id: PromptBlockId
  readonly heading: string
  readonly body: string
  readonly text: string
}

export const BLOCK_SEPARATOR = '\n\n'

/** 运行时环境变量（非 coding 场景可省略 cwd / shell）。 */
export type PromptVars = Partial<Readonly<Record<PromptRuntimeVar, string>>>

export const PROMPT_RUNTIME_VARS = [
  'cwd',
  'shell',
  'platform',
  'date',
] as const satisfies readonly PromptRuntimeVar[]

const RUNTIME_VAR_LABELS: Readonly<Record<PromptRuntimeVar, string>> = {
  cwd: '工作目录',
  shell: 'shell',
  platform: '平台',
  date: '日期',
}

export class PromptVarsError extends Error {
  readonly missing: readonly PromptRuntimeVar[]

  constructor(missing: readonly PromptRuntimeVar[]) {
    super(`系统提示词运行时注入值无效：${missing.join('、')}——已传入字段不可为空白`)
    this.name = 'PromptVarsError'
    this.missing = missing
  }
}

export type PromptAssemblyOptions = {
  readonly sections?: () => readonly PromptSection[]
  readonly extraBlocks?: readonly PromptBlock[]
}

function renderEnvironment(vars: PromptVars): PromptBlock | undefined {
  const source: Partial<Record<PromptRuntimeVar, unknown>> = vars ?? {}

  const invalid = PROMPT_RUNTIME_VARS.filter((name) => {
    if (!Object.hasOwn(source, name) || source[name] === undefined) return false
    const value = source[name]
    return typeof value !== 'string' || value.trim() === ''
  })
  if (invalid.length > 0) throw new PromptVarsError(invalid)

  const lines = PROMPT_RUNTIME_VARS.flatMap((name) => {
    const value = source[name]
    return typeof value === 'string' && value.trim() !== ''
      ? [`- ${RUNTIME_VAR_LABELS[name]}：${value}`]
      : []
  })

  if (lines.length === 0) return undefined
  const body = lines.join('\n')

  return {
    id: ENVIRONMENT_BLOCK_ID,
    heading: ENVIRONMENT_HEADING,
    body,
    text: `${ENVIRONMENT_HEADING}\n${body}`,
  }
}

export function buildPromptBlocks(
  vars: PromptVars = {},
  options?: PromptAssemblyOptions,
): readonly PromptBlock[] {
  const sections = (options?.sections ?? renderSections)()
  const envBlock = renderEnvironment(vars)
  const extraBlocks = options?.extraBlocks ?? []
  return [
    ...sections,
    ...(envBlock === undefined ? [] : [envBlock]),
    ...extraBlocks,
  ]
}

export function buildSystemPrompt(
  vars: PromptVars = {},
  options?: PromptAssemblyOptions,
): string {
  return buildPromptBlocks(vars, options)
    .map((block) => block.text)
    .join(BLOCK_SEPARATOR)
}

const DEFAULT_HEADINGS: ReadonlyMap<string, PromptBlockId> = new Map<string, PromptBlockId>([
  ...PROMPT_SECTIONS.map((id): readonly [string, PromptBlockId] => [sectionHeading(id), id]),
  [ENVIRONMENT_HEADING, ENVIRONMENT_BLOCK_ID],
  [PROJECT_RULES_HEADING, PROJECT_RULES_BLOCK_ID],
  [SKILLS_HEADING, SKILLS_BLOCK_ID],
  [BACKGROUND_HEADING, BACKGROUND_BLOCK_ID],
  [WORKTREE_HEADING, WORKTREE_BLOCK_ID],
])

export function splitSystemPrompt(
  prompt: string,
  extraHeadings?: ReadonlyMap<string, PromptBlockId>,
): readonly PromptBlock[] {
  const headings =
    extraHeadings === undefined
      ? DEFAULT_HEADINGS
      : new Map<string, PromptBlockId>([...DEFAULT_HEADINGS, ...extraHeadings])

  const blocks: PromptBlock[] = []
  let open: { id: PromptBlockId; heading: string; lines: string[] } | undefined

  const flush = (): void => {
    if (open === undefined) return

    const lines = open.lines
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

    const body = lines.join('\n')
    blocks.push({ id: open.id, heading: open.heading, body, text: `${open.heading}\n${body}` })
    open = undefined
  }

  for (const line of prompt.split('\n')) {
    const id = headings.get(line)
    if (id === undefined) {
      open?.lines.push(line)
      continue
    }

    flush()
    open = { id, heading: line, lines: [] }
  }

  flush()
  return blocks
}
