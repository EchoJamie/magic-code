export { BuiltinHookViolationError } from './types.ts'
export type {
  HookContext,
  HookDiagnostic,
  HookDiagnosticCode,
  HookHandle,
  HookOutcome,
  HookPointSpec,
  HookRegistration,
  HookRegistry,
  HookRegistryOptions,
  HookRejection,
  HookRunInit,
  HookStatus,
  HookTier,
  HookTraceEntry,
  HookTraceOutcome,
  HookValidationResult,
} from './types.ts'

export {
  createHookRegistry,
  deepFreezeClone,
  isPlainObject,
  resolveTurnOrigin,
  runHookChain,
  runHookChainSync,
} from './chain.ts'

export {
  AGENT_HOOK_SPECS,
  BUSINESS_ALLOWED_HOOK_ORDER,
  COORDINATION_TOOL_HOOK_ORDER,
  CROSS_TREE_HINT_HOOK_ORDER,
  MECHANISM_WAIT_HOOK_ORDER,
  PERMISSION_GATE_HOOK_ORDER,
  RULES_PREFLIGHT_HOOK_ORDER,
  createAgentHooks,
} from './agent-points.ts'
export type {
  AgentHookPointMap,
  AgentHookPointName,
  AgentHookRegistry,
  ToolCallOverride,
} from './agent-points.ts'
