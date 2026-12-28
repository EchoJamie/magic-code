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
  runInsightsOverview,
  runInsightsTrace,
  runInsightsEntry,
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
  InsightsOverviewOptions,
  InsightsTraceOptions,
  InsightsEntryOptions,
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
  type AgentProfile,
  type AgentProfileKind,
  type ToolVisibilityContext,
} from './assembly/agent-assembly/factory.ts'

export * from './state/paths.ts'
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
export * from './actions/index.ts'
export * from './state/work-environment.ts'
export * from './host/login-environment.ts'
export * from './host/diagnostic-log.ts'
export * from './state/model-cache.ts'
export * from './state/cache-access.ts'
export * from './state/models-dev-resource.ts'
export * from './state/agent-models.ts'
export * from './state/settings.ts'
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
} from './state/observation.ts'
export type { ModelCatalogReader, ObservationContext } from './state/observation.ts'
export * from './state/diagnostics.ts'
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
export * from './host/manager/hooks.ts'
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
export { companionSettings } from './state/companion-settings.ts'
