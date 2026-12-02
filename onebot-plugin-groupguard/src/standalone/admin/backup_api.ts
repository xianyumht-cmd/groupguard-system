import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { storageAdapter } from '../../storage_adapter';
import { assertStorageCapacity, createConsistentSqliteSnapshot, summarizeDirectory, sha256File } from '../../services/storage_lifecycle_service';
import type { SnowLumaAdminServerOptions } from './types';

function safeStat(filePath: string) {
  try { return fs.lstatSync(filePath); } catch { return null; }
}

export function listBackups(options: SnowLumaAdminServerOptions) {
  fs.mkdirSync(options.backupDir, { recursive: true });
  return fs.readdirSync(options.backupDir)
    .map(name => {
      const fullPath = path.join(options.backupDir, name);
      const stat = safeStat(fullPath);
      if (!stat || stat.isSymbolicLink()) return null;
      const isDirectory = stat.isDirectory();
      const size = isDirectory ? summarizeDirectory(fullPath).totalBytes : stat.size;
      return {
        name,
        path: fullPath,
        isDirectory,
        size,
        mtimeMs: stat.mtimeMs,
        mtime: new Date(stat.mtimeMs).toLocaleString('zh-CN'),
        files: isDirectory ? fs.readdirSync(fullPath).slice(0, 20) : []
      };
    })
    .filter(Boolean)
    .sort((a: any, b: any) => b.mtimeMs - a.mtimeMs);
}


function isWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function copySnapshotFile(sourcePath: string, snapshotDir: string, relativePath: string, files: Array<Record<string, unknown>>, budget: { entries: number; bytes: number }): Promise<void> {
  const source = path.resolve(sourcePath);
  const stat = fs.lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('storage_backup_unsupported_config_entry');
  budget.entries += 1;
  budget.bytes += Number(stat.size || 0);
  if (budget.entries > 5000 || budget.bytes > 512 * 1024 * 1024) throw new Error('storage_backup_config_budget_exceeded');
  const normalized = relativePath.split(path.sep).join('/');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').some(part => part === '..' || part === '')) throw new Error('storage_backup_invalid_relative_path');
  const destination = path.join(snapshotDir, ...normalized.split('/'));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  files.push({ path: normalized, sizeBytes: Number(stat.size || 0), sha256: await sha256File(destination) });
}

async function copySnapshotDirectory(sourceDir: string, snapshotDir: string, files: Array<Record<string, unknown>>, budget: { entries: number; bytes: number }): Promise<void> {
  const root = path.resolve(sourceDir);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('storage_backup_config_directory_invalid');
  const stack: Array<{ source: string; relative: string; depth: number }> = [{ source: root, relative: 'config', depth: 0 }];
  fs.mkdirSync(path.join(snapshotDir, 'config'), { recursive: true });
  while (stack.length) {
    const current = stack.pop()!;
    if (current.depth > 8) throw new Error('storage_backup_config_depth_exceeded');
    const entries = fs.readdirSync(current.source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      budget.entries += 1;
      if (budget.entries > 5000) throw new Error('storage_backup_config_entry_limit_exceeded');
      const source = path.join(current.source, entry.name);
      const relative = path.join(current.relative, entry.name);
      const stat = fs.lstatSync(source);
      if (stat.isSymbolicLink()) throw new Error('storage_backup_config_symlink_rejected');
      if (stat.isDirectory()) {
        fs.mkdirSync(path.join(snapshotDir, relative), { recursive: true });
        stack.push({ source, relative, depth: current.depth + 1 });
      } else if (stat.isFile()) {
        budget.entries -= 1;
        await copySnapshotFile(source, snapshotDir, relative, files, budget);
      } else {
        throw new Error('storage_backup_config_unsupported_entry');
      }
    }
  }
}

