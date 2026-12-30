import { createCoverageRecords } from './coverage.ts'
import { createGoalRecords, type GoalRecords } from './goal.ts'
import { createInputRecords } from './inputs.ts'
import type { CollaborationRecords } from '@magic/agent-core'
import { createCollaborationRecords } from './work-coordination.ts'
/**
 * 记录库——`RecordsService` 的实现（判据 1–6 的落点）。
 *
 * 出处：技术方案 · 记录（存储 · 数据落点）· 领域划分（`RecordsService`）。
 *
 * **一处形态缺口，按规约 4 自决（只增不改）**——契约的 `appendEntry(entry: NewEntry)`
 * 入参**不带会话**，而 `readEntries(sessionId)` 按会话读；条目形态（`entries.ts`）里
 * 也没有会话字段（那是「来源引用」`source`，属协作预留，另有所指）。故写入侧的会话归属
 * 只能由**实例**承载：`store.serviceFor(session)` 取一个会话实例，其 `appendEntry`
 * 落进该会话，其 `appendEvent` 校验信封的 `session` 与之一致（不一致＝跨会话串线，拒）。
 *
 * 这与设计的其它条款同向：装配按会话实例构造（`EventStamper` 亦然）· 构造与资源引用
 * 按实例化设计（多智能体预留：多会话并行＝多实例）。见回报「待决」。
 *
 * **会话列表与事件写入**：
 * - `latestSession()`——启动流转「接着最近一条」的取材口（与 `listSessions` 同一个序）；
 * - `setSessionTitle()`——**改过的标题**落 `sessions.title` 列（默认标题由对话域现算，不落库）；
 * - `appendEvent(event)`——**按信封分束**的落库口（多会话之后扇出是进程级的，
 *   装配不必再维护一份「哪条会话用哪个实例」）。
 *
 * **会话归属工作区**：
 * `sessions` 加 `workspace` 列，**建立时锚定 · 随记录持久**——锚定落在 `ensureSession`
 * 那一句（首写即建会话，就是「首条消息按下回车」那一下）；`ON CONFLICT DO NOTHING`
 * 保证此后换目录再开同一会话也改不动它。**为何归属随构造而落**、**为何记整组根**，
 * 见 `RecordsStoreOptions.workspace`。
 *
 * **fs 直触**——本域是内核仅有的两处之一（技术方案 · 代码治理 · 边界纪律）；
 * 库文件与 blob 目录都在本文件落下（`bun:sqlite` ＋ `node:fs/promises`）。
 */

import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  DecisionHistory,
  Entry,
  EntryRange,
  EventDataOf,
  EventKind,
  KernelEvent,
  ModelChoice,
  NewEntry,
  PlanSnapshot,
  RecordId,
  ResumeCandidate,
  ResumeResolution,
  SessionId,
  SessionKind,
  SessionSummary,
  SessionQuery,
  StepId,
  StepIdentity,
  StepStatus,
  Timestamp,
  TurnId,
  TurnStatus,
} from '@magic/protocol'
import type {
  BlobStore,
  RecordsService,
} from '@magic/agent-core'
import { BLOBS_DIR, createBlobStore } from './blobs.ts'
import { createAttentionStore, type AttentionStore } from './attention.ts'
import { assertEntryShape, entryOfRow, entryParamsOf, type EntryRow } from './entries.ts'
import { eventOfRow, eventParamsOf, isTransientEvent, type EventRow } from './events.ts'
import { scanForRecovery, type RecoveryScan } from './recovery.ts'
import { createIdSpace } from './ids.ts'
import { acquireDataLock, prepareDataDir, schemaVersionOf } from './bootstrap.ts'
import { createRunRecords } from './runs.ts'
import { createScheduleStore, type ScheduleStore } from './schedules.ts'
import { createWorktreeStore, type WorktreeStore } from './worktrees.ts'
import {
  COLLAB_MEMBERS_TABLE,
  ENTRIES_TABLE,
  EVENTS_TABLE,
  SESSIONS_TABLE,
  SESSION_WORKSPACE_COLUMN,
  STEPS_TABLE,
  TURNS_TABLE,
  initSchema,
  migrationIndex,
  assertCurrentSchema,
  SCHEMA_VERSION,
  type NamedParams,
} from './schema.ts'

/** 库文件名——`<dataDir>/records.db`（技术方案 · 记录 · 存储）。 */
export const DATABASE_FILE = 'records.db'

/** 写等待缺省毫秒数（WAL 多连接并发下避免瞬时 SQLITE_BUSY 直接失败）。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000

/**
 * 分页读的块大小——**keyset 分页**（按 id 往后挪），不用活游标：
 * `bun:sqlite` 的 `.iterate()` 在迭代期间独占连接，而「读日志」与「写日志」
 * 在同一个连接上交替（循环边读边写）——块读每块一条语句、取完即散，没有这个互斥。
 * 顺带把内存也钉在常数上（恢复 / 审计要读长会话）。
 */
const READ_CHUNK = 512

/** 不得隐式创建会话行的事件种类：错误、切模、本地指令与启停态只落入已存在会话。 */
const NON_CREATING_EVENT_KINDS: ReadonlySet<EventKind> = new Set([
  'error',
  'model.switched',
  'input.local',
  'agent.start',
  'agent.state',
  'agent.end',
  'model.error',
])

/** `sessions` 的一行（`title` / `workspace` 可空——没写过就没有）。 */
type SessionRow = {
  readonly id: string
  readonly at: number
  readonly title: string | null
  readonly workspace: string | null
  readonly archived: number
  readonly model: string | null
  readonly model_provider: string | null
  readonly model_choice: ModelChoice | null
}

/**
 * 会话的两个查询**共用一个序**（`at` 降序、同刻按 id 升序）——`listSessions` 与
 * `latestSession` 各写一份的话，启动落点与列表头名迟早分叉。
 */
function sessionSelect(where = ''): string {
  return `SELECT s.id, COALESCE((SELECT MAX(e.at) FROM ${ENTRIES_TABLE} e WHERE e.session=s.id), s.at) AS at,
    s.title, s.workspace, COALESCE(root.archived, s.archived) AS archived, s.model, s.model_provider, s.model_choice
    FROM ${SESSIONS_TABLE} s
    LEFT JOIN collab_members member ON member.session_id=s.id
    LEFT JOIN ${SESSIONS_TABLE} root ON root.id=member.collab_id
    ${where} ORDER BY at DESC, s.id ASC`
}

function escapeLikePrefix(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

/** 行 → 摘要：标题 / 工作区**缺席即不给键**（不是空串 / 空数组——缺席可辨，空值不可辨）。 */
function summaryOf(row: SessionRow): SessionSummary {
  return {
    id: row.id,
    at: row.at,
    archived: row.archived === 1,
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.workspace === null ? {} : { workspace: parseWorkspace(row.workspace) }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.model_provider === null ? {} : { modelProvider: row.model_provider }),
    ...(row.model_choice === null ? {} : { modelChoice: row.model_choice }),
  }
}

