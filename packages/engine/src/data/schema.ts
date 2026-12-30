/**
 * 记录库 schema——一次建齐；**additive 变更原地迁移，不删不重建**。
 *
 * - 版本 11：引入极简 Board 协作表（`collab_members` / `board_messages` / `board_tasks`）
 *   与 `projects` / `worktrees` / `sessions.active_worktree` / `goal_*`；
 * - 版本 8（收尾生命周期退役）：协作只剩 `open` 一态，旧库残留状态归一为 `open`；
 * - 版本 5（停止语义重整）：旧库残留的 `suspended` 成员值归一为 `active`、`stopped` 协作归一为 `open`；
 * - 版本 4：`inputs` 加 `failed_from`、`runs` 加阻塞三列 `blocked_kind`/`blocked_by`/`blocked_since`，
 *   由 `initSchema` 原地 `ALTER` 补齐、用户数据原样保留；「备份移走」只留给无法安全补齐的旧库。
 *   不识别的版本直接拒绝，不猜、不双读。
 *
 * 当前主要表结构（`schema_version = 15`）：
 * - `sessions` / `turns` / `steps` / `entries` / `events`：会话（含持久 `kind` 归属）、轮次、步骤、条目与事件日志；
 * - `projects` / `worktrees`：项目级与 worktree 状态及占用仲裁；
 * - `inputs` / `attention_items` / `attention_deliveries`：待提交输入队列、未读提醒与投递记录；
 * - `records_meta`：`schema_version = 15`、`next_id`；
 * - `runs` / `run_journal`：执行状态（含阻塞三列）与恢复索引；
 * - `goal_state` / `goal_verdicts`：`/goal` 外部监工状态与判决轨迹；
 * - `collab_members` / `board_messages` / `board_tasks`：协作名册、消息板与任务板；
 * - `schedules` / `schedule_runs`：定时任务定义（含可选模型配置）、运行历史（含 `final_entry_id` 与实际模型审计列）与收件箱隔离状态。
 */
import type { Database } from 'bun:sqlite'

export const SCHEMA_VERSION = '15'

export const SESSIONS_TABLE = 'sessions'
export const PROJECTS_TABLE = 'projects'
export const WORKTREES_TABLE = 'worktrees'
export const TURNS_TABLE = 'turns'
export const STEPS_TABLE = 'steps'
export const ENTRIES_TABLE = 'entries'
export const EVENTS_TABLE = 'events'
export const INPUTS_TABLE = 'inputs'
export const META_TABLE = 'records_meta'
export const ATTENTION_TABLE = 'attention_items'
export const ATTENTION_DELIVERIES_TABLE = 'attention_deliveries'
export const RUNS_TABLE = 'runs'
export const RUN_JOURNAL_TABLE = 'run_journal'
export const GOAL_TABLE = 'goal_state'
export const GOAL_VERDICTS_TABLE = 'goal_verdicts'
export const COLLAB_MEMBERS_TABLE = 'collab_members'
export const BOARD_MESSAGES_TABLE = 'board_messages'
export const BOARD_TASKS_TABLE = 'board_tasks'
export const SCHEDULES_TABLE = 'schedules'
export const SCHEDULE_RUNS_TABLE = 'schedule_runs'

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
  plan            TEXT,
  model_choice    TEXT,
  kind            TEXT    NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'worker', 'schedule'))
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

CREATE TABLE IF NOT EXISTS ${INPUTS_TABLE} (
  session       TEXT    NOT NULL,
  ref           TEXT    NOT NULL,
  body          TEXT    NOT NULL,
  purpose       TEXT    NOT NULL,
  at            INTEGER NOT NULL,
  revision      INTEGER NOT NULL DEFAULT 0,
  state         TEXT    NOT NULL DEFAULT 'pending',
  entry         INTEGER,
  turn          INTEGER,
  reason        TEXT,
  failed_from   TEXT,
  failed_at     INTEGER,
  rejected_kind TEXT,
  PRIMARY KEY (session, ref)
);
CREATE INDEX IF NOT EXISTS inputs_by_session_state ON ${INPUTS_TABLE} (session, state);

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
  -- 阻塞态三字段：engine 写，进入阻塞态写、退出清；重启后「等了多久」由 since 算。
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

