import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME, DATA_DIR, MAIN_GROUP_FOLDER, STORE_DIR } from './config.js';
import { REGISTERED_GROUPS_SCHEMA } from './db-schema.js';
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import { NewMessage, RegisteredGroup, ScheduledTask, TaskRunLog } from './types.js';

let db: Database.Database;

function createSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TEXT,
      channel TEXT,
      is_group INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      sender_name TEXT,
      content TEXT,
      timestamp TEXT,
      is_from_me INTEGER,
      is_bot_message INTEGER DEFAULT 0,
      PRIMARY KEY (id, chat_jid),
      FOREIGN KEY (chat_jid) REFERENCES chats(jid)
    );
    CREATE INDEX IF NOT EXISTS idx_timestamp ON messages(timestamp);

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      group_folder TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      next_run TEXT,
      last_run TEXT,
      last_result TEXT,
      status TEXT DEFAULT 'active',
      task_type TEXT DEFAULT 'standard',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_next_run ON scheduled_tasks(next_run);
    CREATE INDEX IF NOT EXISTS idx_status ON scheduled_tasks(status);

    CREATE TABLE IF NOT EXISTS task_run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_task_run_logs ON task_run_logs(task_id, run_at);

    CREATE TABLE IF NOT EXISTS router_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      group_folder TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );
    ${REGISTERED_GROUPS_SCHEMA};
  `);

  // Add context_mode column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE scheduled_tasks ADD COLUMN context_mode TEXT DEFAULT 'isolated'`,
    );
  } catch {
    /* column already exists */
  }

  // Add task_type column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE scheduled_tasks ADD COLUMN task_type TEXT DEFAULT 'standard'`,
    );
  } catch {
    /* column already exists */
  }

  // Add is_bot_message column if it doesn't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE messages ADD COLUMN is_bot_message INTEGER DEFAULT 0`,
    );
    // Backfill: mark existing bot messages that used the content prefix pattern
    database.prepare(
      `UPDATE messages SET is_bot_message = 1 WHERE content LIKE ?`,
    ).run(`${ASSISTANT_NAME}:%`);
  } catch {
    /* column already exists */
  }

  // Add is_context_only column (reactions / proactive posts — never trigger the agent)
  try {
    database.exec(
      `ALTER TABLE messages ADD COLUMN is_context_only INTEGER DEFAULT 0`,
    );
  } catch {
    /* column already exists */
  }

  // Add expires_at column for self-expiring tasks (proactive watches)
  try {
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN expires_at TEXT`);
  } catch {
    /* column already exists */
  }

  // Add channel and is_group columns if they don't exist (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE chats ADD COLUMN channel TEXT`,
    );
    database.exec(
      `ALTER TABLE chats ADD COLUMN is_group INTEGER DEFAULT 0`,
    );
    // Backfill from JID patterns
    database.exec(`UPDATE chats SET channel = 'discord', is_group = 1 WHERE jid LIKE 'dc:%'`);
    database.exec(`UPDATE chats SET channel = 'telegram', is_group = 1 WHERE jid LIKE 'tg:%'`);
  } catch {
    /* columns already exist */
  }

  // Add is_admin column to registered_groups (migration for existing DBs)
  try {
    database.exec(
      `ALTER TABLE registered_groups ADD COLUMN is_admin INTEGER DEFAULT 0`,
    );
    // Backfill: the group with folder='main' was historically the admin group
    database.exec(
      `UPDATE registered_groups SET is_admin = 1 WHERE folder = '${MAIN_GROUP_FOLDER}'`,
    );
  } catch {
    /* column already exists */
  }
}

/**
 * Full-text index over message content and sender names (SQLite FTS5, BM25
 * ranking) for the search_history tool. External-content table kept in sync
 * by triggers; built from existing rows the first time it is created.
 * Requires PRAGMA recursive_triggers=ON so INSERT OR REPLACE (which deletes
 * the old row) also fires the delete trigger.
 */
function ensureMessageSearchIndex(database: Database.Database): void {
  const exists = database
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'`)
    .get();
  database.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content, sender_name,
      content = 'messages', content_rowid = 'rowid',
      tokenize = 'porter unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content, sender_name) VALUES (new.rowid, new.content, new.sender_name);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, sender_name) VALUES ('delete', old.rowid, old.content, old.sender_name);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, sender_name) VALUES ('delete', old.rowid, old.content, old.sender_name);
      INSERT INTO messages_fts(rowid, content, sender_name) VALUES (new.rowid, new.content, new.sender_name);
    END;
  `);
  if (!exists) {
    database.exec(`INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')`);
    logger.info('Built full-text index for message history search');
  }
}

