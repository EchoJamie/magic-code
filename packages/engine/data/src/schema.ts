/**
 * 记录库 schema——一次建齐；**additive 变更原地迁移，不删不重建**（A3）。
 *
 * 版本 8（2026-12-08，收尾生命周期退役）：协作只剩 `open` 一态——「收尾中/已收尾」
 * 停靠态撤销（工作做完＝账面事实，收束归协调者，终局只属于归档）。旧库残留的
 * closing/closed 协作归一为 open，成员 reachability 保持迁移前原值（A3）。
 *
 * 版本 5（2026-11-27，停止语义重整）：停止运行不再写任何状态——成员不再有挂起值、
 * 协作不再有 `stopped` 态（进行中 → 归档终局两段式）。旧库残留的 `suspended` 成员值
 * 归一为 `active`、`stopped` 协作归一为 `open`（用户数据原样保留，A3）。
 *
 * 版本 4（2026-11-27，边界方案 T0.2）：`inputs` 加 `failed_from`（失败前状态，
 * G3/M4）；`runs` 加阻塞三列 `blocked_kind`/`blocked_by`/`blocked_since`（P33，
 * 重启后计时保留）。v3 → v4 全部是可空新增列，由 `initSchema` 原地 ALTER 补齐、
 * 用户数据原样保留；「备份移走」只留给无法安全补齐的库（v2/半建/坏库）。
 * 不识别的版本拒绝，不猜、不双读。
 *
 * 列口径以《0.2.0 迁移执行计划》§2 为准：
 * - `turns`：id、session、seq、status、started_at、ended_at、run、generation；
 * - `steps`：id、turn、seq、status、started_at、ended_at、provider、model；
 * - `entries`：正文与引用，`turn_id`；
 * - `events`：turn_id、step_id、generation；
 * - `inputs`：待提交输入，`turn`、`failed_from`；
 * - `attention_items`：未读/通知；
 * - `records_meta`：schema_version = 5、next_id；
 * - `runs` / `run_journal`：执行状态（含阻塞三列）与恢复索引；
 * - 协作 ledger：ledgers / ledger_members / ledger_entries / ledger_refs。
 */
import type { Database } from 'bun:sqlite'

export const SCHEMA_VERSION = '10'

export const SESSIONS_TABLE = 'sessions'
export const PROJECTS_TABLE = 'projects'
export const WORKTREES_TABLE = 'worktrees'
export const TURNS_TABLE = 'turns'
export const STEPS_TABLE = 'steps'
export const ENTRIES_TABLE = 'entries'
export const EVENTS_TABLE = 'events'
export const META_TABLE = 'records_meta'
export const ATTENTION_TABLE = 'attention_items'
export const ATTENTION_DELIVERIES_TABLE = 'attention_deliveries'
export const RUNS_TABLE = 'runs'
export const RUN_JOURNAL_TABLE = 'run_journal'
export const GOAL_TABLE = 'goal_state'
export const GOAL_VERDICTS_TABLE = 'goal_verdicts'
export const WORK_NODES_TABLE = 'work_nodes'
export const WORK_GRAPH_META_TABLE = 'work_graph_meta'
export const WORK_VERIFICATIONS_TABLE = 'work_verifications'

/**
 * 会话工作区列——**建立时锚定的那组根**（JSON 一列）。
 * 归属未记录时为 `NULL`，不从当前工作区推断。
 */
export const SESSION_WORKSPACE_COLUMN = 'workspace'

/** id 空间在 `records_meta` 里的键（预留水位——见 `ids.ts`）。 */
export const NEXT_ID_KEY = 'next_id'
const SCHEMA_VERSION_KEY = 'schema_version'

/** 具名参数——`bun:sqlite` 收 `Record<string, 标量>`。 */
export type NamedParams = Record<string, string | number | null>

