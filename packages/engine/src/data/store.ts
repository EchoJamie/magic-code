/**
 * 记录库门面——`RecordsService` 与 `RecordsStore` 的组装入口。
 *
 * 写入侧的会话归属由 `store.serviceFor(session)` 返回的会话实例承载：
 * `appendEntry` 落进绑定会话，`appendEvent` 校验信封的 `session` 与实例一致（串线即拒）；
 * 进程级事件扇出通过 `store.appendEvent(event)` 按信封分束直落。
 *
 * 本文件负责库文件引导（`prepareRecordsDir`）、数据库连接与 WAL 配置，
 * 并将各领域门面（sessions / entries / events / turns / plan-recovery / workspace）
 * 与协作、运行台账、定时任务等子存储装配成统一的 `RecordsStore`。
 */

import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type {
  DecisionHistory,
  Entry,
  EntryRange,
  EventKind,
  KernelEvent,
  ModelChoice,
  PlanSnapshot,
  RecordId,
  ResumeResolution,
  SessionId,
  SessionKind,
  SessionQuery,
  SessionSummary,
  Timestamp,
} from '@magic/protocol'
import type {
  BlobStore,
  CollaborationRecords,
  RecordsService,
} from '@magic/agent-core'
import { createAttentionStore, type AttentionStore } from './attention.ts'
import { BLOBS_DIR, createBlobStore } from './blobs.ts'
import { acquireDataLock, prepareDataDir, schemaVersionOf } from './bootstrap.ts'
import { createCoverageRecords } from './coverage.ts'
import { createGoalRecords, type GoalRecords } from './goal.ts'
import { createIdSpace, type IdSpace } from './ids.ts'
import { createInputRecords } from './inputs.ts'
import type { RecoveryScan } from './recovery.ts'
import { createRunRecords, type RunRecords } from './runs.ts'
import { createScheduleStore, type ScheduleStore } from './schedules.ts'
import { SCHEMA_VERSION, initSchema, migrationIndex } from './schema.ts'
import { createEntriesStore, type EntriesStore } from './store-entries.ts'
import { createEventsStore, type EventsStore } from './store-events.ts'
import {
  DATABASE_FILE,
  DEFAULT_BUSY_TIMEOUT_MS,
  assertPlainDataDir,
  assertSessionId,
  createEnsureSession,
  type EnsureSession,
} from './store-helpers.ts'
import { createPlanRecoveryStore, type PlanRecoveryStore } from './store-plan-recovery.ts'
import { createSessionStore, type SessionStore } from './store-sessions.ts'
import { createTurnsStore, type MemberTiming, type TurnsStore } from './store-turns.ts'
import { createWorkspaceStore, type RecentWorkspace } from './store-workspace.ts'
import { createCollaborationRecords } from './work-coordination.ts'
import { createWorktreeStore, type WorktreeStore } from './worktrees.ts'

export { DATABASE_FILE, DEFAULT_BUSY_TIMEOUT_MS } from './store-helpers.ts'
export { readSessionSummary } from './store-sessions.ts'

/** 装配期构造入参——数据目录与本进程的工作区根组。 */
export type RecordsStoreOptions = {
  /** 数据落点。须是字面路径——前导 `~` 的展开归配置加载器（`expandHome`），本库不展开。 */
  readonly dataDir: string
  /** 写等待（`busy_timeout`，毫秒）；缺省 5000ms，WAL 多连接并存写时做有界等待。 */
  readonly busyTimeoutMs?: number
  /**
   * 本进程的工作区根组（规范形 · 声明序，`[0]` 为默认根）。
   * 会话首写建行时将整组根按 JSON 一次性锚定到 `sessions.workspace`（`ON CONFLICT DO NOTHING`），
   * 此后换目录再打开同一会话不会改写原归属。
   */
  readonly workspace: readonly string[]
}

/**
 * 记录库（域侧把手）——库文件与 blob 目录的唯一持有者。
 * 会话实例经 `serviceFor` 取用；`forWorkspace` 返回共享同一连接与编号空间的工作区视图。
 */
