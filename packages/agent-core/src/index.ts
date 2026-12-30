// —— 核心端口与编码扩展契约 ——

export * from './ports.ts'
export * from './yield-wait.ts'
export * from './coding-ports.ts'
export * from './path-safety.ts'
export * from './hooks/index.ts'

// —— 通用资源域（进程 · 笔记 · 技能 · 网络 · 图像） ——

export {
  PROCESS_START_TOLERANCE_MS,
  createProcessLedger,
  groupAlive,
  reapOwned,
  sameProcess,
  signalGroup,
  startTimeOf,
} from './resources/groups.ts'
export type { ReapOutcome, ReapTarget, ReapTimes } from './resources/groups.ts'

export { spawnOwned } from './resources/process.ts'
export { createBunProcessPort } from './resources/process-port.ts'

export {
  checkImageIntact,
  looksLikeImageName,
  sniffImage,
} from './resources/images.ts'
export type { ImageIntact, SniffedImage } from './resources/images.ts'

export { createWorkingNotes, normalizeNotePath, noteDirectory } from './resources/notes.ts'

export { createSkills } from './resources/skills.ts'
export type { SkillsOptions } from './resources/skills.ts'

export {
  DEEPSEEK_WEB_HOST,
  DEEPSEEK_WEB_ORIGIN,
  WEB_CACHE_TTL_MS,
  WEB_FETCH_MAX_URL_CHARS,
  WEB_FETCH_TIMEOUT_MS,
  WEB_SCHEMES,
  WEB_SERVICE_HOST,
  createWebSource,
  searchReceiptOf,
  webTargetOf,
} from './resources/web.ts'
export type {
  SearchItem,
  SearchReceiptInput,
  WebSourceOptions,
  WebTarget,
  WebTargetRefusal,
} from './resources/web.ts'

// —— 模型域 ——

export type {
  ModelCallResult,
  ModelError,
  ModelGateway as RichModelGateway,
  ModelStream as RichModelStream,
  ModelStreamOptions,
} from './model/call.ts'
export type { ModelCallContext, ModelMiddleware } from './model/middleware.ts'
export { applyEventMiddleware, applyRequestMiddleware } from './model/middleware.ts'
export { MissingApiKeyError, createModelGateway, resolveApiKey } from './model/gateway.ts'
export type { ModelGatewayOptions } from './model/gateway.ts'
export { createPageDistiller } from './model/distill.ts'
export type { PageDistillerOptions } from './model/distill.ts'
export type { FetchLike } from './model/ai-sdk.ts'
export { BTW_INSTRUCTION_MARKER, MAX_COMPLETION_TOKENS } from './model/ai-sdk.ts'
export { createModelRegistry, effectiveReasoningSupportOf, selectModel } from './model/index.ts'
export type {
  ModelRegistry,
  ModelRegistryOptions,
  ModelSelection,
  ModelSwitchResult,
  ProviderEntry,
} from './model/index.ts'
export {
  MODEL_INFO_FAILURE_COOLDOWN_MS,
  MODEL_INFO_TTL_MS,
  MODELS_DEV_TTL_MS,
  MODELS_DEV_URL,
  PROTOCOLS,
  authOf,
  createModelInfoService,
  modelSpecOf,
  modelsDevMatchOf,
  parseModelsDev,
  resolveConnection,
  resolveModelSource,
  searchModelsDev,
  vendorCatalog,
} from './model/index.ts'
export type {
  ModelConnection,
  ModelInfoService,
  ModelInfoServiceOptions,
  ModelsDevResource,
  ModelsDevSnapshot,
} from './model/index.ts'
export {
  classifyModelError,
  describeModelError,
  isAbortError,
  modelCallEnd,
  modelCallStart,
  modelDelta,
  modelErrorEvent,
  modelUsage,
  redactSecrets,
} from './model/index.ts'
export { DEFAULT_RETRY_POLICY } from './model/retry.ts'
export type { RetryPolicy, Sleeper } from './model/retry.ts'

// —— MCP 客户端适配器 ——

export * from './mcp/index.ts'

// —— 通用工具运行时与 7 个通用工具 ——