const DDL = `
CREATE TABLE IF NOT EXISTS ${SESSIONS_TABLE} (
  id              TEXT    PRIMARY KEY,
  at              INTEGER NOT NULL,
  title           TEXT,
  workspace       TEXT,
  archived        INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  active_worktree TEXT,
  model           TEXT,
  model_provider  TEXT,
  plan            TEXT
);

CREATE TABLE IF NOT EXISTS ${PROJECTS_TABLE} (
  id           TEXT PRIMARY KEY,
  primary_root TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ${WORKTREES_TABLE} (
  id              TEXT PRIMARY KEY,
  project_id      TEXT NOT NULL,
  repo_common_dir TEXT NOT NULL,
  repo_name       TEXT NOT NULL,
  alias           TEXT NOT NULL,
  path            TEXT NOT NULL UNIQUE,
  branch          TEXT,
  managed         INTEGER NOT NULL CHECK (managed IN (0, 1)),
  owner_work_root TEXT,
  state           TEXT NOT NULL CHECK (state IN ('active', 'removed')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (project_id, alias)
);
CREATE INDEX IF NOT EXISTS worktrees_by_project ON ${WORKTREES_TABLE} (project_id, state);
CREATE INDEX IF NOT EXISTS worktrees_by_owner   ON ${WORKTREES_TABLE} (owner_work_root);
CREATE INDEX IF NOT EXISTS worktrees_by_repo    ON ${WORKTREES_TABLE} (repo_common_dir, state);

CREATE TABLE IF NOT EXISTS ${TURNS_TABLE} (
  id         INTEGER NOT NULL,
  session    TEXT    NOT NULL,
  seq        INTEGER NOT NULL,
  status     TEXT    NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER,
  run        TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session, id),
  UNIQUE(session, seq)
);
CREATE INDEX IF NOT EXISTS turns_by_session ON ${TURNS_TABLE} (session, id);

CREATE TABLE IF NOT EXISTS ${STEPS_TABLE} (
  -- **会话维度必须有**：turn 的编号是会话内序号，没有 session 列时两个会话
  -- 并发首跑会互踩 (turn, seq) 槽位（2026-11-26 实锤：双终端同批首跑撞唯一键）。
  session    TEXT    NOT NULL,
  id         INTEGER NOT NULL,
  turn       INTEGER NOT NULL,
  seq        INTEGER NOT NULL,
  status     TEXT    NOT NULL,
  started_at INTEGER,
  ended_at   INTEGER,
  provider   TEXT,
  model      TEXT,
  PRIMARY KEY (session, turn, id),
  UNIQUE(session, turn, seq)
);
CREATE INDEX IF NOT EXISTS steps_by_turn ON ${STEPS_TABLE} (session, turn, id);

CREATE TABLE IF NOT EXISTS ${ENTRIES_TABLE} (
  id            INTEGER PRIMARY KEY,
  session       TEXT    NOT NULL,
  turn_id       INTEGER,
  kind          TEXT    NOT NULL,
  content_kind  TEXT    NOT NULL,
  content_text  TEXT,
  content_blob  TEXT,
  payload       TEXT,
  at            INTEGER NOT NULL,
  source        TEXT
);
CREATE INDEX IF NOT EXISTS entries_by_session ON ${ENTRIES_TABLE} (session, id);
CREATE INDEX IF NOT EXISTS entries_by_turn ON ${ENTRIES_TABLE} (turn_id, id);
-- 会话目录的 at 取自每会话最新条目（相关子查询 MAX(e.at)）——
-- 只有 (session, at) 索引能让它从「扫全会话条目」变索引定位。
CREATE INDEX IF NOT EXISTS entries_by_session_at ON ${ENTRIES_TABLE} (session, at);

CREATE TABLE IF NOT EXISTS ${EVENTS_TABLE} (
  id         INTEGER PRIMARY KEY,
  session    TEXT    NOT NULL,
  turn_id    INTEGER,
  step_id    INTEGER,
  generation INTEGER NOT NULL DEFAULT 0,
  at         INTEGER NOT NULL,
  kind       TEXT    NOT NULL,
  data       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS events_by_session ON ${EVENTS_TABLE} (session, id);
CREATE INDEX IF NOT EXISTS events_by_turn ON ${EVENTS_TABLE} (turn_id, id);
-- 按 kind 取材的读面（tool.decision 历史累计、latestEvent 的 kind 过滤）——
-- 无此索引时这些查询全表扫 events，且都发生在共享事件循环上。
CREATE INDEX IF NOT EXISTS events_by_kind ON ${EVENTS_TABLE} (kind, id);

CREATE TABLE IF NOT EXISTS ${ATTENTION_TABLE} (
  id         TEXT    PRIMARY KEY NOT NULL,
  session    TEXT    NOT NULL,
  kind       TEXT    NOT NULL,
  fact       TEXT    NOT NULL,
  at         INTEGER NOT NULL,
  detail     TEXT,
  source     TEXT,
  unread     INTEGER NOT NULL CHECK (unread IN (0, 1)),
  delivered  INTEGER NOT NULL CHECK (delivered IN (0, 1))
);
CREATE INDEX IF NOT EXISTS attention_by_session ON ${ATTENTION_TABLE} (session, at DESC, id DESC);

CREATE TABLE IF NOT EXISTS ${ATTENTION_DELIVERIES_TABLE} (
  notice_id    TEXT    NOT NULL,
  receiver     TEXT    NOT NULL,
  delivered_at INTEGER NOT NULL,
  PRIMARY KEY (notice_id, receiver)
);
CREATE INDEX IF NOT EXISTS attention_deliveries_by_receiver ON ${ATTENTION_DELIVERIES_TABLE} (receiver, notice_id);

CREATE TABLE IF NOT EXISTS ${META_TABLE} (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ${RUNS_TABLE} (
  id          TEXT    PRIMARY KEY,
  pid         INTEGER,
  proc_started_at INTEGER,
  socket      TEXT,
  session     TEXT,
  turn_id     INTEGER,
  step_id     INTEGER,
  state       TEXT    NOT NULL,
  started_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  stop_reason TEXT,
  exit_code   INTEGER,
  background  INTEGER NOT NULL DEFAULT 0 CHECK (background IN (0, 1)),
  generation  INTEGER NOT NULL DEFAULT 0,
  workspace   TEXT,
  kind        TEXT,
  last_turn   TEXT,
  owned       TEXT,
  -- 阻塞态三字段（P33）：engine 写，进入阻塞态写、退出清；重启后「等了多久」由 since 算。
  blocked_kind   TEXT,
  blocked_by     TEXT,
  blocked_since  INTEGER
);
CREATE INDEX IF NOT EXISTS runs_by_session ON ${RUNS_TABLE} (session, started_at DESC);

CREATE TABLE IF NOT EXISTS ${RUN_JOURNAL_TABLE} (
  id    INTEGER PRIMARY KEY,
  run   TEXT    NOT NULL,
  seq   INTEGER NOT NULL,
  at    INTEGER NOT NULL,
  kind  TEXT    NOT NULL,
  data  TEXT,
  UNIQUE(run, seq)
);
CREATE INDEX IF NOT EXISTS journal_by_run ON ${RUN_JOURNAL_TABLE} (run, seq);

-- /goal 外部观测监工：目标状态与判决轨迹（会话级，独立于对话条目流——目标不进执行者上下文）。
CREATE TABLE IF NOT EXISTS goal_state (
  session      TEXT    PRIMARY KEY,
  text         TEXT    NOT NULL,
  set_at       INTEGER NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done')),
  elapsed_ms   INTEGER NOT NULL DEFAULT 0,
  active_since INTEGER
);

CREATE TABLE IF NOT EXISTS goal_verdicts (
  id      INTEGER PRIMARY KEY,
  session TEXT    NOT NULL,
  at      INTEGER NOT NULL,
  verdict TEXT    NOT NULL CHECK (verdict IN ('continue', 'end')),
  cause   TEXT,
  reason  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS goal_verdicts_by_session ON goal_verdicts (session, id);

-- 工作图：节点事实（会话级；独立于对话条目流——状态不进执行者上下文）。
CREATE TABLE IF NOT EXISTS work_nodes (
  node_id     TEXT PRIMARY KEY,
  collab_id   TEXT NOT NULL,
  scope       TEXT NOT NULL,
  expects     TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('working', 'pass')),
  depends_on  TEXT NOT NULL DEFAULT '[]',
  assignee_id TEXT,
  delegation_id TEXT,
  at          INTEGER NOT NULL,
  passed_at   INTEGER,
  spec        TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS work_nodes_by_collab ON work_nodes (collab_id);
CREATE INDEX IF NOT EXISTS work_nodes_by_delegation ON work_nodes (delegation_id);

-- 工作图元状态（图级阶段：authorized_at NULL＝画图阶段，非空＝执行阶段；一次性单向切入）。
CREATE TABLE IF NOT EXISTS work_graph_meta (
  collab_id     TEXT PRIMARY KEY,
  authorized_at INTEGER
);

-- 交付核验轻档记录（T4）——独立无上下文核验的输出；与 goal 判决记录分开存储。
CREATE TABLE IF NOT EXISTS work_verifications (
  delegation_id TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  at          INTEGER NOT NULL,
  data        TEXT NOT NULL,
  PRIMARY KEY (delegation_id, at)
);

-- 协作账本：独立记录流；成员会话用自己的记录流引用账本条目。
CREATE TABLE IF NOT EXISTS ledgers (
  id            TEXT PRIMARY KEY,
  origin_session TEXT NOT NULL UNIQUE,
  title         TEXT,
  data          TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  archived      INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

CREATE TABLE IF NOT EXISTS ledger_members (
  ledger     TEXT    NOT NULL,
  session    TEXT    NOT NULL,
  id         TEXT,
  role       TEXT,
  data       TEXT    NOT NULL,
  joined_at  INTEGER NOT NULL,
  PRIMARY KEY (ledger, session)
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_members_by_id ON ledger_members(id);
CREATE INDEX IF NOT EXISTS ledger_members_by_session ON ledger_members(session);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id       INTEGER PRIMARY KEY,
  ledger   TEXT    NOT NULL,
  seq      INTEGER NOT NULL,
  actor    TEXT,
  turn_id  INTEGER,
  kind     TEXT    NOT NULL,
  at       INTEGER NOT NULL,
  data     TEXT    NOT NULL,
  UNIQUE (ledger, seq)
);
CREATE INDEX IF NOT EXISTS ledger_entries_by_ledger ON ledger_entries (ledger, id);
CREATE INDEX IF NOT EXISTS ledger_entries_by_kind ON ledger_entries (ledger, kind, id);

-- 收件（原 inbox）：账本条目发给某成员后的送达/消费状态。
CREATE TABLE IF NOT EXISTS ledger_deliveries (
  position     INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient    TEXT    NOT NULL,
  ledger_entry INTEGER NOT NULL,
  state        TEXT    NOT NULL DEFAULT 'pending',
  entry        INTEGER,
  consumed_at  INTEGER,
  included_at  INTEGER,
  UNIQUE(recipient, ledger_entry)
);
CREATE INDEX IF NOT EXISTS ledger_deliveries_by_recipient ON ledger_deliveries(recipient, position);

-- 幂等操作结果（原 operations）。
CREATE TABLE IF NOT EXISTS ledger_operations (
  id     TEXT PRIMARY KEY,
  actor  TEXT NOT NULL,
  kind   TEXT NOT NULL,
  result TEXT NOT NULL
);

-- 一个成员只许一条已接受的委派。
CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_accepted_delegation
  ON ledger_entries(json_extract(data, '$.assigneeId'))
  WHERE kind='delegation' AND json_extract(data, '$.state')='accepted';

CREATE TABLE IF NOT EXISTS ledger_refs (
  entry         INTEGER NOT NULL,
  ledger_entry  INTEGER NOT NULL,
  PRIMARY KEY (entry, ledger_entry)
);
CREATE INDEX IF NOT EXISTS ledger_refs_by_ledger_entry ON ledger_refs (ledger_entry);
`