export async function createSnapshot(options: SnowLumaAdminServerOptions) {
  const backupDir = path.resolve(options.backupDir);
  const workDir = path.resolve(options.workDir);
  const configRoot = path.join(workDir, 'config');
  const configPath = options.configPath ? path.resolve(options.configPath) : '';
  const dynamicPath = options.dynamicCommandsConfigPath ? path.resolve(options.dynamicCommandsConfigPath) : '';
  const configRootStat = safeStat(configRoot);
  if (configRootStat && (!configRootStat.isDirectory() || configRootStat.isSymbolicLink())) throw new Error('storage_backup_config_directory_invalid');
  const configSummary = summarizeDirectory(configRoot, 5000, 8);
  if (configSummary.exists && configSummary.truncated) throw new Error('storage_backup_config_inventory_truncated');
  if (configPath && !isWithin(workDir, configPath)) throw new Error('storage_backup_config_outside_workdir');
  if (dynamicPath && !isWithin(workDir, dynamicPath)) throw new Error('storage_backup_dynamic_config_outside_workdir');
  if (configPath && !fs.existsSync(configPath)) throw new Error('storage_backup_config_missing');
  const configIsInTree = Boolean(configPath && configSummary.exists && isWithin(configRoot, configPath));
  const dynamicIsInTree = Boolean(dynamicPath && configSummary.exists && isWithin(configRoot, dynamicPath));
  let extraConfigBytes = 0;
  for (const filePath of [configPath && !configIsInTree ? configPath : '', dynamicPath && fs.existsSync(dynamicPath) && !dynamicIsInTree && dynamicPath !== configPath ? dynamicPath : ''].filter(Boolean)) {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('storage_backup_config_file_invalid');
    extraConfigBytes += Number(stat.size || 0);
  }
  const databasePath = storageAdapter.getStorageStatus().dbPath;
  if (!databasePath) throw new Error('storage_database_path_unavailable');
  const databaseBytes = fs.statSync(databasePath).size;
  fs.mkdirSync(backupDir, { recursive: true });
  assertStorageCapacity(backupDir, Number(configSummary.totalBytes || 0) + extraConfigBytes + Math.ceil(databaseBytes * 1.2), 64 * 1024 * 1024);

  const compactStamp = new Date().toISOString().replace(/[-:TZ.]/g, '');
  const stamp = compactStamp.slice(0, 8) + '-' + compactStamp.slice(8, 14);
  const name = 'webui-' + stamp + '-' + randomUUID().slice(0, 8);
  const snapshotDir = path.join(backupDir, name);
  fs.mkdirSync(snapshotDir, { recursive: false, mode: 0o700 });
  const copied: Array<Record<string, unknown>> = [];
  const budget = { entries: 0, bytes: 0 };
  try {
    if (configSummary.exists) await copySnapshotDirectory(configRoot, snapshotDir, copied, budget);
    for (const filePath of [
      configPath && !configIsInTree ? configPath : '',
      dynamicPath && fs.existsSync(dynamicPath) && !dynamicIsInTree && dynamicPath !== configPath ? dynamicPath : '',
    ].filter(Boolean)) {
      await copySnapshotFile(filePath, snapshotDir, path.relative(workDir, filePath), copied, budget);
    }
    const databaseSnapshot = path.join(snapshotDir, 'groupguard.db');
    const database = await createConsistentSqliteSnapshot(databasePath, databaseSnapshot);
    copied.push({ path: 'groupguard.db', sizeBytes: database.sizeBytes, sha256: database.sha256 });
    const manifest = {
      schema: 'groupguard-webui-snapshot.v1',
      createdAt: new Date().toISOString(),
      databaseIntegrityCheck: database.integrityCheck,
      files: copied,
    };
    fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return { name, path: snapshotDir, fileCount: copied.length, totalBytes: summarizeDirectory(snapshotDir).totalBytes, manifest };
  } catch (error) {
    try { fs.rmSync(snapshotDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw new Error('webui_snapshot_failed', { cause: error });
  }
}
