import type { BoardTask, BoardTaskIssue, BoardTaskValidationResult } from '@magic/protocol'

const MEMBER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function isValidMemberSlug(name: string): boolean {
  if (name === 'all' || name === 'coordinator') return false
  return MEMBER_SLUG_RE.test(name)
}

const MENTION_RE = /(?:^|[^a-zA-Z0-9._+-])@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g

export function parseBoardMentions(content: string): readonly string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const match of content.matchAll(MENTION_RE)) {
    const raw = match[1]?.toLowerCase()
    if (!raw || seen.has(raw)) continue
    seen.add(raw)
    result.push(raw)
  }
  return result
}

export function validateBoardTasks(
  tasks: readonly Pick<BoardTask, 'id' | 'title' | 'dependsOn'>[],
): BoardTaskValidationResult {
  const issues: BoardTaskIssue[] = []
  const byId = new Map<string, Pick<BoardTask, 'id' | 'title' | 'dependsOn'>>()

  for (const task of tasks) {
    const trimmedId = task.id.trim()
    if (trimmedId === '') {
      issues.push({ kind: 'missing-id', tasks: [task.id], message: '任务缺少非空 id' })
      continue
    }
    if (byId.has(trimmedId)) {
      issues.push({ kind: 'duplicate-id', tasks: [trimmedId], message: `任务 id 重复：${trimmedId}` })
    } else {
      byId.set(trimmedId, task)
    }
    if (task.title.trim() === '') {
      issues.push({ kind: 'empty-title', tasks: [trimmedId], message: `任务「${trimmedId}」标题为空` })
    }
  }

  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!byId.has(dep)) {
        issues.push({
          kind: 'missing-dependency',
          tasks: [task.id, dep],
          message: `任务「${task.id}」依赖的「${dep}」不存在`,
        })
      }
    }
  }

  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const reportedCycles = new Set<string>()

  const visit = (id: string): void => {
    const mark = state.get(id) ?? 0
    if (mark === 2) return
    if (mark === 1) {
      const idx = stack.indexOf(id)
      const cycleNodes = idx >= 0 ? stack.slice(idx) : [id]
      const key = [...cycleNodes].sort().join(',')
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key)
        issues.push({
          kind: 'cycle',
          tasks: cycleNodes,
          message: `任务依赖存在环：${[...cycleNodes, id].join(' -> ')}`,
        })
      }
      return
    }
    state.set(id, 1)
    stack.push(id)
    const node = byId.get(id)
    if (node !== undefined) {
      for (const dep of node.dependsOn) {
        if (byId.has(dep)) visit(dep)
      }
    }
    stack.pop()
    state.set(id, 2)
  }

  for (const id of byId.keys()) {
    if ((state.get(id) ?? 0) === 0) visit(id)
  }

  return issues.length === 0 ? { ok: true, issues: [] } : { ok: false, issues }
}