/**
 * v3→v4 原地迁移——全部是**可空新增列**（A3：记录库不删不重建；无法安全补齐才报错）。
 * 表缺席（半建库）交给后续建表；表在而列缺才 ALTER。幂等：列已存在即跳过。
 */
const V3_TO_V4_COLUMNS: readonly { readonly table: string; readonly column: string; readonly ddl: string }[] = [
  { table: 'inputs', column: 'failed_from', ddl: 'ALTER TABLE inputs ADD COLUMN failed_from TEXT' },
  { table: 'inputs', column: 'rejected_kind', ddl: 'ALTER TABLE inputs ADD COLUMN rejected_kind TEXT' },
  { table: RUNS_TABLE, column: 'blocked_kind', ddl: `ALTER TABLE ${RUNS_TABLE} ADD COLUMN blocked_kind TEXT` },
  { table: RUNS_TABLE, column: 'blocked_by', ddl: `ALTER TABLE ${RUNS_TABLE} ADD COLUMN blocked_by TEXT` },
  { table: RUNS_TABLE, column: 'blocked_since', ddl: `ALTER TABLE ${RUNS_TABLE} ADD COLUMN blocked_since INTEGER` },
]

function migrateV3toV4(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  for (const { table, column, ddl } of V3_TO_V4_COLUMNS) {
    if (!tables.has(table)) continue
    const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name))
    if (columns.has(column)) continue
    db.exec(ddl)
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('4', SCHEMA_VERSION_KEY)
}

