export { createFauxGateway, FAUX_MODEL, FauxScriptExhaustedError } from './gateway.ts'
export type { FauxGateway, FauxGatewayOptions, FauxResult, FauxStream } from './gateway.ts'

export { argsJsonOf, toPieces } from './script.ts'
export type { FauxText, FauxToolCall, FauxTurn } from './script.ts'

export { DEFAULT_TEST_SESSION, FIXED_AT, makeTestStamper } from './stamper.ts'
export type { TestStamper, TestStamperOptions } from './stamper.ts'

export { makeFauxRecords } from './stubs/records.ts'
export type { FauxRecords, FauxRecordsOptions } from './stubs/records.ts'

export { makeFauxSandbox } from './stubs/sandbox.ts'
export type { FauxExecScript, FauxSandbox, FauxSandboxOptions } from './stubs/sandbox.ts'

export { makeFauxToolRuntime } from './stubs/tools.ts'
export type {
  FauxToolHandler,
  FauxToolHandlerResult,
  FauxToolRuntime,
  FauxToolRuntimeOptions,
} from './stubs/tools.ts'

export { makeFauxPermissionGate } from './stubs/permission.ts'
export type {
  FauxDecider,
  FauxPermissionGate,
  FauxPermissionGateOptions,
  FauxPermissionRequest,
} from './stubs/permission.ts'

export { makeFauxSink } from './stubs/sink.ts'
export type { FauxSink } from './stubs/sink.ts'

export { makeFauxWorkspace } from './stubs/workspace.ts'
export type { FauxWorkspace, FauxWorkspaceOptions } from './stubs/workspace.ts'

export { drainStream } from './drain.ts'
export type { DrainableStream } from './drain.ts'
