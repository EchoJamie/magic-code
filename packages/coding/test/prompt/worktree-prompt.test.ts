import { describe, expect, test } from 'bun:test'
import { ENVIRONMENT_BLOCK_ID, PROMPT_SECTIONS, WORKTREE_BLOCK_ID, WORKTREE_HEADING, buildSystemPrompt, splitSystemPrompt } from '@magic/agent-core'
import { withWorktreeContext } from '@magic/coding'
import type { PromptVars } from '@magic/agent-core'

const VARS: PromptVars = { cwd: '/ws/magic', shell: '/bin/zsh', platform: 'darwin', date: '2026-12-01' }

describe('prompt/worktree · 动态工作树尾块', () => {
  test('已挂载 worktree 时追加 WORKTREE_BLOCK_ID，含 Primary 与当前工作树，静态前缀字节不变', () => {
    const base = buildSystemPrompt(VARS)
    const prompt = withWorktreeContext(base, {
      primaryRoot: '/ws/magic',
      activeRoot: '/magic/worktrees/magic-12345678/feat-a',
      alias: 'feat-a',
      managed: true,
      git: {
        root: '/magic/worktrees/magic-12345678/feat-a',
        worktreeRoot: '/magic/worktrees/magic-12345678/feat-a',
        commonDir: '/ws/magic/.git',
        repoName: 'magic',
        branch: 'feat/a',
        isWorktree: true,
        isSubmodule: false,
      },
    })

    expect(prompt.startsWith(base)).toBe(true)
    expect(prompt).toContain(WORKTREE_HEADING)
    expect(prompt).toContain('主工作区（Primary）：/ws/magic')
    expect(prompt).toContain('分支 feat/a')
    expect(prompt).toContain('前文规划阶段引用的主工作区绝对路径仅作只读参考')

    const blocks = splitSystemPrompt(prompt)
    expect(blocks.map(b => b.id)).toEqual([...PROMPT_SECTIONS, ENVIRONMENT_BLOCK_ID, WORKTREE_BLOCK_ID])
  })

  test('单 Git 仓主树未挂 worktree 时注入极简一行', () => {
    const base = buildSystemPrompt(VARS)
    const prompt = withWorktreeContext(base, {
      primaryRoot: '/ws/magic',
      activeRoot: '/ws/magic',
      git: {
        root: '/ws/magic',
        worktreeRoot: '/ws/magic',
        commonDir: '/ws/magic/.git',
        repoName: 'magic',
        branch: 'main',
        isWorktree: false,
        isSubmodule: false,
      },
    })

    expect(prompt).toContain(`${WORKTREE_HEADING}\n- 当前目录：/ws/magic（仓库 magic · 分支 main）`)
  })

  test('非 Git 父目录工作区且未挂 worktree 时不注入空块', () => {
    const base = buildSystemPrompt(VARS)
    const prompt = withWorktreeContext(base, {
      primaryRoot: '/ws/multi',
      activeRoot: '/ws/multi',
      git: null,
    })

    expect(prompt).toBe(base)
    expect(prompt).not.toContain(WORKTREE_HEADING)
  })
})
