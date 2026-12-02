import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { contextStateService } from '../src/core/state-services/context_state_service.ts';
import { storageAdapter } from '../src/storage_adapter.ts';
import { storageLifecycleService, createConsistentSqliteSnapshot, summarizeDirectory } from '../src/services/storage_lifecycle_service.ts';
import { createSnapshot } from '../src/standalone/admin/backup_api.ts';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-storage-lifecycle-'));
const dataDir = path.join(root, 'data');
const backupDir = path.join(root, 'backups');
const configPath = path.join(root, 'config', 'config.json');
const commandsPath = path.join(root, 'config', 'dynamic-commands', 'commands.json');
const paths = { workDir: root, dataDir, backupDir, configPath, dynamicCommandsConfigPath: commandsPath };
const originalDataDir = contextStateService.getDataDir();
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.mkdirSync(path.dirname(commandsPath), { recursive: true });
  fs.writeFileSync(configPath, '{"global":{}}\n');
  fs.writeFileSync(commandsPath, '{"commands":[]}\n');
  contextStateService.setDataDir(dataDir);
  storageAdapter.init(root);
  storageAdapter.initializeUxQueryStore();

  const status = storageAdapter.getStorageStatus();
  assert.ok(Object.keys(status.tableCounts).length >= 24, 'all SQLite tables must be inventoried');
  assert.ok(Object.hasOwn(status.tableCounts, 'sub_gameplay_events'));
  assert.ok(Object.hasOwn(status.tableCounts, 'ux_query_requests'));
  assert.equal(status.database.journalMode.toLowerCase(), 'wal');
  assert.equal(storageAdapter.getStorageMaintenanceEnabled(), false, 'first boot must be read-only until explicitly enabled');

  const now = Date.now();
  storageAdapter.insertJoinLog({ groupId: 'group-a', userId: 'user-a', answer: 'secret-attempt', passphraseMatched: false, action: 'reject', reason: '暗号错误 (期望: secret, 实际: wrong)', timestamp: now - 40 * 86400000 });
  storageAdapter.insertJoinLog({ groupId: 'group-a', userId: 'user-b', answer: 'private-answer', passphraseMatched: true, action: 'approve', reason: '暗号验证通过', timestamp: now });
  storageAdapter.insertSubGameplayEvent({ groupId: 'group-a', module: 'test', action: 'old', createdAt: now - 100 * 86400000, payload: { note: 'old' } });
  storageAdapter.insertSubGameplayEvent({ groupId: 'group-a', module: 'test', action: 'current', createdAt: now, payload: { note: 'current' } });

  const dbPath = status.dbPath;
  const legacy = new DatabaseSync(dbPath);
  legacy.prepare('INSERT INTO join_logs(group_id,user_id,answer,passphrase_matched,action,reason,timestamp) VALUES (?,?,?,?,?,?,?)')
    .run('group-a','legacy-user','legacy-secret',0,'reject','暗号错误 (期望: old-secret, 实际: attempt)',now);
  legacy.prepare('INSERT INTO activity(group_id,user_id,msg_count,last_active,msg_count_today,last_active_day) VALUES (?,?,?,?,?,?)')
    .run('group-a','business-user',12,now,2,new Date(now).toISOString().slice(0,10));
  legacy.close();

  const preview = storageAdapter.previewStorageMaintenance();
  assert.ok(preview.items.find(item => item.table === 'join_logs')?.plannedDeleteRows >= 1);
  assert.ok(preview.items.find(item => item.table === 'sub_gameplay_events')?.plannedDeleteRows >= 1);
  assert.equal(preview.privacyRedactionRows, 1, 'legacy passphrase evidence must be redacted');
  const result = storageAdapter.runStorageMaintenance();
  assert.ok(result.totalDeletedRows >= 2);
  assert.equal(result.joinLogPrivacyRedacted, 1);
  const after = storageAdapter.getStorageStatus();
  assert.equal(after.tableCounts.join_logs, 2, 'current join history remains after old rows are pruned');
  assert.equal(after.tableCounts.sub_gameplay_events, 1, 'current gameplay history remains');
  assert.equal(after.tableCounts.activity, 1, 'durable business state must never be pruned');
  const verifyDb = new DatabaseSync(dbPath);
  const legacyRow = verifyDb.prepare("SELECT answer,reason FROM join_logs WHERE user_id='legacy-user'").get();
  assert.equal(legacyRow.answer, '');
  assert.equal(legacyRow.reason, '暗号验证失败');
  const newRow = verifyDb.prepare("SELECT answer,reason FROM join_logs WHERE user_id='user-b'").get();
  assert.equal(newRow.answer, '');
  assert.ok(!String(newRow.reason).includes('private-answer'));
  verifyDb.close();

  storageAdapter.setStorageMaintenanceEnabled(true);
  assert.equal(storageAdapter.getStorageMaintenanceEnabled(), true);
  storageAdapter.setStorageMaintenanceEnabled(false);
  assert.equal(storageAdapter.getStorageMaintenanceEnabled(), false);
  const checkpoint = storageAdapter.checkpointWal('PASSIVE');
  assert.equal(checkpoint.mode, 'PASSIVE');

  const snapshotPath = path.join(backupDir, 'manual-test-snapshot.db');
  const snapshot = await createConsistentSqliteSnapshot(dbPath, snapshotPath);
  assert.equal(snapshot.integrityCheck, 'ok');
  assert.equal(snapshot.sha256.length, 64);
  const snapshotDb = new DatabaseSync(snapshotPath);
  assert.equal(snapshotDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(snapshotDb.prepare('SELECT COUNT(*) AS c FROM activity').get().c, 1);
  snapshotDb.close();

  const webuiBackups = path.join(backupDir, 'rotation');
  fs.mkdirSync(webuiBackups, { recursive: true });
  for (let i = 0; i < 11; i += 1) {
    const date = new Date(now - i * 86400000);
    const compact = date.toISOString().replace(/[-:TZ.]/g, '');
    const name = 'webui-' + compact.slice(0,8) + '-' + compact.slice(8,14) + '-' + String(i).padStart(2,'0');
    const dir = path.join(backupDir, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'state.bin'), 'data');
    const mtime = new Date(now - i * 86400000);
    fs.utimesSync(dir, mtime, mtime);
  }
  const overview = storageLifecycleService.getOverview(paths);
  assert.ok(overview.assets.data.totalBytes > 0);
  assert.ok(overview.disk.data.available);
  const rotationPreview = storageLifecycleService.preview(paths);
  assert.equal(rotationPreview.backups.candidateCount, 1, 'only overflow managed backup should be selected');

  const snapshotResult = await createSnapshot({ backupDir, configPath, dynamicCommandsConfigPath: commandsPath } as any);
  assert.ok(snapshotResult.some(item => item.label === 'groupguard.db'));
  assert.ok(snapshotResult.some(item => item.label === 'manifest.json'));
  const createdDir = path.dirname(snapshotResult.find(item => item.label === 'groupguard.db')!.path);
  const manifest = JSON.parse(fs.readFileSync(path.join(createdDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.databaseIntegrityCheck, 'ok');
  assert.ok(manifest.files.some((item: any) => item.path === 'groupguard.db'));

  const maintenance = await storageLifecycleService.runNow(paths);
  assert.equal(maintenance.status, 'completed');
  assert.ok(Number((maintenance.backups as any).removedCount) >= 2);
  assert.equal(storageAdapter.getStorageMaintenanceHistory().length, 1);
  assert.equal(storageLifecycleService.preview(paths).backups.candidateCount, 0);
  const summary = summarizeDirectory(dataDir);
  assert.ok(summary.fileCount >= 1);
  assert.ok(!summary.truncated);
  console.log('Storage lifecycle retention, protected business data, privacy redaction, capacity inventory, backup integrity and rotation passed');
} finally {
  await storageLifecycleService.stop();
  storageAdapter.close();
  contextStateService.setDataDir(originalDataDir);
  fs.rmSync(root, { recursive: true, force: true });
}