-- 协作内核（schema v11 · MAGIC-19）：3 张瘦表替代旧 9 张 work_nodes/ledger* 表。
CREATE TABLE IF NOT EXISTS ${COLLAB_MEMBERS_TABLE} (
  collab_id      TEXT    NOT NULL,
  name           TEXT    NOT NULL,
  session_id     TEXT    NOT NULL UNIQUE,
  role           TEXT,
  state          TEXT    NOT NULL CHECK (state IN ('working', 'waiting', 'stopped')),
  workspace_mode TEXT    NOT NULL CHECK (workspace_mode IN ('inherit', 'worktree')),
  worktree_path  TEXT,
  model_json     TEXT,
  readonly       INTEGER NOT NULL DEFAULT 0 CHECK (readonly IN (0, 1)),
  task_id        TEXT,
  read_seq       INTEGER NOT NULL DEFAULT 0,
  last_post_seq  INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (collab_id, name)
);
CREATE INDEX IF NOT EXISTS collab_members_by_session ON ${COLLAB_MEMBERS_TABLE} (session_id);

CREATE TABLE IF NOT EXISTS ${BOARD_MESSAGES_TABLE} (
  collab_id      TEXT    NOT NULL,
  seq            INTEGER NOT NULL,
  sender         TEXT    NOT NULL,
  content        TEXT    NOT NULL,
  mentions_json  TEXT    NOT NULL DEFAULT '[]',
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (collab_id, seq)
);

CREATE TABLE IF NOT EXISTS ${BOARD_TASKS_TABLE} (
  id              TEXT    NOT NULL,
  collab_id       TEXT    NOT NULL,
  title           TEXT    NOT NULL,
  depends_on_json TEXT    NOT NULL DEFAULT '[]',
  owner           TEXT,
  status          TEXT    NOT NULL CHECK (status IN ('pending', 'in_progress', 'done')),
  note            TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (collab_id, id)
);

-- 定时任务与收件箱：调度定义独立于会话，运行记录与隔离会话 1:1 绑定。
CREATE TABLE IF NOT EXISTS ${SCHEDULES_TABLE} (
  id                   TEXT    PRIMARY KEY,
  title                TEXT    NOT NULL,
  workspace            TEXT    NOT NULL,
  prompt               TEXT    NOT NULL,
  trigger_json         TEXT    NOT NULL,
  model_json           TEXT,
  status               TEXT    NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'faulted')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  next_run_at          INTEGER,
  last_run_at          INTEGER,
  last_run_outcome     TEXT    CHECK (last_run_outcome IS NULL OR last_run_outcome IN ('succeeded', 'failed', 'interrupted')),
  last_run_summary     TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_by_status_next_run ON ${SCHEDULES_TABLE} (status, next_run_at);
CREATE INDEX IF NOT EXISTS schedules_by_workspace_status ON ${SCHEDULES_TABLE} (workspace, status);

