/**
 * `/wt` 记录区格式化输出（§8.2）。
 */
import type { EventDataOf, WorktreeView } from '@magic/contracts'

export const WORKTREE_TITLE = '工作区与 Worktree'

function statusTagOf(wt: WorktreeView): string {
  if (wt.isCurrent) return '[当前]'
  if (wt.ownerWorkRoot !== null) return `[占用: ${wt.ownerWorkRoot}]`
  return '[空闲]'
}

function originTagOf(wt: WorktreeView): string {
  if (wt.isMain) return '主树'
  return wt.managed ? '托管' : '外部'
}

export function formatWorktreeCatalog(data: EventDataOf['worktree.catalog']): readonly string[] {
  const lines: string[] = [
    `项目：${data.projectName} · Primary：${data.primaryRoot}`,
    `当前活跃：${data.activeRoot}`,
  ]
  if (data.repos.length === 0) {
    lines.push('未发现 Git 仓库。')
    return lines
  }
  for (const repo of data.repos) {
    const ref = repo.branch ?? (repo.shortSha === undefined ? 'detached' : `@${repo.shortSha}`)
    lines.push(`${repo.repoName}（${ref}）：`)
    const entries = data.worktrees.filter(w => w.repoCommonDir === repo.commonDir)
    if (entries.length === 0) {
      lines.push('  （无 worktree 记录）')
      continue
    }
    for (const wt of entries) {
      const wtRef = wt.branch ?? (wt.shortSha === undefined ? 'detached' : `@${wt.shortSha}`)
      lines.push(`  ${statusTagOf(wt)} · ${wt.alias} · ${wtRef} · ${wt.path} · (${originTagOf(wt)})`)
    }
  }
  return lines
}
