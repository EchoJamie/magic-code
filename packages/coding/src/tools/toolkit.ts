import type { JsonSchema, ToolSetRow, ToolSpec } from '@magic/protocol'
import { reasonOf, refused } from '@magic/agent-core'
import { TOOLSET_V1 } from '../ports.ts'

export { reasonOf, refused }

export function rowOf(name: string): ToolSetRow {
  const row = TOOLSET_V1.find((candidate) => candidate.name === name)
  if (row === undefined) {
    throw new Error(`工具集 v1 表里没有 ${name}`)
  }
  return row
}

export function specFromRow(name: string, parameters: JsonSchema): ToolSpec {
  const row = rowOf(name)
  return {
    name: row.name,
    summary: row.summary,
    parameters,
    danger: row.danger,
    ...(row.readOnly === true ? { readOnly: true } : {}),
  }
}