CREATE TABLE IF NOT EXISTS ${SCHEDULE_RUNS_TABLE} (
  id             TEXT    PRIMARY KEY,
  schedule_id    TEXT    NOT NULL,
  session_id     TEXT    NOT NULL UNIQUE,
  scheduled_for  INTEGER NOT NULL,
  started_at     INTEGER NOT NULL,
  ended_at       INTEGER,
  outcome        TEXT    NOT NULL CHECK (outcome IN ('running', 'succeeded', 'failed', 'interrupted')),
  summary        TEXT,
  error          TEXT,
  inbox_status   TEXT    NOT NULL DEFAULT 'unread' CHECK (inbox_status IN ('unread', 'archived', 'promoted')),
  promoted_at    INTEGER,
  final_entry_id INTEGER,
  model_choice   TEXT,
  model_provider TEXT,
  model_name     TEXT
);
CREATE INDEX IF NOT EXISTS schedule_runs_by_inbox_started ON ${SCHEDULE_RUNS_TABLE} (inbox_status, started_at DESC);
CREATE INDEX IF NOT EXISTS schedule_runs_by_schedule_started ON ${SCHEDULE_RUNS_TABLE} (schedule_id, started_at DESC);
`

/**
 * v3→v4 原地迁移——全部是**可空新增列**（记录库不删不重建；无法安全补齐才报错）。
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
 * 旧库残留的 closing/closed 归一为 open；成员 reachability 保持迁移前原值（用户数据原样保留）。 */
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
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('10', SCHEMA_VERSION_KEY)
}

const RETIRED_COLLAB_TABLES: readonly string[] = [
  'work_nodes',
  'work_graph_meta',
  'work_verifications',
  'ledgers',
  'ledger_members',
  'ledger_entries',
  'ledger_deliveries',
  'ledger_operations',
  'ledger_refs',
]

/** v10 → v11：退役 9 张旧协作/工作图/账本表，新建 3 张 Board 瘦表；完整保留 sessions / turns / entries / events。 */
function migrateV10toV11(db: Database): void {
  for (const table of RETIRED_COLLAB_TABLES) {
    db.exec(`DROP TABLE IF EXISTS ${table}`)
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('11', SCHEMA_VERSION_KEY)
}

/** v11 → v12：additive 新增 schedules / schedule_runs 两表，完整保留既有会话与业务数据。 */
function migrateV11toV12(db: Database): void {
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('12', SCHEMA_VERSION_KEY)
}

function migrateV12toV13(db: Database): void {
  const columns = new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(${SESSIONS_TABLE})`).all().map(row => row.name),
  )
  if (!columns.has('model_choice')) {
    db.exec(`ALTER TABLE ${SESSIONS_TABLE} ADD COLUMN model_choice TEXT`)
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('13', SCHEMA_VERSION_KEY)
}

function migrateV13toV14(db: Database): void {
  const inputCols = new Set(
    db.query<{ name: string }, []>(`PRAGMA table_info(${INPUTS_TABLE})`).all().map(row => row.name),
  )
  if (!inputCols.has('failed_at')) {
    db.exec('ALTER TABLE inputs ADD COLUMN failed_at INTEGER')
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run('14', SCHEMA_VERSION_KEY)
}

/**
 * v14 → v15（单次幂等迁移）：
 * 1. `sessions` 新增持久 `kind` 列并原地回填既有 worker、未晋升定时任务与历史孤儿 worker；
 * 2. `schedules` 新增 `model_json` 可空列；
 * 3. `schedule_runs` 新增 `final_entry_id` 与实际运行模型审计三列（`model_choice` / `model_provider` / `model_name`）。
 */
function migrateV14toV15(db: Database): void {
  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name),
  )
  if (tables.has(SESSIONS_TABLE)) {
    const columns = new Set(
      db.query<{ name: string }, []>(`PRAGMA table_info(${SESSIONS_TABLE})`).all().map(row => row.name),
    )
    if (!columns.has('kind')) {
      db.exec(`ALTER TABLE ${SESSIONS_TABLE} ADD COLUMN kind TEXT NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'worker', 'schedule'))`)
    }
    if (tables.has(COLLAB_MEMBERS_TABLE)) {
      db.exec(`
        UPDATE ${SESSIONS_TABLE}
           SET kind = 'worker'
         WHERE id IN (SELECT session_id FROM ${COLLAB_MEMBERS_TABLE} WHERE name != 'coordinator')
      `)
    }
    if (tables.has(SCHEDULE_RUNS_TABLE)) {
      db.exec(`
        UPDATE ${SESSIONS_TABLE}
           SET kind = 'schedule'
         WHERE id IN (SELECT session_id FROM ${SCHEDULE_RUNS_TABLE} WHERE inbox_status != 'promoted')
      `)
    }
    if (tables.has(ENTRIES_TABLE)) {
      // 历史 v11 退役旧协作表后残留的未登记 worker 会话：无标题、无真实用户条目（排除 notice/handoff），且至少有一条 agent-message。
      const unregisteredGuard = tables.has(COLLAB_MEMBERS_TABLE)
        ? `AND NOT EXISTS (SELECT 1 FROM ${COLLAB_MEMBERS_TABLE} cm WHERE cm.session_id = ${SESSIONS_TABLE}.id)`
        : ''
      const notScheduleGuard = tables.has(SCHEDULE_RUNS_TABLE)
        ? `AND NOT EXISTS (SELECT 1 FROM ${SCHEDULE_RUNS_TABLE} sr WHERE sr.session_id = ${SESSIONS_TABLE}.id)`
        : ''
      db.exec(`
        UPDATE ${SESSIONS_TABLE}
           SET kind = 'worker'
         WHERE kind = 'user'
           AND title IS NULL
           ${unregisteredGuard}
           ${notScheduleGuard}
           AND EXISTS (
             SELECT 1 FROM ${ENTRIES_TABLE} e
              WHERE e.session = ${SESSIONS_TABLE}.id
                AND e.kind = 'agent-message'
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${ENTRIES_TABLE} e
              WHERE e.session = ${SESSIONS_TABLE}.id
                AND e.kind = 'user'
                AND COALESCE(CASE WHEN e.payload IS NOT NULL AND json_valid(e.payload) THEN json_extract(e.payload, '$.notice') END, 0) != 1
                AND COALESCE(CASE WHEN e.payload IS NOT NULL AND json_valid(e.payload) THEN json_extract(e.payload, '$.handoff') END, 0) != 1
           )
      `)
    }
  }
  if (tables.has(SCHEDULES_TABLE)) {
    const scheduleCols = new Set(
      db.query<{ name: string }, []>(`PRAGMA table_info(${SCHEDULES_TABLE})`).all().map(row => row.name),
    )
    if (!scheduleCols.has('model_json')) {
      db.exec(`ALTER TABLE ${SCHEDULES_TABLE} ADD COLUMN model_json TEXT`)
    }
  }
  if (tables.has(SCHEDULE_RUNS_TABLE)) {
    const runCols = new Set(
      db.query<{ name: string }, []>(`PRAGMA table_info(${SCHEDULE_RUNS_TABLE})`).all().map(row => row.name),
    )
    if (!runCols.has('final_entry_id')) db.exec(`ALTER TABLE ${SCHEDULE_RUNS_TABLE} ADD COLUMN final_entry_id INTEGER`)
    if (!runCols.has('model_choice')) db.exec(`ALTER TABLE ${SCHEDULE_RUNS_TABLE} ADD COLUMN model_choice TEXT`)
    if (!runCols.has('model_provider')) db.exec(`ALTER TABLE ${SCHEDULE_RUNS_TABLE} ADD COLUMN model_provider TEXT`)
    if (!runCols.has('model_name')) db.exec(`ALTER TABLE ${SCHEDULE_RUNS_TABLE} ADD COLUMN model_name TEXT`)
  }
  db.query(`UPDATE ${META_TABLE} SET value = ? WHERE key = ?`).run(SCHEMA_VERSION, SCHEMA_VERSION_KEY)
}

