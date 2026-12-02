import { promises as fs } from 'fs';
import path from 'path';
import { loggingStateService } from '../core/state-services/logging_state_service';
import { contextStateService } from '../core/state-services/context_state_service';
import type { DynamicCommandCircuitBreakerSnapshot } from './types';

const MAX_CIRCUIT_BREAKER_ENTRIES = 500;
function storePath(): string { return path.resolve(contextStateService.getDataDir() || path.join(process.cwd(), 'data'), 'dynamic-command-circuit-breakers.json'); }

let initialized = false;
let initializePromise: Promise<void> | null = null;
let writePromise: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const persistedStates = new Map<string, DynamicCommandCircuitBreakerSnapshot>();

async function readSnapshotFile(filePath: string): Promise<Record<string, DynamicCommandCircuitBreakerSnapshot> | null> {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > 2 * 1024 * 1024) throw new Error('circuit_breaker_store_too_large');
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as Record<string, DynamicCommandCircuitBreakerSnapshot>;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      loggingStateService.warn(`[DynamicCommandCircuitStore] read failed path=${filePath} error=${error}`);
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
  for (const [commandId, snapshot] of Object.entries(source)) {
    if (!snapshot || typeof snapshot !== 'object') continue;
    persistedStates.set(commandId, snapshot);
  }
  trimStates();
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
  const payload = JSON.stringify(Object.fromEntries(persistedStates.entries()), null, 2);
  try {
    const targetPath = storePath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.copyFile(targetPath, `${targetPath}.bak`);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        loggingStateService.warn(`[DynamicCommandCircuitStore] backup failed: ${error}`);
      }
    }
    const tempPath = `${targetPath}.tmp`;
    await fs.writeFile(tempPath, payload, 'utf8');
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandCircuitStore] flush failed: ${error}`);
  }
}

function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAllCircuitBreakerStates();
  }, 500);
}

function trimStates(): void {
  while (persistedStates.size > MAX_CIRCUIT_BREAKER_ENTRIES) {
    const oldest = persistedStates.keys().next().value as string | undefined;
    if (!oldest) break;
    persistedStates.delete(oldest);
  }
}

export async function initializeCircuitBreakerStore(): Promise<void> {
  await ensureInitialized();
}

export async function saveCircuitBreakerState(commandId: string, snapshot: DynamicCommandCircuitBreakerSnapshot): Promise<void> {
  try {
    await ensureInitialized();
    persistedStates.delete(commandId);
    persistedStates.set(commandId, snapshot);
    trimStates();
    scheduleFlush();
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandCircuitStore] save failed: ${error}`);
  }
}

export async function loadCircuitBreakerState(commandId: string): Promise<DynamicCommandCircuitBreakerSnapshot | null> {
  try {
    await ensureInitialized();
    return persistedStates.get(commandId) || null;
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandCircuitStore] load failed: ${error}`);
    return null;
  }
}

export async function loadAllCircuitBreakerStates(): Promise<Record<string, DynamicCommandCircuitBreakerSnapshot>> {
  await ensureInitialized();
  return Object.fromEntries(persistedStates.entries());
}

export async function flushAllCircuitBreakerStates(): Promise<void> {
  if (writePromise) return writePromise;
  writePromise = (async () => {
    await flushNow();
    writePromise = null;
  })();
  await writePromise;
}
