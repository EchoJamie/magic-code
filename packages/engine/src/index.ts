/**
 * `@magic/engine` —— Magic 通用后台服务底座（zero dependency on `@magic/coding`）。
 */

export * from './coding-defaults.ts'

export {
  createRecordsStore,
  prepareRecordsDir,
  readSessionSummary,
  DATABASE_FILE,
  SCHEMA_VERSION,
  createRunRecords,
  isToolCallEntry,
  isToolResultEntry,
  scanForRecovery,
  readRunsAt,
  replaceRunsAt,
  createWorktreeStore,
} from './data/index.ts'
export type {
  RecordsStore,
  RecordsStoreOptions,
  AttentionStore,
  RunRecord as DataRunRecord,
  RunRecords,
  RunJournalEntry,
  RunState,
  ToolCallEntry,
  ToolResultEntry,
  InFlightCall,
  RecoveryScan,
  ScanInput,
  WorktreeStore,
} from './data/index.ts'

export * from './state/index.ts'
export * from './transport/index.ts'

export {
  assemble,
  createStamper,
  workspaceOf,
  createCollaborationBoundary,
} from './assembly/index.ts'
export type {
  AssembleOptions,
  Assembly,
  EnvironmentVars,
  McpServerView,
  WorktreeArbitrator,
  CollaborationBoundaryHandle,
} from './assembly/index.ts'
export {
  resolveAgentProfile,
  WORKER_CORE_TOOLS,
  WORKER_FORBIDDEN_TOOLS,
  COORDINATOR_ONLY_TOOL_NAMES,
  READONLY_WORKER_TOOL_NAMES,
  type AgentProfile,
  type AgentProfileKind,
  type ToolVisibilityContext,
} from './assembly/agent-assembly/factory.ts'

export * from './host/paths.ts'
export * from './host/facts.ts'
export * from './host/engine-state.ts'
export * from './host/memory.ts'
export * from './host/native-projection.ts'
export * from './host/notices.ts'
export * from './host/work-coordination-native.ts'
export * from './host/wire.ts'
export * from './host/control-plane.ts'
export * from './host/sudo-auth.ts'
export * from './host/reclaim.ts'
export * from './host/run-store.ts'
export * from './host/actions/index.ts'
export * from './host/work-environment.ts'
export * from './host/login-environment.ts'
export * from './host/diagnostic-log.ts'
export * from './host/model-cache.ts'
export * from './host/cache-access.ts'
export * from './host/models-dev-resource.ts'
export * from './host/agent-models.ts'
export * from './host/settings.ts'
export * from './host/components.ts'
export {
  modelCatalogRows,
  modelCatalog,
  providerCatalog,
  skillsCatalog,
  pathsCatalog,
  query,
  readModelCatalog,
  mcpCatalog,
  mcpNoticesOf,
  noModelAdvice,
  noModelRefusal,
  providerRemovedNote,
  noticesOf,
} from './host/observation.ts'
export type { ModelCatalogReader, ObservationContext } from './host/observation.ts'
export * from './host/diagnostics.ts'
export * from './host/native-server.ts'
export * from './host/session-management.ts'
export * from './host/work-coordination.ts'
export * from './host/connections.ts'
export * from './host/engine-call.ts'
export * from './host/executor.ts'
export * from './host/executor-process.ts'
export * from './host/executor-control.ts'
export * from './host/engine-service.ts'
export * from './host/host-runtime.ts'
export * from './host/launch.ts'
export { startManager } from './host/manager.ts'
export type { Manager, ManagerOptions, StartResult } from './host/manager.ts'
export * from './host/stopping.ts'
export * from './host/runtime-launch.ts'
export * from './host/compact.ts'
export * from './host/cluster.ts'
export * from './host/cluster-router.ts'
export * from './host/work-context.ts'
export * from './host/cluster-observer.ts'
export * from './host/remote-works.ts'
export * from './host/cluster-bridge.ts'
export * from './host/cluster-gateway.ts'
