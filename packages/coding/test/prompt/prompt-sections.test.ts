import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BACKGROUND_BLOCK_ID,
  BACKGROUND_HEADING,
  ENVIRONMENT_BLOCK_ID,
  ENVIRONMENT_HEADING,
  PROJECT_RULES_BLOCK_ID,
  PROJECT_RULES_HEADING,
  PROMPT_RUNTIME_VARS,
  PROMPT_SECTIONS,
  PromptVarsError,
  SKILLS_BLOCK_ID,
  SKILLS_HEADING,
  WORKTREE_BLOCK_ID,
  WORKTREE_HEADING,
  buildPromptBlocks,
  buildSystemPrompt,
  splitSystemPrompt,
} from '@magic/agent-core'
import type { PromptBlockId, PromptRuntimeVar, PromptVars } from '@magic/agent-core'
import { codingSectionHeading, renderCodingSections } from '@magic/coding'

const VARS: PromptVars = { cwd: '/ws/magic-code', shell: '/bin/sh', platform: 'darwin', date: '2026-09-16' }

const BLOCK_IDS: PromptBlockId[] = [...PROMPT_SECTIONS, ENVIRONMENT_BLOCK_ID]

function headingOf(id: PromptBlockId): string {
  if (id === ENVIRONMENT_BLOCK_ID) return ENVIRONMENT_HEADING
  if (id === PROJECT_RULES_BLOCK_ID) return PROJECT_RULES_HEADING
  if (id === SKILLS_BLOCK_ID) return SKILLS_HEADING
  if (id === BACKGROUND_BLOCK_ID) return BACKGROUND_HEADING
  if (id === WORKTREE_BLOCK_ID) return WORKTREE_HEADING
  return codingSectionHeading(id as (typeof PROMPT_SECTIONS)[number])
}

describe('coding 四段系统提示词', () => {
  test('四段尽在，顺序即段结构；环境注入块殿后', () => {
    const ids = buildPromptBlocks(VARS, { sections: renderCodingSections }).map((block) => block.id)
    expect(ids).toEqual(BLOCK_IDS)
    expect(ids.slice(0, PROMPT_SECTIONS.length)).toEqual([...PROMPT_SECTIONS])
  })

  test('每段：边界锚唯一、正文非空、text 即「标题 + 正文」', () => {
    const blocks = buildPromptBlocks(VARS, { sections: renderCodingSections })
    const headings = blocks.map((block) => block.heading)
    expect(headings.every((heading) => heading.startsWith('## ') && heading.length > 3)).toBe(true)
    expect(new Set(headings).size).toBe(headings.length)

    for (const block of blocks) {
      expect(block.body.trim().length).toBeGreaterThan(0)
      expect(block.text).toBe(`${block.heading}\n${block.body}`)
      expect(block.text).toBe(block.text.trim())
    }
  })

  test('字符串产物：段标题按段结构序依次出现，且注入环境字段', () => {
    const prompt = buildSystemPrompt(VARS, { sections: renderCodingSections })
    const indexes = BLOCK_IDS.map((id) => prompt.indexOf(headingOf(id)))

    expect(indexes.every((index) => index >= 0)).toBe(true)
    expect(new Set(indexes).size).toBe(indexes.length)
    expect([...indexes].sort((a, b) => a - b)).toEqual(indexes)
    expect(prompt.startsWith(codingSectionHeading('identity'))).toBe(true)
    expect(prompt).toBe(prompt.trimEnd())
    expect(prompt).toContain(`- 工作目录：${VARS.cwd}`)
    expect(prompt).toContain(`- 平台：${VARS.platform}`)
    expect(prompt).toContain(`- 日期：${VARS.date}`)
    expect([...PROMPT_RUNTIME_VARS].sort()).toEqual(['cwd', 'date', 'platform', 'shell'] satisfies PromptRuntimeVar[])
  })

  test('空串 / 纯空白运行变量抛 PromptVarsError', () => {
    expect(() => buildSystemPrompt({ ...VARS, platform: '' }, { sections: renderCodingSections })).toThrow(PromptVarsError)
    expect(() => buildSystemPrompt({ ...VARS, cwd: '   ' }, { sections: renderCodingSections })).toThrow(PromptVarsError)
  })

  test('身份是开发搭档与技术判断者，并包含意图消歧硬规则与 git add 约束', () => {
    const prompt = buildSystemPrompt(VARS, { sections: renderCodingSections })

    expect(prompt).toContain('开发搭档')
    expect(prompt).toContain('有权不同意')
    expect(prompt).toContain('不客套')
    expect(prompt).toContain('不扩大权限')
    expect(prompt).not.toContain('执行者，也是协作者')

    expect(prompt).toContain('意图消歧（硬规则）')
    expect(prompt).toContain('先想后动')
    expect(prompt).toContain('结论先行')
    expect(prompt).toContain('开工一句')
    expect(prompt).toContain('岔路')
    expect(prompt).toContain('收尾')
    expect(prompt).toContain('无事不播报')

    for (const retired of ['background_stop', 'background_wait', 'worktree_create', 'worktree_switch', 'worktree_leave', 'worktree_remove', 'consult_arcane']) {
      expect(prompt).not.toContain(retired)
    }
    expect(prompt).toContain('worktree')
    expect(prompt).toContain('background')
    expect(prompt).toContain('trash')
    expect(prompt).toContain('sudo')

    expect(prompt).not.toContain('先给结论与动作')
    expect(prompt).not.toContain('不展开内部推理')

    expect(prompt).toContain('git add -A')
    expect(prompt).toContain('git add .')
    expect(prompt).toContain('git commit -a')
    expect(prompt).toContain('git add <具体路径>')
  })

  test('splitSystemPrompt 往返逐块相符且边界读取真读产物', () => {
    const prompt = buildSystemPrompt(VARS, { sections: renderCodingSections })
    expect(splitSystemPrompt(prompt)).toEqual(buildPromptBlocks(VARS, { sections: renderCodingSections }))
    expect(splitSystemPrompt(prompt).map((block) => block.text).join('\n\n')).toBe(prompt)

    const mutated = prompt.replace(codingSectionHeading('tools'), '## 工具')
    expect(splitSystemPrompt(mutated).map((block) => block.id)).toEqual(['identity', 'conduct', 'permission', ENVIRONMENT_BLOCK_ID])
  })

  test('coding prompt 源码不得出现运行环境 / 时间读取', () => {
    const FORBIDDEN: ReadonlyArray<readonly [token: string, pattern: RegExp]> = [
      ['process（环境变量 / 平台）', /\bprocess\b/],
      ['Bun（运行时读取）', /\bBun\b/],
      ['new Date（取当前时间）', /\bnew\s+Date\b/],
      ['Date.now（取当前时间）', /\bDate\s*\.\s*now\b/],
      ['globalThis（运行时全局）', /\bglobalThis\b/],
    ]
    const dir = join(import.meta.dir, '..', '..', 'src', 'prompt')
    const files = readdirSync(dir).filter((file) => file.endsWith('.ts'))
    expect(files.length).toBeGreaterThan(0)

    const hits: string[] = []
    for (const file of files) {
      const source = readFileSync(join(dir, file), 'utf8')
      for (const [token, pattern] of FORBIDDEN) {
        if (pattern.test(source)) hits.push(`${file} → ${token}`)
      }
    }
    expect(hits).toEqual([])
  })
})