/** v4 → v5：归一旧库残留——挂起值（已退役）还原为未写状态的原样；stopped 协作同理（停止原因由作废委派承载）。 */
function migrateV4toV5(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  if (tables.has('ledger_members')) {
    db.query("UPDATE ledger_members SET data = json_set(data, '$.reachability', 'active') WHERE json_extract(data, '$.reachability') = 'suspended'").run()
    db.query("UPDATE ledgers SET data = json_set(json_remove(data, '$.reason', '$.reasonFrom'), '$.state', 'open') WHERE json_extract(data, '$.state') = 'stopped'").run()
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('5', SCHEMA_VERSION_KEY)
}

/** v5 → v6：additive 新增 projects/worktrees 两表与 sessions.active_worktree 可空列（NULL = Primary Workspace）。 */
function migrateV5toV6(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  if (tables.has(SESSIONS_TABLE)) {
    const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${SESSIONS_TABLE})`).all().map(row => row.name))
    if (!columns.has('active_worktree')) {
      db.exec(`ALTER TABLE ${SESSIONS_TABLE} ADD COLUMN active_worktree TEXT`)
    }
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('6', SCHEMA_VERSION_KEY)
}

/** v6 → v7：sessions 加 model / model_provider 可空列——会话最近真实用过的模型（model.call.start 落账），
 *  resume 后管理者据此回答 model.list（状态栏开屏即会话真实模型，而非配置级档位）。 */
function migrateV6toV7(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  if (tables.has(SESSIONS_TABLE)) {
    const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${SESSIONS_TABLE})`).all().map(row => row.name))
    if (!columns.has('model')) db.exec(`ALTER TABLE ${SESSIONS_TABLE} ADD COLUMN model TEXT`)
    if (!columns.has('model_provider')) db.exec(`ALTER TABLE ${SESSIONS_TABLE} ADD COLUMN model_provider TEXT`)
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('7', SCHEMA_VERSION_KEY)
}