export { createRegistry, defineTool } from './tools/registry.ts'
export type {
  ToolAccessPolicy,
  ToolBackgroundablePolicy,
  ToolDefinition,
  ToolRegistry,
  ToolRunContext,
  ToolRunResult,
} from './tools/registry.ts'
export type {
  PreparedToolCall,
  ToolExecutionHookContext,
  ToolInvokeOptions,
  ToolRuntimeExtension,
  ToolRuntimeOptions,
} from './tools/runtime.ts'
export { createToolRuntime } from './tools/dispatch.ts'
export { reasonOf, refused } from './tools/toolkit.ts'
export { isText, receivedKeysOf } from './tools/args.ts'
export { BLOB_THRESHOLD_BYTES, byteLength, toContent } from './tools/blobs.ts'
export { toolCallEvent, toolOutputDeltaEvent, toolResultEvent } from './tools/events.ts'
export {
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_INVALID_ARGS,
  OUTPUT_REJECTED,
  agentFailedOutput,
  crashedOutput,
  detachedToolOutput,
  externalCanceledOutput,
  externalEmptyOutput,
  externalFailedOutput,
  externalNotSentOutput,
  externalPartNote,
  externalRefusedOutput,
  historyReadFailedOutput,
  skillReadFailedOutput,
  unknownToolOutput,
} from './tools/messages.ts'
export { defineSkillTool } from './tools/skill-tool.ts'
export { PLAN_TOOL_NAMES, definePlanTools } from './tools/plan-tools.ts'
export { AGENT_TOOL_NAMES, defineAgentTools } from './tools/agent-tools.ts'
export type { AgentToolsOptions } from './tools/agent-tools.ts'
export { SCHEDULE_TOOL_NAME, SCHEDULE_TOOL_NAMES, defineScheduleTool } from './tools/schedule-tools.ts'
export type {
  ScheduleToolHost,
  ScheduleToolInspection,
  ScheduleToolMutation,
  ScheduleToolMutationResult,
  ScheduleToolOptions,
} from './tools/schedule-tools.ts'
export { defineWebFetchTool } from './tools/web-fetch-tool.ts'
export type { WebFetchDeps, WebServiceRef } from './tools/web-fetch-tool.ts'
export {
  WEB_SEARCH_MAX_QUERY_CHARS,
  WEB_SEARCH_PARAMETERS,
  WEB_SEARCH_SPEC,
  defineWebSearchTool,
} from './tools/web-search-tool.ts'
export type { WebSearchDeps } from './tools/web-search-tool.ts'
export { defineMcpTools } from './tools/mcp-tools.ts'

// —— 协作与角色解析 ——

export { isValidMemberSlug, parseBoardMentions, validateBoardTasks } from './collaboration/helpers.ts'
export { WORKER_CORE_TOOLS, resolveAgentProfile } from './collaboration/profile.ts'
export type { AgentProfile, AgentProfileKind, ToolVisibilityContext } from './collaboration/profile.ts'
export { createCollaborationBoundary } from './collaboration/boundary.ts'
export type { CollaborationBoundaryHandle } from './collaboration/boundary.ts'

// —— 对话核心域 ——

export {
  PREVIEW_LIMIT,
  bindSessionReferences,
  createConversationService,
  createConversationSession,
  createMaterialReader,
  createPlanReader,
  expandDisplayEntry,
  materialTextOf,
  materializeInputImages,
  readSessionCatalog,
  readSessionDisplayHistory,
  readSessionImageExport,
  stripInputImageData,
  substantiveEntries,
  summarize,
} from './conversation/index.ts'
export type {
  BtwAskRequest,
  CollaborationBoundary,
  ContextPolicy,
  ConversationDeps,
  ConversationSession,
  MainLiveSnapshot,
  PromptBlock,
  PromptSection,
  PromptVars,
  RebuildReport,
  SessionHost,
  SessionHostDeps,
  SessionInstance,
} from './conversation/index.ts'
export {
  BACKGROUND_BLOCK_ID,
  BACKGROUND_HEADING,
  BLOCK_SEPARATOR,
  ENVIRONMENT_BLOCK_ID,
  ENVIRONMENT_HEADING,
  PROJECT_RULES_BLOCK_ID,
  PROJECT_RULES_HEADING,
  PROMPT_RUNTIME_VARS,
  PROMPT_SECTIONS,
  PromptVarsError,
  SKILLS_BLOCK_ID,
  SKILLS_HEADING,
  WORKTREE_BLOCK_ID,
  WORKTREE_HEADING,
  buildPromptBlocks,
  buildSystemPrompt,
  renderSections,
  renderSkillsBlock,
  sectionHeading,
  splitSystemPrompt,
  withSkillsCatalog,
} from './conversation/prompt/index.ts'
export type { PromptAssemblyOptions, PromptBlockId, PromptRuntimeVar, PromptSectionId } from './conversation/prompt/index.ts'
export { COLLABORATION_HINT, collaborationPrompt } from './conversation/work-coordination.ts'
export { DEFAULT_CONTEXT_POLICY } from './conversation/policy.ts'