function openDatabase(database: Database.Database): void {
  database.pragma('recursive_triggers = ON');
  createSchema(database);
  ensureMessageSearchIndex(database);
}

export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new Database(dbPath);
  openDatabase(db);

  // Migrate from JSON files if they exist
  migrateJsonState();
}

/** @internal - for tests only. Creates a fresh in-memory database. */
export function _initTestDatabase(): void {
  db = new Database(':memory:');
  openDatabase(db);
}

/**
 * Store chat metadata only (no message content).
 * Used for all chats to enable group discovery without storing sensitive content.
 */
export function storeChatMetadata(
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
): void {
  const ch = channel ?? null;
  const group = isGroup === undefined ? null : isGroup ? 1 : 0;

  if (name) {
    // Update with name, preserving existing timestamp if newer
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, name, timestamp, ch, group);
  } else {
    // Update timestamp only, preserve existing name if any
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, chatJid, timestamp, ch, group);
  }
}

export interface ChatInfo {
  jid: string;
  name: string;
  last_message_time: string;
  channel: string;
  is_group: number;
}

/**
 * Get all known chats, ordered by most recent activity.
 */
export function getAllChats(): ChatInfo[] {
  return db
    .prepare(
      `
    SELECT jid, name, last_message_time, channel, is_group
    FROM chats
    ORDER BY last_message_time DESC
  `,
    )
    .all() as ChatInfo[];
}

/**
 * Store a message with full content.
 * Only call this for registered groups where message history is needed.
 */
export function storeMessage(msg: NewMessage): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, timestamp, is_from_me, is_bot_message, is_context_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
    msg.is_context_only ? 1 : 0,
  );
}

/**
 * Store a message directly.
 */
export function storeMessageDirect(msg: {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me: boolean;
  is_bot_message?: boolean;
  is_context_only?: boolean;
}): void {
  storeMessage(msg);
}

export function getNewMessages(
  jids: string[],
  lastTimestamp: string,
  botPrefix: string,
): { messages: NewMessage[]; newTimestamp: string } {
  if (jids.length === 0) return { messages: [], newTimestamp: lastTimestamp };

  const placeholders = jids.map(() => '?').join(',');
  // Filter bot messages using both the is_bot_message flag AND the content
  // prefix as a backstop for messages written before the migration ran.
  const sql = `
    SELECT id, chat_jid, sender, sender_name, content, timestamp,
      is_context_only = 1 AS is_context_only
    FROM messages
    WHERE timestamp > ? AND chat_jid IN (${placeholders})
      AND is_bot_message = 0 AND content NOT LIKE ?
      AND content != '' AND content IS NOT NULL
    ORDER BY timestamp
  `;

  const rows = normalizeRows(
    db.prepare(sql).all(lastTimestamp, ...jids, `${botPrefix}:%`),
  );

  let newTimestamp = lastTimestamp;
  for (const row of rows) {
    if (row.timestamp > newTimestamp) newTimestamp = row.timestamp;
  }

  return { messages: rows, newTimestamp };
}

export function getMessagesSince(
  chatJid: string,
  sinceTimestamp: string,
  botPrefix: string,
): NewMessage[] {
  // Filter bot messages using both the is_bot_message flag AND the content
  // prefix as a backstop for messages written before the migration ran.
  const sql = `
    SELECT id, chat_jid, sender, sender_name, content, timestamp,
      is_context_only = 1 AS is_context_only
    FROM messages
    WHERE chat_jid = ? AND timestamp > ?
      AND is_bot_message = 0 AND content NOT LIKE ?
      AND content != '' AND content IS NOT NULL
    ORDER BY timestamp
  `;
  return normalizeRows(
    db.prepare(sql).all(chatJid, sinceTimestamp, `${botPrefix}:%`),
  );
}

function normalizeRows(rows: unknown[]): NewMessage[] {
  return (rows as Array<Omit<NewMessage, 'is_context_only'> & { is_context_only: number }>).map(
    (r) => ({ ...r, is_context_only: r.is_context_only === 1 }),
  );
}