/** v7 → v8：closeCollaboration 生命周期退役——协作只剩 `open` 一态（终局只属于归档）。
 * 旧库残留的 closing/closed 归一为 open；成员 reachability 保持迁移前原值（用户数据原样保留，A3）。 */
function migrateV7toV8(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  if (tables.has('ledgers')) {
    db.query("UPDATE ledgers SET data = json_set(data, '$.state', 'open') WHERE json_extract(data, '$.state') IN ('closing', 'closed')").run()
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('8', SCHEMA_VERSION_KEY)
}

/** v8 → v9：通知投递状态按接收端拆表——既有 `delivered = 1` 原地迁移至 `attention_deliveries(receiver='local')`。 */
function migrateV8toV9(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${ATTENTION_DELIVERIES_TABLE} (
      notice_id    TEXT    NOT NULL,
      receiver     TEXT    NOT NULL,
      delivered_at INTEGER NOT NULL,
      PRIMARY KEY (notice_id, receiver)
    );
    CREATE INDEX IF NOT EXISTS attention_deliveries_by_receiver ON ${ATTENTION_DELIVERIES_TABLE} (receiver, notice_id);
  `)
  if (tables.has(ATTENTION_TABLE)) {
    db.query(
      `INSERT OR IGNORE INTO ${ATTENTION_DELIVERIES_TABLE} (notice_id, receiver, delivered_at)
       SELECT id, 'local', at FROM ${ATTENTION_TABLE} WHERE delivered = 1`,
    ).run()
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('9', SCHEMA_VERSION_KEY)
}

/** v9 → v10：sessions.plan 瞬时列 ＋ goal_state.status/elapsed_ms/active_since（既有 active 行按 set_at 起计时）。 */
function migrateV9toV10(db: Database): void {
  const sessionCols = new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(${SESSIONS_TABLE})`).all().map(row => row.name),
  )
  if (!sessionCols.has('plan')) {
    db.exec(`ALTER TABLE ${SESSIONS_TABLE} ADD COLUMN plan TEXT`)
  }
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  if (tables.has(GOAL_TABLE)) {
    const goalCols = new Set(
      db.query<{ name: string }, []>(`PRAGMA table_info(${GOAL_TABLE})`).all().map(row => row.name),
    )
    if (!goalCols.has('status')) {
      db.exec(`ALTER TABLE ${GOAL_TABLE} ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'done'))`)
    }
    if (!goalCols.has('elapsed_ms')) {
      db.exec(`ALTER TABLE ${GOAL_TABLE} ADD COLUMN elapsed_ms INTEGER NOT NULL DEFAULT 0`)
    }
    if (!goalCols.has('active_since')) {
      db.exec(`ALTER TABLE ${GOAL_TABLE} ADD COLUMN active_since INTEGER`)
      db.exec(`UPDATE ${GOAL_TABLE} SET active_since = set_at WHERE status = 'active' AND active_since IS NULL`)
    }
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run(SCHEMA_VERSION, SCHEMA_VERSION_KEY)
}

