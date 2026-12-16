/**
 * **当前工作树**动态尾块（`WORKTREE_BLOCK_ID`）——每请求现取，不破坏 Prompt Cache 静态前缀。
 *
 * 出处：`docs/worktree与项目工作区方案.md` §6.4：
 * - 已挂载 worktree 时，明确给出 Primary Workspace、当前工作树路径/仓库/分支，并说明相对基准已切换；
 * - 未挂载 worktree 但 Primary 自身为单 Git 仓时，仅注入极简一行当前目录与分支；
 * - 非 Git 父目录工作区且未挂载 worktree 时，不注空话，原样返回。
 */
import type { GitContext, WorktreePromptInfo } from '@magic/contracts'
import { BLOCK_SEPARATOR, WORKTREE_BLOCK_ID, WORKTREE_HEADING } from './assembly.ts'
import type { PromptBlock } from './assembly.ts'

function refLabel(git: GitContext): string {
  if (git.branch !== null) return git.branch
  return git.shortSha === undefined ? 'detached' : `@${git.shortSha}`
}

export function renderWorktreeBlock(info: WorktreePromptInfo | undefined): PromptBlock | undefined {
  if (info === undefined) return undefined

  if (info.activeRoot !== info.primaryRoot) {
    const label = info.git === null
      ? info.activeRoot
      : `${info.activeRoot}（仓库 ${info.git.repoName} · 分支 ${refLabel(info.git)}${info.alias ? ` · 别名 ${info.alias}` : ''}）`
    const body = [
      `- 主工作区（Primary）：${info.primaryRoot}`,
      `- 当前工作树：${label}`,
      '- 说明：文件工具与 exec 的默认相对路径基准已切换至此工作树根目录；前文规划阶段引用的主工作区绝对路径仅作只读参考。',
    ].join('\n')
    return {
      id: WORKTREE_BLOCK_ID,
      heading: WORKTREE_HEADING,
      body,
      text: `${WORKTREE_HEADING}\n${body}`,
    }
  }

  if (info.git !== null) {
    const body = `- 当前目录：${info.activeRoot}（仓库 ${info.git.repoName} · 分支 ${refLabel(info.git)}）`
    return {
      id: WORKTREE_BLOCK_ID,
      heading: WORKTREE_HEADING,
      body,
      text: `${WORKTREE_HEADING}\n${body}`,
    }
  }

  return undefined
}

/** 将当前工作树信息块附加在动态尾部；无需展示时原样返回。 */
export function withWorktreeContext(base: string, info: WorktreePromptInfo | undefined): string {
  const block = renderWorktreeBlock(info)
  return block === undefined ? base : `${base}${BLOCK_SEPARATOR}${block.text}`
}
