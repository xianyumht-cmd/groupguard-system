import { promises as fs } from 'fs';
import path from 'path';
import { loggingStateService } from '../core/state-services/logging_state_service';
import { contextStateService } from '../core/state-services/context_state_service';
import type { DynamicCommandMetricSnapshot } from './types';

const MAX_METRIC_ENTRIES = 500;
function storePath(): string { return path.resolve(contextStateService.getDataDir() || path.join(process.cwd(), 'data'), 'dynamic-command-metrics.json'); }

let initialized = false;
let initializePromise: Promise<void> | null = null;
let writePromise: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const persistedMetrics = new Map<string, DynamicCommandMetricSnapshot>();

async function readSnapshotFile(filePath: string): Promise<Record<string, DynamicCommandMetricSnapshot> | null> {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > 2 * 1024 * 1024) throw new Error('metrics_store_too_large');
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as Record<string, DynamicCommandMetricSnapshot>;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      loggingStateService.warn(`[DynamicCommandMetricsStore] read failed path=${filePath} error=${error}`);
    }
    return null;
  }
}

async function loadLastValidSnapshot(): Promise<void> {
  const primaryPath = storePath();
  const backupPath = `${primaryPath}.bak`;
  const primary = await readSnapshotFile(primaryPath);
  const backup = await readSnapshotFile(backupPath);
  const source = primary || backup || {};
  for (const [commandId, metric] of Object.entries(source)) {
    if (!metric || typeof metric !== 'object') continue;
    persistedMetrics.set(commandId, metric);
  }
  trimMetrics();
}

async function ensureInitialized(): Promise<void> {
  if (initialized) return;
  if (!initializePromise) {
    initializePromise = (async () => {
      try {
        await loadLastValidSnapshot();
      } finally {
        initialized = true;
        initializePromise = null;
      }
    })();
  }
  await initializePromise;
}

async function flushNow(): Promise<void> {
  await ensureInitialized();
  const payload = Object.fromEntries(persistedMetrics.entries());
  try {
    const targetPath = storePath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.copyFile(targetPath, `${targetPath}.bak`);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        loggingStateService.warn(`[DynamicCommandMetricsStore] backup failed: ${error}`);
      }
    }
    const tempPath = `${targetPath}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8');
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandMetricsStore] flush failed: ${error}`);
  }
}

function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAllMetrics();
  }, 500);
}

function trimMetrics(): void {
  while (persistedMetrics.size > MAX_METRIC_ENTRIES) {
    const oldest = persistedMetrics.keys().next().value as string | undefined;
    if (!oldest) break;
    persistedMetrics.delete(oldest);
  }
}

export async function initializeMetricsStore(): Promise<void> {
  await ensureInitialized();
}

export async function saveMetrics(commandId: string, metrics: DynamicCommandMetricSnapshot): Promise<void> {
  try {
    await ensureInitialized();
    persistedMetrics.delete(commandId);
    persistedMetrics.set(commandId, metrics);
    trimMetrics();
    scheduleFlush();
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandMetricsStore] save failed: ${error}`);
  }
}

export async function loadMetrics(commandId: string): Promise<DynamicCommandMetricSnapshot | null> {
  try {
    await ensureInitialized();
    return persistedMetrics.get(commandId) || null;
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandMetricsStore] loadMetrics failed: ${error}`);
    return null;
  }
}

export async function loadAllMetrics(): Promise<Record<string, DynamicCommandMetricSnapshot>> {
  await ensureInitialized();
  return Object.fromEntries(persistedMetrics.entries());
}

export async function flushAllMetrics(): Promise<void> {
  if (writePromise) return writePromise;
  writePromise = (async () => {
    await flushNow();
    writePromise = null;
  })();
  await writePromise;
}
