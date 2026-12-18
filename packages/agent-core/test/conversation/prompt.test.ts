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
  sectionHeading,
  splitSystemPrompt,
} from '../../src/conversation/prompt/index.ts'
import type { PromptBlockId, PromptSectionId, PromptVars } from '../../src/conversation/prompt/index.ts'

const VARS: PromptVars = { cwd: '/ws/magic-code', shell: '/bin/sh', platform: 'darwin', date: '2026-09-16' }

const BLOCK_IDS: PromptBlockId[] = [...PROMPT_SECTIONS, ENVIRONMENT_BLOCK_ID]

function headingOf(id: PromptBlockId): string {
  if (id === ENVIRONMENT_BLOCK_ID) return ENVIRONMENT_HEADING
  if (id === PROJECT_RULES_BLOCK_ID) return PROJECT_RULES_HEADING
  if (id === SKILLS_BLOCK_ID) return SKILLS_HEADING
  if (id === BACKGROUND_BLOCK_ID) return BACKGROUND_HEADING
  if (id === WORKTREE_BLOCK_ID) return WORKTREE_HEADING
  if ((PROMPT_SECTIONS as readonly string[]).includes(id)) return sectionHeading(id as PromptSectionId)
  return `## ${id}`
}

describe('通用提示词四段骨架与扩展点', () => {
  test('四段尽在，顺序即 PROMPT_SECTIONS；环境注入块可选并殿后', () => {
    expect(PROMPT_SECTIONS).toEqual(['identity', 'conduct', 'tools', 'permission'])
    expect(buildPromptBlocks(VARS).map(block => block.id)).toEqual(BLOCK_IDS)
    // 不传运行时变量时，仅输出 4 段骨架（非 coding 场景不强求 cwd/shell）
    expect(buildPromptBlocks().map(block => block.id)).toEqual([...PROMPT_SECTIONS] as PromptBlockId[])
  })

  test('每段：边界锚唯一、正文非空、text 即「标题 + 正文」', () => {
    const blocks = buildPromptBlocks(VARS)
    const headings = blocks.map(block => block.heading)
    expect(headings.every(heading => heading.startsWith('## ') && heading.length > 3)).toBe(true)
    expect(new Set(headings).size).toBe(headings.length)

    for (const block of blocks) {
      expect(block.body.trim().length).toBeGreaterThan(0)
      expect(block.text).toBe(`${block.heading}\n${block.body}`)
      expect(block.text).toBe(block.text.trim())
    }
  })

  test('通用骨架含核心约定且不绑定具体编码工具细节', () => {
    const prompt = buildSystemPrompt({})
    expect(prompt).toContain('通用智能体')
    expect(prompt).toContain('意图消歧')
    expect(prompt).toContain('history_read')
    expect(prompt).not.toContain('git add -A')
    expect(prompt).not.toContain('trash')
  })

  test('支持 sections 整体覆盖与 extraBlocks 扩展动态块', () => {
    const blocks = buildPromptBlocks(
      { platform: 'linux', date: '2026-10-01' },
      {
        sections: () => PROMPT_SECTIONS.map(id => ({
          id,
          heading: sectionHeading(id),
          body: `custom-${id}`,
          text: `${sectionHeading(id)}\ncustom-${id}`,
        })),
        extraBlocks: [{
          id: 'custom-ext',
          heading: '## 扩展说明',
          body: '插件内容',
          text: '## 扩展说明\n插件内容',
        }],
      },
    )
    expect(blocks.map(b => b.id)).toEqual([...PROMPT_SECTIONS, ENVIRONMENT_BLOCK_ID, 'custom-ext'])
    expect(blocks[0]?.body).toBe('custom-identity')
    expect(blocks.find(b => b.id === ENVIRONMENT_BLOCK_ID)?.body).toBe('- 平台：linux\n- 日期：2026-10-01')
    expect(blocks.at(-1)?.body).toBe('插件内容')
  })

  test('传入环境项原样渲染；传入空白或非字符串时抛 PromptVarsError；未传则省略', () => {
    const prompt = buildSystemPrompt(VARS)
    const indexes = BLOCK_IDS.map(id => prompt.indexOf(headingOf(id)))
    expect(indexes.every(index => index >= 0)).toBe(true)
    expect([...indexes].sort((a, b) => a - b)).toEqual(indexes)

    expect(buildSystemPrompt({ cwd: '  /ws  ' })).toContain('- 工作目录：  /ws  ')
    expect([...PROMPT_RUNTIME_VARS].sort()).toEqual(['cwd', 'date', 'platform', 'shell'])
    expect(() => buildSystemPrompt({ cwd: '   ' })).toThrow(PromptVarsError)
    expect(() => buildSystemPrompt({ platform: '' })).toThrow(PromptVarsError)
    expect(() => buildSystemPrompt({ date: 20260916 as unknown as string })).toThrow(PromptVarsError)
  })
})

describe('段边界与注入来源纪律', () => {
  test('往返：split(build(vars)) 与 buildPromptBlocks(vars) 逐块相符', () => {
    const prompt = buildSystemPrompt(VARS)
    expect(splitSystemPrompt(prompt)).toEqual(buildPromptBlocks(VARS))
    expect(splitSystemPrompt(prompt).map(block => block.text).join('\n\n')).toBe(prompt)
  })

  test('边界读取真读产物——段标题改写或缺段时对应切分结果准确反映', () => {
    const mutated = buildSystemPrompt(VARS).replace(sectionHeading('tools'), '## 工具')
    expect(splitSystemPrompt(mutated).map(block => block.id)).toEqual(['identity', 'conduct', 'permission', ENVIRONMENT_BLOCK_ID])

    const prompt = buildSystemPrompt(VARS)
    const withoutIdentity = prompt.slice(prompt.indexOf(sectionHeading('conduct')))
    expect(splitSystemPrompt(withoutIdentity).map(block => block.id)).toEqual([
      'conduct',
      'tools',
      'permission',
      ENVIRONMENT_BLOCK_ID,
    ])
  })

  test('源码不得出现运行环境 / 时间读取——注入来源只能由调用方给', () => {
    const dir = join(import.meta.dir, '..', '..', 'src', 'conversation', 'prompt')
    const files = readdirSync(dir).filter(file => file.endsWith('.ts'))
    expect(files.length).toBeGreaterThan(0)

    const forbidden: ReadonlyArray<readonly [string, RegExp]> = [
      ['process', /\bprocess\b/],
      ['Bun', /\bBun\b/],
      ['new Date', /\bnew\s+Date\b/],
      ['Date.now', /\bDate\s*\.\s*now\b/],
      ['globalThis', /\bglobalThis\b/],
    ]
    const hits: string[] = []
    for (const file of files) {
      const source = readFileSync(join(dir, file), 'utf8')
      for (const [token, pattern] of forbidden) {
        if (pattern.test(source)) hits.push(`${file} -> ${token}`)
      }
    }
    expect(hits).toEqual([])
  })
})
