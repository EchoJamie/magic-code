import type { ResumeResolution } from '../scheduling/run-wire.ts'

export const ARCHIVED_NOTE = '会话已归档，请在会话管理或 /resume 的已归档列表中恢复'

export function resumeLineText(resolution: ResumeResolution): string | undefined {
  switch (resolution.status) {
    case 'missing':
      return `没有这条会话：${resolution.query} —— 已为你开启全新会话（未复用该输入作为会话 ID），可直接开始对话或使用 /resume 选取历史会话。`
    case 'ambiguous':
      return `前缀 ${resolution.query} 匹配到多条会话，已回退开启全新会话；请补长前缀或使用 /resume 选取：${resolution.candidates.map((c) => `${c.origin?.nodeName ? `[${c.origin.nodeName}] ` : ''}${c.id.slice(0, 8)}${c.title ? `（${c.title}）` : ''}`).join(' · ')}`
    case 'archived':
      return `${ARCHIVED_NOTE}；已为你开启全新会话。`
    case 'matched':
      return undefined
  }
}

export function mcpNoticesOf(
  rows: readonly {
    readonly server: string
    readonly state: { readonly status: string; readonly reason?: string | undefined }
    readonly rejected: number
  }[],
): readonly string[] {
  const said: string[] = []

  for (const row of rows) {
    if (row.state.status !== 'unavailable') continue
    said.push(
      `外部工具服务器「${row.server}」连不上：${row.state.reason ?? '未说缘由'}` +
        '——本次它的工具不可用（内置工具不受影响）',
    )
  }
  for (const row of rows) {
    if (row.rejected === 0) continue
    said.push(
      `外部工具服务器「${row.server}」有 ${row.rejected} 件工具没能收下` +
        '——名字不合规或与同台重名（magic doctor 看缘由）',
    )
  }

  return said
}
