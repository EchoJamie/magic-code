import { describe, expect, test } from 'bun:test'
import type { ProjectRule, RulesLoad, RulesProblem } from '@magic/protocol'
import {
  PROJECT_RULES_BLOCK_ID,
  PROJECT_RULES_HEADING,
  buildSystemPrompt,
  splitSystemPrompt,
} from '@magic/agent-core'
import type { PromptVars } from '@magic/agent-core'
import { renderCodingSections, renderProjectRulesBlock, withProjectRules } from '@magic/coding'

const PROMPT: PromptVars = { cwd: '/w', shell: '/bin/sh', platform: 'darwin', date: '2026-09-18' }

function doc(
  name: string,
  text: string,
  root: string | null = '/w',
  paths: readonly string[] = [],
): ProjectRule {
  return {
    kind: 'magic-rules',
    path: root === null ? name : `${root}/${name}`,
    root,
    scope: root,
    paths,
    name,
    text,
  }
}

function load(
  documents: readonly ProjectRule[],
  problems: readonly RulesProblem[] = [],
  truncated = false,
): RulesLoad {
  return { documents, problems, truncated }
}

describe('coding 项目规约块 —— 摆在系统提示词末尾，没有可说的就不摆', () => {
  test('一条规约都没有：产物一字不动', () => {
    const base = buildSystemPrompt(PROMPT, { sections: renderCodingSections })
    expect(withProjectRules(base, load([]))).toBe(base)
    expect(renderProjectRulesBlock({ documents: [], problems: [] })).toBeUndefined()
  })

  test('有规约：标题 + 来源 + 正文，且只报问题也照样出块', () => {
    const base = buildSystemPrompt(PROMPT, { sections: renderCodingSections })
    const prompt = withProjectRules(base, load([doc('src/AGENTS.md', '先跑 bun run check')]))

    expect(prompt.startsWith(base)).toBe(true)
    expect(prompt).toContain(PROJECT_RULES_HEADING)
    expect(prompt).toContain('〔src/AGENTS.md')
    expect(prompt).toContain('先跑 bun run check')
    expect(prompt).toContain('用户本次的明确交代优先于它们')

    const onlyProblems = renderProjectRulesBlock({
      documents: [],
      problems: [{ path: '/w/.magic/rules/bad.md', message: '读不懂', kind: 'error' }],
    })
    expect(onlyProblems?.body).toContain('没能加载的规约')
    expect(onlyProblems?.body).toContain('/w/.magic/rules/bad.md')
  })

  test('每条都带所属根（单根与多根统一带上）', () => {
    const two = renderProjectRulesBlock({
      documents: [doc('AGENTS.md', '甲', '/w/a'), doc('AGENTS.md', '乙', '/w/b')],
      problems: [],
    })
    expect(two?.body).toContain('〔AGENTS.md（根 /w/a）〕')
    expect(two?.body).toContain('〔AGENTS.md（根 /w/b）〕')

    const single = renderProjectRulesBlock({
      documents: [doc('AGENTS.md', '甲', '/w/a')],
      problems: [],
    })
    expect(single?.body).toContain('〔AGENTS.md（根 /w/a）〕')
  })

  test('范围与条件随材料一起走', () => {
    const scoped = renderProjectRulesBlock({
      documents: [{ ...doc('src/AGENTS.md', 'src 里先跑 check', '/w'), scope: '/w/src' }],
      problems: [],
    })
    expect(scoped?.body).toContain('〔src/AGENTS.md（根 /w · 管 /w/src）〕')

    const conditional = renderProjectRulesBlock({
      documents: [doc('.magic/rules/frontend.md', '只用函数组件', '/w', ['src/**'])],
      problems: [],
    })
    expect(conditional?.body).toContain('只在 src/** 上适用')

    const unconditional = renderProjectRulesBlock({
      documents: [doc('.magic/rules/style.md', '一律中文', '/w')],
      problems: [],
    })
    expect(unconditional?.body).not.toContain('适用')
  })

  test('choice 类冲突裁决不进模型材料，仅含 choice 时不出空标题，error 类进材料', () => {
    const base = buildSystemPrompt(PROMPT, { sections: renderCodingSections })
    const choiceOnly = load([], [{ path: '/w/.claude/rules/style.md', message: '同根同名：原生优先', kind: 'choice' }])
    expect(renderProjectRulesBlock(choiceOnly)).toBeUndefined()
    expect(withProjectRules(base, choiceOnly)).toBe(base)

    const block = renderProjectRulesBlock({
      documents: [doc('AGENTS.md', '甲的约定', '/w')],
      problems: [{ path: '/w/.claude/rules/style.md', message: '同根同名：原生优先', kind: 'choice' }],
    })
    expect(block?.body).not.toContain('同根同名')

    const withError = renderProjectRulesBlock({
      documents: [],
      problems: [{ path: '/w/.magic/rules/bad.md', message: '读不懂', kind: 'error' }],
    })
    expect(withError?.body).toContain('读不懂')
  })

  test('splitSystemPrompt 认得出 project-rules 块', () => {
    const prompt = withProjectRules(
      buildSystemPrompt(PROMPT, { sections: renderCodingSections }),
      load([doc('AGENTS.md', '甲的约定')]),
    )
    const blocks = splitSystemPrompt(prompt)
    expect(blocks.at(-1)?.id).toBe(PROJECT_RULES_BLOCK_ID)
    expect(blocks.at(-1)?.body).toContain('甲的约定')
    expect(blocks.at(-2)?.id).toBe('environment')
    expect(blocks.at(-2)?.body).not.toContain('甲的约定')
  })
})