export type RecordsStore = {
  /** 受理和收件箱晋升在同一事务内提交。 */
  commitInput(write: () => void): void
  /** 注意事项与记录共库；读取不标读，确认只作用于具体事项 id。 */
  readonly attention: AttentionStore
  readonly collaboration: CollaborationRecords
  /** 执行状态与恢复索引——不是会话事实（见 `runs.ts`）。 */
  readonly runs: RunRecords
  /**
   * 建会话行（幂等，`workspace` 留 NULL），待执行者 `assembled` 报出实际根后
   * 由 `anchorSessionWorkspace` 一次性锚定。
   */
  createSession(session: SessionId, at: number, kind?: SessionKind): void
  /** 读取会话持久类型；不存在返回 `undefined`。 */
  sessionKind(session: SessionId): SessionKind | undefined
  /** 工作区锚定——仅在 `workspace IS NULL` 时一次性写入，已锚定则无事。 */
  anchorSessionWorkspace(session: SessionId, workspace: readonly string[]): void
  serviceFor(session: SessionId): RecordsService
  /** 按会话直读条目（不经会话实例）。 */
  readEntries(session: SessionId, range?: EntryRange): AsyncIterable<Entry>
  /** 按 id 同步读取单条记录；不存在返回 `undefined`。 */
  readEntry(session: SessionId, id: RecordId): Entry | undefined
  /** 按 `(session, id)` 索引倒序读取会话中最后一条指定 `kind` 的记录。 */
  readLastEntryOfKind(session: SessionId, kind: Entry['kind']): Entry | undefined
  /** 倒序、有界读：`before` 之前（不含）最近的至多 `limit` 条，按记录序交回。 */
  readEntriesBack(
    session: SessionId,
    before: RecordId | undefined,
    limit: number,
  ): readonly Entry[]
  /** 会话有无历史条目（含 `continuation`）；同步读且不创建会话。 */
  hasEntries(session: SessionId): boolean
  /** blob 存取（写权唯一归记录域，不经会话实例）。 */
  readonly blobs: BlobStore
  listSessions(query?: SessionQuery): Promise<readonly SessionSummary[]>
  /** 按会话 id 同步读单项摘要（复用当前连接，不另开只读库）。 */
  readSessionSummary(session: SessionId): SessionSummary | undefined
  readMemberTimings(root: SessionId): ReadonlyMap<SessionId, MemberTiming>
  /** 最近用过的工作区列表（按主根去重，依最近活跃时间降序）。 */
  listRecentWorkspaces(limit?: number): readonly RecentWorkspace[]
  /** 跨会话裁决历史累计；不传沿用当前视图工作区，归属缺席的会话不计入。 */
  decisionHistory(workspace?: readonly string[]): DecisionHistory
  /** 会话是否存在于库中（不隐式创建）。 */
  hasSession(session: SessionId): boolean
  resolveSession(query: string): ResumeResolution
  isSessionArchived(session: SessionId): boolean
  setSessionArchived(session: SessionId, archived: boolean): void
  /** 最近一条未归档用户会话；与 `listSessions()` 同序，库空返回 `undefined`。 */
  latestSession(): SessionId | undefined
  latestInputFailure(session: SessionId): string | undefined
  readEvents(session: SessionId): AsyncIterable<KernelEvent>
  readEvent(session: SessionId, id: RecordId): KernelEvent | undefined
  latestEvent(session: SessionId, kinds: readonly EventKind[]): KernelEvent | undefined
  /** 按信封分束落一条事件（给进程级事件扇出用）。 */
  appendEvent(event: KernelEvent): void
  /** 写入会话标题；`at` 由调用方给出（记录域不自行取时钟），目标会话不存在时用其建行。 */
  setSessionTitle(session: SessionId, title: string, at: Timestamp): void
  /** 切档与真实调用记录同一份会话选择，供恢复与目录回读；不隐式建空会话。 */
  setSessionModel(session: SessionId, model: string, provider: string | undefined, choice?: ModelChoice): void
  /** 读取会话 `sessions.plan` 瞬时列（O(1)）；未设置过返回 `{ entry: null, plan: null }`。 */
  readPlan(session: SessionId): PlanSnapshot
  /** 写入会话 `sessions.plan` 瞬时列（O(1)）。 */
  writePlan(session: SessionId, snapshot: PlanSnapshot): void
  /** /goal 外部观测监工的持久面——目标状态与判决轨迹（会话级；见 `goal.ts`）。 */
  goal: GoalRecords
  /** Project 与 Git Worktree 台账。 */
  worktrees: WorktreeStore
  /** 定时任务与收件箱台账。 */
  readonly schedules: ScheduleStore
  /** 恢复查询面——识别在途调用、中断的轮与轮号水位（只读不判）。 */
  recoveryScan(session: SessionId): Promise<RecoveryScan>
  /** 共享同一连接与编号空间；视图释放不关闭连接所有者的库连接。 */
  forWorkspace(workspace: readonly string[]): RecordsStore
  /** 仅连接所有者关闭数据库。 */
  close(): void
  /** 落点路径（验收与诊断用）。 */
  readonly paths: { readonly database: string; readonly blobs: string }
}

