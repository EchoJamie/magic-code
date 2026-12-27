import type { WaitYieldTrigger } from '@magic/agent-core'
import type {
  BackgroundFinish,
  BackgroundRunning,
  BackgroundStart,
  BackgroundStop,
  BackgroundWait,
  ExecResult,
  GitContext,
  ListEntry,
  MatchHit,
  MatchOptions,
  NotePage,
  OutputDelta,
  ProjectRecord,
  ReadResult,
  ReadWindow,
  ResolvedPath,
  SessionId,
  SudoAuthResult,
  ToolSetRow,
  WorktreeCreateInput,
  WorktreeLeaveInput,
  WorktreeListResult,
  WorktreeMutationResult,
  WorktreeOperation,
  WorktreeOperationReply,
  WorktreeRecord,
  WorktreeRemoveInput,
  WorktreeSwitchInput,
  WriteData,
} from '@magic/protocol'

export type { SudoAuthResult, ReadResult, ReadWindow, WriteData, ListEntry, MatchHit, MatchOptions }

export type SudoAuth = {
  authenticate(request: {
    readonly command: string
    readonly cwd?: string
    readonly signal?: AbortSignal
  }): Promise<SudoAuthResult>
}

export type HandoverRun = {
  readonly command: string
  readonly cwd: string
  readonly proc: { readonly pid: number; readonly exited: Promise<number> }
  readonly startedAt: number
  readonly prefix: string
  readonly outputSettled?: Promise<unknown>
  readonly abortReaders?: () => void
  readonly cwdFile?: string
}

export type HandoverResult =
  | { readonly ok: true; readonly id: string; readonly outputPath: string; readonly write: (chunk: Uint8Array) => void }
  | { readonly ok: false; readonly reason: string }

export type ExecOptions = {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number | null
  readonly maxOutputBytes?: number
  readonly onTimeout?: 'kill' | 'background'
  readonly adopt?: (run: HandoverRun) => Promise<HandoverResult>
  readonly yieldToBackground?: WaitYieldTrigger | undefined
  readonly yieldGraceMs?: number | undefined
  readonly onOutput?: (delta: OutputDelta) => void
  readonly signal?: AbortSignal
}

export interface Sandbox {
  bindTarget?(target: ResolvedPath, tool: string): { sandbox: Sandbox; release(): Promise<void> }
  activeRoot?(): string
  setActiveRoot?(root: string | null): void
  resolve?(path: string): ResolvedPath
  sessionCwd?(): string
  exec(cmd: string, opts: ExecOptions): Promise<ExecResult>
  read(path: string, opts?: { maxBytes?: number; from?: number; lines?: number }): Promise<ReadResult>
  write(path: string, data: WriteData, opts?: { expectedContent?: string }): Promise<void>
  edit?(path: string, old: string, replacement: string): Promise<number>
  list(path: string): Promise<readonly ListEntry[]>
  match(pattern: string, opts: MatchOptions): Promise<readonly MatchHit[]>
}

export type BackgroundStartOptions = {
  readonly target?: ResolvedPath
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly onFinish?: (finish: BackgroundFinish) => void
}

export interface BackgroundRuns {
  start(cmd: string, opts?: BackgroundStartOptions): Promise<BackgroundStart>
  adopt?(run: HandoverRun, opts?: { readonly onFinish?: (finish: BackgroundFinish) => void }): Promise<HandoverResult>
  running(): readonly BackgroundRunning[]
  stop(id: string): Promise<BackgroundStop>
  wait?(ids: readonly string[]): BackgroundWait
}

export interface WorkspaceService {
  roots(): readonly string[]
  declaredRoots(): readonly string[]
  defaultRoot(): string
  resolve(path: string): ResolvedPath
}

export interface WorktreeStore {
  ensureProject(input: {
    readonly id: string
    readonly primaryRoot: string
    readonly name: string
    readonly now: number
  }): ProjectRecord
  getProject(id: string): ProjectRecord | undefined
  getProjectByRoot(primaryRoot: string): ProjectRecord | undefined
  listWorktrees(projectId: string, opts?: { readonly includeRemoved?: boolean }): readonly WorktreeRecord[]
  getWorktree(id: string): WorktreeRecord | undefined
  getWorktreeByPath(path: string): WorktreeRecord | undefined
  getWorktreeByAlias(projectId: string, alias: string): WorktreeRecord | undefined
  upsertWorktree(record: WorktreeRecord): WorktreeRecord
  updateWorktreeBranch(id: string, branch: string | null, updatedAt: number): void
  setWorktreeOwner(id: string, ownerWorkRoot: string | null, updatedAt: number): void
  markWorktreeRemoved(id: string, updatedAt: number): void
  getSessionActiveWorktree(session: SessionId): string | null
  setSessionActiveWorktree(session: SessionId, worktreeId: string | null): void
  listSessionsUsingWorktree(worktreeId: string): readonly SessionId[]
  transaction<T>(fn: () => T): T
}

export interface WorktreePort {
  list(input: { readonly session: SessionId; readonly primaryRoot: string; readonly activeRoot: string }): Promise<WorktreeListResult>
  create(input: WorktreeCreateInput): Promise<WorktreeMutationResult>
  switchTo(input: WorktreeSwitchInput): Promise<WorktreeMutationResult>
  leave(input: WorktreeLeaveInput): Promise<WorktreeMutationResult>
  remove(input: WorktreeRemoveInput): Promise<WorktreeMutationResult>
  reconcileSession(input: { readonly session: SessionId; readonly primaryRoot: string }): Promise<{
    readonly activeRoot: string
    readonly worktreeId: string | null
    readonly fallbackReason?: string
    readonly git: GitContext | null
  }>
}

export type WorktreeArbitrator = (session: SessionId, request: WorktreeOperation) => Promise<WorktreeOperationReply>

export type NoteReadPayload = Omit<NotePage, 'cursor' | 'links'>

export const TOOLSET_V1 = [
  {
    name: 'exec',
    summary:
      '命令执行：在当前会话目录下执行（命令里的 cd 会更新会话目录）。' +
      '缺省等满两分钟还没结束就转后台；dev server/watch 这类持续服务适合 background:true，命令不用加 nohup 或末尾 &。',
    danger: { level: 'by-call', note: '按命令解析' },
  },
  { name: 'read', summary: '读文件（按行分段）', danger: { level: 'light' }, readOnly: true },
  {
    name: 'write',
    summary: '新建 / 整写文件',
    danger: { level: 'by-call', note: '新建＝轻；覆盖＝必闸' },
  },
  { name: 'edit', summary: '串替换增量编辑（唯一定位 · 失配即报）', danger: { level: 'light' } },
  { name: 'grep', summary: '内容搜索（正则 · 输出截断）', danger: { level: 'light' }, readOnly: true },
  { name: 'glob', summary: '文件名匹配', danger: { level: 'light' }, readOnly: true },
  { name: 'ls', summary: '列目录', danger: { level: 'light' }, readOnly: true },
] as const satisfies readonly ToolSetRow[]
