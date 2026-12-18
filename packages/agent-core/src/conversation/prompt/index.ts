export { PROMPT_SECTIONS } from './structure.ts'
export type { PromptRuntimeVar, PromptSectionId } from './structure.ts'

export { sectionHeading, renderSections } from './sections.ts'
export type { PromptSection } from './sections.ts'

export {
  BACKGROUND_BLOCK_ID,
  BACKGROUND_HEADING,
  BLOCK_SEPARATOR,
  ENVIRONMENT_BLOCK_ID,
  ENVIRONMENT_HEADING,
  PROJECT_RULES_BLOCK_ID,
  PROJECT_RULES_HEADING,
  PROMPT_RUNTIME_VARS,
  PromptVarsError,
  SKILLS_BLOCK_ID,
  SKILLS_HEADING,
  WORKTREE_BLOCK_ID,
  WORKTREE_HEADING,
  buildPromptBlocks,
  buildSystemPrompt,
  splitSystemPrompt,
} from './assembly.ts'
export type { PromptAssemblyOptions, PromptBlock, PromptBlockId, PromptVars } from './assembly.ts'

export { renderSkillsBlock, withSkillsCatalog } from './skills.ts'
