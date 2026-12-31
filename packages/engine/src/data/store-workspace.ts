/**
 * 记录库工作区聚合门面：最近使用工作区统计，以及按工作区口径的跨会话裁决历史累计。
 */

import type { Database } from 'bun:sqlite'
import type { DecisionHistory, EventDataOf } from '@magic/protocol'
import {
  ENTRIES_TABLE,
  EVENTS_TABLE,
  SESSIONS_TABLE,
  SESSION_WORKSPACE_COLUMN,
} from './schema.ts'
import { parseWorkspace } from './store-helpers.ts'

export type RecentWorkspace = {
  readonly path: string
  readonly lastUsedAt: number
  readonly sessionCount: number
}

export type WorkspaceStore = {
  listRecentWorkspaces(limit?: number): readonly RecentWorkspace[]
  decisionHistory(workspace?: readonly string[]): DecisionHistory
}

export function createWorkspaceStore(db: Database, workspaceColumn: string): WorkspaceStore {
  const selectRecentWorkspaces = db.query<{ workspace: string; at: number }, []>(
    `SELECT s.${SESSION_WORKSPACE_COLUMN} AS workspace,
            COALESCE((SELECT MAX(e.at) FROM ${ENTRIES_TABLE} e WHERE e.session=s.id), s.at) AS at
       FROM ${SESSIONS_TABLE} s
      WHERE s.${SESSION_WORKSPACE_COLUMN} IS NOT NULL AND s.kind = 'user'
      ORDER BY at DESC`,
  )
  // 历史裁决口径：仅统计 `kind = 'tool.decision'` 且归属到目标工作区的会话（归属缺席的不纳入）。
  const selectDecisions = db.query<{ data: string }, [string]>(
    `SELECT data FROM ${EVENTS_TABLE}
      WHERE kind = 'tool.decision'
        AND session IN (SELECT id FROM ${SESSIONS_TABLE} WHERE ${SESSION_WORKSPACE_COLUMN} = ?)`,
  )

  return {
    listRecentWorkspaces(limit = 20) {
      if (limit <= 0) return []
      const byPath = new Map<string, { lastUsedAt: number; sessionCount: number }>()
      for (const row of selectRecentWorkspaces.all()) {
        let roots: readonly string[]
        try {
          roots = parseWorkspace(row.workspace)
        } catch {
          continue
        }
        if (!Array.isArray(roots) || typeof roots[0] !== 'string' || roots[0].trim() === '') continue
        const primary = roots[0]
        const existing = byPath.get(primary)
        if (existing === undefined) {
          byPath.set(primary, { lastUsedAt: row.at, sessionCount: 1 })
        } else {
          existing.sessionCount += 1
          if (row.at > existing.lastUsedAt) existing.lastUsedAt = row.at
        }
      }
      return [...byPath.entries()]
        .map(([path, info]) => ({ path, lastUsedAt: info.lastUsedAt, sessionCount: info.sessionCount }))
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.path.localeCompare(b.path))
        .slice(0, limit)
    },

    /**
     * 跨会话裁决历史累计：`auto`（未问放行）与 `kernel`（未问拒绝）必须分开计数，
     * 避免把硬拦拒绝误读为自动放行；需人工确认的数量等于 `total - auto - kernel`。
     */
    decisionHistory(workspace) {
      let total = 0
      let auto = 0
      let kernel = 0

      const scope = workspace === undefined ? workspaceColumn : JSON.stringify(workspace)
      for (const row of selectDecisions.all(scope)) {
        const data = JSON.parse(row.data) as EventDataOf['tool.decision']
        total += 1
        if (data.decider === 'auto') auto += 1
        if (data.decider === 'kernel') kernel += 1
      }

      return { total, auto, kernel }
    },
  }
}
