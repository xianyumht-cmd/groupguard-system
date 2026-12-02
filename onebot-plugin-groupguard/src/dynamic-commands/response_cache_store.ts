import { promises as fs } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { loggingStateService } from '../core/state-services/logging_state_service';
import { contextStateService } from '../core/state-services/context_state_service';

function storePath(): string { return path.resolve(contextStateService.getDataDir() || path.join(process.cwd(), 'data'), 'dynamic-command-response-cache.json'); }
const MAX_CACHE_ENTRY_CHARS = 32768;
const MAX_CACHE_TOTAL_CHARS = 4 * 1024 * 1024;

let initialized = false;
let initializePromise: Promise<void> | null = null;
let writePromise: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const persistedResponses = new Map<string, string>();
const MAX_CACHE_ENTRIES = 500;

export function buildResponseCacheKey(commandId: string, input: { rawArgument?: string; mappedParameters?: Record<string, string>; }): string {
  const hash = createHash('sha1')
    .update(JSON.stringify({
      rawArgument: input.rawArgument || '',
      mappedParameters: input.mappedParameters || {}
    }))
    .digest('hex');
  return `${commandId}:${hash}`;
}

function isScopedCacheKey(key: string): boolean {
  return key.includes(':');
}

async function readSnapshotFile(filePath: string): Promise<Record<string, string> | null> {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_CACHE_TOTAL_CHARS * 2) throw new Error('response_cache_store_too_large');
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as Record<string, string>;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      loggingStateService.warn(`[DynamicCommandResponseCache] read failed path=${filePath} error=${error}`);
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
  for (const [cacheKey, responseText] of Object.entries(source)) {
    if (typeof responseText !== 'string' || responseText.length > MAX_CACHE_ENTRY_CHARS) continue;
    if (!isScopedCacheKey(cacheKey)) {
      loggingStateService.warn(`[DynamicCommandResponseCache] ignoring legacy unscoped cache key: ${cacheKey}`);
      continue;
    }
    persistedResponses.set(cacheKey, responseText);
  }
  trimResponses();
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
  try {
    const targetPath = storePath();
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.copyFile(targetPath, `${targetPath}.bak`);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        loggingStateService.warn(`[DynamicCommandResponseCache] backup failed: ${error}`);
      }
    }
    await fs.writeFile(
      `${targetPath}.tmp`,
      JSON.stringify(Object.fromEntries(persistedResponses.entries()), null, 2),
      'utf8'
    );
    await fs.rename(`${targetPath}.tmp`, targetPath);
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandResponseCache] flush failed: ${error}`);
  }
}

function scheduleFlush(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAllCachedResponses();
  }, 500);
}

function trimResponses(): void {
  let total = 0;
  for (const [key, value] of persistedResponses) {
    if (value.length > MAX_CACHE_ENTRY_CHARS) persistedResponses.delete(key);
    else total += value.length;
  }
  while (persistedResponses.size > MAX_CACHE_ENTRIES || total > MAX_CACHE_TOTAL_CHARS) {
    const oldest = persistedResponses.keys().next().value as string | undefined;
    if (!oldest) break;
    total -= persistedResponses.get(oldest)?.length || 0;
    persistedResponses.delete(oldest);
  }
}

export async function initializeResponseCacheStore(): Promise<void> {
  await ensureInitialized();
}

export async function saveLastSuccessfulResponse(commandId: string, responseText: string): Promise<void> {
  try {
    await ensureInitialized();
    if (responseText.length > MAX_CACHE_ENTRY_CHARS) return;
    persistedResponses.delete(commandId);
    persistedResponses.set(commandId, responseText);
    trimResponses();
    scheduleFlush();
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandResponseCache] save failed: ${error}`);
  }
}

export async function loadLastSuccessfulResponse(commandId: string): Promise<string | null> {
  try {
    await ensureInitialized();
    return persistedResponses.get(commandId) || null;
  } catch (error) {
    loggingStateService.warn(`[DynamicCommandResponseCache] load failed: ${error}`);
    return null;
  }
}

export async function flushAllCachedResponses(): Promise<void> {
  if (writePromise) return writePromise;
  writePromise = (async () => {
    await flushNow();
    writePromise = null;
  })();
  await writePromise;
}