export function initSchema(db: Database, databasePath: string): void {
  db.transaction(() => {
    const tables = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).all()

    if (tables.length === 0) {
      db.exec(DDL)
      db.query(`INSERT INTO ${META_TABLE} (key, value) VALUES (?, ?)`).run(SCHEMA_VERSION_KEY, SCHEMA_VERSION)
      return
    }

    const meta = tables.some(table => table.name === META_TABLE)
      ? db.query<{ value: string }, [string]>(`SELECT value FROM ${META_TABLE} WHERE key = ?`).get(SCHEMA_VERSION_KEY)
      : null
    if (meta?.value === '3') {
      // v3 → v4 → v5 → v6 → v7 → v8 → v9 → v10：additive 变更原地迁移（A3：用户数据原样保留，不备份不移走）。
      migrateV3toV4(db)
      migrateV4toV5(db)
      migrateV5toV6(db)
      migrateV6toV7(db)
      migrateV7toV8(db)
      migrateV8toV9(db)
      migrateV9toV10(db)
    } else if (meta?.value === '4') {
      // v4 → v5 → v6 → v7 → v8 → v9 → v10：挂起残留值归一＋工作树台账可空补齐。
      migrateV4toV5(db)
      migrateV5toV6(db)
      migrateV6toV7(db)
      migrateV7toV8(db)
      migrateV8toV9(db)
      migrateV9toV10(db)
    } else if (meta?.value === '5') {
      // v5 → v6 → v7 → v8 → v9 → v10：additive 新增 projects / worktrees 表与 sessions.active_worktree。
      migrateV5toV6(db)
      migrateV6toV7(db)
      migrateV7toV8(db)
      migrateV8toV9(db)
      migrateV9toV10(db)
    } else if (meta?.value === '6') {
      // v6 → v7 → v8 → v9 → v10：sessions.model / model_provider 可空列（会话最近真实用过的模型）。
      migrateV6toV7(db)
      migrateV7toV8(db)
      migrateV8toV9(db)
      migrateV9toV10(db)
    } else if (meta?.value === '7') {
      // v7 → v8 → v9 → v10：收尾生命周期退役——closing/closed 协作归一为 open（reachability 保持原值）。
      migrateV7toV8(db)
      migrateV8toV9(db)
      migrateV9toV10(db)
    } else if (meta?.value === '8') {
      // v8 → v9 → v10：通知投递状态按接收端拆表——既有 `delivered = 1` 原地迁移至 `attention_deliveries`。
      migrateV8toV9(db)
      migrateV9toV10(db)
    } else if (meta?.value === '9') {
      // v9 → v10：sessions.plan 瞬时列 ＋ goal_state.status/elapsed_ms/active_since。
      migrateV9toV10(db)
    } else if (meta?.value !== SCHEMA_VERSION) {
      throw new Error(`记录库结构不符：需要 schema ${SCHEMA_VERSION}（v3/v4/v5/v6/v7/v8/v9 可原地迁移，请先经 engine 启动引导）；不自动重建：${databasePath}`)
    }
    // 已确认结构（或刚迁移完）：补齐本 schema 内新增的表（仍不 ALTER 已有列）。
    db.exec(DDL)
    assertColumns(db, SESSIONS_TABLE, ['id', 'at', 'title', 'workspace', 'archived', 'active_worktree', 'model', 'model_provider', 'plan'], databasePath)
    assertColumns(db, GOAL_TABLE, ['session', 'text', 'set_at', 'status', 'elapsed_ms', 'active_since'], databasePath)
    assertColumns(db, PROJECTS_TABLE, ['id', 'primary_root', 'name', 'created_at', 'updated_at'], databasePath)
    assertColumns(db, WORKTREES_TABLE, ['id', 'project_id', 'repo_common_dir', 'repo_name', 'alias', 'path', 'branch', 'managed', 'owner_work_root', 'state', 'created_at', 'updated_at'], databasePath)
    assertColumns(db, ENTRIES_TABLE, ['id', 'session', 'turn_id', 'kind', 'content_kind', 'content_text', 'content_blob', 'payload', 'at', 'source'], databasePath)
    assertColumns(db, EVENTS_TABLE, ['id', 'session', 'turn_id', 'step_id', 'generation', 'at', 'kind', 'data'], databasePath)
    assertColumns(db, ATTENTION_TABLE, ['id', 'session', 'kind', 'fact', 'at', 'detail', 'source', 'unread', 'delivered'], databasePath)
    assertColumns(db, ATTENTION_DELIVERIES_TABLE, ['notice_id', 'receiver', 'delivered_at'], databasePath)
    assertColumns(db, 'inputs', ['session', 'ref', 'body', 'purpose', 'at', 'revision', 'state', 'entry', 'turn', 'reason', 'failed_from', 'rejected_kind'], databasePath)
    assertColumns(db, RUNS_TABLE, ['id', 'pid', 'proc_started_at', 'socket', 'session', 'turn_id', 'step_id', 'state', 'started_at', 'updated_at', 'ended_at', 'stop_reason', 'exit_code', 'background', 'generation', 'workspace', 'kind', 'last_turn', 'owned', 'blocked_kind', 'blocked_by', 'blocked_since'], databasePath)
  }).immediate()
}

function assertColumns(db: Database, table: string, required: readonly string[], databasePath: string): void {
  const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name))
  if (required.some(column => !columns.has(column))) {
    throw new Error(`记录库结构不符：${table} 缺少 schema ${SCHEMA_VERSION} 的字段；不自动重建：${databasePath}`)
  }
}

/** 只读校验：旧库或半建库直接拒绝，读侧不猜结构。 */
export function assertCurrentSchema(db: Database, databasePath: string): void {
  let row: { value: string } | null = null
  try {
    row = db.query<{ value: string }, [string]>(
      `SELECT value FROM ${META_TABLE} WHERE key = ?`,
    ).get(SCHEMA_VERSION_KEY)
  } catch {
    // 连元数据表都没有——旧库 / 半建库，与版本不符同一结果。
  }
  if (row?.value !== SCHEMA_VERSION) {
    throw new Error(`记录库结构不符：需要 schema ${SCHEMA_VERSION} 的新库；不自动重建：${databasePath}`)
  }
}
