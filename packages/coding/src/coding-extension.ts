import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { GitContext, ToolCall } from '@magic/protocol'
import {
  CROSS_TREE_HINT_HOOK_ORDER,
  MECHANISM_WAIT_HOOK_ORDER,
  OUTPUT_CANCELED_BEFORE_RUN,
  OUTPUT_REJECTED,
  PERMISSION_GATE_HOOK_ORDER,
  type AgentHookRegistry,
  type CodingSessionPlugin,
  type EngineCodingExtension,
  type ProcessLedger,
  type WorkspaceIsolation,
} from '@magic/agent-core'
import { createBackgroundSession } from './background-session.ts'
import { isNoteToolName, ownNoteCall as createOwnNoteCall } from './note-sandbox.ts'
import type { BackgroundRuns, Sandbox } from './ports.ts'
import { renderBackgroundBlock } from './prompt/background.ts'
import { withProjectRules } from './prompt/rules.ts'
import { renderCodingSections } from './prompt/sections.ts'
import { renderWorktreeBlock } from './prompt/worktree.ts'
import { createBackgroundRuns, type BackgroundRegistry } from './resources/background.ts'
import { createMaterials } from './resources/materials.ts'
import { createProjectRules } from './resources/rules.ts'
import { createSandbox } from './resources/sandbox.ts'
import { createWorkspaceService } from './resources/workspace.ts'
import { readGitContext } from './resources/worktree/git-read.ts'
import { BACKGROUND_TOOL_NAME, defineBackgroundTools } from './tools/background-tools.ts'
import { createCodingToolExtension } from './tools/extension.ts'
import { EXEC_TOOL_NAME } from './tools/exec-tool.ts'
import { createPermissionGate } from './tools/gate/index.ts'
import { defineToolsetV1 } from './tools/toolset.ts'
import { WORKTREE_TOOL_NAME, defineWorktreeTools, type WorktreeToolHost } from './tools/worktree-tools.ts'

export type CodingExtensionOptions = {
  readonly shell?: string | undefined
  readonly ledger?: ProcessLedger | undefined
  readonly backgroundDir?: string | undefined
  readonly backgroundRuns?: BackgroundRegistry | undefined
  readonly executionId?: string | undefined
  readonly trashAvailable?: boolean | undefined
  readonly signal?: AbortSignal | undefined
  /** 后台任务停止/关闭等待上限毫秒数（默认 2000，单测可注入短超时）。 */
  readonly stopTimeoutMs?: number | undefined
}

function sessionBackgroundDir(baseDir: string, session: string): string {
  const safe = session.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'session'
  const suffix = createHash('sha256').update(session).digest('hex').slice(0, 12)
  return join(baseDir, `${safe}-${suffix}`)
}

function commandOnPath(name: string, env: Readonly<Record<string, string>> | undefined): boolean {
  const path = env?.['PATH'] ?? ''
  for (const dir of path.split(':')) {
    if (dir === '') continue
    try {
      accessSync(join(dir, name), constants.X_OK)
      return true
    } catch {
      // ignore missing/non-executable entries
    }
  }
  return false
}

const ABORTED = Symbol('aborted')

function combineSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return AbortSignal.any([a, b])
}