export function createTask(
  task: Omit<ScheduledTask, 'last_run' | 'last_result'>,
): void {
  db.prepare(
    `
    INSERT INTO scheduled_tasks (id, group_folder, chat_jid, prompt, schedule_type, schedule_value, context_mode, task_type, next_run, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    task.id,
    task.group_folder,
    task.chat_jid,
    task.prompt,
    task.schedule_type,
    task.schedule_value,
    task.context_mode || 'isolated',
    task.task_type || 'standard',
    task.next_run,
    task.status,
    task.created_at,
    task.expires_at ?? null,
  );
}

export function getTaskById(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined;
}

export function getAllTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[];
}

export function updateTask(
  id: string,
  updates: Partial<
    Pick<
      ScheduledTask,
      'prompt' | 'schedule_type' | 'schedule_value' | 'next_run' | 'status'
    >
  >,
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.prompt !== undefined) {
    fields.push('prompt = ?');
    values.push(updates.prompt);
  }
  if (updates.schedule_type !== undefined) {
    fields.push('schedule_type = ?');
    values.push(updates.schedule_type);
  }
  if (updates.schedule_value !== undefined) {
    fields.push('schedule_value = ?');
    values.push(updates.schedule_value);
  }
  if (updates.next_run !== undefined) {
    fields.push('next_run = ?');
    values.push(updates.next_run);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }

  if (fields.length === 0) return;

  values.push(id);
  db.prepare(
    `UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`,
  ).run(...values);
}

export function deleteTask(id: string): void {
  // Delete child records first (FK constraint)
  db.prepare('DELETE FROM task_run_logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
}

export function getDueTasks(): ScheduledTask[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `
    SELECT * FROM scheduled_tasks
    WHERE status = 'active' AND next_run IS NOT NULL AND next_run <= ?
    ORDER BY next_run
  `,
    )
    .all(now) as ScheduledTask[];
}

export function updateTaskAfterRun(
  id: string,
  nextRun: string | null,
  lastResult: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE scheduled_tasks
    SET next_run = ?, last_run = ?, last_result = ?, status = CASE WHEN ? IS NULL THEN 'completed' ELSE status END
    WHERE id = ?
  `,
  ).run(nextRun, now, lastResult, nextRun, id);
}