/** `magic doctor` 等只读体检只读单项元数据，不创建目录、库或执行者。 */
export function readSessionSummary(
  dataDir: string,
  session: SessionId,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
): SessionSummary | undefined {
  assertSessionId(session)
  const path = join(assertPlainDataDir(dataDir), DATABASE_FILE)
  try { statSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const db = new Database(path, { readonly: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    assertCurrentSchema(db, path)
    const row = db.query<SessionRow, [string]>(sessionSelect('WHERE s.id=?')).get(session)
    return row === null ? undefined : summaryOf(row)
  } finally { db.close() }
}

/** 工作区列的落盘形态＝JSON 一列（同 `events.data` 的姿势）——读回即那组根。 */
function parseWorkspace(column: string): readonly string[] {
  return JSON.parse(column) as readonly string[]
}

/** 装配期构造入参——数据目录与**本进程的工作区**（其余选择归装配根）。 */
export type RecordsStoreOptions = {
  /**
   * 数据落点。**须是字面路径**——前导 `~` 的展开归配置加载器
   * （`@magic/protocol` · `expandHome`），本库不展开（见 `assertPlainDataDir`）。
   */
  readonly dataDir: string
  /**
   * **写等待**（`busy_timeout`，毫秒）——同一连接上 SQLite 遇到别的写者占锁时等多久。
   *
   * 缺省 5000ms，管理者与独立子进程并存写（WAL）时做有界等待。
   */
  readonly busyTimeoutMs?: number
  /**
   * **本进程工作的那个工作区**——会话**建立时锚定**的就是它：库里这一列只在
   * **建行那一次**写（`ON CONFLICT DO NOTHING`），故此后的启动目录改了也改不到它。
   *
   * 形态＝执行域 `roots()` 给的**那组根**（`realpath` 后的规范形 · 声明序，`[0]` 默认根）。
   * **为何是整组而不是默认根**：这一列的用处是**恢复回到原位**——只记默认根，多根工作区
   * 就重建不回去（词典 · Workspace：「≥ 1 条路径的联合作用域」）。
   *
   * **归属为何随构造而落、不由每次写入带**：工作区是**进程级**的（配置 `workspaceRoots`
   * 在则整组接管，缺省则回落启动目录——两者都在装配那一刻定死），同一进程里开的会话
   * 同属一个工作区。带上它写进本域，是为了让「建立时锚定」**有处可落**——建行的动作在
   * 本域的事务里（首写即建会话）。
   *
   * 本域**不当它是工作区**：只当作一列 JSON 存下、读回（根合不合格归执行域，
   * 见 `@magic/protocol` · `WorkspaceRoots`：一个真源，别处不重判一遍）。
   */
  readonly workspace: readonly string[]
}

/**
 * 记录库（域侧把手）——库文件与 blob 目录的**唯一持有者**。
 * 会话实例经 `serviceFor` 取（条目写入的会话来处，见文件头注）。
 */
export type RecordsStore = {
  /** 受理和收件箱晋升在同一事务内提交。 */
  commitInput(write: () => void): void
  /** 注意事项与记录共库；读取不标读，确认只作用于具体事项 id。 */
  readonly attention: AttentionStore
  readonly collaboration: CollaborationRecords
  /** 执行状态与恢复索引——不是会话事实（见 `runs.ts` 头注）。 */
  readonly runs: import('./runs.ts').RunRecords
  /**
   * **建会话行**（引擎受理前移）——首条输入由引擎受理时，会话行由引擎先建
   * （不冲突：记录仍因首条真实交代才存在）。`workspace` 留 NULL（归属未记录），
   * 待执行者 `assembled` 报出实际根后由 `anchorSessionWorkspace` **一次性锚定**。
   * 已存在（同 id）无事（幂等）。
   */
  createSession(session: SessionId, at: number, kind?: SessionKind): void
  /** 读取会话持久类型；不存在返回 `undefined`。 */
  sessionKind(session: SessionId): SessionKind | undefined
  /** 工作区锚定——只填 NULL（一次性；锚定随建立定死的语义保持），已锚定的调用无事。 */
  anchorSessionWorkspace(session: SessionId, workspace: readonly string[]): void
  serviceFor(session: SessionId): RecordsService
  /**
   * **按会话读条目**——**不经会话实例**（第 19 轮补）。
   *
   * 由头：会话**懒建立**之后，装配手上可能还没有一条会话实例（首条消息才开张），
   * 而目录、首条消息摘要、读面（`history.read` 的重建展示）都要按 id 读条目。
   * 写入仍走实例（会话归属由实例承载，见文件头注）；**读**没有那个约束。
   */
  readEntries(session: SessionId, range?: EntryRange): AsyncIterable<Entry>
  /** 按 id 同步读取单条记录；不存在返回 undefined。 */
  readEntry(session: SessionId, id: RecordId): Entry | undefined
  /** 按 (session, id) 索引倒序读取会话中最后一条指定 kind 的记录。 */
  readLastEntryOfKind(session: SessionId, kind: Entry['kind']): Entry | undefined
  /**
   * **倒序、有界读**——`before` 之前（不含）最近的至多 `limit` 条，按记录序交回。
   *
   * 与 `readEntries` 同一条分工（域侧这一张按 id 直取，不必先造会话实例）；
   * 端口侧那一张见契约 `RecordsService.readEntriesBack`（判据与由头都写在那儿）。
   */
  readEntriesBack(
    session: SessionId,
    before: RecordId | undefined,
    limit: number,
  ): readonly Entry[]
  /**
   * **会话有无历史条目**（含 `continuation`）——接回/新开的语义分界（裁定：
   * 装配档位自查用）。engine 受理先行的空会话返回 `false`；压缩过的会话
   * （只有 continuation）返回 `true`——压缩产物同样是历史。
   * 同步读（装配期可用）；不创建会话。
   */
  hasEntries(session: SessionId): boolean
  /**
   * **blob 存取**（写权唯一归本域）——**不经会话实例**：blob 引用与会话无关
   * （它是记录域内部键，契约里对消费者不透明）。会话未定时取回正文要用它（读面同例）。
   */
  readonly blobs: BlobStore
  listSessions(query?: SessionQuery): Promise<readonly SessionSummary[]>
  /** 按会话 id 同步读单项摘要（复用当前连接，不另开只读库）。 */
  readSessionSummary(session: SessionId): SessionSummary | undefined
  readMemberTimings(root: SessionId): ReadonlyMap<SessionId, { elapsedMs: number; activeSince: number | null }>
  /** 最近用过的工作区列表（按主根去重，依最近活跃时间降序）。 */
  listRecentWorkspaces(limit?: number): readonly { readonly path: string; readonly lastUsedAt: number; readonly sessionCount: number }[]
  /**
   * **裁决的历史累计**（跨会话口径）——本工作区的会话们走过的全部裁决，
   * 按 `decider` 分成两格（见 `DecisionHistory`）。
   *
   * 由头：权限域那个 `GateTally` 是**本会话**的数（闸门按会话实例构造），只够看
   * 「这一趟顺不顺」；**「这个项目值不值得配规则」得跨会话**——故这条读面在库里数
   * （`tool.decision` 事件本就在这儿，裁者在事件上）。
   *
   * **范围＝本工作区**：`dataDir` 是全局的（`~/.magic`），库里住着不止一个项目——
   * 数进来的只有**归属对得上的那些会话**（`sessions.workspace` 那一列）。
   * ⚠️ **归属缺席的会话不计**（加列之前落账的那些：它们属于哪个工作区**无法知道**，
   * 拿当下这个顶上去就是编——同 `schema.ts` 里那条注）。
   *
   * **同步**（同 `latestSession` / `nextId`）：本地 `bun:sqlite` 本就是同步的；
   * 它不是端口面（不随会话实例、也不进 `RecordsService`），跨进程那道缝日后要接
   * 另说——不先替它背一副异步壳。
   */
  /** 不传沿用构造时的工作区；管理者纯观察时可指定所选工作区，同一 SQL 口径。 */
  decisionHistory(workspace?: readonly string[]): DecisionHistory
  /**
   * **这条会话在不在库里**——入口 `magic resume <id>` 那道校验的取材。
   *
   * 判据就是**库里有没有这一行**：会话**首写即建**（首条消息按下回车才落库），
   * 故「不在库里」就是「**没有这条会话**」——打错的 id、从没落过账的 id 都在此列
   * （`/clear` 之后没写过话的那条空壳也**不在**：它还没有可接的东西）。
   *
   * 由头：`magic resume s-typo` 原先照 id 装载一条**空的**——用户以为接上了，其实没有。
   * 校验放在**入口**（报错不降级），此处只答「在不在」，**不判该不该**。
   */
  hasSession(session: SessionId): boolean
  resolveSession(query: string): ResumeResolution
  isSessionArchived(session: SessionId): boolean
  setSessionArchived(session: SessionId, archived: boolean): void
  /**
   * **最近一条会话**——启动流转「接着最近一条」的取材口；库里没有会话则 `undefined`。
   *
   * 与 `listSessions()` 同一个序（`at` 降序、同刻按 id），故恒等于它的第一条
   * ——两处若各写一个序，启动落点与列表头名就会分叉。
   * ⚠️ 同步：本地 `bun:sqlite` 本就是同步的（`nextId` 同例）；端口那面保持异步是为远端留缝。
   */
  latestSession(): SessionId | undefined
  latestInputFailure(session: SessionId): string | undefined
  /**
   * **按信封分束落一条事件**——给**装配的扇出**用。
   *
   * 由头：多会话之后扇出是**进程级**的（一个 `EventSink` 服务所有会话），而写事件原先
   * 只能经 `serviceFor(session)` 那条会话实例——扇出于是得自己维护「哪条会话用哪个实例」，
   * 那份对应关系与信封里的 `session` 是同一件事，维护它就是**第二真源**。
   * 此处直接按信封分束：一件事实，一处判定。
   *
   * 与 `serviceFor(session).appendEvent` 的关系：后者多一道**实例绑定校验**
   * （跨会话串线即拒）——域内调用者用那条更严；扇出这条按信封走，天然不会串。
   */
  readEvents(session: SessionId): AsyncIterable<KernelEvent>
  readEvent(session: SessionId, id: RecordId): KernelEvent | undefined
  latestEvent(session: SessionId, kinds: readonly EventKind[]): KernelEvent | undefined
  appendEvent(event: KernelEvent): void
  /**
   * **写会话标题**（技术方案 · 会话与多会话：标题可改）——
   * 只存「改过的」，默认标题（首条消息摘要）由对话域现算。
   *
   * `at` 由调用方给（**记录域不取时钟**——同条目 / 事件的纪律）：目标会话还没有行时
   * 用它建行（用户明确命名了一条会话，那一下就是它头一次落地）。
   */
  setSessionTitle(session: SessionId, title: string, at: Timestamp): void
  /** 切档与真实调用记录同一份会话选择，供恢复与目录回读。 */
  setSessionModel(session: SessionId, model: string, provider: string | undefined, choice?: ModelChoice): void
  /** 读取会话 `sessions.plan` 瞬时列（O(1)）；未设置过返回 `{ entry: null, plan: null }`。 */
  readPlan(session: SessionId): PlanSnapshot
  /** 写入会话 `sessions.plan` 瞬时列（O(1)）。 */
  writePlan(session: SessionId, snapshot: PlanSnapshot): void
  /** /goal 外部观测监工的持久面——目标状态与判决轨迹（会话级；见 goal.ts）。 */
  goal: GoalRecords
  /** Project 与 Git Worktree 台账（schema v6 起）。 */
  worktrees: WorktreeStore
  /** 定时任务与收件箱台账（schema v12 起）。 */
  readonly schedules: ScheduleStore
  /**
   * **恢复查询面**（技术方案 · 领域划分：在途识别由本域提供）——一次扫描说全
   * 「要处置什么」：在途调用（有 `tool.call` 无 `tool.result`）· 中断的轮 · 轮号水位。
   *
   * 归本域的理由：两侧的来处都在库里（事件侧给裁决轨迹、条目侧给配对），
   * 而**判据只有一份**——放这儿，别家（应用层的恢复用例）就不必各写一遍。
   * 扫描**只读不判**：处置（重放 / 落账）归应用层（`@magic/engine`）。
   *
   * ⚠️ 与端口上的 `RecordsService.scanInFlight` 是**同一个函数的两张面孔**：
   * 那是**生产路径**（恢复的编排搬去应用层之后，装配给它的就是这个端口面，见下 `serviceFor`）；
   * 域侧这一张留着给本包的用例与验收脚本用（按 id 直取，不必先造一个会话实例）。
   * 两处都指向 `runRecoveryScan` 一处实现——形态漂不了。
   */
  recoveryScan(session: SessionId): Promise<RecoveryScan>
  /** 共享同一连接与编号空间；视图释放不关闭 Engine 的连接。 */
  forWorkspace(workspace: readonly string[]): RecordsStore
  /** 仅连接所有者关闭数据库。 */
  close(): void
  /** 落点（验收查询脚本 / 装配期日志用）。 */
  readonly paths: { readonly database: string; readonly blobs: string }
}

/**
 * 引导旧库——**engine 启动一次**的事（构造与引导分离）：
 *
 * - 可迁移旧库在独占锁中原地升级，保留既有数据。
 * - 当前版本与空目录无需抢占多个执行者共用的锁。
 * - **其余（v2/半建/坏库）**：无法安全补齐——备份移走后由 `createRecordsStore`
 *   重建（无法原地迁移时允许的唯一重建路径）。
 *
 * ⚠️ 只有 engine 启动路径调它（`manager.ts`）；执行者与其它连接一律
 * `createRecordsStore`（零锁连接，见下）——它们不该备份任何人的数据。
 * `initSchema` 对 v3 的原地迁移本身幂等，谁先连接谁补齐（engine 先启动是常规序）。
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

/**
 * 连接既有库——零锁幂等：不引导、不取独占锁，重复连接同一库安全
 * （SQLite WAL 允许多进程；engine 与执行者分层单写者，同库各写各的格）。
 * 结构不符（旧库/半建库）由 `initSchema` 拒绝——连接方不猜结构。
 *
 * 引导（备份旧库）归 `prepareRecordsDir`，由 engine 启动调一次。
 */
export function createRecordsStore(options: RecordsStoreOptions): RecordsStore {
  const dataDir = assertPlainDataDir(options.dataDir)
  mkdirSync(dataDir, { recursive: true })

  const blobsDir = join(dataDir, BLOBS_DIR)

  const databasePath = join(dataDir, DATABASE_FILE)
  const db = new Database(databasePath, { create: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`)
    initSchema(db, databasePath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    // 切换 WAL 后补一次零阻塞 checkpoint，确保 -wal/-shm 立刻落盘，后续 readonly 直开不报 SQLITE_CANTOPEN。
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  } catch (error) { db.close(); throw error }
  mkdirSync(blobsDir, { recursive: true })
  const ids = createIdSpace(db)
  const blobs = createBlobStore(blobsDir)
  const attention = createAttentionStore(db)
  const runs = createRunRecords(db)
  const schedules = createScheduleStore(db)
  const goal = createGoalRecords(db)
  const worktrees = createWorktreeStore(db)

  // —— 引擎受理首条输入时的建行/锚定口（workspace 留 NULL，由执行者 assembled 一次性锚定）——
  const createSessionRow = db.query<never, [string, number, SessionKind]>(
    `INSERT INTO ${SESSIONS_TABLE} (id, at, kind) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING`,
  )
  const selectSessionKind = db.query<{ kind: SessionKind }, [string]>(
    `SELECT kind FROM ${SESSIONS_TABLE} WHERE id = ?`,
  )
  const anchorWorkspace = db.query<never, [string, string]>(
    `UPDATE ${SESSIONS_TABLE} SET ${SESSION_WORKSPACE_COLUMN} = ? WHERE id = ? AND ${SESSION_WORKSPACE_COLUMN} IS NULL`,
  )

  return view(options.workspace, true)

  function view(workspace: readonly string[], owner = false): RecordsStore {
    const collaboration = createCollaborationRecords(db, workspace, ids)
  // —— 语句（`query` 走缓存；参数一律具名，免得列序漂移悄悄错位）——
  //
  // 首写即建会话（会话在首条消息时才建立）——**工作区就在这一句里锚下**，此后
  // `DO NOTHING`：换目录再开同一会话，那一次写入碰不到这一列（归属在建立时定死）。
  const workspaceColumn = JSON.stringify(workspace)
  const ensureSession = db.query<never, [string, number, string]>(
    `INSERT INTO ${SESSIONS_TABLE} (id, at, ${SESSION_WORKSPACE_COLUMN}) VALUES (?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
  )
  const insertEntry = db.query<never, [NamedParams]>(
    `INSERT INTO ${ENTRIES_TABLE}
       (id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source)
     VALUES ($id, $session, $turn, $kind, $contentKind, $contentText, $contentBlob, $payload, $at, $source)`,
  )
  const insertEvent = db.query<never, [NamedParams]>(
    `INSERT INTO ${EVENTS_TABLE} (id, session, turn_id, step_id, generation, at, kind, data)
     VALUES ($id, $session, $turn, $step, $generation, $at, $kind, $data)`,
  )
  const selectEntries = db.query<EntryRow, [string, number, number, number, number]>(
    `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
       FROM ${ENTRIES_TABLE}
      WHERE session = ? AND id > ? AND id <= ? AND (? = 1 OR kind != 'continuation')
      ORDER BY id
      LIMIT ?`,
  )
  // 倒序取一页——同一张表、同一个 `(session, id)` 索引，只是换个方向走：
  // 「从后往前、找最近的 N 条」是当前计划与回查历史那两个读面的共同形状（见端口注）。
  const selectEntriesBack = db.query<EntryRow, [string, number, number]>(
    `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
       FROM ${ENTRIES_TABLE}
      WHERE session = ? AND id < ? AND kind != 'continuation'
      ORDER BY id DESC
      LIMIT ?`,
  )
  const selectEntryById = db.query<EntryRow, [string, number]>(
    `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
       FROM ${ENTRIES_TABLE}
      WHERE session = ? AND id = ?`,
  )
  const selectLastEntryByKind = db.query<EntryRow, [string, string]>(
    `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
       FROM ${ENTRIES_TABLE}
      WHERE session = ? AND kind = ?
      ORDER BY id DESC
      LIMIT 1`,
  )
  const selectEvents = db.query<EventRow, [string, number, number]>(
    `SELECT id, session, turn_id, step_id, generation, at, kind, data
       FROM ${EVENTS_TABLE}
      WHERE session = ? AND id > ?
      ORDER BY id
      LIMIT ?`,
  )
  // —— 交代与步 ——
  // `turns.seq` 按会话递增，`turns.id` 是全局主键；事件与条目引用 `id`。
  const maxTurnSeq = db.query<{ seq: number }, [string]>(
    `SELECT COALESCE(MAX(seq), 0) AS seq FROM ${TURNS_TABLE} WHERE session = ?`,
  )
  const insertTurn = db.query<never, [string, number, number, number]>(
    `INSERT INTO ${TURNS_TABLE} (session, id, seq, status, started_at)
     VALUES (?, ?, ?, 'running', ?)`,
  )
  const finishTurn = db.query<never, [string, number, string, number]>(
    `UPDATE ${TURNS_TABLE} SET status = ?, ended_at = ?
      WHERE session = ? AND id = ? AND ended_at IS NULL`,
  )
  const memberTimings = db.query<{ session: string; elapsedMs: number; activeSince: number | null }, [string]>(
    `SELECT session, TOTAL(ended_at - started_at) AS elapsedMs,
            MAX(started_at) FILTER (WHERE ended_at IS NULL) AS activeSince
       FROM ${TURNS_TABLE}
      WHERE session IN (SELECT session_id FROM ${COLLAB_MEMBERS_TABLE} WHERE collab_id = ?)
      GROUP BY session`,
  )
  const maxStepSeq = db.query<{ seq: number }, [string, number]>(
    `SELECT COALESCE(MAX(seq), 0) AS seq FROM ${STEPS_TABLE} WHERE session = ? AND turn = ?`,
  )
  const insertStep = db.query<never, [string, number, number, number, number, string | null, string | null]>(
    `INSERT INTO ${STEPS_TABLE} (session, turn, id, seq, status, started_at, provider, model)
     VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
  )
  const finishStep = db.query<never, [string, number, string | null, string | null, string, number, number]>(
    `UPDATE ${STEPS_TABLE}
        SET status = ?, ended_at = ?, provider = COALESCE(?, provider), model = COALESCE(?, model)
      WHERE session = ? AND turn = ? AND id = ? AND ended_at IS NULL`,
  )
  // 历史累计：两条判据都在这一句里——**是裁决**（`kind`）× **是本工作区的会话**
  // （`sessions.workspace` 那一列，归属缺席的不进子查询）。全表扫一遍：`events` 上没有
  // kind 索引，而 `kind` 又不是分页条件——本读面是「开抽屉时问一次」，不逐帧跑。
  const selectDecisions = db.query<{ data: string }, [string]>(
    `SELECT data FROM ${EVENTS_TABLE}
      WHERE kind = 'tool.decision'
        AND session IN (SELECT id FROM ${SESSIONS_TABLE} WHERE ${SESSION_WORKSPACE_COLUMN} = ?)`,
  )
  const selectSessionExists = db.query<{ one: number }, [string]>(
    `SELECT 1 AS one FROM ${SESSIONS_TABLE} WHERE id = ? LIMIT 1`,
  )
  const selectSessionById = db.query<SessionRow, [string]>(sessionSelect('WHERE s.id = ?'))
  const selectSessionsByPrefix = db.query<SessionRow, [string]>(
    `${sessionSelect("WHERE s.id LIKE ? ESCAPE '\\'")} LIMIT 12`,
  )
  const selectRecentWorkspaces = db.query<{ workspace: string; at: number }, []>(
    `SELECT s.${SESSION_WORKSPACE_COLUMN} AS workspace,
            COALESCE((SELECT MAX(e.at) FROM ${ENTRIES_TABLE} e WHERE e.session=s.id), s.at) AS at
       FROM ${SESSIONS_TABLE} s
      WHERE s.${SESSION_WORKSPACE_COLUMN} IS NOT NULL AND s.kind = 'user'
      ORDER BY at DESC`,
  )
  const selectLatest = db.query<{ id: string }, []>(`${sessionSelect("WHERE COALESCE(root.archived, s.archived)=0 AND s.kind='user'")} LIMIT 1`)
  const selectArchiveRoot = db.query<{ id: string; archived: number }, [string]>(`
    SELECT COALESCE(root.id, s.id) AS id, COALESCE(root.archived, s.archived) AS archived
    FROM ${SESSIONS_TABLE} s
    LEFT JOIN collab_members member ON member.session_id=s.id
    LEFT JOIN ${SESSIONS_TABLE} root ON root.id=member.collab_id
    WHERE s.id=?`)
  const updateArchived = db.query<never, [number, string]>(`UPDATE ${SESSIONS_TABLE} SET archived=? WHERE id=?`)
  const setSessionArchived = db.transaction((session: SessionId, archived: boolean): void => {
    const root = selectArchiveRoot.get(session)
    if (root === null) throw new Error('会话不存在，无法整理')
    if (root.archived !== Number(archived)) updateArchived.run(Number(archived), root.id)
  })
  function isSessionArchived(session: SessionId): boolean {
    return selectArchiveRoot.get(session)?.archived === 1
  }
  // 改名：有行即就地更新，没行即建行（`at` ＝改名那一刻——建行不另取时钟，用调用方给的）
  const upsertTitle = db.query<never, [string, number, string]>(
    `INSERT INTO ${SESSIONS_TABLE} (id, at, title) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title`,
  )

  // 一次写入＝一个事务：会话表先落（首写即建会话，`at` 用该次写入的时间——不另取时钟），
  // 条目 / 事件随后。半截写入不会留下「有行无会话」的孤儿。
  const writeEntry = db.transaction((session: SessionId, entry: NewEntry, id: RecordId): void => {
    ensureSession.run(session, entry.at, workspaceColumn)
    insertEntry.run(entryParamsOf(id, session, entry))
  })
  const writeEvent = db.transaction((event: KernelEvent): void => {
    if (NON_CREATING_EVENT_KINDS.has(event.kind)) {
      if (selectSessionExists.get(event.session) === null) return
      insertEvent.run(eventParamsOf(event))
      return
    }
    ensureSession.run(event.session, event.at, workspaceColumn)
    insertEvent.run(eventParamsOf(event))
  })

  function appendEntry(session: SessionId, entry: NewEntry): RecordId {
    if (entry.kind === 'agent-message') throw new Error('agent-message references must be appended through collaboration send/consume')
    assertEntryShape(entry) // 硬闸在取号之前——不合形态的条目连号都不吃
    // 独立条目先取号；协作收件引用在同一受理事务内取号，均沿唯一数据库水位。
    const id = ids.next()
    // 使用 BEGIN IMMEDIATE 获取写锁，避免在 WAL 模式下先 SELECT 再 INSERT 触发跳过 busy_timeout 的 SQLITE_BUSY。
    writeEntry.immediate(session, entry, id)
    return id
  }

  function appendEvent(session: SessionId, event: KernelEvent): void {
    if (isTransientEvent(event.kind)) return // 规则 ①：流式增量不落库
    if (event.session !== session) {
      throw new Error(
        `事件信封的 session（${event.session}）与服务实例绑定（${session}）不一致——` +
          `信封由产出方按会话实例铸（技术方案 · 领域划分 · 信封的归属），跨会话串线此处即拒`,
      )
    }
    // NON_CREATING_EVENT_KINDS 先 SELECT 校验会话存在再 INSERT；必须 BEGIN IMMEDIATE 才能遵守 busy_timeout。
    writeEvent.immediate(event)
  }

  function allocateTurn(session: SessionId, at: Timestamp, after?: TurnId): TurnId {
    ensureSession.run(session, at, workspaceColumn)
    const seq = Math.max(maxTurnSeq.get(session)?.seq ?? 0, after ?? 0) + 1
    insertTurn.run(session, seq, seq, at)
    return seq
  }

  function endTurn(session: SessionId, turn: TurnId, status: TurnStatus, at: Timestamp): void {
    finishTurn.run(status, at, session, turn)
  }

  function beginStep(session: SessionId, turn: TurnId, at: Timestamp, identity?: StepIdentity): StepId {
    const id = (maxStepSeq.get(session, turn)?.seq ?? 0) + 1
    insertStep.run(session, turn, id, id, at, identity?.provider ?? null, identity?.model ?? null)
    return id
  }

  function endStep(session: SessionId, turn: TurnId, step: StepId, status: StepStatus, at: Timestamp, identity?: StepIdentity): void {
    finishStep.run(status, at, identity?.provider ?? null, identity?.model ?? null, session, turn, step)
  }

  /** keyset 分页——每块一条语句，取完即散（无活游标）。 */
  async function* paginate<Row extends { readonly id: number }, T>(
    fetch: (after: number) => readonly Row[],
    map: (row: Row) => T,
  ): AsyncGenerator<T> {
    let after = 0
    for (;;) {
      const rows = fetch(after)
      if (rows.length === 0) return
      for (const row of rows) yield map(row)

      const last = rows.at(-1)
      if (last === undefined || rows.length < READ_CHUNK) return
      after = last.id
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  // —— 已解析条目的**后缀记忆** ——
  // 上下文重建（assembleContext）与恢复扫描的读形状是「从某位置读到尾」，且**每一轮
  // 请求都来一遍**；6,059 条 / 4.6MB 载荷的真实会话实测一轮约 130ms 的读 + 解析，
  // 全压在共享事件循环上。条目**只增不改**（append-only，id 单调自一个取号空间），
  // 故按「起点 + MAX(id) 水位」记忆整段解析结果：
  // - 水位不变 ⇒ 直接交回内存里那段（起点更早的按 id 过滤）；
  // - 水位涨了 ⇒ 只把增量读进来接上（每轮常态：新增几条，读几条）；
  // - 任何写入路径（本域 appendEntry、协作收件、恢复补记）都**不必挂钩**——
  //   校验只是一句索引内的 `MAX(id)`，谁写的都会被看见。
  // 记忆段存**全部行**（含 `continuation`，交回时过滤）——水位才能用纯索引的 MAX，
  // 不被「读侧排除的 kind」卡成永远 miss。
  // ⚠️ 命中时交回**同一批** Entry 对象（消费方按只读用；真要改，先拷贝）。
  // 记忆上限（LRU）：管理者会翻阅历史会话，别让翻阅把内存钉住。
  const ENTRY_MEMO_LIMIT = 8
  const entryMemo = new Map<SessionId, { from: number; maxId: number; entries: Entry[] }>()
  const maxEntryIdOf = db.query<{ id: number | null }, [string]>(
    `SELECT MAX(id) AS id FROM ${ENTRIES_TABLE} WHERE session = ?`,
  )
  const selectEntriesRaw = db.query<EntryRow, [string, number, number]>(
    `SELECT id, session, turn_id, kind, content_kind, content_text, content_blob, payload, at, source
       FROM ${ENTRIES_TABLE}
      WHERE session = ? AND id > ?
      ORDER BY id
      LIMIT ?`,
  )

  function entryMemoKeep(session: SessionId, memo: { from: number; maxId: number; entries: Entry[] }): void {
    entryMemo.delete(session)
    entryMemo.set(session, memo)
    while (entryMemo.size > ENTRY_MEMO_LIMIT) {
      const oldest = entryMemo.keys().next().value
      if (oldest === undefined) break
      entryMemo.delete(oldest)
    }
  }

  /** 全后缀形态（`to` 不限、不含辅助条目）的读——走记忆，Miss 时整段重建或接增量。 */
  async function* readEntriesSuffix(session: SessionId, floor: number): AsyncGenerator<Entry> {
    const live = maxEntryIdOf.get(session)?.id ?? 0
    const cached = entryMemo.get(session)
    const reusable = cached !== undefined && cached.from <= floor + 1 ? cached : undefined

    if (reusable !== undefined && reusable.maxId === live) {
      entryMemoKeep(session, reusable)
      for (const entry of reusable.entries) if (entry.id > floor && entry.kind !== 'continuation') yield entry
      return
    }

    // Miss：可复用段必须**连续**接——从它的末尾补齐（起点在段中时，段尾到起点之间
    // 的行也要进段，供日后更早起点的读复用），再接请求起点之后的增量。
    const entries = reusable === undefined ? [] : [...reusable.entries]
    let after = reusable === undefined ? floor : reusable.maxId
    for (;;) {
      const rows = selectEntriesRaw.all(session, after, READ_CHUNK)
      if (rows.length === 0) break
      for (const row of rows) entries.push(entryOfRow(row))
      const last = rows.at(-1)
      if (last === undefined || rows.length < READ_CHUNK) break
      after = last.id
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    // 水位取**实际读到的**最后一行——读到中途新落的行也在段内，水位与内容保持一致；
    // 之后新落的留给下一次的增量。floor 高于全部行时以 floor 作水位（该起点以下确无新行）。
    const maxId = Math.max(entries.at(-1)?.id ?? floor, floor)
    entryMemoKeep(session, {
      from: reusable === undefined ? floor + 1 : Math.min(reusable.from, floor + 1),
      maxId, entries,
    })
    for (const entry of entries) if (entry.id > floor && entry.kind !== 'continuation') yield entry
  }

  function readEntries(sessionId: SessionId, range?: EntryRange): AsyncIterable<Entry> {
    assertSessionId(sessionId)
    // 闭区间含端点：`from ≤ id ≤ to`；缺省＝该端不限。倒挂（from > to）自然读空。
    const floor = range?.from === undefined ? 0 : range.from - 1
    const ceiling = range?.to ?? Number.MAX_SAFE_INTEGER

    if (range?.to === undefined && range?.auxiliary !== true) return readEntriesSuffix(sessionId, floor)

    return paginate(
      (after) => selectEntries.all(sessionId, Math.max(after, floor), ceiling, range?.auxiliary === true ? 1 : 0, READ_CHUNK),
      entryOfRow,
    )
  }

  /**
   * 倒序、有界读——见契约 `RecordsService.readEntriesBack`。
   *
   * **一次一句**（不是分页流）：调用方要的就是「最近的一页」，`limit` 当场封顶；
   * 返回时**翻回记录序**（id 升序）——调用方照常按「先发生先读」理解这一页，
   * 不必自己记得查询是倒着走的（呈现在前、方向在后，省一次口误）。
   *
   * SQL 侧的界：`before` 缺席以 `MAX_SAFE_INTEGER` 顶上（「就是最新那条起」——
   * 不写第二条语句：两种定位同一句，行为不会分叉）。
   */
  function readEntriesBack(
    sessionId: SessionId,
    before: RecordId | undefined,
    limit: number,
  ): readonly Entry[] {
    assertSessionId(sessionId)
    const ceiling = before ?? Number.MAX_SAFE_INTEGER
    const rows = limit <= 0 ? [] : selectEntriesBack.all(sessionId, ceiling, limit)

    return rows.reverse().map(entryOfRow)
  }

  function readEntry(sessionId: SessionId, id: RecordId): Entry | undefined {
    assertSessionId(sessionId)
    const row = selectEntryById.get(sessionId, id)
    return row === null ? undefined : entryOfRow(row)
  }

  function readLastEntryOfKind(sessionId: SessionId, kind: Entry['kind']): Entry | undefined {
    assertSessionId(sessionId)
    const row = selectLastEntryByKind.get(sessionId, kind)
    return row === null ? undefined : entryOfRow(row)
  }

  function readEvents(sessionId: SessionId): AsyncIterable<KernelEvent> {
    assertSessionId(sessionId)
    return paginate(
      (after) => selectEvents.all(sessionId, after, READ_CHUNK),
      eventOfRow,
    )
  }

  function readEvent(session: SessionId, id: RecordId): KernelEvent | undefined {
    const row = db.query<EventRow, [string, number]>(
      `SELECT id, session, turn_id, step_id, generation, at, kind, data FROM ${EVENTS_TABLE} WHERE session=? AND id=?`,
    ).get(session, id)
    return row === null ? undefined : eventOfRow(row)
  }

  function latestEvent(session: SessionId, kinds: readonly EventKind[]): KernelEvent | undefined {
    if (kinds.length === 0) return undefined
    const params: NamedParams = { $session: session }
    const names = kinds.map((kind, index) => {
      const name = `$kind${index}`
      params[name] = kind
      return name
    })
    const row = db.query<EventRow, [NamedParams]>(
      `SELECT id, session, turn_id, step_id, generation, at, kind, data FROM ${EVENTS_TABLE}
       WHERE session=$session AND kind IN (${names.join(',')}) ORDER BY id DESC LIMIT 1`,
    ).get(params)
    return row === null ? undefined : eventOfRow(row)
  }

  /** 会话列表——写入过的会话各现一次，最近在前（同刻按 id 定序，结果稳定）。 */
  async function listSessions(query: SessionQuery = {}): Promise<readonly SessionSummary[]> {
    if (query.ids?.length === 0 || query.kinds?.length === 0) return []
    const clauses: string[] = []
    const params: NamedParams = {}
    if (query.archived !== undefined) {
      clauses.push('COALESCE(root.archived, s.archived)=$archived')
      params.$archived = Number(query.archived)
    }
    if (query.workspace !== undefined) {
      clauses.push('s.workspace=$workspace')
      params.$workspace = JSON.stringify(query.workspace)
    }
    if (query.ids !== undefined) {
      clauses.push(`s.id IN (${query.ids.map((id, index) => {
        const key = `$id${index}`
        params[key] = id
        return key
      }).join(',')})`)
    }
    if (query.kinds !== undefined) {
      clauses.push(`s.kind IN (${query.kinds.map((kind, index) => {
        const key = `$kind${index}`
        params[key] = kind
        return key
      }).join(',')})`)
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
    return db.query<SessionRow, [NamedParams]>(sessionSelect(where)).all(params).map(summaryOf)
  }

  function listRecentWorkspaces(limit = 20): readonly { readonly path: string; readonly lastUsedAt: number; readonly sessionCount: number }[] {
    if (limit <= 0) return []
    const byPath = new Map<string, { lastUsedAt: number; sessionCount: number }>()
    for (const row of selectRecentWorkspaces.all()) {
      let roots: readonly string[]
      try {
        roots = parseWorkspace(row.workspace)
      } catch {
        continue
      }
      if (!Array.isArray(roots) || typeof roots[0] !== 'string' || roots[0].trim() === '') continue
      const primary = roots[0]
      const existing = byPath.get(primary)
      if (existing === undefined) {
        byPath.set(primary, { lastUsedAt: row.at, sessionCount: 1 })
      } else {
        existing.sessionCount += 1
        if (row.at > existing.lastUsedAt) existing.lastUsedAt = row.at
      }
    }
    return [...byPath.entries()]
      .map(([path, info]) => ({ path, lastUsedAt: info.lastUsedAt, sessionCount: info.sessionCount }))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.path.localeCompare(b.path))
      .slice(0, limit)
  }

  /** 最近一条——与 `listSessions()` 同序（见端口注：两处一个序，启动落点才与列表头名一致）。 */
  function latestSession(): SessionId | undefined {
    return selectLatest.get()?.id
  }

  /**
   * 裁决的历史累计（见 `RecordsStore.decisionHistory` 那条注）——
   * **数出来的有三格**：走了几次裁决 · 其中几次**没问就放行**（`decider: 'auto'`）·
   * 几次**没问就拒**（`decider: 'kernel'`）；
   * 「还得你点」是差，不另存一位（数得出的那几个存不存都行，差那一个不必再存一遍）。
   *
   * ⚠️ **`kernel` 与 `auto` 必须分开数**：这一本账的口径是「**没问**就怎样」——
   * 合成一格，那本账就把"拒"读成"放行"了（口径写在契约 `DecisionHistory` 那条注里）。
   */
  function decisionHistory(workspace?: readonly string[]): DecisionHistory {
    let total = 0
    let auto = 0
    let kernel = 0

    for (const row of selectDecisions.all(workspace === undefined ? workspaceColumn : JSON.stringify(workspace))) {
      const data = JSON.parse(row.data) as EventDataOf['tool.decision']
      total += 1
      if (data.decider === 'auto') auto += 1
      if (data.decider === 'kernel') kernel += 1
    }

    return { total, auto, kernel }
  }

  /** 在不在库里（见 `RecordsStore.hasSession`）——一行存在即「在」。 */
  /** `hasEntries` 的读句——含 continuation（压缩产物同样算作历史条目）。 */
  const selectAnyEntry = db.query<{ id: number }, [string]>(
    `SELECT id FROM ${ENTRIES_TABLE} WHERE session = ? LIMIT 1`,
  )

  function hasSession(session: SessionId): boolean {    return selectSessionExists.get(session) !== null
  }

  function resolveSession(query: string): ResumeResolution {
    const trimmed = query.trim()
    if (trimmed === '') return { status: 'missing', query }

    const exact = selectSessionById.get(trimmed)
    if (exact !== null) {
      return {
        status: 'matched',
        query: trimmed,
        session: exact.id,
        archived: exact.archived === 1,
        ...(exact.title === null ? {} : { title: exact.title }),
      }
    }

    const rawRows = selectSessionsByPrefix.all(`${escapeLikePrefix(trimmed)}%`)
    const seen = new Set<string>()
    const uniqueRows: SessionRow[] = []
    for (const row of rawRows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      uniqueRows.push(row)
    }

    if (uniqueRows.length === 0) return { status: 'missing', query: trimmed }
    if (uniqueRows.length === 1) {
      const only = uniqueRows[0]!
      return {
        status: 'matched',
        query: trimmed,
        session: only.id,
        archived: only.archived === 1,
        ...(only.title === null ? {} : { title: only.title }),
      }
    }

    const candidates: ResumeCandidate[] = uniqueRows.slice(0, 5).map((row) => ({
      id: row.id,
      at: row.at,
      archived: row.archived === 1,
      ...(row.title === null ? {} : { title: row.title }),
    }))
    return { status: 'ambiguous', query: trimmed, candidates }
  }

  function setSessionTitle(session: SessionId, title: string, at: Timestamp): void {
    assertSessionId(session)
    upsertTitle.run(session, at, title)
  }

  // 会话模型与计划只更新已存在会话行，绝不为未建会话隐式 UPSERT 空壳。
  const updateModel = db.query<never, [string, string | null, ModelChoice | null, string]>(
    `UPDATE ${SESSIONS_TABLE} SET model = ?, model_provider = ?, model_choice = ? WHERE id = ?`,
  )
  function setSessionModel(session: SessionId, model: string, provider: string | undefined, choice?: ModelChoice): void {
    assertSessionId(session)
    updateModel.run(model, provider ?? null, choice ?? null, session)
  }

  const selectSessionPlan = db.query<{ plan: string | null }, [string]>(
    `SELECT plan FROM ${SESSIONS_TABLE} WHERE id = ?`,
  )
  const updatePlan = db.query<never, [string | null, string]>(
    `UPDATE ${SESSIONS_TABLE} SET plan = ? WHERE id = ?`,
  )
  function readPlan(session: SessionId): PlanSnapshot {
    assertSessionId(session)
    const row = selectSessionPlan.get(session)
    if (row === null || row.plan === null) return { entry: null, plan: null }
    return JSON.parse(row.plan) as PlanSnapshot
  }
  function writePlan(session: SessionId, snapshot: PlanSnapshot): void {
    assertSessionId(session)
    const encoded = snapshot.entry === null && snapshot.plan === null ? null : JSON.stringify(snapshot)
    updatePlan.run(encoded, session)
  }

  /**
   * 恢复扫描——两侧各读一遍（分页读，见 `READ_CHUNK`），判定交给 `scanForRecovery`。
   * 先事件后条目：判据在事件侧（链引用），条目侧只补配对。
   */
  async function runRecoveryScan(session: SessionId): Promise<RecoveryScan> {
    const events: KernelEvent[] = []
    for await (const event of readEvents(session)) events.push(event)

    const entries: Entry[] = []
    for await (const entry of readEntries(session)) entries.push(entry)

    return scanForRecovery({ session, events, entries })
  }

  return {
    paths: { database: databasePath, blobs: blobsDir },
    commitInput: write => db.transaction(write).immediate(),
    goal,
    worktrees,
    schedules,
    attention,
    collaboration,
    runs,

    serviceFor(session: SessionId): RecordsService {
      assertSessionId(session)
      return {
        coverage: createCoverageRecords(db, session, entry => appendEntry(session, entry), { nextId: () => ids.next(), appendEvent: event => appendEvent(session, event) }),
        inputs: createInputRecords(db, session, (entry, input) => {
          // 战报转正与监督目标随实际消费的正文一起提交。
          if (input.origin === 'user' && !input.local) schedules.promoteSessionRun(session, entry.at)
          if (input.goal) goal.setGoal(session, { text: input.text.trim(), setAt: entry.at })
          return appendEntry(session, entry)
        }, at => ensureSession.run(session, at, workspaceColumn)),
        collaboration,
        nextId: () => ids.next(),
        allocateTurn: (at, after) => allocateTurn(session, at, after),
        endTurn: (turn, status, at) => endTurn(session, turn, status, at),
        beginStep: (turn, at, identity) => beginStep(session, turn, at, identity),
        endStep: (turn, step, status, at, identity) => endStep(session, turn, step, status, at, identity),
        appendEntry: (entry) => appendEntry(session, entry),
        appendEvent: (event) => appendEvent(session, event),
        readEntries: (sessionId, range) => readEntries(sessionId, range),
        readEntriesBack,
        readEvents: (sessionId) => readEvents(sessionId),
        // 在途识别（恢复 ①）——**端口面**：恢复的编排搬去应用层之后，消费方
        // 够不着 `RecordsStore` 那把把手（域外只认端口）。与 `readEvents` 同例：方法收 id。
        scanInFlight: (sessionId) => runRecoveryScan(sessionId),
        readPlan,
        writePlan,
        listSessions,
        blobs,
      }
    },

    readEntries,
    readEntry,
    readLastEntryOfKind,
    readEvents,
    readEvent,
    latestEvent,
    readEntriesBack,
    blobs,

    listSessions,
    readSessionSummary: (session: SessionId): SessionSummary | undefined => {
      assertSessionId(session)
      const row = selectSessionById.get(session)
      return row === null ? undefined : summaryOf(row)
    },
    listRecentWorkspaces,
    readMemberTimings: root => new Map(memberTimings.all(root).map(row => [row.session, row])),
    latestSession,
    latestInputFailure(session) {
      // 失败前已经入队的后续消息即使执行成功，也不代表用户已处理这次失败。
      const rows = db.query<{ reason: string }, [string]>(`
        SELECT DISTINCT reason FROM inputs
        WHERE session=?1 AND reason IS NOT NULL AND (
          state='pending' OR (state IN ('failed','rejected') AND COALESCE(failed_at, at) >=
            (SELECT COALESCE(MAX(at),0) FROM inputs WHERE session=?1 AND state IN ('consumed','included')))
        )`).all(session)
      return rows.map(row => row.reason).join('\n') || undefined
    },
    decisionHistory,
    hasSession,
    resolveSession,
    hasEntries: (session: SessionId): boolean => { assertSessionId(session); return selectAnyEntry.get(session) !== null },
    isSessionArchived,
    setSessionArchived: (session, archived) => setSessionArchived.immediate(session, archived),
    setSessionTitle,
    setSessionModel,
    readPlan,
    writePlan,
    appendEvent: (event) => appendEvent(event.session, event),
    recoveryScan: runRecoveryScan,

    createSession: (session, at, kind = 'user') => { assertSessionId(session); createSessionRow.run(session, at, kind) },
    sessionKind: (session) => { assertSessionId(session); return selectSessionKind.get(session)?.kind },
    anchorSessionWorkspace: (session, workspace) => { assertSessionId(session); anchorWorkspace.run(JSON.stringify(workspace), session) },

    forWorkspace: workspace => view(workspace),
    close(): void {
      if (owner) db.close()
    },
  }
  }
}

/**
 * `dataDir` 只收**字面路径**——前导 `~` 的展开归配置加载器（`expandHome`），本库不展开。
 *
 * ⚠️ 已踩过的坑：字面 `~` 直接交给运行时库会在 **cwd 下造一个名为 `~` 的目录**，
 * 不报错、且回环测试全绿（读写都在同一个错位置）。故此处**拒绝**而非放行——
 * 把静默错位换成一声响（能靠设计兜底的，别靠自觉）。
 */
function assertPlainDataDir(dataDir: string): string {
  if (dataDir.trim() === '') {
    throw new Error('dataDir 不得为空——数据落点须由配置加载器给出（技术方案 · 配置与密钥）')
  }
  if (dataDir === '~' || dataDir.startsWith('~/')) {
    throw new Error(
      `dataDir 含前导 \`~\`（${dataDir}）——记录库**不展开** \`~\`：展开归配置加载器` +
        `（@magic/protocol · expandHome），库只写字面路径。直通运行时库会静默落到 ` +
        `cwd 下的 \`~\` 目录（错误位置且不报错）——故此处拒绝。`,
    )
  }
  return dataDir
}

/** 会话 id 是事件分束的键——空串不是会话。 */
function assertSessionId(session: SessionId): void {
  if (session === '') {
    throw new Error('session 不得为空——SessionId 是事件分束的键（技术方案 · 记录 · 信封）')
  }
}