// 引导和直接开库共用迁移顺序，能原地升级的版本不走备份重建。
const migrations = [
  ['3', migrateV3toV4], ['4', migrateV4toV5], ['5', migrateV5toV6], ['6', migrateV6toV7],
  ['7', migrateV7toV8], ['8', migrateV8toV9], ['9', migrateV9toV10], ['10', migrateV10toV11],
  ['11', migrateV11toV12], ['12', migrateV12toV13], ['13', migrateV13toV14], ['14', migrateV14toV15],
] as const

export function migrationIndex(version: string | undefined): number {
  return migrations.findIndex(([from]) => version === from)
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
    if (meta?.value !== SCHEMA_VERSION) {
      const start = migrationIndex(meta?.value)
      if (start === -1) {
        throw new Error(`记录库结构不符：需要 schema ${SCHEMA_VERSION}（v3..v14 可原地迁移，请先经 engine 启动引导）；不自动重建：${databasePath}`)
      }
      for (const [, migrate] of migrations.slice(start)) migrate(db)
    }
    // 已确认结构（或刚迁移完）：补齐本 schema 内新增的表（仍不 ALTER 已有列）。
    db.exec(DDL)
    assertColumns(db, SESSIONS_TABLE, ['id', 'at', 'title', 'workspace', 'archived', 'active_worktree', 'model', 'model_provider', 'plan', 'model_choice', 'kind'], databasePath)
    assertColumns(db, GOAL_TABLE, ['session', 'text', 'set_at', 'status', 'elapsed_ms', 'active_since'], databasePath)
    assertColumns(db, PROJECTS_TABLE, ['id', 'primary_root', 'name', 'created_at', 'updated_at'], databasePath)
    assertColumns(db, WORKTREES_TABLE, ['id', 'project_id', 'repo_common_dir', 'repo_name', 'alias', 'path', 'branch', 'managed', 'owner_work_root', 'state', 'created_at', 'updated_at'], databasePath)
    assertColumns(db, ENTRIES_TABLE, ['id', 'session', 'turn_id', 'kind', 'content_kind', 'content_text', 'content_blob', 'payload', 'at', 'source'], databasePath)
    assertColumns(db, EVENTS_TABLE, ['id', 'session', 'turn_id', 'step_id', 'generation', 'at', 'kind', 'data'], databasePath)
    assertColumns(db, ATTENTION_TABLE, ['id', 'session', 'kind', 'fact', 'at', 'detail', 'source', 'unread', 'delivered'], databasePath)
    assertColumns(db, ATTENTION_DELIVERIES_TABLE, ['notice_id', 'receiver', 'delivered_at'], databasePath)
    assertColumns(db, 'inputs', ['session', 'ref', 'body', 'purpose', 'at', 'revision', 'state', 'entry', 'turn', 'reason', 'failed_from', 'failed_at', 'rejected_kind'], databasePath)
    assertColumns(db, RUNS_TABLE, ['id', 'pid', 'proc_started_at', 'socket', 'session', 'turn_id', 'step_id', 'state', 'started_at', 'updated_at', 'ended_at', 'stop_reason', 'exit_code', 'background', 'generation', 'workspace', 'kind', 'last_turn', 'owned', 'blocked_kind', 'blocked_by', 'blocked_since'], databasePath)
    assertColumns(db, COLLAB_MEMBERS_TABLE, ['collab_id', 'name', 'session_id', 'role', 'state', 'workspace_mode', 'worktree_path', 'model_json', 'readonly', 'task_id', 'read_seq', 'last_post_seq', 'last_error', 'updated_at'], databasePath)
    assertColumns(db, BOARD_MESSAGES_TABLE, ['collab_id', 'seq', 'sender', 'content', 'mentions_json', 'created_at'], databasePath)
    assertColumns(db, BOARD_TASKS_TABLE, ['id', 'collab_id', 'title', 'depends_on_json', 'owner', 'status', 'note', 'updated_at'], databasePath)
    assertColumns(db, SCHEDULES_TABLE, ['id', 'title', 'workspace', 'prompt', 'trigger_json', 'model_json', 'status', 'consecutive_failures', 'next_run_at', 'last_run_at', 'last_run_outcome', 'last_run_summary', 'created_at', 'updated_at'], databasePath)
    assertColumns(db, SCHEDULE_RUNS_TABLE, ['id', 'schedule_id', 'session_id', 'scheduled_for', 'started_at', 'ended_at', 'outcome', 'summary', 'error', 'inbox_status', 'promoted_at', 'final_entry_id', 'model_choice', 'model_provider', 'model_name'], databasePath)
  }).immediate()
}