type SharedStoreResources = {
  readonly db: Database
  readonly paths: { readonly database: string; readonly blobs: string }
  readonly ids: IdSpace
  readonly blobs: BlobStore
  readonly attention: AttentionStore
  readonly runs: RunRecords
  readonly schedules: ScheduleStore
  readonly goal: GoalRecords
  readonly worktrees: WorktreeStore
  readonly sessions: SessionStore
}

type StoreViewContext = SharedStoreResources & {
  readonly ensureSession: EnsureSession
  readonly collaboration: CollaborationRecords
  readonly entries: EntriesStore
  readonly events: EventsStore
  readonly turns: TurnsStore
  readonly planRecovery: PlanRecoveryStore
}

/**
 * 引导旧库——由 engine 启动路径调用一次，与零锁直连的 `createRecordsStore` 分离：
 * 可迁移旧库在独占锁内原地升级；不可安全补齐的旧库/坏库备份移走后重建。
 */
export function prepareRecordsDir(dataDir: string, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): void {
  const dir = assertPlainDataDir(dataDir)
  mkdirSync(dir, { recursive: true })
  const databasePath = join(dir, DATABASE_FILE)
  if (!existsSync(databasePath)) return
  const version = schemaVersionOf(databasePath)
  if (version === SCHEMA_VERSION) return
  const releaseLock = acquireDataLock(dir)
  try {
    if (migrationIndex(version) !== -1) {
      const db = new Database(databasePath)
      try {
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
        initSchema(db, databasePath)
      } finally { db.close() }
      return
    }
    prepareDataDir(dir)
  } finally {
    releaseLock()
  }
}

