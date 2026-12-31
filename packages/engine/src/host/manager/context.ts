/**
 * Engine Manager 上下文契约入口。
 *
 * 完整 `ManagerContext` 由 `context-slices.ts` 中的 14 个内聚领域/能力切片交叉组合而成；
 * 仅装配入口（`manager.ts` / `context-factory.ts`）与外部桥接层（`cluster-bridge.ts`）持有完整视图，
 * 内部各 `manager/*.ts` 子模块均只声明并接收各自实际用到的窄切片。
 */
export {
  RUNS_PUSH_MS,
  RUNS_SAVE_MS,
  type Manager,
  type ManagerMcpHost,
  type ManagerOptions,
  type NativeSessionsQuery,
  type SpawnInput,
  type StartResult,
} from './context-types.ts'

export type {
  Btw,
  Cluster,
  Collaboration,
  CollaborationInputBinding,
  Compactions,
  Connections,
  Control,
  ManagerClusterSlice,
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerConfigurationState,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntime,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
  ManagerTimersSlice,
  Native,
  PendingQuestionRequest,
  RunStops,
  Sessions,
  StopContentRecord,
  Store,
} from './context-slices.ts'

import type {
  ManagerClusterSlice,
  ManagerCollaborationSlice,
  ManagerCommandsCapabilities,
  ManagerConnectionsSlice,
  ManagerExecutorsSlice,
  ManagerLifecycleCapabilities,
  ManagerMcpSlice,
  ManagerNativeConfigSlice,
  ManagerNoticesCapabilities,
  ManagerPlacementCapabilities,
  ManagerProjectionCapabilities,
  ManagerRuntimeDepsSlice,
  ManagerStoppingSlice,
  ManagerTimersSlice,
} from './context-slices.ts'

/** 完整管理者上下文：14 个内聚领域与能力切片的联合立面（共享同一实时可变底层实例）。 */
export type ManagerContext =
  & ManagerRuntimeDepsSlice
  & ManagerConnectionsSlice
  & ManagerExecutorsSlice
  & ManagerMcpSlice
  & ManagerCollaborationSlice
  & ManagerClusterSlice
  & ManagerNativeConfigSlice
  & ManagerStoppingSlice
  & ManagerTimersSlice
  & ManagerProjectionCapabilities
  & ManagerNoticesCapabilities
  & ManagerPlacementCapabilities
  & ManagerCommandsCapabilities
  & ManagerLifecycleCapabilities