function assertColumns(db: Database, table: string, required: readonly string[], databasePath: string): void {
  const columns = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(row => row.name))
  if (required.some(column => !columns.has(column))) {
    throw new Error(`记录库结构不符：${table} 缺少 schema ${SCHEMA_VERSION} 的字段；不自动重建：${databasePath}`)
  }
}

/** 判断错误是否为 SQLite 写锁/忙超时（不应被降级成空状态或结构不符）。 */
export function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { readonly code?: unknown }).code
  if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return true
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('SQLITE_BUSY') || message.includes('database is locked')
}

/** 只读校验：旧库或半建库直接拒绝，读侧不猜结构。 */
export function assertCurrentSchema(db: Database, databasePath: string): void {
  let row: { value: string } | null = null
  try {
    row = db.query<{ value: string }, [string]>(
      `SELECT value FROM ${META_TABLE} WHERE key = ?`,
    ).get(SCHEMA_VERSION_KEY)
  } catch (error) {
    if (isSqliteBusyError(error)) throw error
    // 连元数据表都没有——旧库 / 半建库，与版本不符同一结果。
  }
  if (row?.value !== SCHEMA_VERSION) {
    throw new Error(`记录库结构不符：需要 schema ${SCHEMA_VERSION} 的新库；不自动重建：${databasePath}`)
  }
}
