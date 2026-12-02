import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { storageAdapter } from '../../storage_adapter';
import { createConsistentSqliteSnapshot, summarizeDirectory, sha256File } from '../../services/storage_lifecycle_service';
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

export async function createSnapshot(options: SnowLumaAdminServerOptions) {
  fs.mkdirSync(options.backupDir, { recursive: true });
  const compactStamp = new Date().toISOString().replace(/[-:TZ.]/g, '');
  const stamp = `${compactStamp.slice(0, 8)}-${compactStamp.slice(8, 14)}`;
  const snapshotDir = path.join(options.backupDir, `webui-${stamp}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(snapshotDir, { recursive: false, mode: 0o700 });
  const copied: Array<{ label: string; path: string; sizeBytes: number; sha256: string; }> = [];
  try {
    const copy = async (source: string, label: string) => {
      if (!fs.existsSync(source)) return;
      const target = path.join(snapshotDir, label);
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      copied.push({ label, path: target, sizeBytes: fs.statSync(target).size, sha256: await sha256File(target) });
    };
    await copy(options.configPath, 'config.json');
    await copy(options.dynamicCommandsConfigPath, 'commands.json');
    const dbPath = storageAdapter.getStorageStatus().dbPath;
    if (!dbPath) throw new Error('storage_database_path_unavailable');
    const database = await createConsistentSqliteSnapshot(dbPath, path.join(snapshotDir, 'groupguard.db'));
    copied.push({ label: 'groupguard.db', path: database.path, sizeBytes: database.sizeBytes, sha256: database.sha256 });
    const manifest = {
      schema: 'groupguard-webui-snapshot.v1',
      createdAt: new Date().toISOString(),
      databaseIntegrityCheck: database.integrityCheck,
      files: copied.map(item => ({ path: item.label, sizeBytes: item.sizeBytes, sha256: item.sha256 })),
    };
    const manifestPath = path.join(snapshotDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    copied.push({ label: 'manifest.json', path: manifestPath, sizeBytes: fs.statSync(manifestPath).size, sha256: await sha256File(manifestPath) });
    return copied;
  } catch (error) {
    try { fs.rmSync(snapshotDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw new Error('webui_snapshot_failed', { cause: error });
  }
}
