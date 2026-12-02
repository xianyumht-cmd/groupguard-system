import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { storageAdapter } from '../storage_adapter';

const execFileAsync = promisify(execFile);
const DAY_MS = 86400000;
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const WEBUI_BACKUP_MAX_AGE_DAYS = 30;
const WEBUI_BACKUP_MAX_COUNT = 10;
const WEBUI_BACKUP_MAX_BYTES = 512 * 1024 * 1024;
const MANUAL_BACKUP_MAX_AGE_DAYS = 180;
const MANUAL_BACKUP_MAX_COUNT = 10;
const MANUAL_BACKUP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_BACKUP_DELETIONS_PER_PASS = 20;

export interface StorageLifecyclePaths {
  workDir: string;
  dataDir: string;
  configPath: string;
  backupDir: string;
  dynamicCommandsConfigPath: string;
}

export interface StorageLifecycleLogger {
  info(message: string): void;
  warn(message: string): void;
}

function safeStat(filePath: string): any {
  try { return fs.lstatSync(filePath); } catch { return null; }
}

export function summarizeDirectory(rootPath: string, maxEntries = 20000, maxDepth = 8) {
  const root = path.resolve(rootPath);
  const rootStat = safeStat(root);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { path: root, exists: false, fileCount: 0, directoryCount: 0, totalBytes: 0, skippedSymlinks: 0, unreadableEntries: 0, scannedEntries: 0, truncated: false };
  }
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let fileCount = 0;
  let directoryCount = 0;
  let totalBytes = 0;
  let skippedSymlinks = 0;
  let unreadableEntries = 0;
  let scannedEntries = 0;
  let truncated = false;
  while (stack.length) {
    if (scannedEntries >= maxEntries) { truncated = true; break; }
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current.dir, { withFileTypes: true }); }
    catch { unreadableEntries += 1; truncated = true; continue; }
    for (const entry of entries) {
      if (scannedEntries >= maxEntries) { truncated = true; break; }
      scannedEntries += 1;
      const full = path.join(current.dir, entry.name);
      let stat: any;
      try { stat = fs.lstatSync(full); }
      catch { unreadableEntries += 1; truncated = true; continue; }
      if (stat.isSymbolicLink()) { skippedSymlinks += 1; continue; }
      if (stat.isDirectory()) {
        directoryCount += 1;
        if (current.depth < maxDepth) stack.push({ dir: full, depth: current.depth + 1 });
        else truncated = true;
      } else if (stat.isFile()) {
        fileCount += 1;
        totalBytes += Math.max(0, Number(stat.size) || 0);
      }
    }
  }
  if (stack.length) truncated = true;
  return { path: root, exists: true, fileCount, directoryCount, totalBytes, skippedSymlinks, unreadableEntries, scannedEntries, truncated };
}

function isValidWebUiSnapshot(snapshotDir: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'));
    if (manifest?.schema !== 'groupguard-webui-snapshot.v1' || manifest?.databaseIntegrityCheck !== 'ok') return false;
    const databaseEntry = Array.isArray(manifest.files) ? manifest.files.find((item: any) => item?.path === 'groupguard.db') : null;
    if (!databaseEntry || !Number.isFinite(Number(databaseEntry.sizeBytes))) return false;
    const databasePath = path.join(snapshotDir, 'groupguard.db');
    const stat = fs.lstatSync(databasePath);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size === Number(databaseEntry.sizeBytes);
  } catch { return false; }
}

function diskUsage(rootPath: string) {
  try {
    const stat = fs.statfsSync(rootPath);
    const blockSize = Number(stat.bsize) || 0;
    const totalBytes = Number(stat.blocks) * blockSize;
    const freeBytes = Number(stat.bfree) * blockSize;
    const availableBytes = Number(stat.bavail) * blockSize;
    return {
      available: true,
      totalBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      freeBytes,
      availableBytes,
      usedPercent: totalBytes > 0 ? Math.round((totalBytes - freeBytes) / totalBytes * 10000) / 100 : 0,
    };
  } catch (error) {
    return { available: false, totalBytes: 0, usedBytes: 0, freeBytes: 0, availableBytes: 0, usedPercent: 0, error: String((error as Error)?.message || error).slice(0, 160) };
  }
}

