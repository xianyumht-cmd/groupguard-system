import { randomBytes } from 'node:crypto';
import type { QueryRecord } from './services/query_delivery_observability';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { contextStateService } from './core/state-services/context_state_service';
import type {
  GroupGuardSettings,
  AuditEventQuery,
  AuditEventPage,
  AuditEventRecord,
  AuditRetentionPolicy,
  ActionQueueEventRetentionPolicy,
  ActionQueueEventStatsQuery,
  ActionQueueEventStatsView,
  ActionQueueEventSearchQuery,
  ActionQueueEventSearchView,
  BotSendEventRecord,
  BotSendStatsQuery,
  BotSendStatsView,
  ContactIdentifierType,
  ContactRiskCategory,
  ContactRiskRecord,
  ContactRiskReportInput,
  ScammerRecord,
  ScammerReportInput,
  AuditStatsQuery,
  AuditStatsView,
  AuditUserProfileQuery,
  AuditUserProfileView,
  ActionQueueEventRecord,
  JoinLogEntry,
  SelfRecallScheduleInput,
  SelfRecallTaskRecord,
  RecallTaskScheduleInput,
  RecallTaskRecord
} from './types';

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=5000;
PRAGMA foreign_keys=ON;
PRAGMA journal_size_limit=16777216;
PRAGMA wal_autocheckpoint=1000;
CREATE TABLE IF NOT EXISTS storage_meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS ux_query_requests (trace_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, record_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ux_query_requests_started ON ux_query_requests(started_at);
CREATE TABLE IF NOT EXISTS ux_query_rollups (
  resolution TEXT NOT NULL, bucket_ms INTEGER NOT NULL, command_id TEXT NOT NULL,
  build TEXT NOT NULL, outcome TEXT NOT NULL, admitted INTEGER NOT NULL, latency_bin INTEGER NOT NULL,
  request_count INTEGER NOT NULL, latency_sum REAL NOT NULL,
  PRIMARY KEY(resolution,bucket_ms,command_id,build,outcome,admitted,latency_bin)
);
CREATE INDEX IF NOT EXISTS idx_ux_query_rollups_bucket ON ux_query_rollups(resolution,bucket_ms);
CREATE TABLE IF NOT EXISTS ux_query_feedback (
  trace_id TEXT NOT NULL, category TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(trace_id,category)
);
CREATE INDEX IF NOT EXISTS idx_ux_query_feedback_time ON ux_query_feedback(created_at);
CREATE TABLE IF NOT EXISTS group_config (group_id TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS group_qa (group_id TEXT NOT NULL, keyword TEXT NOT NULL, mode TEXT NOT NULL, reply TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (group_id, keyword, mode));
CREATE TABLE IF NOT EXISTS activity (group_id TEXT NOT NULL, user_id TEXT NOT NULL, msg_count INTEGER NOT NULL DEFAULT 0, last_active INTEGER NOT NULL DEFAULT 0, msg_count_today INTEGER NOT NULL DEFAULT 0, last_active_day TEXT NOT NULL DEFAULT '', PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS signin (group_id TEXT NOT NULL, user_id TEXT NOT NULL, last_signin INTEGER NOT NULL DEFAULT 0, days INTEGER NOT NULL DEFAULT 0, points INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS invites (group_id TEXT NOT NULL, user_id TEXT NOT NULL, inviter_id TEXT NOT NULL DEFAULT '', invite_count INTEGER NOT NULL DEFAULT 0, invited_users_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS warnings (group_id TEXT NOT NULL, user_id TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS join_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, user_id TEXT NOT NULL, answer TEXT NOT NULL, passphrase_matched INTEGER NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL, timestamp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL DEFAULT '',
  handled INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  risk_score REAL NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS self_recall_tasks (
  task_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  next_retry_at INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  last_code TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recall_tasks (
  task_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  next_retry_at INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  last_code TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_event_links (
  link_type TEXT NOT NULL,
  link_value TEXT NOT NULL,
  audit_event_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (link_type, link_value, audit_event_id)
);
CREATE TABLE IF NOT EXISTS action_queue_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  action_id TEXT NOT NULL DEFAULT '',
  task_type TEXT NOT NULL,
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  event TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  ok INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_send_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  scene TEXT NOT NULL DEFAULT '',
  message_type TEXT NOT NULL DEFAULT 'text',
  message_id TEXT NOT NULL DEFAULT '',
  content_length INTEGER NOT NULL DEFAULT 0,
  has_media INTEGER NOT NULL DEFAULT 0,
  force INTEGER NOT NULL DEFAULT 0,
  apply_template INTEGER NOT NULL DEFAULT 1,
  template_applied INTEGER NOT NULL DEFAULT 0,
  suffix_applied INTEGER NOT NULL DEFAULT 0,
  suffix_mode TEXT NOT NULL DEFAULT '',
  random_delay_ms INTEGER NOT NULL DEFAULT 0,
  queued_at INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL DEFAULT 0,
  self_recall_due_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  reason TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS scammer_records (
  qq TEXT PRIMARY KEY,
  report_count INTEGER NOT NULL DEFAULT 0,
  last_report_content TEXT NOT NULL DEFAULT '',
  recent_reports_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  first_reported_at INTEGER NOT NULL DEFAULT 0,
  last_reported_at INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_risk_records (
  category TEXT NOT NULL,
  identifier_type TEXT NOT NULL,
  identifier_value TEXT NOT NULL,
  report_count INTEGER NOT NULL DEFAULT 0,
  last_report_content TEXT NOT NULL DEFAULT '',
  recent_reports_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  first_reported_at INTEGER NOT NULL DEFAULT 0,
  last_reported_at INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (category, identifier_type, identifier_value)
);
CREATE TABLE IF NOT EXISTS sub_players (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  gold INTEGER NOT NULL DEFAULT 0,
  value INTEGER NOT NULL DEFAULT 0,
  exp INTEGER NOT NULL DEFAULT 0,
  level INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  servant_name TEXT NOT NULL DEFAULT '',
  master_id TEXT NOT NULL DEFAULT '',
  last_welfare_day TEXT NOT NULL DEFAULT '',
  last_action_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS sub_contracts (
  group_id TEXT NOT NULL,
  master_id TEXT NOT NULL,
  servant_id TEXT NOT NULL,
  price INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  servant_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, servant_id)
);
CREATE TABLE IF NOT EXISTS sub_gameplay_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  amount INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sub_racing_players (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  racer_name TEXT NOT NULL DEFAULT '',
  car_coins INTEGER NOT NULL DEFAULT 0,
  fuel INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  champions INTEGER NOT NULL DEFAULT 0,
  career_runs INTEGER NOT NULL DEFAULT 0,
  active_car_id TEXT NOT NULL DEFAULT 'starter',
  owned_cars_json TEXT NOT NULL DEFAULT '["starter"]',
  last_duel_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS sub_resources (
  group_id TEXT NOT NULL DEFAULT '',
  resource_key TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT '',
  resource_type TEXT NOT NULL DEFAULT 'text',
  value TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, resource_key)
);
CREATE INDEX IF NOT EXISTS idx_activity_group_last_active ON activity(group_id, last_active DESC);
CREATE INDEX IF NOT EXISTS idx_signin_group_points ON signin(group_id, points DESC);
CREATE INDEX IF NOT EXISTS idx_join_logs_group_timestamp ON join_logs(group_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_join_logs_retention ON join_logs(timestamp ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_sub_gameplay_events_retention ON sub_gameplay_events(created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_action_queue_events_retention ON action_queue_events(created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_self_recall_tasks_terminal ON self_recall_tasks(status, updated_at ASC);
CREATE INDEX IF NOT EXISTS idx_recall_tasks_terminal ON recall_tasks(status, updated_at ASC);
CREATE INDEX IF NOT EXISTS idx_audit_event_links_event_id ON audit_event_links(audit_event_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_group_created ON audit_events(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_user_created ON audit_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_type_created ON audit_events(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_warnings_group_count ON warnings(group_id, count DESC);
CREATE INDEX IF NOT EXISTS idx_self_recall_due_status ON self_recall_tasks(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_recall_due_status ON recall_tasks(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_audit_event_links_value ON audit_event_links(link_type, link_value, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_queue_events_task ON action_queue_events(task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_action_queue_events_group ON action_queue_events(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_send_events_created ON bot_send_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_send_events_group_created ON bot_send_events(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bot_send_events_message ON bot_send_events(group_id, message_id);
CREATE INDEX IF NOT EXISTS idx_scammer_records_updated ON scammer_records(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_scammer_records_last_reported ON scammer_records(last_reported_at DESC);
CREATE INDEX IF NOT EXISTS idx_contact_risk_records_category_updated ON contact_risk_records(category, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_contact_risk_records_identifier ON contact_risk_records(identifier_type, identifier_value);
CREATE INDEX IF NOT EXISTS idx_contact_risk_records_last_reported ON contact_risk_records(category, last_reported_at DESC);
CREATE INDEX IF NOT EXISTS idx_sub_players_gold ON sub_players(group_id, gold DESC);
CREATE INDEX IF NOT EXISTS idx_sub_players_value ON sub_players(group_id, value DESC);
CREATE INDEX IF NOT EXISTS idx_sub_players_level ON sub_players(group_id, level DESC, exp DESC);
CREATE INDEX IF NOT EXISTS idx_sub_contracts_master ON sub_contracts(group_id, master_id, state);
CREATE INDEX IF NOT EXISTS idx_sub_gameplay_events_group_created ON sub_gameplay_events(group_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sub_racing_wins ON sub_racing_players(group_id, wins DESC);
CREATE INDEX IF NOT EXISTS idx_sub_racing_champions ON sub_racing_players(group_id, champions DESC);
`;

type SqliteDb = any;
type AuditRetentionLogHandler = (event: { deleted: number; maxAgeDays: number; maxRows: number; timestamp: number; }) => void;
type ActionQueueEventRetentionLogHandler = (event: { deleted: number; maxAgeDays: number; maxRows: number; timestamp: number; }) => void;

function toNumber(v: any, d = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function readJsonFile(filePath: string): any {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (error) {
    throw new Error(`invalid_migration_json:${filePath}`, { cause: error });
  }
}

function parseJson(value: string): any {
  try {
    return JSON.parse(String(value || '{}'));
  } catch {
    return null;
  }
}

function parseJsonArray(value: string): string[] {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed.map(item => String(item || '').trim()).filter(Boolean) : [];
}

function normalizeLimitedText(value: string, maxLength: number): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function normalizeRiskCategory(value: string): ContactRiskCategory {
  return value === 'peer' ? 'peer' : 'scammer';
}

function normalizeIdentifierType(value: string): ContactIdentifierType {
  return value === 'wechat' ? 'wechat' : 'qq';
}

function isValidRiskIdentifier(type: ContactIdentifierType, value: string): boolean {
  if (type === 'qq') return /^\d{5,13}$/.test(value);
  return /^[A-Za-z][A-Za-z0-9._-]{2,63}$/.test(value);
}

function toContactRiskRecord(row: any): ContactRiskRecord {
  return {
    category: normalizeRiskCategory(String(row.category || 'scammer')),
    identifierType: normalizeIdentifierType(String(row.identifier_type || 'qq')),
    identifierValue: String(row.identifier_value || ''),
    reportCount: toNumber(row.report_count, 0),
    lastReportContent: String(row.last_report_content || ''),
    recentReports: parseJsonArray(String(row.recent_reports_json || '[]')),
    sources: parseJsonArray(String(row.sources_json || '[]')),
    firstReportedAt: toNumber(row.first_reported_at, 0),
    lastReportedAt: toNumber(row.last_reported_at, 0),
    lastCheckedAt: toNumber(row.last_checked_at, 0),
    updatedAt: toNumber(row.updated_at, 0)
  };
}

function toScammerRecord(record: ContactRiskRecord): ScammerRecord {
  return {
    qq: record.identifierValue,
    reportCount: record.reportCount,
    lastReportContent: record.lastReportContent,
    recentReports: record.recentReports,
    sources: record.sources,
    firstReportedAt: record.firstReportedAt,
    lastReportedAt: record.lastReportedAt,
    lastCheckedAt: record.lastCheckedAt,
    updatedAt: record.updatedAt
  };
}

function collectAuditLinks(payloadText: string): Array<{ type: string; value: string; }> {
  const payload = parseJson(payloadText);
  if (!payload || typeof payload !== 'object') return [];
  const links: Array<{ type: string; value: string; }> = [];
  const push = (type: string, value: unknown) => {
    const text = String(value || '').trim();
    if (!text) return;
    for (const item of text.split(/[,\s]+/).map(v => v.trim()).filter(Boolean)) {
      if (!links.some(link => link.type === type && link.value === item)) links.push({ type, value: item });
    }
  };
  push('correlation_id', payload.correlationId || payload.context?.correlationId);
  push('queue_task_id', payload.queueTaskId);
  if (Array.isArray(payload.actions)) {
    for (const action of payload.actions) push('queue_task_id', action?.queueTaskId);
  }
  return links;
}

export class StorageAdapter {
  private db: SqliteDb | null = null;
  private inited = false;
  private dbPath = '';
  private lastAuditPruneAt = 0;
  private lastActionQueueEventPruneAt = 0;
  private lastUxPruneAt = 0;
  private dataDir = '';
  private auditRetentionPolicy: AuditRetentionPolicy = { maxAgeDays: 30, maxRows: 20000 };
  private auditRetentionLogHandler: AuditRetentionLogHandler | null = null;
  private actionQueueEventRetentionPolicy: ActionQueueEventRetentionPolicy = { maxAgeDays: 7, maxRows: 50000 };
  private actionQueueEventRetentionLogHandler: ActionQueueEventRetentionLogHandler | null = null;

  init(configDir: string): void {
    const nextDataDir = path.resolve(contextStateService.getDataDir() || path.join(configDir, 'data'));
    const nextDbPath = path.join(nextDataDir, 'groupguard.db');
    if (this.inited && this.db && this.dbPath === nextDbPath) return;
    if (this.inited) this.close();
    this.dataDir = nextDataDir;
    if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = nextDbPath;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(SCHEMA_SQL);
    const quickCheck = this.db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    if (quickCheck && !Object.values(quickCheck).some(value => String(value).toLowerCase() === 'ok')) {
      this.close();
      throw new Error('storage_integrity_check_failed');
    }
    this.db.prepare('INSERT OR REPLACE INTO storage_meta(k, v) VALUES (?, ?)').run('schema_version', '9');
    this.inited = true;
  }

  close(): void {
    try { this.db?.close?.(); } finally {
      this.db = null;
      this.inited = false;
      this.dbPath = '';
      this.dataDir = '';
    }
  }

  initializeUxQueryStore(): string {
    const db = this.assertReady();
    return this.runInTransaction(() => {
      db.prepare('INSERT OR IGNORE INTO storage_meta(k,v) VALUES (?,?)').run('ux_identity_key', randomBytes(32).toString('hex'));
      const row = db.prepare('SELECT v FROM storage_meta WHERE k=?').get('ux_identity_key') as { v: string };
      // A prior runtime's pending request has an unknown delivery result.
      const unfinished = db.prepare("SELECT record_json FROM ux_query_requests WHERE json_extract(record_json,'$.outcome')='pending'").all() as Array<{record_json:string}>;
      for (const item of unfinished) {
        const record = JSON.parse(item.record_json) as QueryRecord;
        record.outcome = 'interrupted';
        record.reason = 'runtime_restart';
        this.addUxRollups(record);
        db.prepare('UPDATE ux_query_requests SET record_json=? WHERE trace_id=?').run(JSON.stringify(record), record.traceId);
      }
      db.prepare('DELETE FROM ux_query_requests WHERE started_at < ?').run(Date.now() - 30 * 86400000);
      return row.v;
    });
  }

  insertUxQueryRecords(records: QueryRecord[], maxRows: number): void {
    const db = this.assertReady();
    this.runInTransaction(() => {
      const insert = db.prepare("INSERT INTO ux_query_requests(trace_id, started_at, record_json) VALUES (?, ?, ?) ON CONFLICT(trace_id) DO UPDATE SET record_json=excluded.record_json WHERE json_extract(ux_query_requests.record_json,'$.outcome')='pending'");
      for (const row of records) {
        const result = insert.run(row.traceId, row.startedAt, JSON.stringify(row));
        if (Number(result.changes) > 0 && row.outcome !== 'pending') this.addUxRollups(row);
      }
      this.pruneUxRollupsAndFeedback();
      this.pruneUxQueryRequests(maxRows, 5000);
    });
  }

  private pruneUxQueryRequests(maxRows = 50000, maxDeleteRows = 5000): number {
    const db = this.assertReady();
    const cutoff = Date.now() - 30 * 86400000;
    let deleted = 0;
    const batchSize = 500;
    const maxBatches = Math.max(1, Math.ceil(maxDeleteRows / batchSize));
    for (let i = 0; i < maxBatches; i += 1) {
      const count = toNumber(db.prepare(`DELETE FROM ux_query_requests WHERE trace_id IN (
        SELECT trace_id FROM ux_query_requests WHERE started_at < ? ORDER BY started_at ASC, trace_id ASC LIMIT ?
      )`).run(cutoff, batchSize)?.changes, 0);
      deleted += count;
      if (count < batchSize) break;
    }
    let overflow = Math.max(0, toNumber(db.prepare('SELECT COUNT(1) AS c FROM ux_query_requests').get()?.c, 0) - maxRows);
    for (let i = 0; i < maxBatches && overflow > 0; i += 1) {
      const count = toNumber(db.prepare(`DELETE FROM ux_query_requests WHERE trace_id IN (
        SELECT trace_id FROM ux_query_requests ORDER BY started_at ASC, trace_id ASC LIMIT ?
      )`).run(Math.min(batchSize, overflow))?.changes, 0);
      deleted += count;
      overflow -= count;
      if (count < batchSize) break;
    }
    return deleted;
  }

  private addUxRollups(row: QueryRecord): void {
    if (row.outcome === 'pending') return;
    const db = this.assertReady();
    const bins = [100,250,500,1000,2000,4000,8000,15000,30000,60000,120000];
    const known = row.admitted && row.outcome !== 'interrupted' && Number.isFinite(row.durationMs);
    const idx = known ? bins.findIndex(value => row.durationMs <= value) : -1;
    const bin = known ? (idx < 0 ? bins.length : idx) : -1;
    const statement = db.prepare(`INSERT INTO ux_query_rollups(resolution,bucket_ms,command_id,build,outcome,admitted,latency_bin,request_count,latency_sum)
      VALUES(?,?,?,?,?,?,?,1,?) ON CONFLICT(resolution,bucket_ms,command_id,build,outcome,admitted,latency_bin)
      DO UPDATE SET request_count=request_count+1,latency_sum=latency_sum+excluded.latency_sum`);
    for (const [resolution, size] of [['hour',3600000],['day',86400000]] as const) {
      statement.run(resolution, Math.floor(row.startedAt/size)*size, row.commandId, row.build || 'unknown', row.outcome, row.admitted ? 1 : 0, bin, known ? row.durationMs : 0);
    }
  }
  private pruneUxRollupsAndFeedback(): void {
    const db = this.assertReady();
    const now = Date.now();
    if (now-this.lastUxPruneAt < 60_000) return;
    this.lastUxPruneAt = now;
    db.prepare("DELETE FROM ux_query_rollups WHERE rowid IN (SELECT rowid FROM ux_query_rollups WHERE (resolution='hour' AND bucket_ms < ?) OR (resolution='day' AND bucket_ms < ?) ORDER BY bucket_ms ASC LIMIT 5000)").run(now - 90*86400000, now - 365*86400000);
    db.prepare('DELETE FROM ux_query_feedback WHERE rowid IN (SELECT rowid FROM ux_query_feedback WHERE created_at < ? ORDER BY created_at ASC LIMIT 5000)').run(now - 90*86400000);
    db.exec('DELETE FROM ux_query_feedback WHERE rowid IN (SELECT rowid FROM ux_query_feedback ORDER BY created_at DESC LIMIT 5000 OFFSET 10000)');
    // Explicit row ceilings protect disk use even with high command/version cardinality.
    db.exec('DELETE FROM ux_query_rollups WHERE rowid IN (SELECT rowid FROM ux_query_rollups ORDER BY bucket_ms DESC, rowid DESC LIMIT 5000 OFFSET 200000)');
  }
  readUxTrend(hours: number): Array<{bucket_ms:number; recognized:number; admitted:number; success:number; unknown:number}> {
    const db = this.assertReady();
    const resolution = hours <= 168 ? 'hour' : 'day';
    const size = resolution === 'hour' ? 3600000 : 86400000;
    const since = Math.floor((Date.now()-hours*3600000)/size)*size;
    return db.prepare(`SELECT bucket_ms,SUM(request_count) AS recognized,
      SUM(admitted*request_count) AS admitted,
      SUM(CASE WHEN outcome='success' THEN request_count ELSE 0 END) AS success,
      SUM(CASE WHEN outcome IN ('unknown','interrupted') THEN request_count ELSE 0 END) AS unknown
      FROM ux_query_rollups WHERE resolution=? AND bucket_ms>=? GROUP BY bucket_ms ORDER BY bucket_ms`).all(resolution,since);
  }
  addUxFeedback(traceId: string, category: string): boolean {
    const db = this.assertReady();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(traceId) ||
        !['slow','missing','incorrect','format','other'].includes(category)) return false;
    const exists = db.prepare("SELECT 1 FROM ux_query_requests WHERE trace_id=? AND json_extract(record_json,'$.outcome')<>'pending'").get(traceId);
    if (!exists) return false;
    db.prepare('INSERT OR IGNORE INTO ux_query_feedback(trace_id,category,created_at) VALUES(?,?,?)').run(traceId,category,Date.now());
    this.pruneUxRollupsAndFeedback();
    return true;
  }
  getUxFeedback(sinceMs: number) {
    return this.assertReady().prepare('SELECT category,COUNT(*) AS count FROM ux_query_feedback WHERE created_at>=? GROUP BY category ORDER BY count DESC').all(sinceMs);
  }

  readUxQueryRecords(sinceMs: number, limit = 50000, untilMs = Date.now()+1): QueryRecord[] {
    const db = this.assertReady();
    const rows = db.prepare('SELECT record_json FROM ux_query_requests WHERE started_at >= ? AND started_at < ? ORDER BY started_at DESC LIMIT ?').all(sinceMs, untilMs, limit) as Array<{record_json: string}>;
    return rows.map(row => JSON.parse(row.record_json) as QueryRecord);
  }

  private assertReady(): SqliteDb {
    if (!this.db) throw new Error('storage adapter not initialized');
    return this.db;
  }

  runInTransaction<T>(fn: () => T): T {
    const db = this.assertReady();
    db.exec('BEGIN IMMEDIATE');
    try {
      const ret = fn();
      db.exec('COMMIT');
      return ret;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  isMigrated(): boolean {
    const db = this.assertReady();
    const row = db.prepare('SELECT v FROM storage_meta WHERE k = ?').get('json_migrated');
    return !!row && String(row.v) === '1';
  }

  markMigrated(): void {
    const db = this.assertReady();
    db.prepare('INSERT OR REPLACE INTO storage_meta(k, v) VALUES (?, ?)').run('json_migrated', '1');
  }

  getContactRiskRecord(category: ContactRiskCategory, identifierType: ContactIdentifierType, identifierValue: string): ContactRiskRecord | undefined {
    const db = this.assertReady();
    const normalizedCategory = normalizeRiskCategory(category);
    const normalizedType = normalizeIdentifierType(identifierType);
    const normalizedValue = String(identifierValue || '').trim();
    if (!isValidRiskIdentifier(normalizedType, normalizedValue)) return undefined;
    const row = db.prepare(`SELECT category, identifier_type, identifier_value, report_count, last_report_content, recent_reports_json, sources_json,
      first_reported_at, last_reported_at, last_checked_at, updated_at
      FROM contact_risk_records
      WHERE category = ? AND identifier_type = ? AND identifier_value = ?`).get(normalizedCategory, normalizedType, normalizedValue);
    return row ? toContactRiskRecord(row) : undefined;
  }

  upsertContactRiskReport(input: ContactRiskReportInput): ContactRiskRecord {
    const db = this.assertReady();
    const category = normalizeRiskCategory(input.category);
    const identifierType = normalizeIdentifierType(input.identifierType);
    const identifierValue = String(input.identifierValue || '').trim();
    if (!isValidRiskIdentifier(identifierType, identifierValue)) throw new Error('invalid_contact_identifier');
    const maxEvidenceLength = Math.max(50, Math.min(5000, toNumber(input.maxEvidenceLength, 500)));
    const maxRecentReports = Math.max(1, Math.min(50, toNumber(input.maxRecentReports, 10)));
    const content = normalizeLimitedText(input.content, maxEvidenceLength);
    const source = String(input.source || 'local').trim() || 'local';
    const now = Date.now();
    const current = this.getContactRiskRecord(category, identifierType, identifierValue);
    const recentReports = current?.recentReports ? [...current.recentReports] : [];
    if (content && !recentReports.includes(content)) recentReports.unshift(content);
    const trimmedReports = recentReports.slice(0, maxRecentReports);
    const sources = current?.sources ? [...current.sources] : [];
    if (!sources.includes(source)) sources.unshift(source);
    const firstReportedAt = current?.firstReportedAt || now;
    const next: ContactRiskRecord = {
      category,
      identifierType,
      identifierValue,
      reportCount: (current?.reportCount || 0) + 1,
      lastReportContent: content || current?.lastReportContent || '',
      recentReports: trimmedReports,
      sources: sources.slice(0, 20),
      firstReportedAt,
      lastReportedAt: now,
      lastCheckedAt: current?.lastCheckedAt || 0,
      updatedAt: now
    };
    db.prepare(`INSERT OR REPLACE INTO contact_risk_records(
      category, identifier_type, identifier_value, report_count, last_report_content, recent_reports_json, sources_json,
      first_reported_at, last_reported_at, last_checked_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      next.category,
      next.identifierType,
      next.identifierValue,
      next.reportCount,
      next.lastReportContent,
      JSON.stringify(next.recentReports),
      JSON.stringify(next.sources),
      next.firstReportedAt,
      next.lastReportedAt,
      next.lastCheckedAt,
      next.updatedAt
    );
    return next;
  }

  touchContactRiskChecked(category: ContactRiskCategory, identifierType: ContactIdentifierType, identifierValue: string): void {
    const db = this.assertReady();
    const now = Date.now();
    db.prepare(`UPDATE contact_risk_records SET last_checked_at = ?, updated_at = ?
      WHERE category = ? AND identifier_type = ? AND identifier_value = ?`).run(
      now,
      now,
      normalizeRiskCategory(category),
      normalizeIdentifierType(identifierType),
      String(identifierValue || '').trim()
    );
  }

  pruneContactRiskRecords(category: ContactRiskCategory, maxRows: number): number {
    const db = this.assertReady();
    const normalizedCategory = normalizeRiskCategory(category);
    const limit = Math.max(100, Math.min(100000, toNumber(maxRows, 5000)));
    const countRow = db.prepare('SELECT COUNT(1) AS c FROM contact_risk_records WHERE category = ?').get(normalizedCategory);
    const overflow = toNumber(countRow?.c, 0) - limit;
    if (overflow <= 0) return 0;
    const result = db.prepare(`DELETE FROM contact_risk_records
      WHERE rowid IN (
        SELECT rowid FROM contact_risk_records
        WHERE category = ?
        ORDER BY updated_at ASC, identifier_type ASC, identifier_value ASC
        LIMIT ?
      )`).run(normalizedCategory, overflow);
    return toNumber(result?.changes, 0);
  }

  getScammerRecord(qq: string): ScammerRecord | undefined {
    const normalizedQQ = String(qq || '').trim();
    const migrated = this.getContactRiskRecord('scammer', 'qq', normalizedQQ);
    if (migrated) return toScammerRecord(migrated);
    const db = this.assertReady();
    const row = db.prepare(`SELECT qq, report_count, last_report_content, recent_reports_json, sources_json,
      first_reported_at, last_reported_at, last_checked_at, updated_at
      FROM scammer_records WHERE qq = ?`).get(normalizedQQ);
    if (!row) return undefined;
    return {
      qq: String(row.qq || ''),
      reportCount: toNumber(row.report_count, 0),
      lastReportContent: String(row.last_report_content || ''),
      recentReports: parseJsonArray(String(row.recent_reports_json || '[]')),
      sources: parseJsonArray(String(row.sources_json || '[]')),
      firstReportedAt: toNumber(row.first_reported_at, 0),
      lastReportedAt: toNumber(row.last_reported_at, 0),
      lastCheckedAt: toNumber(row.last_checked_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    };
  }

  upsertScammerReport(input: ScammerReportInput): ScammerRecord {
    const record = this.upsertContactRiskReport({
      category: 'scammer',
      identifierType: 'qq',
      identifierValue: input.qq,
      content: input.content,
      source: input.source,
      maxEvidenceLength: input.maxEvidenceLength,
      maxRecentReports: input.maxRecentReports
    });
    return toScammerRecord(record);
  }

  touchScammerChecked(qq: string): void {
    this.touchContactRiskChecked('scammer', 'qq', qq);
    const db = this.assertReady();
    const now = Date.now();
    db.prepare('UPDATE scammer_records SET last_checked_at = ?, updated_at = ? WHERE qq = ?').run(now, now, String(qq || '').trim());
  }

  pruneScammerRecords(maxRows: number): number {
    const db = this.assertReady();
    const limit = Math.max(100, Math.min(100000, toNumber(maxRows, 5000)));
    const countRow = db.prepare('SELECT COUNT(1) AS c FROM scammer_records').get();
    const overflow = toNumber(countRow?.c, 0) - limit;
    const genericDeleted = this.pruneContactRiskRecords('scammer', limit);
    if (overflow <= 0) return genericDeleted;
    const result = db.prepare(`DELETE FROM scammer_records
      WHERE qq IN (
        SELECT qq FROM scammer_records
        ORDER BY updated_at ASC, qq ASC
        LIMIT ?
      )`).run(overflow);
    return genericDeleted + toNumber(result?.changes, 0);
  }

  private saveGroupConfigUnsafe(groupId: string, cfg: GroupGuardSettings): void {
    const db = this.assertReady();
    const now = Date.now();
    const qaList = Array.isArray((cfg as any).qaList) ? (cfg as any).qaList : [];
    const configToSave: any = { ...(cfg as any) };
    delete configToSave.qaList;
    db.prepare('INSERT OR REPLACE INTO group_config(group_id, config_json, updated_at) VALUES (?, ?, ?)').run(groupId, JSON.stringify(configToSave), now);
    db.prepare('DELETE FROM group_qa WHERE group_id = ?').run(groupId);
    const stmt = db.prepare('INSERT OR REPLACE INTO group_qa(group_id, keyword, mode, reply, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (const qa of qaList) {
      stmt.run(groupId, String(qa.keyword || ''), String(qa.mode || 'exact'), String(qa.reply || ''), now);
    }
  }

  saveGroupConfig(groupId: string, cfg: GroupGuardSettings): void {
    this.runInTransaction(() => this.saveGroupConfigUnsafe(groupId, cfg));
  }

  deleteGroupConfig(groupId: string): void {
    const db = this.assertReady();
    this.runInTransaction(() => {
      db.prepare('DELETE FROM group_qa WHERE group_id = ?').run(groupId);
      db.prepare('DELETE FROM group_config WHERE group_id = ?').run(groupId);
    });
  }

  replaceAllGroupConfigs(groups: Record<string, GroupGuardSettings>, beforeCommit?: () => void): void {
    const db = this.assertReady();
    const ids = Object.keys(groups || {});
    this.runInTransaction(() => {
      for (const gid of ids) {
        const cfg = groups[gid];
        if (cfg) this.saveGroupConfigUnsafe(gid, cfg);
      }
      if (ids.length === 0) {
        db.prepare('DELETE FROM group_qa').run();
        db.prepare('DELETE FROM group_config').run();
      } else {
        const placeholders = ids.map(() => '?').join(',');
        db.prepare(`DELETE FROM group_qa WHERE group_id NOT IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM group_config WHERE group_id NOT IN (${placeholders})`).run(...ids);
      }
      beforeCommit?.();
    });
  }

  saveGroupConfigs(groups: Record<string, GroupGuardSettings>): void {
    this.replaceAllGroupConfigs(groups);
  }

  loadAllGroupConfigs(): Record<string, GroupGuardSettings> {
    const db = this.assertReady();
    const rows = db.prepare('SELECT group_id, config_json FROM group_config').all();
    const qaRows = db.prepare('SELECT group_id, keyword, mode, reply FROM group_qa').all();
    const qaMap = new Map<string, any[]>();
    for (const row of qaRows) {
      const list = qaMap.get(String(row.group_id)) || [];
      list.push({ keyword: String(row.keyword || ''), mode: String(row.mode || 'exact'), reply: String(row.reply || '') });
      qaMap.set(String(row.group_id), list);
    }
    const result: Record<string, GroupGuardSettings> = {};
    for (const row of rows) {
      const gid = String(row.group_id);
      let cfg: any = {};
      try {
        cfg = JSON.parse(String(row.config_json || '{}'));
      } catch (error) {
        throw new Error(`invalid_group_config_json:${gid}`, { cause: error });
      }
      cfg.qaList = qaMap.get(gid) || [];
      result[gid] = cfg as GroupGuardSettings;
    }
    return result;
  }

  listGroupQaSummaries(): Array<{ groupId: string; configured: boolean; qaCount: number; config: Record<string, any>; }> {
    const db = this.assertReady();
    const configRows = db.prepare('SELECT group_id, config_json FROM group_config').all();
    const qaRows = db.prepare('SELECT group_id, COUNT(1) AS c FROM group_qa GROUP BY group_id').all();
    const map = new Map<string, { groupId: string; configured: boolean; qaCount: number; config: Record<string, any>; }>();
    for (const row of configRows) {
      const groupId = String(row.group_id || '');
      if (!groupId) continue;
      let parsed: Record<string, any> = {};
      try {
        parsed = JSON.parse(String(row.config_json || '{}'));
      } catch {
        parsed = {};
      }
      map.set(groupId, {
        groupId,
        configured: true,
        qaCount: 0,
        config: parsed
      });
    }
    for (const row of qaRows) {
      const groupId = String(row.group_id || '');
      if (!groupId) continue;
      const current = map.get(groupId) || { groupId, configured: false, qaCount: 0, config: {} };
      current.qaCount = toNumber(row.c, 0);
      map.set(groupId, current);
    }
    return Array.from(map.values());
  }

  migrateFromJson(configDir: string, groupsFromConfig: Record<string, GroupGuardSettings>): void {
    if (this.isMigrated()) return;
    const runChunk = (fn: () => void) => this.runInTransaction(fn);
    if (groupsFromConfig && Object.keys(groupsFromConfig).length) {
      this.saveGroupConfigs(groupsFromConfig);
    }
    const groupsDirs = Array.from(new Set([
      path.join(configDir, 'data', 'groups'),
      path.join(contextStateService.getDataDir() || path.join(configDir, 'data'), 'groups'),
      path.join(contextStateService.getDataDir() || path.join(configDir, 'data'), 'data', 'groups'),
      path.join(configDir, 'groups')
    ].map(p => path.resolve(p))));

    const importGroupDir = (gid: string, groupPath: string) => {
      const cfg = readJsonFile(path.join(groupPath, 'config.json')) || {};
      const qa = readJsonFile(path.join(groupPath, 'qa.json')) || [];
      cfg.qaList = qa;
      this.saveGroupConfig(gid, cfg);
      const activity = readJsonFile(path.join(groupPath, 'activity.json')) || {};
      const signin = readJsonFile(path.join(groupPath, 'signin.json')) || {};
      const invites = readJsonFile(path.join(groupPath, 'invites.json')) || {};
      const warnings = readJsonFile(path.join(groupPath, 'warnings.json')) || {};
      const joinLogs = readJsonFile(path.join(groupPath, 'join_logs.json')) || [];
      this.importActivity(gid, activity, runChunk);
      this.importSignin(gid, signin, runChunk);
      this.importInvites(gid, invites, runChunk);
      this.importWarnings(gid, warnings, runChunk);
      this.importJoinLogs(gid, joinLogs, runChunk);
    };

    for (const groupsDir of groupsDirs) {
      if (!fs.existsSync(groupsDir)) continue;
      const entries = fs.readdirSync(groupsDir);
      const fileGroupIds = entries.filter(n => n.endsWith('.json'));
      for (const file of fileGroupIds) {
        const gid = file.replace(/\.json$/i, '');
        const cfg = readJsonFile(path.join(groupsDir, file));
        if (cfg) this.saveGroupConfig(gid, cfg);
      }
      const groupIds = entries.filter(n => fs.statSync(path.join(groupsDir, n)).isDirectory());
      for (const gid of groupIds) {
        importGroupDir(gid, path.join(groupsDir, gid));
      }
    }
    this.markMigrated();
  }

  private importActivity(groupId: string, data: Record<string, any>, tx: (fn: () => void) => void): void {
    const db = this.assertReady();
    const entries = Object.entries(data || {});
    const stmt = db.prepare('INSERT OR REPLACE INTO activity(group_id, user_id, msg_count, last_active, msg_count_today, last_active_day) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      tx(() => {
        for (const [userId, v] of chunk) {
          stmt.run(groupId, userId, toNumber((v as any).msgCount, 0), toNumber((v as any).lastActive, 0), toNumber((v as any).msgCountToday ?? (v as any).todayCount, 0), String((v as any).lastActiveDay ?? (v as any).todayDate ?? ''));
        }
      });
    }
  }

  private importSignin(groupId: string, data: Record<string, any>, tx: (fn: () => void) => void): void {
    const db = this.assertReady();
    const entries = Object.entries(data || {});
    const stmt = db.prepare('INSERT OR REPLACE INTO signin(group_id, user_id, last_signin, days, points) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      tx(() => {
        for (const [userId, v] of chunk) {
          stmt.run(groupId, userId, toNumber((v as any).lastSignin ?? (v as any).lastSigninTime, 0), toNumber((v as any).days ?? (v as any).streak, 0), toNumber((v as any).points, 0));
        }
      });
    }
  }

  private importInvites(groupId: string, data: Record<string, any>, tx: (fn: () => void) => void): void {
    const db = this.assertReady();
    const entries = Object.entries(data || {});
    const stmt = db.prepare('INSERT OR REPLACE INTO invites(group_id, user_id, inviter_id, invite_count, invited_users_json) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      tx(() => {
        for (const [userId, v] of chunk) {
          stmt.run(groupId, userId, String((v as any).inviterId || ''), toNumber((v as any).inviteCount, 0), JSON.stringify((v as any).invitedUsers || []));
        }
      });
    }
  }

  private importWarnings(groupId: string, data: Record<string, any>, tx: (fn: () => void) => void): void {
    const db = this.assertReady();
    const entries = Object.entries(data || {});
    const stmt = db.prepare('INSERT OR REPLACE INTO warnings(group_id, user_id, count) VALUES (?, ?, ?)');
    for (let i = 0; i < entries.length; i += 500) {
      const chunk = entries.slice(i, i + 500);
      tx(() => {
        for (const [userId, v] of chunk) {
          stmt.run(groupId, userId, toNumber(v, 0));
        }
      });
    }
  }

  private importJoinLogs(groupId: string, rows: any[], tx: (fn: () => void) => void): void {
    const db = this.assertReady();
    const list = Array.isArray(rows) ? rows : [];
    const stmt = db.prepare('INSERT INTO join_logs(group_id, user_id, answer, passphrase_matched, action, reason, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      tx(() => {
        for (const r of chunk) {
          stmt.run(groupId, String(r.userId || ''), '', r.passphraseMatched ? 1 : 0, String(r.action || 'reject'), (/期望:|实际:/.test(String(r.reason || '')) ? '暗号验证失败' : String(r.reason || '').slice(0, 240)), toNumber(r.timestamp, Date.now()));
        }
      });
    }
  }

  getActivity(groupId: string, userId: string): any {
    const db = this.assertReady();
    const row = db.prepare('SELECT msg_count, last_active, msg_count_today, last_active_day FROM activity WHERE group_id = ? AND user_id = ?').get(groupId, userId);
    if (!row) return undefined;
    return { msgCount: toNumber(row.msg_count, 0), lastActive: toNumber(row.last_active, 0), msgCountToday: toNumber(row.msg_count_today, 0), lastActiveDay: String(row.last_active_day || '') };
  }

  setActivity(groupId: string, userId: string, data: any): void {
    const db = this.assertReady();
    db.prepare('INSERT OR REPLACE INTO activity(group_id, user_id, msg_count, last_active, msg_count_today, last_active_day) VALUES (?, ?, ?, ?, ?, ?)').run(
      groupId,
      userId,
      toNumber(data?.msgCount, 0),
      toNumber(data?.lastActive, 0),
      toNumber(data?.msgCountToday ?? data?.todayCount, 0),
      String(data?.lastActiveDay ?? data?.todayDate ?? '')
    );
  }

  getAllActivity(groupId: string): Record<string, any> {
    const db = this.assertReady();
    const rows = db.prepare('SELECT user_id, msg_count, last_active, msg_count_today, last_active_day FROM activity WHERE group_id = ?').all(groupId);
    const out: Record<string, any> = {};
    for (const r of rows) {
      out[String(r.user_id)] = { msgCount: toNumber(r.msg_count, 0), lastActive: toNumber(r.last_active, 0), msgCountToday: toNumber(r.msg_count_today, 0), lastActiveDay: String(r.last_active_day || '') };
    }
    return out;
  }

  getSignin(groupId: string, userId: string): any {
    const db = this.assertReady();
    const row = db.prepare('SELECT last_signin, days, points FROM signin WHERE group_id = ? AND user_id = ?').get(groupId, userId);
    if (!row) return undefined;
    return { lastSignin: toNumber(row.last_signin, 0), days: toNumber(row.days, 0), points: toNumber(row.points, 0) };
  }

  setSignin(groupId: string, userId: string, data: any): void {
    const db = this.assertReady();
    db.prepare('INSERT OR REPLACE INTO signin(group_id, user_id, last_signin, days, points) VALUES (?, ?, ?, ?, ?)').run(
      groupId,
      userId,
      toNumber(data?.lastSignin ?? data?.lastSigninTime, 0),
      toNumber(data?.days ?? data?.streak, 0),
      toNumber(data?.points, 0)
    );
  }

  getAllSignin(groupId: string): Record<string, any> {
    const db = this.assertReady();
    const rows = db.prepare('SELECT user_id, last_signin, days, points FROM signin WHERE group_id = ?').all(groupId);
    const out: Record<string, any> = {};
    for (const r of rows) {
      out[String(r.user_id)] = { lastSignin: toNumber(r.last_signin, 0), days: toNumber(r.days, 0), points: toNumber(r.points, 0) };
    }
    return out;
  }

  getInvite(groupId: string, userId: string): any {
    const db = this.assertReady();
    const row = db.prepare('SELECT inviter_id, invite_count, invited_users_json FROM invites WHERE group_id = ? AND user_id = ?').get(groupId, userId);
    if (!row) return undefined;
    return { inviterId: String(row.inviter_id || ''), inviteCount: toNumber(row.invite_count, 0), invitedUsers: JSON.parse(String(row.invited_users_json || '[]')) };
  }

  setInvite(groupId: string, userId: string, data: any): void {
    const db = this.assertReady();
    db.prepare('INSERT OR REPLACE INTO invites(group_id, user_id, inviter_id, invite_count, invited_users_json) VALUES (?, ?, ?, ?, ?)').run(
      groupId,
      userId,
      String(data?.inviterId || ''),
      toNumber(data?.inviteCount, 0),
      JSON.stringify(data?.invitedUsers || [])
    );
  }

  getAllInvites(groupId: string): Record<string, any> {
    const db = this.assertReady();
    const rows = db.prepare('SELECT user_id, inviter_id, invite_count, invited_users_json FROM invites WHERE group_id = ?').all(groupId);
    const out: Record<string, any> = {};
    for (const r of rows) {
      out[String(r.user_id)] = { inviterId: String(r.inviter_id || ''), inviteCount: toNumber(r.invite_count, 0), invitedUsers: JSON.parse(String(r.invited_users_json || '[]')) };
    }
    return out;
  }

  clearInvites(groupId: string): void {
    const db = this.assertReady();
    db.prepare('DELETE FROM invites WHERE group_id = ?').run(groupId);
  }

  getWarning(groupId: string, userId: string): number {
    const db = this.assertReady();
    const row = db.prepare('SELECT count FROM warnings WHERE group_id = ? AND user_id = ?').get(groupId, userId);
    return row ? toNumber(row.count, 0) : 0;
  }

  setWarning(groupId: string, userId: string, count: number): void {
    const db = this.assertReady();
    db.prepare('INSERT OR REPLACE INTO warnings(group_id, user_id, count) VALUES (?, ?, ?)').run(groupId, userId, toNumber(count, 0));
  }

  getSubPlayer(groupId: string, userId: string): any {
    const db = this.assertReady();
    const row = db.prepare(`SELECT group_id, user_id, nickname, gold, value, exp, level, title, servant_name, master_id, last_welfare_day, last_action_at, created_at, updated_at
      FROM sub_players WHERE group_id = ? AND user_id = ?`).get(String(groupId), String(userId));
    if (!row) return undefined;
    return {
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || ''),
      nickname: String(row.nickname || ''),
      gold: toNumber(row.gold, 0),
      value: toNumber(row.value, 0),
      exp: toNumber(row.exp, 0),
      level: toNumber(row.level, 1),
      title: String(row.title || ''),
      servantName: String(row.servant_name || ''),
      masterId: String(row.master_id || ''),
      lastWelfareDay: String(row.last_welfare_day || ''),
      lastActionAt: toNumber(row.last_action_at, 0),
      createdAt: toNumber(row.created_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    };
  }

  upsertSubPlayer(record: any): void {
    const db = this.assertReady();
    const now = Date.now();
    db.prepare(`INSERT OR REPLACE INTO sub_players(
      group_id, user_id, nickname, gold, value, exp, level, title, servant_name, master_id, last_welfare_day, last_action_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(record.groupId || record.group_id || ''),
      String(record.userId || record.user_id || ''),
      String(record.nickname || ''),
      toNumber(record.gold, 0),
      toNumber(record.value, 0),
      toNumber(record.exp, 0),
      toNumber(record.level, 1),
      String(record.title || ''),
      String(record.servantName || record.servant_name || ''),
      String(record.masterId || record.master_id || ''),
      String(record.lastWelfareDay || record.last_welfare_day || ''),
      toNumber(record.lastActionAt || record.last_action_at, 0),
      toNumber(record.createdAt || record.created_at, now),
      now
    );
  }

  listSubPlayersByRank(groupId: string, rankBy: 'gold' | 'value' | 'level', limit = 10): any[] {
    const db = this.assertReady();
    const column = rankBy === 'value' ? 'value' : rankBy === 'level' ? 'level' : 'gold';
    const secondary = rankBy === 'level' ? ', exp DESC' : '';
    const rows = db.prepare(`SELECT group_id, user_id, nickname, gold, value, exp, level, title, servant_name, master_id, last_welfare_day, last_action_at, created_at, updated_at
      FROM sub_players WHERE group_id = ? ORDER BY ${column} DESC${secondary}, updated_at DESC LIMIT ?`).all(String(groupId), Math.max(1, Math.min(100, Math.floor(limit))));
    return rows.map((row: any) => ({
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || ''),
      nickname: String(row.nickname || ''),
      gold: toNumber(row.gold, 0),
      value: toNumber(row.value, 0),
      exp: toNumber(row.exp, 0),
      level: toNumber(row.level, 1),
      title: String(row.title || ''),
      servantName: String(row.servant_name || ''),
      masterId: String(row.master_id || ''),
      lastWelfareDay: String(row.last_welfare_day || ''),
      lastActionAt: toNumber(row.last_action_at, 0),
      createdAt: toNumber(row.created_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    }));
  }

  getSubContractByServant(groupId: string, servantId: string): any {
    const db = this.assertReady();
    const row = db.prepare(`SELECT group_id, master_id, servant_id, price, state, servant_name, created_at, updated_at
      FROM sub_contracts WHERE group_id = ? AND servant_id = ?`).get(String(groupId), String(servantId));
    if (!row) return undefined;
    return {
      groupId: String(row.group_id || ''),
      masterId: String(row.master_id || ''),
      servantId: String(row.servant_id || ''),
      price: toNumber(row.price, 0),
      state: String(row.state || 'active'),
      servantName: String(row.servant_name || ''),
      createdAt: toNumber(row.created_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    };
  }

  listSubContractsByMaster(groupId: string, masterId: string): any[] {
    const db = this.assertReady();
    const rows = db.prepare(`SELECT group_id, master_id, servant_id, price, state, servant_name, created_at, updated_at
      FROM sub_contracts WHERE group_id = ? AND master_id = ? AND state = 'active' ORDER BY price DESC, updated_at DESC`).all(String(groupId), String(masterId));
    return rows.map((row: any) => ({
      groupId: String(row.group_id || ''),
      masterId: String(row.master_id || ''),
      servantId: String(row.servant_id || ''),
      price: toNumber(row.price, 0),
      state: String(row.state || 'active'),
      servantName: String(row.servant_name || ''),
      createdAt: toNumber(row.created_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    }));
  }

  upsertSubContract(record: any): void {
    const db = this.assertReady();
    const now = Date.now();
    db.prepare(`INSERT OR REPLACE INTO sub_contracts(group_id, master_id, servant_id, price, state, servant_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(record.groupId || record.group_id || ''),
      String(record.masterId || record.master_id || ''),
      String(record.servantId || record.servant_id || ''),
      toNumber(record.price, 0),
      String(record.state || 'active'),
      String(record.servantName || record.servant_name || ''),
      toNumber(record.createdAt || record.created_at, now),
      now
    );
  }

  deleteSubContract(groupId: string, servantId: string): void {
    const db = this.assertReady();
    db.prepare('DELETE FROM sub_contracts WHERE group_id = ? AND servant_id = ?').run(String(groupId), String(servantId));
  }

  getSubRacingPlayer(groupId: string, userId: string): any {
    const db = this.assertReady();
    const row = db.prepare(`SELECT group_id, user_id, racer_name, car_coins, fuel, wins, losses, champions, career_runs, active_car_id, owned_cars_json, last_duel_at, created_at, updated_at
      FROM sub_racing_players WHERE group_id = ? AND user_id = ?`).get(String(groupId), String(userId));
    if (!row) return undefined;
    const ownedCars = parseJsonArray(String(row.owned_cars_json || '[]'));
    return {
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || ''),
      racerName: String(row.racer_name || ''),
      carCoins: toNumber(row.car_coins, 0),
      fuel: toNumber(row.fuel, 0),
      wins: toNumber(row.wins, 0),
      losses: toNumber(row.losses, 0),
      champions: toNumber(row.champions, 0),
      careerRuns: toNumber(row.career_runs, 0),
      activeCarId: String(row.active_car_id || 'starter'),
      ownedCars: ownedCars.length ? ownedCars : ['starter'],
      lastDuelAt: toNumber(row.last_duel_at, 0),
      createdAt: toNumber(row.created_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    };
  }

  upsertSubRacingPlayer(record: any): void {
    const db = this.assertReady();
    const now = Date.now();
    db.prepare(`INSERT OR REPLACE INTO sub_racing_players(
      group_id, user_id, racer_name, car_coins, fuel, wins, losses, champions, career_runs, active_car_id, owned_cars_json, last_duel_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(record.groupId || record.group_id || ''),
      String(record.userId || record.user_id || ''),
      String(record.racerName || record.racer_name || ''),
      toNumber(record.carCoins || record.car_coins, 0),
      toNumber(record.fuel, 0),
      toNumber(record.wins, 0),
      toNumber(record.losses, 0),
      toNumber(record.champions, 0),
      toNumber(record.careerRuns || record.career_runs, 0),
      String(record.activeCarId || record.active_car_id || 'starter'),
      JSON.stringify(Array.isArray(record.ownedCars) ? record.ownedCars : ['starter']),
      toNumber(record.lastDuelAt || record.last_duel_at, 0),
      toNumber(record.createdAt || record.created_at, now),
      now
    );
  }

  listSubRacingPlayersByRank(groupId: string, rankBy: 'wins' | 'champions', limit = 10): any[] {
    const db = this.assertReady();
    const column = rankBy === 'champions' ? 'champions' : 'wins';
    const rows = db.prepare(`SELECT group_id, user_id, racer_name, car_coins, fuel, wins, losses, champions, career_runs, active_car_id, owned_cars_json, last_duel_at, created_at, updated_at
      FROM sub_racing_players WHERE group_id = ? ORDER BY ${column} DESC, wins DESC, updated_at DESC LIMIT ?`).all(String(groupId), Math.max(1, Math.min(100, Math.floor(limit))));
    return rows.map((row: any) => ({
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || ''),
      racerName: String(row.racer_name || ''),
      carCoins: toNumber(row.car_coins, 0),
      fuel: toNumber(row.fuel, 0),
      wins: toNumber(row.wins, 0),
      losses: toNumber(row.losses, 0),
      champions: toNumber(row.champions, 0),
      careerRuns: toNumber(row.career_runs, 0),
      activeCarId: String(row.active_car_id || 'starter'),
      ownedCars: parseJsonArray(String(row.owned_cars_json || '[]')),
      lastDuelAt: toNumber(row.last_duel_at, 0),
      createdAt: toNumber(row.created_at, 0),
      updatedAt: toNumber(row.updated_at, 0)
    }));
  }

  insertSubGameplayEvent(entry: any): void {
    const db = this.assertReady();
    db.prepare(`INSERT INTO sub_gameplay_events(group_id, module, action, actor_id, target_id, amount, status, detail, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(entry.groupId || entry.group_id || ''),
      String(entry.module || '').slice(0, 80),
      String(entry.action || '').slice(0, 80),
      String(entry.actorId || entry.actor_id || '').slice(0, 40),
      String(entry.targetId || entry.target_id || '').slice(0, 40),
      toNumber(entry.amount, 0),
      String(entry.status || '').slice(0, 64),
      String(entry.detail || '').slice(0, 1000),
      (() => { const payload = JSON.stringify(entry.payload || {}); return payload.length <= 16384 ? payload : JSON.stringify({ truncated: true, originalChars: payload.length }); })(),
      toNumber(entry.createdAt || entry.created_at, Date.now())
    );
  }

  listSubGameplayEvents(groupId: string, limit = 50): any[] {
    const db = this.assertReady();
    const rows = db.prepare(`SELECT id, group_id, module, action, actor_id, target_id, amount, status, detail, payload_json, created_at
      FROM sub_gameplay_events WHERE group_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(
      String(groupId),
      Math.max(1, Math.min(200, Math.floor(limit)))
    );
    return rows.map((row: any) => ({
      id: toNumber(row.id, 0),
      groupId: String(row.group_id || ''),
      module: String(row.module || ''),
      action: String(row.action || ''),
      actorId: String(row.actor_id || ''),
      targetId: String(row.target_id || ''),
      amount: toNumber(row.amount, 0),
      status: String(row.status || ''),
      detail: String(row.detail || ''),
      payload: parseJson(String(row.payload_json || '{}')) || {},
      createdAt: toNumber(row.created_at, 0)
    }));
  }

  upsertSubResource(record: any): void {
    const db = this.assertReady();
    db.prepare(`INSERT OR REPLACE INTO sub_resources(group_id, resource_key, module, resource_type, value, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      String(record.groupId || record.group_id || ''),
      String(record.key || record.resourceKey || record.resource_key || ''),
      String(record.module || ''),
      String(record.type || record.resourceType || record.resource_type || 'text'),
      String(record.value || ''),
      Date.now()
    );
  }

  listSubResources(groupId = ''): any[] {
    const db = this.assertReady();
    const rows = db.prepare(`SELECT group_id, resource_key, module, resource_type, value, updated_at
      FROM sub_resources WHERE group_id = '' OR group_id = ? ORDER BY module ASC, resource_key ASC`).all(String(groupId || ''));
    return rows.map((row: any) => ({
      groupId: String(row.group_id || ''),
      key: String(row.resource_key || ''),
      module: String(row.module || ''),
      type: String(row.resource_type || 'text'),
      value: String(row.value || ''),
      updatedAt: toNumber(row.updated_at, 0)
    }));
  }

  insertJoinLog(entry: JoinLogEntry): void {
    const db = this.assertReady();
    db.prepare('INSERT INTO join_logs(group_id, user_id, answer, passphrase_matched, action, reason, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      String(entry.groupId || ''),
      String(entry.userId || ''),
      '',
      entry.passphraseMatched ? 1 : 0,
      String(entry.action || 'reject'),
      (/期望:|实际:/.test(String(entry.reason || '')) ? '暗号验证失败' : String(entry.reason || '').slice(0, 240)),
      toNumber(entry.timestamp, Date.now())
    );
  }

  insertAuditEvent(entry: AuditEventRecord): void {
    const db = this.assertReady();
    const payloadText = String(entry.payload || '{}');
    const createdAt = toNumber(entry.createdAt, Date.now());
    const info = db.prepare('INSERT INTO audit_events(event_type, kind, group_id, user_id, message_id, handled, reason, risk_score, risk_level, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      String(entry.eventType || 'risk_signal'),
      String(entry.kind || ''),
      String(entry.groupId || ''),
      String(entry.userId || ''),
      String(entry.messageId || ''),
      entry.handled ? 1 : 0,
      String(entry.reason || ''),
      toNumber(entry.riskScore, 0),
      String(entry.riskLevel || ''),
      payloadText,
      createdAt
    );
    const auditEventId = toNumber(info?.lastInsertRowid, 0);
    if (auditEventId > 0) {
      const stmt = db.prepare('INSERT OR IGNORE INTO audit_event_links(link_type, link_value, audit_event_id, created_at) VALUES (?, ?, ?, ?)');
      for (const link of collectAuditLinks(payloadText)) stmt.run(link.type, link.value, auditEventId, createdAt);
    }
    this.pruneAuditEventsIfDue();
  }

  setAuditRetentionPolicy(policy: AuditRetentionPolicy = {}): void {
    this.auditRetentionPolicy = {
      maxAgeDays: Math.max(1, Math.min(3650, toNumber(policy.maxAgeDays, 30))),
      maxRows: Math.max(100, Math.min(1000000, toNumber(policy.maxRows, 20000)))
    };
  }

  setAuditRetentionLogHandler(handler: AuditRetentionLogHandler | null): void {
    this.auditRetentionLogHandler = handler;
  }

  setActionQueueEventRetentionPolicy(policy: ActionQueueEventRetentionPolicy = {}): void {
    this.actionQueueEventRetentionPolicy = {
      maxAgeDays: Math.max(1, Math.min(3650, toNumber(policy.maxAgeDays, 7))),
      maxRows: Math.max(100, Math.min(1000000, toNumber(policy.maxRows, 50000)))
    };
  }

  setActionQueueEventRetentionLogHandler(handler: ActionQueueEventRetentionLogHandler | null): void {
    this.actionQueueEventRetentionLogHandler = handler;
  }

  getRecentAuditEvents(query: AuditEventQuery | number = 200): AuditEventRecord[] {
    return this.queryAuditEvents(query).rows;
  }

  queryAuditEvents(query: AuditEventQuery | number = 200): AuditEventPage {
    const db = this.assertReady();
    const normalizedQuery: AuditEventQuery = typeof query === 'number' ? { limit: query } : (query || {});
    const where: string[] = [];
    const params: any[] = [];
    if (normalizedQuery.groupId) {
      where.push('group_id = ?');
      params.push(String(normalizedQuery.groupId));
    }
    if (normalizedQuery.userId) {
      where.push('user_id = ?');
      params.push(String(normalizedQuery.userId));
    }
    if (normalizedQuery.eventType) {
      where.push('event_type = ?');
      params.push(String(normalizedQuery.eventType));
    }
    if (normalizedQuery.correlationId) {
      const correlation = String(normalizedQuery.correlationId).replace(/%/g, '\\%').replace(/_/g, '\\_');
      where.push("payload_json LIKE ? ESCAPE '\\'");
      params.push(`%"correlationId":"${correlation}"%`);
    }
    const limit = Math.max(1, Math.min(500, toNumber(normalizedQuery.limit, 200)));
    const offset = Math.max(0, toNumber(normalizedQuery.offset, 0));
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = db.prepare(`SELECT COUNT(1) AS c FROM audit_events ${whereSql}`).get(...params);
      const rows = db.prepare(`SELECT id, event_type, kind, group_id, user_id, message_id, handled, reason, risk_score, risk_level, payload_json, created_at
       FROM audit_events
       ${whereSql}
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`).all(...params, limit, offset);
    const mappedRows = (rows || []).map((row: any) => ({
      id: toNumber(row.id, 0),
      eventType: String(row.event_type || 'risk_signal') as AuditEventRecord['eventType'],
      kind: String(row.kind || ''),
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || ''),
      messageId: String(row.message_id || '') || undefined,
      handled: !!row.handled,
      reason: String(row.reason || ''),
      riskScore: toNumber(row.risk_score, 0),
      riskLevel: String(row.risk_level || ''),
      payload: String(row.payload_json || '{}'),
      createdAt: toNumber(row.created_at, 0)
    }));
    const total = Math.max(0, toNumber(totalRow?.c, mappedRows.length));
    return { rows: mappedRows, total, limit, offset, hasMore: offset + mappedRows.length < total };
  }

  getAuditEventsByQueueTaskId(queueTaskId: string, limit = 20): AuditEventRecord[] {
    const db = this.assertReady();
    const taskId = String(queueTaskId || '').trim();
    if (!taskId) return [];
    const safeLimit = Math.max(1, Math.min(100, toNumber(limit, 20)));
    let rows = db.prepare(`SELECT a.id, a.event_type, a.kind, a.group_id, a.user_id, a.message_id, a.handled, a.reason, a.risk_score, a.risk_level, a.payload_json, a.created_at
      FROM audit_event_links l
      JOIN audit_events a ON a.id = l.audit_event_id
      WHERE l.link_type = 'queue_task_id' AND l.link_value = ?
      ORDER BY a.created_at DESC
      LIMIT ?`).all(taskId, safeLimit);
    if (!rows || !rows.length) {
      const like = `%\"queueTaskId\":\"${taskId.replace(/%/g, '\\%').replace(/_/g, '\\_')}\"%`;
      rows = db.prepare(`SELECT id, event_type, kind, group_id, user_id, message_id, handled, reason, risk_score, risk_level, payload_json, created_at
        FROM audit_events
        WHERE payload_json LIKE ? ESCAPE '\\'
        ORDER BY created_at DESC
        LIMIT ?`).all(like, safeLimit);
    }
    return (rows || []).map((row: any) => ({
      id: toNumber(row.id, 0),
      eventType: String(row.event_type || 'risk_signal') as AuditEventRecord['eventType'],
      kind: String(row.kind || ''),
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || ''),
      messageId: String(row.message_id || '') || undefined,
      handled: !!row.handled,
      reason: String(row.reason || ''),
      riskScore: toNumber(row.risk_score, 0),
      riskLevel: String(row.risk_level || ''),
      payload: String(row.payload_json || '{}'),
      createdAt: toNumber(row.created_at, 0)
    }));
  }

  insertActionQueueEvent(entry: ActionQueueEventRecord): void {
    const db = this.assertReady();
    db.prepare(`INSERT INTO action_queue_events(task_id, action_id, task_type, group_id, user_id, message_id, event, code, ok, reason, attempt_count, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(entry.taskId || ''),
      String(entry.actionId || ''),
      String(entry.taskType || ''),
      String(entry.groupId || ''),
      String(entry.userId || ''),
      String(entry.messageId || ''),
      String(entry.event || ''),
      String(entry.code || ''),
      entry.ok === true ? 1 : 0,
      String(entry.reason || ''),
      toNumber(entry.attemptCount, 0),
      String(entry.payload || '{}'),
      toNumber(entry.createdAt, Date.now())
    );
    this.pruneActionQueueEventsIfDue();
  }

  getActionQueueEventsByTaskId(taskId: string, limit = 100): ActionQueueEventRecord[] {
    const db = this.assertReady();
    const safeTaskId = String(taskId || '').trim();
    if (!safeTaskId) return [];
    const safeLimit = Math.max(1, Math.min(500, toNumber(limit, 100)));
    const rows = db.prepare(`SELECT id, task_id, action_id, task_type, group_id, user_id, message_id, event, code, ok, reason, attempt_count, payload_json, created_at
      FROM action_queue_events
      WHERE task_id = ?
      ORDER BY created_at ASC
      LIMIT ?`).all(safeTaskId, safeLimit);
    return (rows || []).map((row: any) => ({
      id: toNumber(row.id, 0),
      taskId: String(row.task_id || ''),
      actionId: String(row.action_id || ''),
      taskType: String(row.task_type || ''),
      groupId: String(row.group_id || ''),
      userId: String(row.user_id || '') || undefined,
      messageId: String(row.message_id || '') || undefined,
      event: String(row.event || ''),
      code: String(row.code || ''),
      ok: !!row.ok,
      reason: String(row.reason || ''),
      attemptCount: toNumber(row.attempt_count, 0),
      payload: String(row.payload_json || '{}'),
      createdAt: toNumber(row.created_at, 0)
    }));
  }

  insertBotSendEvent(entry: BotSendEventRecord): void {
    const db = this.assertReady();
    const createdAt = toNumber(entry.createdAt, Date.now());
    db.prepare(`INSERT INTO bot_send_events(group_id, scene, message_type, message_id, content_length, has_media, force, apply_template, template_applied, suffix_applied, suffix_mode, random_delay_ms, queued_at, sent_at, self_recall_due_at, status, reason, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(entry.groupId || ''),
      String(entry.scene || ''),
      String(entry.messageType || 'text'),
      String(entry.messageId || ''),
      Math.max(0, toNumber(entry.contentLength, 0)),
      entry.hasMedia ? 1 : 0,
      entry.force ? 1 : 0,
      entry.applyTemplate !== false ? 1 : 0,
      entry.templateApplied ? 1 : 0,
      entry.suffixApplied ? 1 : 0,
      String(entry.suffixMode || ''),
      Math.max(0, toNumber(entry.randomDelayMs, 0)),
      toNumber(entry.queuedAt, createdAt),
      toNumber(entry.sentAt, 0),
      toNumber(entry.selfRecallDueAt, 0),
      String(entry.status || 'queued'),
      String(entry.reason || ''),
      String(entry.payload || '{}'),
      createdAt
    );
  }

  getBotSendStats(query: BotSendStatsQuery = {}): BotSendStatsView {
    const db = this.assertReady();
    const sinceMs = Math.max(0, toNumber(query.sinceMs, Date.now() - 24 * 60 * 60 * 1000));
    const limit = Math.max(1, Math.min(100, toNumber(query.limit, 10)));
    const totalRow = db.prepare(`SELECT
        COUNT(1) AS total,
        SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN suffix_applied = 1 THEN 1 ELSE 0 END) AS suffix_applied,
        SUM(CASE WHEN template_applied = 1 THEN 1 ELSE 0 END) AS template_applied,
        SUM(CASE WHEN sent_at > 0 AND message_id = '' THEN 1 ELSE 0 END) AS message_id_missing,
        AVG(random_delay_ms) AS avg_delay
      FROM bot_send_events
      WHERE created_at >= ?`).get(sinceMs);
    const selfRecallRow = db.prepare(`SELECT
        COUNT(1) AS total,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status IN ('scheduled', 'queued') THEN 1 ELSE 0 END) AS pending
      FROM self_recall_tasks
      WHERE created_at >= ? AND source IN ('send_group_msg', 'message_event')`).get(sinceMs);
    const sceneRows = db.prepare(`SELECT scene,
        COUNT(1) AS total,
        SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM bot_send_events
      WHERE created_at >= ?
      GROUP BY scene
      ORDER BY total DESC
      LIMIT ?`).all(sinceMs, limit);
    const groupRows = db.prepare(`SELECT group_id,
        COUNT(1) AS total,
        SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
        SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM bot_send_events
      WHERE created_at >= ? AND group_id != ''
      GROUP BY group_id
      ORDER BY total DESC
      LIMIT ?`).all(sinceMs, limit);
    const recentRows = db.prepare(`SELECT id, group_id, scene, message_type, message_id, content_length, has_media, force, apply_template, template_applied, suffix_applied, suffix_mode, random_delay_ms, queued_at, sent_at, self_recall_due_at, status, reason, payload_json, created_at
      FROM bot_send_events
      WHERE created_at >= ?
      ORDER BY created_at DESC
      LIMIT ?`).all(sinceMs, limit);
    const mapSendEvent = (row: any): BotSendEventRecord => ({
      id: toNumber(row.id, 0),
      groupId: String(row.group_id || ''),
      scene: String(row.scene || ''),
      messageType: String(row.message_type || 'text'),
      messageId: String(row.message_id || '') || undefined,
      contentLength: toNumber(row.content_length, 0),
      hasMedia: !!row.has_media,
      force: !!row.force,
      applyTemplate: !!row.apply_template,
      templateApplied: !!row.template_applied,
      suffixApplied: !!row.suffix_applied,
      suffixMode: String(row.suffix_mode || '') || undefined,
      randomDelayMs: toNumber(row.random_delay_ms, 0),
      queuedAt: toNumber(row.queued_at, 0),
      sentAt: toNumber(row.sent_at, 0) || undefined,
      selfRecallDueAt: toNumber(row.self_recall_due_at, 0) || undefined,
      status: String(row.status || 'queued') as BotSendEventRecord['status'],
      reason: String(row.reason || '') || undefined,
      payload: String(row.payload_json || '{}'),
      createdAt: toNumber(row.created_at, 0)
    });
    const mapRank = (row: any, key: 'scene' | 'group_id') => ({
      [key === 'scene' ? 'scene' : 'groupId']: String(row[key] || ''),
      count: toNumber(row.total, 0),
      sent: toNumber(row.sent, 0),
      dropped: toNumber(row.dropped, 0),
      failed: toNumber(row.failed, 0)
    });
    return {
      sinceMs,
      total: toNumber(totalRow?.total, 0),
      sent: toNumber(totalRow?.sent, 0),
      dropped: toNumber(totalRow?.dropped, 0),
      failed: toNumber(totalRow?.failed, 0),
      suffixApplied: toNumber(totalRow?.suffix_applied, 0),
      templateApplied: toNumber(totalRow?.template_applied, 0),
      withSelfRecall: toNumber(selfRecallRow?.total, 0),
      selfRecallSuccess: toNumber(selfRecallRow?.success, 0),
      selfRecallFailed: toNumber(selfRecallRow?.failed, 0),
      selfRecallPending: toNumber(selfRecallRow?.pending, 0),
      messageIdMissing: toNumber(totalRow?.message_id_missing, 0),
      avgDelayMs: Math.round(toNumber(totalRow?.avg_delay, 0)),
      byScene: (sceneRows || []).map((row: any) => mapRank(row, 'scene') as BotSendStatsView['byScene'][number]),
      topGroups: (groupRows || []).map((row: any) => mapRank(row, 'group_id') as BotSendStatsView['topGroups'][number]),
      recent: (recentRows || []).map(mapSendEvent)
    };
  }

  getActionQueueEventStats(query: ActionQueueEventStatsQuery = {}): ActionQueueEventStatsView {
    const db = this.assertReady();
    const sinceMs = Math.max(0, toNumber(query.sinceMs, Date.now() - 24 * 60 * 60 * 1000));
    const limit = Math.max(1, Math.min(100, toNumber(query.limit, 10)));
    const totalRow = db.prepare('SELECT COUNT(1) AS c FROM action_queue_events WHERE created_at >= ?').get(sinceMs);
    const eventRows = db.prepare(`SELECT event, COUNT(1) AS c
      FROM action_queue_events
      WHERE created_at >= ?
      GROUP BY event
      ORDER BY c DESC`).all(sinceMs);
    const typeRows = db.prepare(`SELECT task_type, COUNT(1) AS c
      FROM action_queue_events
      WHERE created_at >= ?
      GROUP BY task_type
      ORDER BY c DESC`).all(sinceMs);
    const groupRows = db.prepare(`SELECT group_id, COUNT(1) AS c
      FROM action_queue_events
      WHERE created_at >= ? AND group_id != ''
      GROUP BY group_id
      ORDER BY c DESC
      LIMIT ?`).all(sinceMs, limit);
    const userRows = db.prepare(`SELECT user_id, COUNT(1) AS c
      FROM action_queue_events
      WHERE created_at >= ? AND user_id != ''
      GROUP BY user_id
      ORDER BY c DESC
      LIMIT ?`).all(sinceMs, limit);
    const taskRows = db.prepare(`SELECT
        e.task_id,
        (SELECT task_type FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS task_type,
        (SELECT group_id FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS group_id,
        (SELECT user_id FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS user_id,
        (SELECT event FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_event,
        COUNT(1) AS c,
        MAX(created_at) AS updated_at
      FROM action_queue_events e
      WHERE e.created_at >= ? AND e.task_id != ''
      GROUP BY e.task_id
      ORDER BY updated_at DESC
      LIMIT ?`).all(sinceMs, limit);
    const byEvent: Record<string, number> = {};
    const byTaskType: Record<string, number> = {};
    for (const row of eventRows || []) byEvent[String(row.event || 'unknown')] = toNumber(row.c, 0);
    for (const row of typeRows || []) byTaskType[String(row.task_type || 'unknown')] = toNumber(row.c, 0);
    return {
      sinceMs,
      total: toNumber(totalRow?.c, 0),
      byEvent,
      byTaskType,
      topGroups: (groupRows || []).map((row: any) => ({ groupId: String(row.group_id || ''), count: toNumber(row.c, 0) })),
      topUsers: (userRows || []).map((row: any) => ({ userId: String(row.user_id || ''), count: toNumber(row.c, 0) })),
      topTasks: (taskRows || []).map((row: any) => ({
        taskId: String(row.task_id || ''),
        taskType: String(row.task_type || ''),
        groupId: String(row.group_id || ''),
        userId: String(row.user_id || '') || undefined,
        lastEvent: String(row.last_event || ''),
        count: toNumber(row.c, 0),
        updatedAt: toNumber(row.updated_at, 0)
      }))
    };
  }

  searchActionQueueEvents(query: ActionQueueEventSearchQuery = {}): ActionQueueEventSearchView {
    const db = this.assertReady();
    const where: string[] = [];
    const params: any[] = [];
    const pushFilter = (field: string, value: unknown) => {
      const text = String(value || '').trim();
      if (!text) return;
      where.push(`${field} = ?`);
      params.push(text);
    };
    pushFilter('e.task_id', query.taskId);
    pushFilter('e.action_id', query.actionId);
    pushFilter('e.group_id', query.groupId);
    pushFilter('e.user_id', query.userId);
    pushFilter('e.message_id', query.messageId);
    pushFilter('e.event', query.event);
    if (!where.length) return { query, candidates: [] };
    const limit = Math.max(1, Math.min(100, toNumber(query.limit, 20)));
    const rows = db.prepare(`SELECT
        e.task_id,
        (SELECT action_id FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS action_id,
        (SELECT task_type FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS task_type,
        (SELECT group_id FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS group_id,
        (SELECT user_id FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS user_id,
        (SELECT message_id FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS message_id,
        (SELECT event FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_event,
        (SELECT code FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS code,
        (SELECT ok FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS ok,
        (SELECT reason FROM action_queue_events x WHERE x.task_id = e.task_id ORDER BY created_at DESC, id DESC LIMIT 1) AS reason,
        COUNT(1) AS c,
        MAX(created_at) AS updated_at
      FROM action_queue_events e
      WHERE ${where.join(' AND ')}
      GROUP BY e.task_id
      ORDER BY updated_at DESC
      LIMIT ?`).all(...params, limit);
    return {
      query,
      candidates: (rows || []).map((row: any) => ({
        taskId: String(row.task_id || ''),
        actionId: String(row.action_id || '') || undefined,
        taskType: String(row.task_type || ''),
        groupId: String(row.group_id || ''),
        userId: String(row.user_id || '') || undefined,
        messageId: String(row.message_id || '') || undefined,
        lastEvent: String(row.last_event || ''),
        code: String(row.code || '') || undefined,
        ok: !!row.ok,
        reason: String(row.reason || '') || undefined,
        count: toNumber(row.c, 0),
        updatedAt: toNumber(row.updated_at, 0)
      }))
    };
  }

  getAuditStats(query: AuditStatsQuery = {}): AuditStatsView {
    const db = this.assertReady();
    const sinceMs = Math.max(0, toNumber(query.sinceMs, Date.now() - 24 * 60 * 60 * 1000));
    const limit = Math.max(1, Math.min(100, toNumber(query.limit, 10)));
    const totalRow = db.prepare('SELECT COUNT(1) AS c FROM audit_events WHERE created_at >= ?').get(sinceMs);
    const typeRows = db.prepare(`SELECT event_type, COUNT(1) AS c
      FROM audit_events
      WHERE created_at >= ?
      GROUP BY event_type`).all(sinceMs);
    const groupRows = db.prepare(`SELECT group_id, COUNT(1) AS c
      FROM audit_events
      WHERE created_at >= ? AND group_id != ''
      GROUP BY group_id
      ORDER BY c DESC
      LIMIT ?`).all(sinceMs, limit);
    const userRows = db.prepare(`SELECT user_id, COUNT(1) AS c
      FROM audit_events
      WHERE created_at >= ? AND user_id != ''
      GROUP BY user_id
      ORDER BY c DESC
      LIMIT ?`).all(sinceMs, limit);
    const byType: AuditStatsView['byType'] = {
      risk_signal: 0,
      risk_assessment: 0,
      policy_decision: 0,
      manual_policy_action: 0,
      content_risk: 0
    };
    for (const row of typeRows || []) {
      const type = String(row.event_type || '') as keyof typeof byType;
      if (type in byType) byType[type] = toNumber(row.c, 0);
    }
    return {
      sinceMs,
      total: toNumber(totalRow?.c, 0),
      byType,
      topGroups: (groupRows || []).map((row: any) => ({ groupId: String(row.group_id || ''), count: toNumber(row.c, 0) })),
      topUsers: (userRows || []).map((row: any) => ({ userId: String(row.user_id || ''), count: toNumber(row.c, 0) }))
    };
  }

  getAuditUserProfile(query: AuditUserProfileQuery): AuditUserProfileView {
    const db = this.assertReady();
    const userId = String(query.userId || '').trim();
    const sinceMs = Math.max(0, toNumber(query.sinceMs, Date.now() - 24 * 60 * 60 * 1000));
    const limit = Math.max(1, Math.min(100, toNumber(query.limit, 20)));
    const emptyByType: AuditUserProfileView['byType'] = {
      risk_signal: 0,
      risk_assessment: 0,
      policy_decision: 0,
      manual_policy_action: 0,
      content_risk: 0
    };
    if (!userId) {
      return { userId, sinceMs, total: 0, byType: emptyByType, highestScore: 0, latestRiskLevel: '', groups: [], recentQueueTaskIds: [], recentActions: [], recentEvents: [] };
    }
    const totalRow = db.prepare('SELECT COUNT(1) AS c, MAX(risk_score) AS max_score FROM audit_events WHERE user_id = ? AND created_at >= ?').get(userId, sinceMs);
    const typeRows = db.prepare(`SELECT event_type, COUNT(1) AS c
      FROM audit_events
      WHERE user_id = ? AND created_at >= ?
      GROUP BY event_type`).all(userId, sinceMs);
    const groupRows = db.prepare(`SELECT group_id, COUNT(1) AS c
      FROM audit_events
      WHERE user_id = ? AND created_at >= ? AND group_id != ''
      GROUP BY group_id
      ORDER BY c DESC
      LIMIT 20`).all(userId, sinceMs);
    const latestRiskRow = db.prepare(`SELECT risk_level
      FROM audit_events
      WHERE user_id = ? AND created_at >= ? AND risk_level != ''
      ORDER BY created_at DESC
      LIMIT 1`).get(userId, sinceMs);
    const page = this.queryAuditEvents({ userId, limit, offset: 0 });
    const recentEvents = page.rows.filter(row => row.createdAt >= sinceMs);
    const byType = { ...emptyByType };
    for (const row of typeRows || []) {
      const type = String(row.event_type || '') as keyof typeof byType;
      if (type in byType) byType[type] = toNumber(row.c, 0);
    }
    const recentActions: AuditUserProfileView['recentActions'] = [];
    const queueTaskIds: string[] = [];
    for (const event of recentEvents) {
      let payload: any = null;
      try { payload = JSON.parse(String(event.payload || '{}')); } catch { payload = null; }
      const actions = Array.isArray(payload?.actions) ? payload.actions : [];
      const taskIds = [
          String(payload?.queueTaskId || ''),
          ...actions.map((action: any) => String(action?.queueTaskId || ''))
        ].map(item => item.trim()).filter(Boolean);
      for (const taskId of taskIds) {
        if (!queueTaskIds.includes(taskId)) queueTaskIds.push(taskId);
      }
      if (event.eventType === 'policy_decision' || event.eventType === 'manual_policy_action') {
        if (actions.length) {
          for (const action of actions.slice(0, 5)) {
            recentActions.push({
              eventType: event.eventType,
              actionType: String(action?.type || payload?.actionType || ''),
              decision: String(payload?.decision || ''),
              queueTaskId: String(action?.queueTaskId || payload?.queueTaskId || ''),
              reason: String(action?.reason || payload?.reason || event.reason || ''),
              createdAt: event.createdAt
            });
          }
        } else {
          recentActions.push({
            eventType: event.eventType,
            actionType: String(payload?.actionType || event.kind || ''),
            decision: String(payload?.decision || ''),
            queueTaskId: String(payload?.queueTaskId || ''),
            reason: String(payload?.reason || event.reason || ''),
            createdAt: event.createdAt
          });
        }
      }
    }
    return {
      userId,
      sinceMs,
      total: toNumber(totalRow?.c, 0),
      byType,
      highestScore: toNumber(totalRow?.max_score, 0),
      latestRiskLevel: String(latestRiskRow?.risk_level || ''),
      groups: (groupRows || []).map((row: any) => ({ groupId: String(row.group_id || ''), count: toNumber(row.c, 0) })),
      recentQueueTaskIds: queueTaskIds.slice(0, 20),
      recentActions: recentActions.slice(0, 20),
      recentEvents
    };
  }

  pruneAuditEvents(policy: AuditRetentionPolicy = {}): number {
    const db = this.assertReady();
    const basePolicy = { ...this.auditRetentionPolicy, ...policy };
    const maxAgeDays = Math.max(1, Math.min(3650, toNumber(basePolicy.maxAgeDays, 30)));
    const maxRows = Math.max(100, Math.min(1000000, toNumber(basePolicy.maxRows, 20000)));
    const cutoff = Date.now() - maxAgeDays * 86400000;
    return this.runInTransaction(() => {
      let deleted = 0;
      const oldIds = db.prepare('SELECT id FROM audit_events WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT 5000').all(cutoff) as Array<{ id: number }>;
      const countRow = db.prepare('SELECT COUNT(1) AS c FROM audit_events WHERE created_at >= ?').get(cutoff);
      const overflow = Math.max(0, toNumber(countRow?.c, 0) - maxRows);
      const overflowIds = overflow > 0 && oldIds.length < 5000
        ? db.prepare('SELECT id FROM audit_events WHERE created_at >= ? ORDER BY created_at ASC, id ASC LIMIT ?').all(cutoff, Math.min(5000 - oldIds.length, overflow)) as Array<{ id: number }>
        : [];
      const ids = [...oldIds, ...overflowIds].map(row => Number(row.id)).filter(Number.isSafeInteger);
      for (let offset = 0; offset < ids.length; offset += 500) {
        const batch = ids.slice(offset, offset + 500);
        const placeholders = batch.map(() => '?').join(',');
        deleted += toNumber(db.prepare(`DELETE FROM audit_event_links WHERE audit_event_id IN (${placeholders})`).run(...batch)?.changes, 0);
        deleted += toNumber(db.prepare(`DELETE FROM audit_events WHERE id IN (${placeholders})`).run(...batch)?.changes, 0);
      }
      deleted += toNumber(db.prepare('DELETE FROM audit_event_links WHERE rowid IN (SELECT rowid FROM audit_event_links WHERE audit_event_id NOT IN (SELECT id FROM audit_events) LIMIT 5000)').run()?.changes, 0);
      deleted += toNumber(db.prepare('DELETE FROM bot_send_events WHERE id IN (SELECT id FROM bot_send_events WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT 5000)').run(cutoff)?.changes, 0);
      const sendCount = toNumber(db.prepare('SELECT COUNT(1) AS c FROM bot_send_events').get()?.c, 0);
      if (sendCount > maxRows) {
        deleted += toNumber(db.prepare(`DELETE FROM bot_send_events WHERE id IN (
          SELECT id FROM bot_send_events ORDER BY created_at ASC, id ASC LIMIT ?
        )`).run(Math.min(5000, sendCount - maxRows))?.changes, 0);
      }
      return deleted;
    });
  }

  pruneActionQueueEvents(policy: ActionQueueEventRetentionPolicy = {}): number {
    const db = this.assertReady();
    const basePolicy = { ...this.actionQueueEventRetentionPolicy, ...policy };
    const maxAgeDays = Math.max(1, Math.min(3650, toNumber(basePolicy.maxAgeDays, 7)));
    const maxRows = Math.max(100, Math.min(1000000, toNumber(basePolicy.maxRows, 50000)));
    const cutoff = Date.now() - maxAgeDays * 86400000;
    return this.runInTransaction(() => {
      let deleted = 0;
      for (let i = 0; i < 10; i += 1) {
        const count = toNumber(db.prepare(`DELETE FROM action_queue_events WHERE id IN (
          SELECT id FROM action_queue_events WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT 500
        )`).run(cutoff)?.changes, 0);
        deleted += count;
        if (count < 500) break;
      }
      let overflow = Math.max(0, toNumber(db.prepare('SELECT COUNT(1) AS c FROM action_queue_events').get()?.c, 0) - maxRows);
      for (let i = 0; i < 10 && overflow > 0; i += 1) {
        const count = toNumber(db.prepare(`DELETE FROM action_queue_events WHERE id IN (
          SELECT id FROM action_queue_events ORDER BY created_at ASC, id ASC LIMIT 500
        )`).run()?.changes, 0);
        deleted += count;
        overflow -= count;
        if (count < 500) break;
      }
      return deleted;
    });
  }

  private pruneAuditEventsIfDue(): void {
    const now = Date.now();
    if (now - this.lastAuditPruneAt < 10 * 60 * 1000) return;
    this.lastAuditPruneAt = now;
    try {
      const deleted = this.pruneAuditEvents();
      if (deleted > 0 && this.auditRetentionLogHandler) {
        this.auditRetentionLogHandler({
          deleted,
          maxAgeDays: Math.max(1, Math.min(3650, toNumber(this.auditRetentionPolicy.maxAgeDays, 30))),
          maxRows: Math.max(100, Math.min(1000000, toNumber(this.auditRetentionPolicy.maxRows, 20000))),
          timestamp: now
        });
      }
    } catch {
      // Audit retention must never break the risk-control path.
    }
  }

  private pruneActionQueueEventsIfDue(): void {
    const now = Date.now();
    if (now - this.lastActionQueueEventPruneAt < 10 * 60 * 1000) return;
    this.lastActionQueueEventPruneAt = now;
    try {
      const deleted = this.pruneActionQueueEvents();
      if (deleted > 0 && this.actionQueueEventRetentionLogHandler) {
        this.actionQueueEventRetentionLogHandler({
          deleted,
          maxAgeDays: Math.max(1, Math.min(3650, toNumber(this.actionQueueEventRetentionPolicy.maxAgeDays, 7))),
          maxRows: Math.max(100, Math.min(1000000, toNumber(this.actionQueueEventRetentionPolicy.maxRows, 50000))),
          timestamp: now
        });
      }
    } catch {
      // Action history retention must never break queue execution or auditing.
    }
  }

  scheduleSelfRecallTask(input: SelfRecallScheduleInput): void {
    const db = this.assertReady();
    const now = Date.now();
    const row = db.prepare('SELECT task_id, status, created_at, attempt_count FROM self_recall_tasks WHERE task_id = ?').get(String(input.taskId));
    if (row && String(row.status || '') === 'success') return;
    const createdAt = row ? toNumber(row.created_at, now) : now;
    const attemptCount = row ? toNumber(row.attempt_count, 0) : 0;
    db.prepare(`INSERT OR REPLACE INTO self_recall_tasks(
      task_id, group_id, message_id, reason, source, status, created_at, due_at, next_retry_at, attempt_count, max_attempts, last_code, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(input.taskId),
      String(input.groupId),
      String(input.messageId),
      String(input.reason || 'self_recall_event'),
      String(input.source || 'send_group_msg'),
      'scheduled',
      createdAt,
      toNumber(input.dueAt, now),
      toNumber(input.dueAt, now),
      attemptCount,
      Math.max(1, toNumber(input.maxAttempts, 2)),
      '',
      '',
      now
    );
  }

  getSelfRecallTask(taskId: string): SelfRecallTaskRecord | undefined {
    const db = this.assertReady();
    const row = db.prepare(`SELECT task_id, group_id, message_id, reason, source, status, created_at, due_at, next_retry_at, attempt_count, max_attempts, last_code, last_error, updated_at
      FROM self_recall_tasks
      WHERE task_id = ?
      LIMIT 1`).get(String(taskId));
    if (!row) return undefined;
    return {
      taskId: String(row.task_id || ''),
      groupId: String(row.group_id || ''),
      messageId: String(row.message_id || ''),
      reason: String(row.reason || ''),
      source: (String(row.source || 'send_group_msg') as SelfRecallTaskRecord['source']),
      status: (String(row.status || 'scheduled') as SelfRecallTaskRecord['status']),
      createdAt: toNumber(row.created_at, 0),
      dueAt: toNumber(row.due_at, 0),
      nextRetryAt: toNumber(row.next_retry_at, 0),
      attemptCount: toNumber(row.attempt_count, 0),
      maxAttempts: Math.max(1, toNumber(row.max_attempts, 2)),
      lastCode: String(row.last_code || ''),
      lastError: String(row.last_error || ''),
      updatedAt: toNumber(row.updated_at, 0)
    };
  }

  markSelfRecallTaskQueued(taskId: string): void {
    const db = this.assertReady();
    const now = Date.now();
    db.prepare(`UPDATE self_recall_tasks
      SET status = 'queued', updated_at = ?
      WHERE task_id = ? AND status IN ('scheduled', 'queued')`).run(now, String(taskId));
  }

  resolveSelfRecallTask(taskId: string, code: string, ok: boolean, retryAfterMs: number): void {
    const db = this.assertReady();
    const now = Date.now();
    const row = db.prepare('SELECT attempt_count, max_attempts FROM self_recall_tasks WHERE task_id = ?').get(String(taskId));
    if (!row) return;
    const attemptCount = toNumber(row.attempt_count, 0) + 1;
    const maxAttempts = Math.max(1, toNumber(row.max_attempts, 2));
    const normalizedCode = String(code || '');
    const success = ok || normalizedCode === 'ok' || normalizedCode === 'skip_duplicate';
    if (success) {
      db.prepare(`UPDATE self_recall_tasks
        SET status = 'success', attempt_count = ?, next_retry_at = 0, last_code = ?, last_error = '', updated_at = ?
        WHERE task_id = ?`).run(attemptCount, normalizedCode, now, String(taskId));
      return;
    }
    const hasRetry = retryAfterMs > 0 && attemptCount < maxAttempts;
    if (hasRetry) {
      const nextRetryAt = now + Math.max(1000, Math.floor(retryAfterMs));
      db.prepare(`UPDATE self_recall_tasks
        SET status = 'scheduled', attempt_count = ?, next_retry_at = ?, last_code = ?, last_error = ?, updated_at = ?
        WHERE task_id = ?`).run(attemptCount, nextRetryAt, normalizedCode, normalizedCode, now, String(taskId));
      return;
    }
    db.prepare(`UPDATE self_recall_tasks
      SET status = 'failed', attempt_count = ?, next_retry_at = 0, last_code = ?, last_error = ?, updated_at = ?
      WHERE task_id = ?`).run(attemptCount, normalizedCode, normalizedCode, now, String(taskId));
  }

  getDueSelfRecallTasks(nowTs: number, limit: number): SelfRecallTaskRecord[] {
    const db = this.assertReady();
    const rows = db.prepare(`SELECT task_id, group_id, message_id, reason, source, status, created_at, due_at, next_retry_at, attempt_count, max_attempts, last_code, last_error, updated_at
      FROM self_recall_tasks
      WHERE status = 'scheduled' AND next_retry_at <= ?
      ORDER BY next_retry_at ASC
      LIMIT ?`).all(toNumber(nowTs, Date.now()), Math.max(1, toNumber(limit, 200)));
    return (rows || []).map((row: any) => ({
      taskId: String(row.task_id || ''),
      groupId: String(row.group_id || ''),
      messageId: String(row.message_id || ''),
      reason: String(row.reason || ''),
      source: (String(row.source || 'send_group_msg') as SelfRecallTaskRecord['source']),
      status: (String(row.status || 'scheduled') as SelfRecallTaskRecord['status']),
      createdAt: toNumber(row.created_at, 0),
      dueAt: toNumber(row.due_at, 0),
      nextRetryAt: toNumber(row.next_retry_at, 0),
      attemptCount: toNumber(row.attempt_count, 0),
      maxAttempts: Math.max(1, toNumber(row.max_attempts, 2)),
      lastCode: String(row.last_code || ''),
      lastError: String(row.last_error || ''),
      updatedAt: toNumber(row.updated_at, 0)
    }));
  }

  cleanupSelfRecallTasks(retentionMs: number): void {
    const db = this.assertReady();
    const now = Date.now();
    const keep = Math.max(60 * 1000, toNumber(retentionMs, 3 * 24 * 60 * 60 * 1000));
    const cutoff = now - keep;
    db.prepare(`DELETE FROM self_recall_tasks WHERE task_id IN (
      SELECT task_id FROM self_recall_tasks WHERE status IN ('success', 'failed') AND updated_at < ? ORDER BY updated_at ASC LIMIT 5000
    )`).run(cutoff);
  }

  scheduleRecallTask(input: RecallTaskScheduleInput): void {
    const db = this.assertReady();
    const now = Date.now();
    const row = db.prepare('SELECT task_id, status, created_at, attempt_count FROM recall_tasks WHERE task_id = ?').get(String(input.taskId));
    if (row && String(row.status || '') === 'success') return;
    const createdAt = row ? toNumber(row.created_at, now) : now;
    const attemptCount = row ? toNumber(row.attempt_count, 0) : 0;
    db.prepare(`INSERT OR REPLACE INTO recall_tasks(
      task_id, group_id, message_id, target_user_id, reason, status, created_at, due_at, next_retry_at, attempt_count, max_attempts, last_code, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      String(input.taskId),
      String(input.groupId),
      String(input.messageId),
      String(input.targetUserId || ''),
      String(input.reason || 'recall_action'),
      'scheduled',
      createdAt,
      toNumber(input.dueAt, now),
      toNumber(input.dueAt, now),
      attemptCount,
      Math.max(1, toNumber(input.maxAttempts, 2)),
      '',
      '',
      now
    );
  }

  getRecallTask(taskId: string): RecallTaskRecord | undefined {
    const db = this.assertReady();
    const row = db.prepare(`SELECT task_id, group_id, message_id, target_user_id, reason, status, created_at, due_at, next_retry_at, attempt_count, max_attempts, last_code, last_error, updated_at
      FROM recall_tasks
      WHERE task_id = ?
      LIMIT 1`).get(String(taskId));
    if (!row) return undefined;
    return {
      taskId: String(row.task_id || ''),
      groupId: String(row.group_id || ''),
      messageId: String(row.message_id || ''),
      targetUserId: String(row.target_user_id || ''),
      reason: String(row.reason || ''),
      status: (String(row.status || 'scheduled') as RecallTaskRecord['status']),
      createdAt: toNumber(row.created_at, 0),
      dueAt: toNumber(row.due_at, 0),
      nextRetryAt: toNumber(row.next_retry_at, 0),
      attemptCount: toNumber(row.attempt_count, 0),
      maxAttempts: Math.max(1, toNumber(row.max_attempts, 2)),
      lastCode: String(row.last_code || ''),
      lastError: String(row.last_error || ''),
      updatedAt: toNumber(row.updated_at, 0)
    };
  }

  markRecallTaskQueued(taskId: string): void {
    const db = this.assertReady();
    const now = Date.now();
    db.prepare(`UPDATE recall_tasks
      SET status = 'queued', updated_at = ?
      WHERE task_id = ? AND status IN ('scheduled', 'queued')`).run(now, String(taskId));
  }

  resolveRecallTask(taskId: string, code: string, ok: boolean, retryAfterMs: number): void {
    const db = this.assertReady();
    const now = Date.now();
    const row = db.prepare('SELECT attempt_count, max_attempts FROM recall_tasks WHERE task_id = ?').get(String(taskId));
    if (!row) return;
    const attemptCount = toNumber(row.attempt_count, 0) + 1;
    const maxAttempts = Math.max(1, toNumber(row.max_attempts, 2));
    const normalizedCode = String(code || '');
    const success = ok || normalizedCode === 'ok' || normalizedCode === 'skip_duplicate';
    if (success) {
      db.prepare(`UPDATE recall_tasks
        SET status = 'success', attempt_count = ?, next_retry_at = 0, last_code = ?, last_error = '', updated_at = ?
        WHERE task_id = ?`).run(attemptCount, normalizedCode, now, String(taskId));
      return;
    }
    const hasRetry = retryAfterMs > 0 && attemptCount < maxAttempts;
    if (hasRetry) {
      const nextRetryAt = now + Math.max(1000, Math.floor(retryAfterMs));
      db.prepare(`UPDATE recall_tasks
        SET status = 'scheduled', attempt_count = ?, next_retry_at = ?, last_code = ?, last_error = ?, updated_at = ?
        WHERE task_id = ?`).run(attemptCount, nextRetryAt, normalizedCode, normalizedCode, now, String(taskId));
      return;
    }
    db.prepare(`UPDATE recall_tasks
      SET status = 'failed', attempt_count = ?, next_retry_at = 0, last_code = ?, last_error = ?, updated_at = ?
      WHERE task_id = ?`).run(attemptCount, normalizedCode, normalizedCode, now, String(taskId));
  }

  getDueRecallTasks(nowTs: number, limit: number): RecallTaskRecord[] {
    const db = this.assertReady();
    const rows = db.prepare(`SELECT task_id, group_id, message_id, target_user_id, reason, status, created_at, due_at, next_retry_at, attempt_count, max_attempts, last_code, last_error, updated_at
      FROM recall_tasks
      WHERE status = 'scheduled' AND next_retry_at <= ?
      ORDER BY next_retry_at ASC
      LIMIT ?`).all(toNumber(nowTs, Date.now()), Math.max(1, toNumber(limit, 200)));
    return (rows || []).map((row: any) => ({
      taskId: String(row.task_id || ''),
      groupId: String(row.group_id || ''),
      messageId: String(row.message_id || ''),
      targetUserId: String(row.target_user_id || ''),
      reason: String(row.reason || ''),
      status: (String(row.status || 'scheduled') as RecallTaskRecord['status']),
      createdAt: toNumber(row.created_at, 0),
      dueAt: toNumber(row.due_at, 0),
      nextRetryAt: toNumber(row.next_retry_at, 0),
      attemptCount: toNumber(row.attempt_count, 0),
      maxAttempts: Math.max(1, toNumber(row.max_attempts, 2)),
      lastCode: String(row.last_code || ''),
      lastError: String(row.last_error || ''),
      updatedAt: toNumber(row.updated_at, 0)
    }));
  }

  cleanupRecallTasks(retentionMs: number): void {
    const db = this.assertReady();
    const now = Date.now();
    const keep = Math.max(60 * 1000, toNumber(retentionMs, 3 * 24 * 60 * 60 * 1000));
    const cutoff = now - keep;
    db.prepare(`DELETE FROM recall_tasks WHERE task_id IN (
      SELECT task_id FROM recall_tasks WHERE status IN ('success', 'failed') AND updated_at < ? ORDER BY updated_at ASC LIMIT 5000
    )`).run(cutoff);
  }

  private countStorageTable(table: string): number {
    const safe = String(table || '');
    if (!/^[a-z_][a-z0-9_]*$/i.test(safe)) return 0;
    const row = this.assertReady().prepare(`SELECT COUNT(1) AS c FROM "${safe}"`).get();
    return toNumber(row?.c, 0);
  }

  private previewTimedRetention(table: string, timeColumn: string, maxAgeDays: number, maxRows: number) {
    const db = this.assertReady();
    const cutoff = Date.now() - maxAgeDays * 86400000;
    const total = this.countStorageTable(table);
    const expired = toNumber(db.prepare(`SELECT COUNT(1) AS c FROM "${table}" WHERE "${timeColumn}" < ?`).get(cutoff)?.c, 0);
    const retained = Math.max(0, total - expired);
    const overflow = Math.max(0, retained - maxRows);
    return { table, totalRows: total, expiredRows: expired, overflowRows: overflow, plannedDeleteRows: expired + overflow, maxAgeDays, maxRows };
  }

  previewStorageMaintenance() {
    const db = this.assertReady();
    const rows = [
      this.previewTimedRetention('join_logs', 'timestamp', 30, 10000),
      this.previewTimedRetention('sub_gameplay_events', 'created_at', 90, 50000),
      this.previewTimedRetention('audit_events', 'created_at', Math.max(1, this.auditRetentionPolicy.maxAgeDays || 30), Math.max(100, this.auditRetentionPolicy.maxRows || 20000)),
      this.previewTimedRetention('bot_send_events', 'created_at', Math.max(1, this.auditRetentionPolicy.maxAgeDays || 30), Math.max(100, this.auditRetentionPolicy.maxRows || 20000)),
      this.previewTimedRetention('action_queue_events', 'created_at', Math.max(1, this.actionQueueEventRetentionPolicy.maxAgeDays || 7), Math.max(100, this.actionQueueEventRetentionPolicy.maxRows || 50000)),
      this.previewTimedRetention('ux_query_requests', 'started_at', 30, 50000),
      this.previewTimedRetention('ux_query_feedback', 'created_at', 90, 10000),
    ];
    const rollupTotal = this.countStorageTable('ux_query_rollups');
    const oldRollups = toNumber(db.prepare(`SELECT COUNT(1) AS c FROM ux_query_rollups
      WHERE (resolution='hour' AND bucket_ms < ?) OR (resolution='day' AND bucket_ms < ?)`)
      .get(Date.now() - 90 * 86400000, Date.now() - 365 * 86400000)?.c, 0);
    rows.push({
      table: 'ux_query_rollups', totalRows: rollupTotal, expiredRows: oldRollups,
      overflowRows: Math.max(0, rollupTotal - oldRollups - 200000),
      plannedDeleteRows: oldRollups + Math.max(0, rollupTotal - oldRollups - 200000),
      maxAgeDays: 365, maxRows: 200000
    });
    const terminal = (table: string) => toNumber(db.prepare(`SELECT COUNT(1) AS c FROM "${table}" WHERE status IN ('success','failed') AND updated_at < ?`)
      .get(Date.now() - 3 * 86400000)?.c, 0);
    const joinAnswerRows = toNumber(db.prepare(`SELECT COUNT(1) AS c FROM join_logs WHERE answer <> '' OR reason LIKE '%期望:%' OR reason LIKE '%实际:%'`).get()?.c, 0);
    return {
      generatedAt: Date.now(),
      items: rows,
      terminalTasks: { self_recall_tasks: terminal('self_recall_tasks'), recall_tasks: terminal('recall_tasks'), retentionDays: 3 },
      privacyRedactionRows: joinAnswerRows,
      protectedTables: ['group_config','group_qa','activity','signin','invites','warnings','scammer_records','contact_risk_records','sub_players','sub_contracts','sub_racing_players','sub_resources'],
      totalPlannedDeleteRows: rows.reduce((sum, row) => sum + row.plannedDeleteRows, 0)
        + terminal('self_recall_tasks') + terminal('recall_tasks'),
    };
  }

  private pruneTimedTable(table: 'join_logs' | 'sub_gameplay_events', timeColumn: 'timestamp' | 'created_at', maxAgeDays: number, maxRows: number): number {
    const db = this.assertReady();
    const cutoff = Date.now() - maxAgeDays * 86400000;
    return this.runInTransaction(() => {
      let deleted = 0;
      const deleteExpired = db.prepare(`DELETE FROM "${table}" WHERE id IN (
        SELECT id FROM "${table}" WHERE "${timeColumn}" < ? ORDER BY "${timeColumn}" ASC, id ASC LIMIT 500
      )`);
      for (let i = 0; i < 10; i += 1) {
        const count = toNumber(deleteExpired.run(cutoff)?.changes, 0);
        deleted += count;
        if (count < 500) break;
      }
      let overflow = Math.max(0, this.countStorageTable(table) - maxRows);
      const deleteOldest = db.prepare(`DELETE FROM "${table}" WHERE id IN (
        SELECT id FROM "${table}" ORDER BY "${timeColumn}" ASC, id ASC LIMIT 500
      )`);
      for (let i = 0; i < 10 && overflow > 0; i += 1) {
        const count = toNumber(deleteOldest.run()?.changes, 0);
        deleted += count;
        overflow -= count;
        if (count < 500) break;
      }
      return deleted;
    });
  }

  runStorageMaintenance() {
    const before = Object.fromEntries([
      'join_logs','sub_gameplay_events','audit_events','audit_event_links','bot_send_events',
      'action_queue_events','ux_query_requests','ux_query_rollups','ux_query_feedback',
      'self_recall_tasks','recall_tasks'
    ].map(table => [table, this.countStorageTable(table)]));
    const joinDeleted = this.pruneTimedTable('join_logs', 'timestamp', 30, 10000);
    const gameplayDeleted = this.pruneTimedTable('sub_gameplay_events', 'created_at', 90, 50000);
    const auditDeleted = this.pruneAuditEvents();
    const queueDeleted = this.pruneActionQueueEvents();
    this.pruneUxQueryRequests(50000, 5000);
    this.lastUxPruneAt = 0;
    this.pruneUxRollupsAndFeedback();
    this.cleanupSelfRecallTasks(3 * 86400000);
    this.cleanupRecallTasks(3 * 86400000);
    const after = Object.fromEntries(Object.keys(before).map(table => [table, this.countStorageTable(table)]));
    const deletedByTable = Object.fromEntries(Object.keys(before).map(table => [table, Math.max(0, Number(before[table]) - Number(after[table]))]));
    return {
      completedAt: Date.now(),
      deletedByTable: { ...deletedByTable, join_logs: joinDeleted, sub_gameplay_events: gameplayDeleted },
      totalDeletedRows: Object.values(deletedByTable).reduce((sum, value) => sum + Number(value), 0),
      auditPruneReported: auditDeleted,
      actionQueuePruneReported: queueDeleted,
      joinLogPrivacyRedacted: this.redactLegacyJoinLogAnswers(),
    };
  }

  redactLegacyJoinLogAnswers(): number {
    const db = this.assertReady();
    const result = db.prepare(`UPDATE join_logs SET answer = '',
      reason = CASE WHEN reason LIKE '%期望:%' OR reason LIKE '%实际:%' THEN '暗号验证失败' ELSE reason END
      WHERE id IN (SELECT id FROM join_logs WHERE answer <> '' OR reason LIKE '%期望:%' OR reason LIKE '%实际:%' ORDER BY timestamp ASC, id ASC LIMIT 5000)`).run();
    return toNumber(result?.changes, 0);
  }

  getStorageMaintenanceEnabled(): boolean {
    const row = this.assertReady().prepare('SELECT v FROM storage_meta WHERE k=?').get('storage_maintenance_enabled') as { v?: string } | undefined;
    return String(row?.v || '0') === '1';
  }

  setStorageMaintenanceEnabled(enabled: boolean): void {
    this.assertReady().prepare('INSERT OR REPLACE INTO storage_meta(k,v) VALUES (?,?)')
      .run('storage_maintenance_enabled', enabled ? '1' : '0');
  }

  getStorageMaintenanceHistory(): Array<Record<string, unknown>> {
    const row = this.assertReady().prepare('SELECT v FROM storage_meta WHERE k=?').get('storage_maintenance_history') as { v?: string } | undefined;
    try {
      const parsed = JSON.parse(String(row?.v || '[]'));
      return Array.isArray(parsed) ? parsed.slice(0, 20) : [];
    } catch { return []; }
  }

  appendStorageMaintenanceHistory(entry: Record<string, unknown>): void {
    const history = this.getStorageMaintenanceHistory();
    history.unshift(entry);
    this.assertReady().prepare('INSERT OR REPLACE INTO storage_meta(k,v) VALUES (?,?)')
      .run('storage_maintenance_history', JSON.stringify(history.slice(0, 20)));
  }

  checkpointWal(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE') {
    const allowed = new Set(['PASSIVE','FULL','RESTART','TRUNCATE']);
    if (!allowed.has(mode)) throw new Error('invalid_wal_checkpoint_mode');
    const row = this.assertReady().prepare(`PRAGMA wal_checkpoint(${mode})`).get() as Record<string, unknown> | undefined;
    return {
      mode,
      busy: toNumber(row?.busy, 0),
      logFrames: toNumber(row?.log, 0),
      checkpointedFrames: toNumber(row?.checkpointed, 0),
    };
  }

  getStorageStatus(): {
    migrated: boolean; dbPath: string; dataDir: string;
    tableCounts: Record<string, number>;
    database: { dbBytes: number; walBytes: number; shmBytes: number; pageCount: number; pageSize: number; freePages: number; reclaimableBytes: number; journalMode: string; journalSizeLimit: number; };
  } {
    const db = this.assertReady();
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>;
    const tableCounts: Record<string, number> = {};
    for (const row of tables) {
      const name = String(row.name || '');
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) continue;
      tableCounts[name] = this.countStorageTable(name);
    }
    const pragma = (name: string, fallback: unknown = 0) => {
      try { return db.prepare(`PRAGMA ${name}`).get() || {}; } catch { return fallback; }
    };
    const pageCount = toNumber((pragma('page_count') as any).page_count, 0);
    const pageSize = toNumber((pragma('page_size') as any).page_size, 0);
    const freePages = toNumber((pragma('freelist_count') as any).freelist_count, 0);
    const journalMode = String((pragma('journal_mode') as any).journal_mode || '');
    const journalSizeLimit = toNumber((pragma('journal_size_limit') as any).journal_size_limit, 0);
    const fileSize = (file: string) => { try { return fs.statSync(file).size; } catch { return 0; } };
    return {
      migrated: this.isMigrated(),
      dbPath: this.dbPath,
      dataDir: this.dataDir,
      tableCounts,
      database: {
        dbBytes: fileSize(this.dbPath),
        walBytes: fileSize(`${this.dbPath}-wal`),
        shmBytes: fileSize(`${this.dbPath}-shm`),
        pageCount, pageSize, freePages,
        reclaimableBytes: freePages * pageSize,
        journalMode, journalSizeLimit,
      },
    };
  }
}

export const storageAdapter = new StorageAdapter();
