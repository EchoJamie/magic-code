/** 装配公开入口：汇总导出装配契约、主装配函数与协作/信封辅助。 */
export type { EnvironmentVars } from './agent-assembly/session.ts'
export { createStamper } from './agent-assembly/events.ts'
export { workspaceOf } from '../state/observation.ts'
export * from './work-coordination-boundary.ts'
export type {
  AssembleOptions,
  Assembly,
  McpServerView,
  WorktreeArbitrator,
} from './types.ts'
export { assemble } from './assemble.ts'