function backupCandidates(backupDir: string) {
  const root = path.resolve(backupDir);
  const now = Date.now();
  const rootStat = safeStat(root);
  if (!rootStat) return [];
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('storage_backup_directory_invalid');
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const managed = entries.flatMap(entry => {
    const fullPath = path.join(root, entry.name);
    const stat = safeStat(fullPath);
    if (!stat || stat.isSymbolicLink()) return [];
    const isWebUiName = entry.isDirectory() && /^webui-\d{8}-\d{6}(?:-[A-Za-z0-9_-]+)?$/.test(entry.name);
    const isWebUi = isWebUiName && isValidWebUiSnapshot(fullPath);
    const isIncompleteWebUi = isWebUiName && !isWebUi;
    const isManual = entry.isFile() && /^manual-\d{8}-\d{6}(?:-[A-Fa-f0-9]{8})?\.tgz$/.test(entry.name);
    const isOrphanSnapshot = entry.isFile() && /^\.manual-manual-\d{8}-\d{6}-[A-Fa-f0-9]{8}\.tgz-db\.sqlite$/.test(entry.name);
    if (!isWebUi && !isManual && !isOrphanSnapshot && !isIncompleteWebUi) return [];
    const summary = isWebUi || isIncompleteWebUi ? summarizeDirectory(fullPath) : null;
    return [{
      name: entry.name,
      fullPath,
      kind: isWebUi ? 'webui' : isManual ? 'manual' : isOrphanSnapshot ? 'orphan_snapshot' : 'incomplete_webui',
      mtimeMs: stat.mtimeMs,
      ageDays: Math.max(0, (now - stat.mtimeMs) / DAY_MS),
      sizeBytes: isWebUi || isIncompleteWebUi ? Number(summary?.totalBytes || 0) : Number(stat.size || 0),
      sizeScanTruncated: Boolean(summary?.truncated),
    }];
  });
  const result: Array<Record<string, unknown>> = [];
  for (const kind of ['webui', 'manual'] as const) {
    const group = managed.filter(item => item.kind === kind).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const maxCount = kind === 'webui' ? WEBUI_BACKUP_MAX_COUNT : MANUAL_BACKUP_MAX_COUNT;
    const maxAge = kind === 'webui' ? WEBUI_BACKUP_MAX_AGE_DAYS : MANUAL_BACKUP_MAX_AGE_DAYS;
    const maxBytes = kind === 'webui' ? WEBUI_BACKUP_MAX_BYTES : MANUAL_BACKUP_MAX_BYTES;
    const sizeBudgetKnown = !group.some(item => item.sizeScanTruncated);
    let retainedBytes = 0;
    group.forEach((item, index) => {
      const keepNewest = index === 0;
      const expired = item.ageDays > maxAge;
      const overflow = index >= maxCount;
      const overBudget = sizeBudgetKnown && !keepNewest && retainedBytes + item.sizeBytes > maxBytes;
      const candidate = !keepNewest && (expired || overflow || overBudget);
      if (!candidate) retainedBytes += item.sizeBytes;
      result.push({ ...item, candidate, reason: expired ? 'age' : overflow ? 'count' : overBudget ? 'bytes' : '' });
    });
  }
  for (const item of managed.filter(item => item.kind === 'orphan_snapshot' || item.kind === 'incomplete_webui')) {
    result.push({ ...item, candidate: item.ageDays > 1, reason: item.ageDays > 1 ? 'orphan' : '' });
  }
  return result.sort((a: any, b: any) => Number(b.mtimeMs) - Number(a.mtimeMs));
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function assertStorageCapacity(rootPath: string, requiredBytes: number, reserveBytes = 64 * 1024 * 1024) {
  try {
    const stat = fs.statfsSync(rootPath);
    const availableBytes = Number(stat.bavail) * Number(stat.bsize);
    const required = Math.max(0, Number(requiredBytes) || 0) + Math.max(0, Number(reserveBytes) || 0);
    if (availableBytes < required) {
      throw new Error(`storage_insufficient_capacity: available=${availableBytes} required=${required}`);
    }
    return { checked: true, availableBytes, requiredBytes: required };
  } catch (error) {
    if (String((error as Error)?.message || error).startsWith('storage_insufficient_capacity')) throw error;
    return { checked: false, availableBytes: null as number | null, requiredBytes: Math.max(0, Number(requiredBytes) || 0) + Math.max(0, Number(reserveBytes) || 0) };
  }
}

export async function createConsistentSqliteSnapshot(sourcePath: string, destinationPath: string) {
  const source = path.resolve(sourcePath);
  const destination = path.resolve(destinationPath);
  if (!fs.existsSync(source)) throw new Error('storage_database_missing');
  if (source === destination || fs.existsSync(destination)) throw new Error('storage_snapshot_target_exists');
  const sourceBytes = fs.statSync(source).size;
  assertStorageCapacity(path.dirname(destination), Math.ceil(sourceBytes * 1.2), 64 * 1024 * 1024);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const script = String.raw`const fs=require('node:fs');const path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const source=path.resolve(process.argv[1]||'');const target=path.resolve(process.argv[2]||'');
if(!source||!target||source===target||fs.existsSync(target))throw new Error('invalid_snapshot_paths');
const db=new DatabaseSync(source);try{db.exec('PRAGMA busy_timeout=15000');db.exec("VACUUM INTO '"+target.replace(/'/g,"''")+"'");}finally{db.close();}
const verify=new DatabaseSync(target);try{const row=verify.prepare('PRAGMA integrity_check').get();if(!row||!Object.values(row).some(value=>String(value).toLowerCase()==='ok'))throw new Error('snapshot_integrity_check_failed');}finally{verify.close();}`;
  try {
    await execFileAsync(process.execPath, ['-e', script, source, destination], { timeout: 120000, maxBuffer: 1024 * 1024 });
    const stat = fs.statSync(destination);
    return { path: destination, sizeBytes: stat.size, sha256: await sha256File(destination), integrityCheck: 'ok' as const };
  } catch (error) {
    try { fs.rmSync(destination, { force: true }); } catch { /* best effort */ }
    throw new Error('storage_snapshot_failed', { cause: error });
  }
}

export class StorageLifecycleService {
  private timer: NodeJS.Timeout | null = null;
  private paths: StorageLifecyclePaths | null = null;
  private logger: StorageLifecycleLogger = console;
  private running: Promise<Record<string, unknown>> | null = null;

  start(paths: StorageLifecyclePaths, logger?: StorageLifecycleLogger): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.paths = { ...paths };
    this.logger = logger || console;
    try {
      const overview = this.getOverview();
      this.logger.info(`存储资产只读扫描完成 db=${overview.database.database.dbBytes} data=${overview.assets.data.totalBytes} backups=${overview.assets.backups.totalBytes} autoMaintenance=${overview.automaticMaintenanceEnabled}`);
    } catch (error) {
      this.logger.warn(`存储资产初始扫描失败: ${String(error)}`);
    }
    this.timer = setInterval(() => { void this.runScheduled(); }, MAINTENANCE_INTERVAL_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.running) {
      try { await this.running; } catch { /* shutdown continues */ }
    }
    this.paths = null;
  }

  getOverview(paths = this.requirePaths()) {
    const database = storageAdapter.getStorageStatus();
    const data = summarizeDirectory(paths.dataDir);
    const backups = summarizeDirectory(paths.backupDir);
    return {
      generatedAt: Date.now(),
      automaticMaintenanceEnabled: storageAdapter.getStorageMaintenanceEnabled(),
      disk: { data: diskUsage(paths.dataDir), backups: diskUsage(paths.backupDir) },
      assets: {
        data,
        backups,
        config: this.fileSummary(paths.configPath),
        dynamicCommands: this.fileSummary(paths.dynamicCommandsConfigPath),
      },
      database,
      policy: {
        join_logs: { maxAgeDays: 30, maxRows: 10000, classification: 'ephemeral_audit' },
        sub_gameplay_events: { maxAgeDays: 90, maxRows: 50000, classification: 'historical_event' },
        audit_events: { maxAgeDays: 30, maxRows: 20000, classification: 'audit' },
        bot_send_events: { maxAgeDays: 30, maxRows: 20000, classification: 'delivery_history' },
        action_queue_events: { maxAgeDays: 7, maxRows: 50000, classification: 'queue_history' },
        ux_query_requests: { maxAgeDays: 30, maxRows: 50000, classification: 'observability_detail' },
        ux_query_rollups: { hourDays: 90, dayDays: 365, maxRows: 200000, classification: 'observability_aggregate' },
        ux_query_feedback: { maxAgeDays: 90, maxRows: 10000, classification: 'admin_feedback' },
        terminalTasks: { maxAgeDays: 3, statuses: ['success','failed'], classification: 'completed_task_history' },
        backups: { webuiDays: WEBUI_BACKUP_MAX_AGE_DAYS, webuiCount: WEBUI_BACKUP_MAX_COUNT, webuiMaxBytes: WEBUI_BACKUP_MAX_BYTES, manualDays: MANUAL_BACKUP_MAX_AGE_DAYS, manualCount: MANUAL_BACKUP_MAX_COUNT, manualMaxBytes: MANUAL_BACKUP_MAX_BYTES },
        protectedBusinessData: ['group_config','group_qa','activity','signin','invites','warnings','scammer_records','contact_risk_records','sub_players','sub_contracts','sub_racing_players','sub_resources'],
      },
      history: storageAdapter.getStorageMaintenanceHistory(),
    };
  }

  preview(paths = this.requirePaths()) {
    const files = backupCandidates(paths.backupDir);
    return {
      generatedAt: Date.now(),
      database: storageAdapter.previewStorageMaintenance(),
      backups: {
        candidateCount: files.filter((item: any) => item.candidate).length,
        candidateBytes: files.filter((item: any) => item.candidate).reduce((sum: number, item: any) => sum + Number(item.sizeBytes || 0), 0),
        candidates: files.filter((item: any) => item.candidate).map((item: any) => ({ name: item.name, kind: item.kind, sizeBytes: item.sizeBytes, ageDays: Math.round(item.ageDays), reason: item.reason })),
      },
    };
  }

  setAutomaticMaintenanceEnabled(enabled: boolean): boolean {
    storageAdapter.setStorageMaintenanceEnabled(enabled);
    return storageAdapter.getStorageMaintenanceEnabled();
  }

  async runNow(paths = this.requirePaths()): Promise<Record<string, unknown>> {
    if (this.running) return this.running;
    const task = (async () => {
      const startedAt = Date.now();
      let stage = 'database';
      let database: any = null;
      let checkpoint: any = null;
      let removedCount = 0;
      let removedBytes = 0;
      try {
        database = storageAdapter.runStorageMaintenance();
        stage = 'wal_checkpoint';
        checkpoint = storageAdapter.checkpointWal('PASSIVE');
        stage = 'backup_rotation';
        const candidates = backupCandidates(paths.backupDir).filter((item: any) => item.candidate).slice(0, MAX_BACKUP_DELETIONS_PER_PASS) as any[];
        for (const item of candidates) {
          const name = path.basename(item.fullPath);
          const stat = fs.lstatSync(item.fullPath);
          const kind = String(item.kind || '');
          const isWebUi = kind === 'webui' && /^webui-\d{8}-\d{6}(?:-[A-Za-z0-9_-]+)?$/.test(name) && stat.isDirectory();
          const isManual = kind === 'manual' && /^manual-\d{8}-\d{6}(?:-[A-Fa-f0-9]{8})?\.tgz$/.test(name) && stat.isFile();
          const isIncompleteWebUi = kind === 'incomplete_webui' && /^webui-\d{8}-\d{6}(?:-[A-Za-z0-9_-]+)?$/.test(name) && stat.isDirectory();
          const isOrphanSnapshot = kind === 'orphan_snapshot' && /^\.manual-manual-\d{8}-\d{6}-[A-Fa-f0-9]{8}\.tgz-db\.sqlite$/.test(name) && stat.isFile();
          if (!isWebUi && !isManual && !isIncompleteWebUi && !isOrphanSnapshot) continue;
          fs.rmSync(item.fullPath, { recursive: true, force: false });
          removedCount += 1;
          removedBytes += Number(item.sizeBytes || 0);
        }
        const result = {
          status: 'completed',
          startedAt,
          completedAt: Date.now(),
          database,
          checkpoint,
          backups: { removedCount, removedBytes, candidates: candidates.length },
        };
        storageAdapter.appendStorageMaintenanceHistory(result);
        this.logger.info('storage maintenance completed rows=' + String(database.totalDeletedRows) + ' backups=' + removedCount + ' bytes=' + removedBytes);
        return result;
      } catch (error) {
        const result = {
          status: 'failed',
          startedAt,
          completedAt: Date.now(),
          stage,
          database,
          checkpoint,
          backups: { removedCount, removedBytes },
          error: String((error as Error)?.message || error).slice(0, 500),
        };
        try { storageAdapter.appendStorageMaintenanceHistory(result); } catch { /* preserve the original failure */ }
        this.logger.warn('storage maintenance failed stage=' + stage + ' error=' + result.error);
        throw error;
      }
    })();
    this.running = task;
    try { return await task; }
    finally { this.running = null; }
  }

  private async runScheduled(): Promise<void> {
    if (!storageAdapter.getStorageMaintenanceEnabled() || this.running || !this.paths) return;
    try { await this.runNow(this.paths); }
    catch (error) { this.logger.warn(`定时存储维护失败: ${String(error)}`); }
  }

  private fileSummary(filePath: string) {
    const stat = safeStat(filePath);
    return { path: path.resolve(filePath), exists: Boolean(stat?.isFile()), sizeBytes: stat?.isFile() ? Number(stat.size) : 0 };
  }

  private requirePaths(): StorageLifecyclePaths {
    if (!this.paths) throw new Error('storage_lifecycle_not_started');
    return this.paths;
  }
}

export const storageLifecycleService = new StorageLifecycleService();
