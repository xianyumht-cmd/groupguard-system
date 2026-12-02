import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { contextStateService } from '../src/core/state-services/context_state_service.ts';
import { storageAdapter } from '../src/storage_adapter.ts';
import { storageLifecycleService, createConsistentSqliteSnapshot, summarizeDirectory, assertStorageCapacity } from '../src/services/storage_lifecycle_service.ts';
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
  fs.writeFileSync(path.join(root, 'config', 'group-file-mirror.json'), '{"enabled":false}\n');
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
  const gameplayInsert = legacy.prepare('INSERT INTO sub_gameplay_events(group_id,module,action,actor_id,target_id,amount,status,detail,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  legacy.exec('BEGIN');
  for (let i = 0; i < 5100; i += 1) {
    gameplayInsert.run('group-a','test','old-batch','','',0,'','', '{}', now - 100 * 86400000);
  }
  legacy.exec('COMMIT');
  const gameplayPlan = legacy.prepare('EXPLAIN QUERY PLAN SELECT id FROM sub_gameplay_events WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT 500').all(now);
  assert.ok(gameplayPlan.some((row: any) => String(row.detail || '').includes('idx_sub_gameplay_events_retention')), 'gameplay retention scan must use its time index');
  const joinPlan = legacy.prepare('EXPLAIN QUERY PLAN SELECT id FROM join_logs WHERE timestamp < ? ORDER BY timestamp ASC, id ASC LIMIT 500').all(now);
  assert.ok(joinPlan.some((row: any) => String(row.detail || '').includes('idx_join_logs_retention')), 'join retention scan must use its time index');
  const insertRecall = legacy.prepare('INSERT INTO recall_tasks(task_id,group_id,message_id,target_user_id,reason,status,created_at,due_at,next_retry_at,attempt_count,max_attempts,last_code,last_error,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  insertRecall.run('pending-recall','group-a','message-a','','test','pending',now-10*86400000,now-9*86400000,now-8*86400000,0,2,'','',now-10*86400000);
  insertRecall.run('old-success-recall','group-a','message-b','','test','success',now-10*86400000,now-9*86400000,now-8*86400000,1,2,'','',now-4*86400000);
  const insertSelfRecall = legacy.prepare('INSERT INTO self_recall_tasks(task_id,group_id,message_id,reason,source,status,created_at,due_at,next_retry_at,attempt_count,max_attempts,last_code,last_error,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  insertSelfRecall.run('pending-self-recall','group-a','message-c','test','test','pending',now-10*86400000,now-9*86400000,now-8*86400000,0,2,'','',now-10*86400000);
  insertSelfRecall.run('old-failed-self-recall','group-a','message-d','test','test','failed',now-10*86400000,now-9*86400000,now-8*86400000,2,2,'','',now-4*86400000);
  legacy.close();

  const preview = storageAdapter.previewStorageMaintenance();
  assert.ok(preview.items.find(item => item.table === 'join_logs')?.plannedDeleteRows >= 1);
  assert.ok(preview.items.find(item => item.table === 'sub_gameplay_events')?.plannedDeleteRows >= 1);
  assert.equal(preview.privacyRedactionRows, 1, 'legacy passphrase evidence must be redacted');
  assert.equal(preview.terminalTasks.recall_tasks, 1);
  assert.equal(preview.terminalTasks.self_recall_tasks, 1);
  const result = storageAdapter.runStorageMaintenance();
  assert.ok(result.totalDeletedRows >= 5000, 'maintenance must make bounded progress through large history backlogs');
  assert.equal(result.joinLogPrivacyRedacted, 1);
  const after = storageAdapter.getStorageStatus();
  assert.equal(after.tableCounts.join_logs, 2, 'current join history remains after old rows are pruned');
  assert.equal(after.tableCounts.sub_gameplay_events, 102, 'cleanup is bounded to 5,000 rows and leaves a visible backlog');
  assert.ok(storageAdapter.previewStorageMaintenance().items.find(item => item.table === 'sub_gameplay_events')?.plannedDeleteRows >= 101);
  assert.equal(after.tableCounts.recall_tasks, 1, 'pending recall tasks are protected');
  assert.equal(after.tableCounts.self_recall_tasks, 1, 'pending self-recall tasks are protected');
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
    fs.writeFileSync(path.join(dir, 'groupguard.db'), 'db');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schema: 'groupguard-webui-snapshot.v1', databaseIntegrityCheck: 'ok', files: [{ path: 'groupguard.db', sizeBytes: 2, sha256: 'test' }] }));
    const mtime = new Date(now - i * 86400000);
    fs.utimesSync(dir, mtime, mtime);
  }
  const orphanSnapshot = path.join(backupDir, '.manual-manual-20261201-010203-deadbeef.tgz-db.sqlite');
  fs.writeFileSync(orphanSnapshot, 'orphan');
  const oldOrphanTime = new Date(now - 2 * 86400000);
  fs.utimesSync(orphanSnapshot, oldOrphanTime, oldOrphanTime);
  const overview = storageLifecycleService.getOverview(paths);
  assert.ok(overview.assets.data.totalBytes > 0);
  assert.ok(overview.disk.data.available);
  const incompleteBackup = path.join(backupDir, 'webui-20261129-010203-incomplete');
  fs.mkdirSync(incompleteBackup);
  fs.writeFileSync(path.join(incompleteBackup, 'partial.bin'), 'partial');
  fs.utimesSync(incompleteBackup, oldOrphanTime, oldOrphanTime);
  const rotationPreview = storageLifecycleService.preview(paths);
  assert.equal(rotationPreview.backups.candidateCount, 3, 'overflow managed backup, old orphan snapshot and old incomplete snapshot should be selected');

  const snapshotResult = await createSnapshot({ workDir: root, backupDir, configPath, dynamicCommandsConfigPath: commandsPath } as any);
  assert.ok(snapshotResult.fileCount >= 4);
  const createdDir = String(snapshotResult.path);
  const snapshotManifest = JSON.parse(fs.readFileSync(path.join(createdDir, 'manifest.json'), 'utf8'));
  assert.ok(snapshotManifest.files.some((item: any) => item.path === 'config/group-file-mirror.json'), 'all configuration files must be included in a restorable snapshot');
  assert.ok(snapshotManifest.files.some((item: any) => item.path === 'config/dynamic-commands/commands.json'));
  const manifest = JSON.parse(fs.readFileSync(path.join(createdDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.databaseIntegrityCheck, 'ok');
  assert.ok(manifest.files.some((item: any) => item.path === 'groupguard.db'));

  const maintenance = await storageLifecycleService.runNow(paths);
  assert.equal(maintenance.status, 'completed');
  assert.ok(Number((maintenance.backups as any).removedCount) >= 4);
  assert.equal(storageAdapter.getStorageMaintenanceHistory().length, 1);

  const invalidBackupPath = path.join(root, 'backup-path-is-a-file');
  fs.writeFileSync(invalidBackupPath, 'not a directory');
  await assert.rejects(
    () => storageLifecycleService.runNow({ ...paths, backupDir: invalidBackupPath }),
    /storage_backup_directory_invalid/,
  );
  const maintenanceHistory = storageAdapter.getStorageMaintenanceHistory();
  assert.equal(maintenanceHistory[0].status, 'failed', 'failed maintenance must be persisted in history');
  assert.equal(maintenanceHistory[0].stage, 'backup_rotation');
  assert.equal(storageLifecycleService.preview(paths).backups.candidateCount, 0);
  assert.ok(fs.existsSync(path.join(backupDir, 'rotation')), 'unknown backup directories must be preserved');
  assert.ok(fs.existsSync(snapshotPath), 'unmanaged database snapshots must be preserved');
  const backupScriptPath = path.resolve('scripts/ops/Backup-SnowLuma.ps1');
  const backupScript = fs.readFileSync(backupScriptPath, 'utf8');
  assert.ok(backupScript.includes('VACUUM INTO'), 'host backup must snapshot SQLite rather than copy the live DB/WAL/SHM trio');
  assert.ok(backupScript.includes('PRAGMA integrity_check'), 'host backup must verify the snapshot');
  assert.ok(backupScript.includes("--exclude='./groupguard.db-wal'"));
  const nodeWorker = backupScript.match(/\$nodeScript = @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(nodeWorker, 'embedded Node snapshot worker must exist');
  const nodeWorkerPath = path.join(root, 'backup-worker-check.cjs');
  fs.writeFileSync(nodeWorkerPath, nodeWorker![1].replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  const nodeSyntax = spawnSync(process.execPath, ['--check', nodeWorkerPath], { encoding: 'utf8' });
  assert.equal(nodeSyntax.status, 0, nodeSyntax.stderr || 'embedded Node worker syntax check failed');
  if (process.platform === 'linux') {
    const shellWorker = backupScript.match(/\$script = @'\r?\n([\s\S]*?)\r?\n'@/);
    assert.ok(shellWorker, 'remote shell worker must exist');
    const shellSyntax = spawnSync('sh', ['-n'], { input: shellWorker![1].replace(/\r\n/g, '\n').replace(/\r/g, '\n'), encoding: 'utf8' });
    assert.equal(shellSyntax.status, 0, shellSyntax.stderr || 'remote shell worker syntax check failed');
    const archiveRoot = path.join(root, 'archive-contract');
    const archiveApp = path.join(archiveRoot, 'app');
    const archiveData = path.join(archiveApp, 'data');
    const archiveBackups = path.join(archiveApp, 'backups');
    fs.mkdirSync(path.join(archiveApp, 'config'), { recursive: true });
    fs.mkdirSync(path.join(archiveApp, 'dist'), { recursive: true });
    fs.mkdirSync(archiveData, { recursive: true });
    fs.mkdirSync(archiveBackups, { recursive: true });
    fs.writeFileSync(path.join(archiveApp, 'config', 'config.json'), '{}');
    fs.writeFileSync(path.join(archiveApp, 'dist', 'service.js'), 'dist');
    fs.writeFileSync(path.join(archiveData, 'state.json'), '{}');
    fs.writeFileSync(path.join(archiveData, 'groupguard.db'), 'live-db');
    fs.writeFileSync(path.join(archiveData, 'groupguard.db-wal'), 'live-wal');
    fs.writeFileSync(path.join(archiveData, 'groupguard.db-shm'), 'live-shm');
    fs.writeFileSync(path.join(archiveBackups, 'snapshot.db'), 'consistent-snapshot');
    const archivePath = path.join(archiveBackups, 'contract.tgz');
    const tarCreate = spawnSync('tar', ['-czf', archivePath, '-C', archiveApp, 'config', 'dist', '-C', archiveData, '--exclude=./groupguard.db', '--exclude=./groupguard.db-wal', '--exclude=./groupguard.db-shm', '--transform=s|^\\./|data/|', '.', '-C', archiveBackups, '--transform=s|^snapshot.db$|data/groupguard.db|', 'snapshot.db'], { encoding: 'utf8' });
    assert.equal(tarCreate.status, 0, tarCreate.stderr || 'consistent backup tar assembly failed');
    const tarList = spawnSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    assert.equal(tarList.status, 0, tarList.stderr || 'backup archive listing failed');
    assert.ok(tarList.stdout.split('\n').includes('data/groupguard.db'));
    assert.ok(tarList.stdout.split('\n').includes('data/state.json'));
    assert.ok(!tarList.stdout.includes('groupguard.db-wal') && !tarList.stdout.includes('groupguard.db-shm'));
  }
  const capacityProbe = assertStorageCapacity(dataDir, 0, 0);
  let insufficientCapacityRejected = false;
  try { assertStorageCapacity(dataDir, Number.MAX_SAFE_INTEGER, 0); }
  catch (error) { insufficientCapacityRejected = String((error as Error)?.message || error).includes('storage_insufficient_capacity'); }
  assert.equal(insufficientCapacityRejected, capacityProbe.checked, 'capacity guard must reject writes when filesystem free-space measurement is supported');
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