export function logTaskRun(log: TaskRunLog): void {
  db.prepare(
    `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    log.task_id,
    log.run_at,
    log.duration_ms,
    log.status,
    log.result,
    log.error,
  );
}

// --- Router state accessors ---

export function getRouterState(key: string): string | undefined {
  const row = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setRouterState(key: string, value: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, value);
}

// --- Session accessors ---

export function setSession(groupFolder: string, sessionId: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (group_folder, session_id) VALUES (?, ?)',
  ).run(groupFolder, sessionId);
}

export function deleteSession(groupFolder: string): void {
  db.prepare('DELETE FROM sessions WHERE group_folder = ?').run(groupFolder);
}

export function getAllSessions(): Record<string, string> {
  const rows = db
    .prepare('SELECT group_folder, session_id FROM sessions')
    .all() as Array<{ group_folder: string; session_id: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.group_folder] = row.session_id;
  }
  return result;
}

// --- Registered group accessors ---

export function getRegisteredGroup(
  jid: string,
): (RegisteredGroup & { jid: string }) | undefined {
  const row = db
    .prepare('SELECT * FROM registered_groups WHERE jid = ?')
    .get(jid) as
    | {
        jid: string;
        name: string;
        folder: string;
        trigger_pattern: string;
        added_at: string;
        container_config: string | null;
        requires_trigger: number | null;
        is_admin: number | null;
      }
    | undefined;
  if (!row) return undefined;
  if (!isValidGroupFolder(row.folder)) {
    logger.warn(
      { jid: row.jid, folder: row.folder },
      'Skipping registered group with invalid folder',
    );
    return undefined;
  }
  return {
    jid: row.jid,
    name: row.name,
    folder: row.folder,
    trigger: row.trigger_pattern,
    added_at: row.added_at,
    containerConfig: row.container_config
      ? JSON.parse(row.container_config)
      : undefined,
    requiresTrigger: row.requires_trigger === null ? undefined : row.requires_trigger === 1,
    isAdmin: row.is_admin === 1,
  };
}

export function setRegisteredGroup(
  jid: string,
  group: RegisteredGroup,
): void {
  if (!isValidGroupFolder(group.folder)) {
    throw new Error(`Invalid group folder "${group.folder}" for JID ${jid}`);
  }
  db.prepare(
    `INSERT OR REPLACE INTO registered_groups (jid, name, folder, trigger_pattern, added_at, container_config, requires_trigger, is_admin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    jid,
    group.name,
    group.folder,
    group.trigger,
    group.added_at,
    group.containerConfig ? JSON.stringify(group.containerConfig) : null,
    group.requiresTrigger === undefined ? 1 : group.requiresTrigger ? 1 : 0,
    group.isAdmin ? 1 : 0,
  );
}

export function getAllRegisteredGroups(): Record<string, RegisteredGroup> {
  const rows = db
    .prepare('SELECT * FROM registered_groups')
    .all() as Array<{
    jid: string;
    name: string;
    folder: string;
    trigger_pattern: string;
    added_at: string;
    container_config: string | null;
    requires_trigger: number | null;
    is_admin: number | null;
  }>;
  const result: Record<string, RegisteredGroup> = {};
  for (const row of rows) {
    if (!isValidGroupFolder(row.folder)) {
      logger.warn(
        { jid: row.jid, folder: row.folder },
        'Skipping registered group with invalid folder',
      );
      continue;
    }
    result[row.jid] = {
      name: row.name,
      folder: row.folder,
      trigger: row.trigger_pattern,
      added_at: row.added_at,
      containerConfig: row.container_config
        ? JSON.parse(row.container_config)
        : undefined,
      requiresTrigger: row.requires_trigger === null ? undefined : row.requires_trigger === 1,
      isAdmin: row.is_admin === 1,
    };
  }
  return result;
}

// --- Admin group helpers ---

/** Check if a group folder belongs to the admin group (for modules that only have a folder string). */
export function isAdminGroupFolder(folder: string): boolean {
  const row = db
    .prepare('SELECT is_admin FROM registered_groups WHERE folder = ?')
    .get(folder) as { is_admin: number | null } | undefined;
  return row?.is_admin === 1;
}

/** Clear the admin flag on all groups (call before setting a new admin group). */
export function clearAdminGroupFlag(): void {
  db.prepare('UPDATE registered_groups SET is_admin = 0 WHERE is_admin = 1').run();
}

// --- Stats ---

export interface SystemStats {
  messagesToday: number;
  totalMessages: number;
  registeredGroups: number;
  activeTasks: number;
  pausedTasks: number;
  uptime: string;
}

export function getStats(): SystemStats {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const startOfDayIso = startOfDay.toISOString();

  const messagesToday = (db.prepare(
    `SELECT COUNT(*) as count FROM messages WHERE timestamp >= ? AND is_bot_message = 0`,
  ).get(startOfDayIso) as { count: number }).count;

  const totalMessages = (db.prepare(
    `SELECT COUNT(*) as count FROM messages WHERE is_bot_message = 0`,
  ).get() as { count: number }).count;

  const registeredGroups = (db.prepare(
    `SELECT COUNT(*) as count FROM registered_groups`,
  ).get() as { count: number }).count;

  const activeTasks = (db.prepare(
    `SELECT COUNT(*) as count FROM scheduled_tasks WHERE status = 'active'`,
  ).get() as { count: number }).count;

  const pausedTasks = (db.prepare(
    `SELECT COUNT(*) as count FROM scheduled_tasks WHERE status = 'paused'`,
  ).get() as { count: number }).count;

  const uptimeSeconds = Math.floor(process.uptime());
  const h = Math.floor(uptimeSeconds / 3600);
  const m = Math.floor((uptimeSeconds % 3600) / 60);
  const s = uptimeSeconds % 60;
  const uptime = h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`;

  return { messagesToday, totalMessages, registeredGroups, activeTasks, pausedTasks, uptime };
}

// --- JSON migration ---

function migrateJsonState(): void {
  const migrateFile = (filename: string) => {
    const filePath = path.join(DATA_DIR, filename);
    if (!fs.existsSync(filePath)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      fs.renameSync(filePath, `${filePath}.migrated`);
      return data;
    } catch {
      return null;
    }
  };

  // Migrate router_state.json
  const routerState = migrateFile('router_state.json') as {
    last_timestamp?: string;
    last_agent_timestamp?: Record<string, string>;
  } | null;
  if (routerState) {
    if (routerState.last_timestamp) {
      setRouterState('last_timestamp', routerState.last_timestamp);
    }
    if (routerState.last_agent_timestamp) {
      setRouterState(
        'last_agent_timestamp',
        JSON.stringify(routerState.last_agent_timestamp),
      );
    }
  }

  // Migrate sessions.json
  const sessions = migrateFile('sessions.json') as Record<
    string,
    string
  > | null;
  if (sessions) {
    for (const [folder, sessionId] of Object.entries(sessions)) {
      setSession(folder, sessionId);
    }
  }

  // Migrate registered_groups.json
  const groups = migrateFile('registered_groups.json') as Record<
    string,
    RegisteredGroup
  > | null;
  if (groups) {
    for (const [jid, group] of Object.entries(groups)) {
      try {
        setRegisteredGroup(jid, group);
      } catch (err) {
        logger.warn(
          { jid, folder: group.folder, err },
          'Skipping migrated registered group with invalid folder',
        );
      }
    }
  }
}

// --- History search (search_history tool) ---

export interface HistoryRow {
  rowid: number;
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_bot_message: number;
}

const HISTORY_COLS = `m.rowid AS rowid, m.id, m.chat_jid, m.sender, m.sender_name, m.content, m.timestamp, m.is_bot_message`;
// Real conversation only: no webhook/system rows, no reaction events.
const HISTORY_FILTER = `m.sender NOT LIKE 'system:%' AND m.is_context_only = 0 AND m.content IS NOT NULL AND m.content != ''`;

/** Full-text search within one chat. `match` is an FTS5 MATCH expression. */
export function searchMessageHistory(opts: {
  chatJid: string;
  match: string;
  fromIso?: string;
  toIso?: string;
  senderLike?: string;
  order: 'relevance' | 'recent';
  limit: number;
}): HistoryRow[] {
  const where = [`messages_fts MATCH ?`, `m.chat_jid = ?`, HISTORY_FILTER];
  const params: unknown[] = [opts.match, opts.chatJid];
  if (opts.fromIso) { where.push(`m.timestamp >= ?`); params.push(opts.fromIso); }
  if (opts.toIso) { where.push(`m.timestamp <= ?`); params.push(opts.toIso); }
  if (opts.senderLike) {
    where.push(`(m.sender_name LIKE ? ESCAPE '\\' OR m.sender = ?)`);
    params.push(`%${opts.senderLike.replace(/[\\%_]/g, (c) => '\\' + c)}%`, opts.senderLike);
  }
  const order = opts.order === 'recent' ? `m.timestamp DESC` : `bm25(messages_fts) ASC, m.timestamp DESC`;
  params.push(opts.limit);
  return db
    .prepare(
      `SELECT ${HISTORY_COLS} FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
       WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`,
    )
    .all(...params) as HistoryRow[];
}

/** Messages in a time window (no text query), oldest first. */
export function getMessageHistoryRange(opts: {
  chatJid: string;
  fromIso: string;
  toIso: string;
  senderLike?: string;
  limit: number;
}): HistoryRow[] {
  const where = [`m.chat_jid = ?`, `m.timestamp >= ?`, `m.timestamp <= ?`, HISTORY_FILTER];
  const params: unknown[] = [opts.chatJid, opts.fromIso, opts.toIso];
  if (opts.senderLike) {
    where.push(`(m.sender_name LIKE ? ESCAPE '\\' OR m.sender = ?)`);
    params.push(`%${opts.senderLike.replace(/[\\%_]/g, (c) => '\\' + c)}%`, opts.senderLike);
  }
  params.push(opts.limit);
  return db
    .prepare(`SELECT ${HISTORY_COLS} FROM messages m WHERE ${where.join(' AND ')} ORDER BY m.timestamp ASC LIMIT ?`)
    .all(...params) as HistoryRow[];
}

/** `before` messages before and `after` messages after a timestamp in a chat. */
export function getMessageHistoryAround(chatJid: string, timestamp: string, before: number, after: number): HistoryRow[] {
  const prev = db
    .prepare(
      `SELECT ${HISTORY_COLS} FROM messages m WHERE m.chat_jid = ? AND m.timestamp < ? AND ${HISTORY_FILTER}
       ORDER BY m.timestamp DESC LIMIT ?`,
    )
    .all(chatJid, timestamp, before) as HistoryRow[];
  const next = db
    .prepare(
      `SELECT ${HISTORY_COLS} FROM messages m WHERE m.chat_jid = ? AND m.timestamp > ? AND ${HISTORY_FILTER}
       ORDER BY m.timestamp ASC LIMIT ?`,
    )
    .all(chatJid, timestamp, after) as HistoryRow[];
  return [...prev.reverse(), ...next];
}