function openRecordsDatabase(databasePath: string, busyTimeoutMs: number): Database {
  const db = new Database(databasePath, { create: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    initSchema(db, databasePath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    // 切换 WAL 后补一次零阻塞 checkpoint，确保 -wal/-shm 立刻落盘，后续 readonly 直开不报 SQLITE_CANTOPEN。
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function createSessionService(ctx: StoreViewContext, session: SessionId): RecordsService {
  assertSessionId(session)
  return {
    coverage: createCoverageRecords(
      ctx.db,
      session,
      entry => ctx.entries.appendEntry(session, entry),
      { nextId: () => ctx.ids.next(), appendEvent: event => ctx.events.appendEvent(session, event) },
    ),
    inputs: createInputRecords(
      ctx.db,
      session,
      (entry, input) => {
        // 战报转正与监督目标随实际消费的正文一起提交。
        if (input.origin === 'user' && !input.local) ctx.schedules.promoteSessionRun(session, entry.at)
        if (input.goal) ctx.goal.setGoal(session, { text: input.text.trim(), setAt: entry.at })
        return ctx.entries.appendEntry(session, entry)
      },
      at => ctx.ensureSession(session, at),
    ),
    collaboration: ctx.collaboration,
    nextId: () => ctx.ids.next(),
    allocateTurn: (at, after) => ctx.turns.allocateTurn(session, at, after),
    endTurn: (turn, status, at) => ctx.turns.endTurn(session, turn, status, at),
    beginStep: (turn, at, identity) => ctx.turns.beginStep(session, turn, at, identity),
    endStep: (turn, step, status, at, identity) => ctx.turns.endStep(session, turn, step, status, at, identity),
    appendEntry: entry => ctx.entries.appendEntry(session, entry),
    appendEvent: event => ctx.events.appendEvent(session, event),
    readEntries: (sessionId, range) => ctx.entries.readEntries(sessionId, range),
    readEntriesBack: ctx.entries.readEntriesBack,
    readEvents: sessionId => ctx.events.readEvents(sessionId),
    scanInFlight: sessionId => ctx.planRecovery.recoveryScan(sessionId),
    readPlan: ctx.planRecovery.readPlan,
    writePlan: ctx.planRecovery.writePlan,
    listSessions: ctx.sessions.listSessions,
    blobs: ctx.blobs,
  }
}

function createStoreView(
  shared: SharedStoreResources,
  workspace: readonly string[],
  owner: boolean,
): RecordsStore {
  const workspaceColumn = JSON.stringify(workspace)
  const ensureSession = createEnsureSession(shared.db, workspaceColumn)
  const collaboration = createCollaborationRecords(shared.db, workspace, shared.ids)
  const entries = createEntriesStore(shared.db, shared.ids, ensureSession)
  const events = createEventsStore(shared.db, ensureSession)
  const turns = createTurnsStore(shared.db, ensureSession)
  const planRecovery = createPlanRecoveryStore(shared.db, {
    readEvents: events.readEvents,
    readEntries: entries.readEntries,
  })
  const workspaceStore = createWorkspaceStore(shared.db, workspaceColumn)
  const ctx: StoreViewContext = { ...shared, ensureSession, collaboration, entries, events, turns, planRecovery }

  return {
    paths: shared.paths,
    commitInput: write => shared.db.transaction(write).immediate(),
    goal: shared.goal,
    worktrees: shared.worktrees,
    schedules: shared.schedules,
    attention: shared.attention,
    collaboration,
    runs: shared.runs,
    blobs: shared.blobs,

    serviceFor: session => createSessionService(ctx, session),
    readEntries: entries.readEntries,
    readEntry: entries.readEntry,
    readLastEntryOfKind: entries.readLastEntryOfKind,
    readEntriesBack: entries.readEntriesBack,
    hasEntries: entries.hasEntries,

    readEvents: events.readEvents,
    readEvent: events.readEvent,
    latestEvent: events.latestEvent,
    appendEvent: event => events.appendEvent(event.session, event),

    listSessions: shared.sessions.listSessions,
    readSessionSummary: shared.sessions.readSessionSummary,
    hasSession: shared.sessions.hasSession,
    resolveSession: shared.sessions.resolveSession,
    isSessionArchived: shared.sessions.isSessionArchived,
    setSessionArchived: shared.sessions.setSessionArchived,
    latestSession: shared.sessions.latestSession,
    setSessionTitle: shared.sessions.setSessionTitle,
    setSessionModel: shared.sessions.setSessionModel,
    createSession: shared.sessions.createSession,
    sessionKind: shared.sessions.sessionKind,
    anchorSessionWorkspace: shared.sessions.anchorSessionWorkspace,

    readMemberTimings: turns.readMemberTimings,
    listRecentWorkspaces: workspaceStore.listRecentWorkspaces,
    decisionHistory: workspaceStore.decisionHistory,

    readPlan: planRecovery.readPlan,
    writePlan: planRecovery.writePlan,
    recoveryScan: planRecovery.recoveryScan,
    latestInputFailure: planRecovery.latestInputFailure,

    forWorkspace: next => createStoreView(shared, next, false),
    close() {
      if (owner) shared.db.close()
    },
  }
}

/**
 * 连接既有库——零锁幂等：不引导、不取独占锁，重复连接同一库安全。
 * 结构不符（旧库/半建库）由 `initSchema` 直接拒绝；旧库引导归 `prepareRecordsDir`。
 */
export function createRecordsStore(options: RecordsStoreOptions): RecordsStore {
  const dataDir = assertPlainDataDir(options.dataDir)
  mkdirSync(dataDir, { recursive: true })

  const blobsDir = join(dataDir, BLOBS_DIR)
  const databasePath = join(dataDir, DATABASE_FILE)
  const db = openRecordsDatabase(databasePath, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)
  mkdirSync(blobsDir, { recursive: true })

  const shared: SharedStoreResources = {
    db,
    paths: { database: databasePath, blobs: blobsDir },
    ids: createIdSpace(db),
    blobs: createBlobStore(blobsDir),
    attention: createAttentionStore(db),
    runs: createRunRecords(db),
    schedules: createScheduleStore(db),
    goal: createGoalRecords(db),
    worktrees: createWorktreeStore(db),
    sessions: createSessionStore(db),
  }

  return createStoreView(shared, options.workspace, true)
}