async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof ABORTED> {
  if (signal === undefined) return promise
  if (signal.aborted) return ABORTED

  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED)
    signal.addEventListener('abort', onAbort, { once: true })

    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function appendCrossTreeHint(raw: string, hint: string): string {
  if (raw === '') return hint
  const trimmed = raw.replace(/\n+$/, '')
  const lastBreak = trimmed.lastIndexOf('\n')
  const lastLine = lastBreak === -1 ? trimmed : trimmed.slice(lastBreak + 1)
  if (/^\[已转后台\s/.test(lastLine)) {
    const before = lastBreak === -1 ? '' : trimmed.slice(0, lastBreak)
    return before === '' ? `${hint}\n${lastLine}` : `${before}\n${hint}\n${lastLine}`
  }
  return `${raw}${raw.endsWith('\n') ? '' : '\n'}${hint}`
}

function refLabelOf(git: GitContext): string {
  return git.branch ?? (git.shortSha === undefined ? 'detached' : `@${git.shortSha}`)
}

function createWorktreeHost(
  session: string,
  workspacePrimaryRoot: string,
  sandbox: Sandbox,
  isolation: WorkspaceIsolation,
): WorktreeToolHost {
  return {
    currentSession: () => session,
    list: () =>
      isolation.list({
        session,
        primaryRoot: workspacePrimaryRoot,
        activeRoot: sandbox.activeRoot?.() ?? workspacePrimaryRoot,
      }),
    async create(input) {
      if (!isolation.create) return { ok: false, error: '当前运行环境不支持新建 worktree' }
      const res = await isolation.create({ session, primaryRoot: workspacePrimaryRoot, workRoot: session, ...input })
      if (res.ok && res.activeRoot !== undefined) sandbox.setActiveRoot?.(res.activeRoot)
      return res
    },
    async switchTo(input) {
      if (!isolation.switchTo) return { ok: false, error: '当前运行环境不支持切换 worktree' }
      const res = await isolation.switchTo({ session, primaryRoot: workspacePrimaryRoot, workRoot: session, ...input })
      if (res.ok && res.activeRoot !== undefined) sandbox.setActiveRoot?.(res.activeRoot)
      return res
    },
    async leave() {
      if (!isolation.leave) return { ok: false, error: '当前运行环境不支持离开 worktree' }
      const res = await isolation.leave({ session, primaryRoot: workspacePrimaryRoot, workRoot: session })
      if (res.ok) sandbox.setActiveRoot?.(res.activeRoot ?? null)
      return res
    },
    async remove(input) {
      if (!isolation.remove) return { ok: false, error: '当前运行环境不支持移除 worktree' }
      const res = await isolation.remove({
        session,
        primaryRoot: workspacePrimaryRoot,
        workRoot: session,
        target: input.target ?? sandbox.activeRoot?.() ?? workspacePrimaryRoot,
        ...(input.repo === undefined ? {} : { repo: input.repo }),
        ...(input.force === undefined ? {} : { force: input.force }),
        ...(input.forceExternal === undefined ? {} : { forceExternal: input.forceExternal }),
      })
      if (res.ok && res.activeRoot !== undefined) sandbox.setActiveRoot?.(res.activeRoot)
      return res
    },
  }
}

export function createCodingExtension(extOptions: CodingExtensionOptions = {}): EngineCodingExtension {
  return {
    workspace: {
      create: createWorkspaceService,
    },
    git: {
      readContext: readGitContext,
    },
    rules: {
      create: createProjectRules,
    },
    materials: {
      create: (opts) => createMaterials({ workspace: opts.workspace }),
    },
    knownToolNames: [
      ...defineToolsetV1().map((tool) => tool.spec.name),
      BACKGROUND_TOOL_NAME,
      WORKTREE_TOOL_NAME,
    ],
    mayAffectGitState: (toolName) => toolName === EXEC_TOOL_NAME,
    createSession(input): CodingSessionPlugin {
      const env = input.env
      const shell = extOptions.shell ?? env?.['SHELL']
      const sandbox = createSandbox({
        workspace: input.workspace,
        ...(env === undefined ? {} : { env }),
        ...(shell === undefined ? {} : { shell }),
        ...(extOptions.ledger === undefined ? {} : { ledger: extOptions.ledger }),
      })
      if (input.activeWorktreeRoot !== undefined && existsSync(input.activeWorktreeRoot)) {
        try { sandbox.setActiveRoot?.(input.activeWorktreeRoot) } catch { /* 继承路径失效时保持 Primary */ }
      }

      const gate = createPermissionGate({
        sink: input.sink,
        stamper: input.stamper,
        ...(input.now === undefined ? {} : { now: input.now }),
      })

      let closed = false
      let closePromise: Promise<void> | undefined
      const ownsRuns =
        input.enableBackground === true &&
        extOptions.backgroundRuns === undefined &&
        extOptions.backgroundDir !== undefined
      const runs =
        input.enableBackground !== true
          ? undefined
          : (extOptions.backgroundRuns ??
              (extOptions.backgroundDir === undefined
                ? undefined
                : createBackgroundRuns({
                    dir: sessionBackgroundDir(extOptions.backgroundDir, input.session),
                    workspace: input.workspace,
                    ...(env === undefined ? {} : { env }),
                    ...(shell === undefined ? {} : { shell }),
                    ...(extOptions.signal === undefined ? {} : { signal: extOptions.signal }),
                    ...(extOptions.ledger === undefined ? {} : { ledger: extOptions.ledger }),
                    ...(extOptions.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: extOptions.stopTimeoutMs }),
                    ...(input.now === undefined ? {} : { now: input.now }),
                  })))

      const bgSession =
        runs === undefined
          ? undefined
          : createBackgroundSession({
              runs,
              session: input.session,
              execution: extOptions.executionId ?? input.session,
              begin: () => () => undefined,
              stopped: () => closed || extOptions.signal?.aborted === true,
              changed: (view) => {
                input.backgroundStateChanged?.(view)
              },
              deliver: (finish, ref) => input.deliverBackground?.(finish, ref) ?? false,
            })

      const closeCodingSession = (): Promise<void> => {
        if (closePromise !== undefined) return closePromise
        closed = true
        closePromise = (
          bgSession !== undefined
            ? bgSession.close({ closeRegistry: ownsRuns })
            : ownsRuns
              ? (runs?.close?.() ?? Promise.resolve())
              : Promise.resolve()
        ).catch(() => undefined)
        return closePromise
      }

      const backgroundPort: BackgroundRuns | undefined = bgSession?.port
      const primaryRoot = input.workspace.defaultRoot()

      const crossTreeHint = (hintInput: { readonly tool: string; readonly targetPath?: string; readonly execCwd?: string }): string | undefined => {
        const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
        if (activeRoot === primaryRoot) return undefined
        const activeGit = readGitContext(activeRoot)
        if (activeGit === null) return undefined
        const probeDir =
          hintInput.tool === 'exec'
            ? hintInput.execCwd
            : hintInput.targetPath === undefined
              ? undefined
              : dirname(hintInput.targetPath)
        if (probeDir === undefined) return undefined
        const targetGit = readGitContext(probeDir)
        if (targetGit === null || targetGit.commonDir !== activeGit.commonDir || targetGit.worktreeRoot === activeGit.worktreeRoot) {
          return undefined
        }
        const prefix = hintInput.tool === 'exec' ? '本次命令工作目录位于' : '本次写入落在'
        return `[提示：${prefix}同仓另一工作树「${refLabelOf(targetGit)}」（${targetGit.worktreeRoot}），当前活跃 worktree 为「${refLabelOf(activeGit)}」。]`
      }

      const trashAvailable = extOptions.trashAvailable ?? commandOnPath('trash', env)
      const toolExtension = createCodingToolExtension({
        workspace: input.workspace,
        sandbox,
        gate,
        ...(input.notes === undefined ? {} : { notes: input.notes }),
        ...(backgroundPort === undefined ? {} : { background: backgroundPort }),
        ...(input.sudo === undefined ? {} : { sudoAuth: input.sudo }),
        ...(input.insertWake === undefined ? {} : { yieldToBackground: input.insertWake }),
        trashAvailable,
      })

      const worktreeTools =
        input.isolation === undefined
          ? []
          : defineWorktreeTools(
              createWorktreeHost(input.session, primaryRoot, sandbox, input.isolation),
              { readOnly: input.readonlyWorker === true || input.worktreeReadOnly === true },
            )

      const tools = [
        ...defineToolsetV1(),
        ...worktreeTools,
        ...(input.enableBackground === true && input.readonlyWorker !== true ? defineBackgroundTools() : []),
      ]

      const ownNoteCall: (call: ToolCall) => boolean =
        input.notes === undefined ? () => false : createOwnNoteCall(input.notes)

      const tailBlocks: (() => string | undefined)[] = []
      if (bgSession !== undefined) {
        tailBlocks.push(() => renderBackgroundBlock(bgSession.port.running())?.text)
      }
      if (input.isolation !== undefined) {
        const isolation = input.isolation
        tailBlocks.push(() => {
          const activeRoot = sandbox.activeRoot?.() ?? primaryRoot
          const git = readGitContext(activeRoot)
          return renderWorktreeBlock(isolation.promptInfo({ primaryRoot, activeRoot, git }))?.text
        })
      }

      return {
        tools,
        gate,
        toolExtension,
        ownNoteCall,
        isNoteTool: isNoteToolName,
        promptSections: renderCodingSections,
        formatRules: withProjectRules,
        tailBlocks,
        setActiveRoot: (root) => sandbox.setActiveRoot?.(root),
        ...(bgSession === undefined
          ? {}
          : {
              hasBackgroundWait: () => bgSession.port.running().length > 0,
              cancelBackgroundWait: () => bgSession.cancelWait(),
              stopBackground: (id) => bgSession.stop(id),
              asyncToolBackground: bgSession.asyncTools,
            }),
        registerHooks(hooks: AgentHookRegistry) {
          hooks.register('beforeToolCall', {
            id: 'coding.permission-gate',
            tier: 'builtin',
            order: PERMISSION_GATE_HOOK_ORDER,
            async run(ctx) {
              const signal = combineSignals(extOptions.signal, ctx.signal)
              const isAborted = (): boolean => signal?.aborted === true
              if (isAborted()) {
                return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN, meta: { aborted: true } }
              }
              const decision = await raceAbort(
                gate.decide(ctx.input.call, ctx.input.permissionContext, ctx.input.callRef, signal),
                signal,
              )
              if (decision === ABORTED || isAborted()) {
                return { action: 'stop', status: 'rejected', reason: OUTPUT_CANCELED_BEFORE_RUN, meta: { aborted: true } }
              }
              if (decision === 'reject') {
                return {
                  action: 'stop',
                  status: 'rejected',
                  reason: toolExtension.formatRefusal?.(ctx.input.call, ctx.input.permissionContext) ?? OUTPUT_REJECTED,
                }
              }
              return { action: 'continue' }
            },
          })

          hooks.register('afterToolCall', {
            id: 'coding.cross-tree-hint',
            tier: 'builtin',
            order: CROSS_TREE_HINT_HOOK_ORDER,
            run(ctx) {
              if (!ctx.result.ok) return { action: 'continue' }
              const { call, ownNote, targetPath } = ctx.input
              let hint: string | undefined
              if ((call.name === 'write' || call.name === 'edit') && !ownNote && targetPath !== undefined) {
                hint = crossTreeHint({ tool: call.name, targetPath })
              } else if (call.name === 'exec') {
                const execCwd = sandbox.sessionCwd?.()
                hint = crossTreeHint(execCwd === undefined ? { tool: 'exec' } : { tool: 'exec', execCwd })
              }
              if (hint === undefined || hint === '') return { action: 'continue' }
              const output = appendCrossTreeHint(ctx.result.output, hint)
              return { action: 'continue', result: { ...ctx.result, output } }
            },
          })

          hooks.register('beforeModelCall', {
            id: 'coding.tail-blocks',
            tier: 'builtin',
            order: -100,
            run(ctx) {
              const extra: string[] = []
              for (const render of tailBlocks) {
                const block = render()
                if (block !== undefined && block !== '') extra.push(block)
              }
              if (extra.length === 0) return { action: 'continue' }
              return { action: 'continue', result: [...ctx.result, ...extra] }
            },
          })

          hooks.register('beforeIdle', {
            id: 'coding.background-wait',
            tier: 'builtin',
            order: MECHANISM_WAIT_HOOK_ORDER,
            run() {
              if (bgSession !== undefined && bgSession.port.running().length > 0) {
                return { action: 'stop', status: 'rejected', reason: 'background-wait' }
              }
              return { action: 'continue' }
            },
          })

          hooks.register('onSessionClose', {
            id: 'coding.session-close',
            tier: 'builtin',
            once: true,
            run() {
              return closeCodingSession()
            },
          })
        },
        close() {
          return closeCodingSession()
        },
      }
    },
  }
}
