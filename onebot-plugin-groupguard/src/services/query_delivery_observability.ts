import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import { getBuildInfo } from '../build_info';
import { performance } from 'node:perf_hooks';

export type QueryMark = 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5' | 'T6' | 'T7' | 'T8' | 'T9';
export type QueryStage = 'recognition' | 'admission' | 'query_queue' | 'api' | 'payload' | 'send_queue' | 'risk_delay' | 'token_wait' | 'onebot';
export type QueryOutcome = 'pending' | 'success' | 'error_replied' | 'rejected' | 'delivery_failed' | 'no_reply' | 'unknown' | 'interrupted';
type Business = 'success' | 'failure' | 'unknown';
type Attempt = 'confirmed' | 'failed' | 'unknown';
export interface QueryRecord {
  traceId: string;
  commandId: string;
  groupAlias?: string;
  build?: string;
  apiRequestIds?: string[];
  marks?: Partial<Record<QueryMark, number>>;
  dataMode?: 'live' | 'cache' | 'snapshot' | 'stale' | 'unknown';
  businessError?: string;
  apiTiming?: Partial<Record<'query_ms' | 'render_ms' | 'delivery_prepare_ms' | 'api_total_ms', number>>;
  startedAt: number;
  durationMs: number;
  admitted: boolean;
  outcome: QueryOutcome;
  business: Business;
  reason: string;
  apiCalls: number;
  confirmed: number;
  failed: number;
  unknown: number;
  stages: Partial<Record<QueryStage, number>>;
}
export interface QueryTrace {
  record: QueryRecord;
  started: number;
  closed: boolean;
  persist: boolean;
}
const scope = new AsyncLocalStorage<QueryTrace | undefined>();
const pending = new Map<string, QueryRecord>();
let timer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> | undefined;
let identityKey = '';
const seenEvents = new Map<string, number>();
let duplicateEvents = 0;
const DEDUP_TTL_MS = 120000;
const MAX_SEEN_EVENTS = 10000;
let lost = 0;
const MAX_PENDING = 1024;
const BATCH = 64;
const MAX_ROWS = 50000;
export const currentQueryTrace = () => { const trace = scope.getStore(); return trace && !trace.closed ? trace : undefined; };
export const queryRequestId = () => currentQueryTrace()?.record.traceId || randomUUID();
export const queryClock = () => performance.now();
export function initializeUxIdentity(key: string): void {
  identityKey = /^[0-9a-f]{64}$/.test(key) ? key : '';
  seenEvents.clear();
  duplicateEvents = 0;
}
function alias(namespace: string, value: string): string | undefined {
  if (!identityKey || !value) return undefined;
  return createHmac('sha256', identityKey).update(namespace).update('\0').update(value).digest('hex').slice(0, 32);
}
export interface QueryEventIdentity { groupId?: string; eventId?: string; selfId?: string; }
function duplicateEvent(event: QueryEventIdentity | undefined): boolean {
  if (!event?.eventId) return false;
  const key = alias('event', JSON.stringify([event.selfId || '', event.groupId || '', event.eventId]));
  if (!key) return false;
  const now = queryClock();
  const previous = seenEvents.get(key);
  if (previous !== undefined && now-previous < DEDUP_TTL_MS) { duplicateEvents++; return true; }
  seenEvents.delete(key);
  seenEvents.set(key, now);
  while (seenEvents.size > MAX_SEEN_EVENTS) { const first = seenEvents.keys().next().value; if (first === undefined) break; seenEvents.delete(first); }
  return false;
}
export function recordApiCorrelation(clientId: string, serverId: string): void {
  const trace = currentQueryTrace();
  if (!trace || clientId !== trace.record.traceId || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(serverId)) return;
  const ids = trace.record.apiRequestIds ||= [];
  if (ids.length < 16 && !ids.includes(serverId)) ids.push(serverId);
}
export function runWithQueryTrace<T>(trace: QueryTrace | undefined, operation: () => T): T {
  return scope.run(trace, operation);
}
export function markQueryTime(mark: QueryMark, trace = currentQueryTrace()): void {
  if (!trace || trace.closed) return;
  const marks = trace.record.marks ||= {};
  // First start, latest finish. Never invent queue marks for direct forward paths.
  if (['T2','T3','T4','T7','T9'].includes(mark) || marks[mark] === undefined)
    marks[mark] = Math.max(0, queryClock() - trace.started);
}
export function recordQueryApiMeta(meta: Record<string, unknown>, errorCode?: unknown): void {
  const trace = currentQueryTrace();
  if (!trace) return;
  const source = typeof meta.source === 'string' ? meta.source.toLowerCase() : '';
  trace.record.dataMode = meta.stale === true ? 'stale' :
    source === 'cache' || source === 'snapshot' || source === 'live' || source === 'stale' ? source : 'unknown';
  const timing = meta.timing;
  if (timing && typeof timing === 'object' && !Array.isArray(timing)) {
    const values = timing as Record<string, unknown>;
    for (const key of ['query_ms', 'render_ms', 'delivery_prepare_ms', 'api_total_ms'] as const) {
      const ms = values[key];
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= 600000) {
        const target = trace.record.apiTiming ||= {};
        target[key] = (target[key] || 0) + ms;
      }
    }
  }
  if (errorCode !== undefined) recordBusinessError(errorCode);
}
export function recordBusinessError(code: unknown): void {
  const trace = currentQueryTrace();
  if (!trace) return;
  const text = typeof code === 'string' ? code.toLowerCase() : '';
  // Only known semantic categories are retained, never arbitrary provider text.
  const known: Record<string,string> = {
    upstream_timeout:'upstream_timeout', query_timeout:'upstream_timeout', timeout:'upstream_timeout',
    timeout_hard:'timeout', timeout_soft:'timeout', upstream_unavailable:'upstream_unavailable',
    query_upstream_unavailable:'upstream_unavailable', query_failed:'query_failed', http_error:'http_error',
    validation_error:'validation_error', invalid_response:'invalid_response', empty_response:'empty_response',
    permission_denied:'permission_denied', quota_exceeded:'quota_exceeded', plugin_disabled:'plugin_disabled',
    context_unavailable:'upstream_unavailable', invalid_request:'validation_error', bad_request:'validation_error'
  };
  trace.record.businessError = Object.prototype.hasOwnProperty.call(known,text) ? known[text] : 'other';
}
export function addQueryStage(stage: QueryStage, start: number, trace = currentQueryTrace()): void {
  if (!trace || trace.closed) return;
  const ms = Math.max(0, performance.now() - start);
  trace.record.stages[stage] = (trace.record.stages[stage] || 0) + ms;
  if (stage === 'api') markQueryTime('T2', trace);
  if (stage === 'risk_delay') markQueryTime('T7', trace);
}
export function admitQuery(): void {
  const trace = currentQueryTrace();
  if (trace && !trace.closed) {
    trace.record.admitted = true;
    if (trace.persist) enqueueRecord(trace.record);
  }
}
export function rejectQuery(reason: 'rate_limited' | 'access_denied'): void {
  const trace = currentQueryTrace();
  if (trace && !trace.closed) {
    trace.record.admitted = false;
    trace.record.reason = reason;
  }
}
export function queryBusiness(ok: boolean): void {
  const trace = currentQueryTrace();
  if (!trace || trace.closed) return;
  // A failure cannot be overwritten by a later successful auxiliary call.
  if (!ok || trace.record.business === 'unknown') trace.record.business = ok ? 'success' : 'failure';
}
export function queryApiStarted(): number {
  const trace = currentQueryTrace();
  if (trace && !trace.closed) { trace.record.apiCalls++; markQueryTime('T1', trace); }
  return queryClock();
}
export function recordQueryDrop(reason: 'queue_overflow' | 'group_fused' | 'rate_limited' | 'transport_unavailable' | 'shutdown'): void {
  const trace = currentQueryTrace();
  if (trace && !trace.closed) trace.record.reason = reason;
}
function resultAttempt(value: unknown): Attempt {
  if (!value || typeof value !== 'object') return 'unknown';
  const result = value as Record<string, unknown>;
  if (result.status === 'failed' || (result.retcode !== undefined && Number(result.retcode) !== 0)) return 'failed';
  const data = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : result;
  const id = data.message_id;
  return (typeof id === 'number' && Number.isFinite(id) && id !== 0) || (typeof id === 'string' && id.trim() !== '' && id !== '0') ? 'confirmed' : 'unknown';
}
export async function observeOneBot<T>(operation: () => Promise<T>): Promise<T> {
  const trace = currentQueryTrace();
  if (!trace || trace.closed) return operation();
  const started = queryClock();
  markQueryTime('T8', trace);
  let outcome: Attempt = 'unknown';
  try {
    const result = await operation();
    outcome = resultAttempt(result);
    return result;
  } catch (error) {
    // A timeout/disconnect does not establish that QQ did not receive the message.
    const message = error instanceof Error ? error.message : '';
    outcome = message.startsWith('onebot_action_failed:') ? 'failed' : 'unknown';
    throw error;
  } finally {
    if (!trace.closed) {
      addQueryStage('onebot', started, trace);
      markQueryTime('T9', trace);
      trace.record[outcome]++;
    }
  }
}
function scheduleFlush(): void {
  if (timer || flushing || !pending.size) return;
  timer = setTimeout(() => { timer = undefined; void flushQueryRecords(); }, 250);
  timer.unref();
}
function enqueueRecord(record: QueryRecord): void {
  if (!pending.has(record.traceId) && pending.size >= MAX_PENDING) { lost++; return; }
  pending.set(record.traceId, { ...record, stages: { ...record.stages }, apiRequestIds: record.apiRequestIds?.slice(), apiTiming: record.apiTiming ? {...record.apiTiming} : undefined, marks: { ...record.marks } });
  scheduleFlush();
}
export async function flushQueryRecords(): Promise<void> {
  if (flushing) return flushing;
  if (!pending.size) return;
  if (timer) { clearTimeout(timer); timer = undefined; }
  flushing = (async () => {
    try {
      const { storageAdapter } = await import('../storage_adapter');
      while (pending.size) {
        const batch = [...pending.values()].slice(0, BATCH);
        for (const row of batch) pending.delete(row.traceId);
        try { storageAdapter.insertUxQueryRecords(batch, MAX_ROWS); }
        catch { lost += batch.length; }
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } catch {
      lost += pending.size;
      pending.clear();
    }
  })();
  try { await flushing; }
  finally { flushing = undefined; scheduleFlush(); }
}
export function queryObservationHealth() {
  return { pending: pending.size, lostSinceStart: lost, duplicateEvents, maxRows: MAX_ROWS, groupAliasesEnabled: Boolean(identityKey) };
}
export async function captureQuery<T>(
  commandId: string,
  receivedAt: number,
  operation: () => Promise<T>,
  sink: (record: QueryRecord) => void = enqueueRecord,
  event?: QueryEventIdentity
): Promise<T> {
  // Deduplicate telemetry only: preserve all existing dispatch/reply behavior.
  if (duplicateEvent(event)) return runWithQueryTrace(undefined, operation);
  const started = Math.min(queryClock(), receivedAt);
  const trace: QueryTrace = {
    started, closed: false, persist: sink === enqueueRecord,
    record: {
      traceId: randomUUID(), commandId: /^[a-zA-Z0-9_.:-]{1,128}$/.test(commandId) ? commandId : 'other',
      groupAlias: alias('group', event?.groupId || ''),
      build: getBuildInfo().commit_sha,
      marks: { T0: 0 },
      startedAt: Date.now() - Math.round(queryClock() - started), durationMs: 0,
      admitted: false, outcome: 'pending', business: 'unknown', reason: '', apiCalls: 0,
      confirmed: 0, failed: 0, unknown: 0, stages: {}
    }
  };
  addQueryStage('recognition', started, trace);
  if (trace.persist) enqueueRecord(trace.record);
  let interrupted = false;
  try { return await scope.run(trace, operation); }
  catch (error) { interrupted = true; throw error; }
  finally {
    trace.closed = true;
    const row = trace.record;
    row.durationMs = Math.max(0, queryClock() - started);
    if (!row.admitted && row.reason) row.outcome = 'rejected';
    else if (row.unknown > 0) row.outcome = 'unknown';
    else if (row.confirmed && !row.failed && !row.reason) row.outcome = row.business === 'success' ? 'success' : row.business === 'failure' ? 'error_replied' : 'unknown';
    else if (row.failed || (row.admitted && row.reason)) row.outcome = 'delivery_failed';
    else if (interrupted) row.outcome = 'interrupted';
    else if (row.admitted) row.outcome = 'no_reply';
    else row.outcome = 'unknown';
    try { sink(row); } catch { lost++; }
  }
}
export function summarizeQueryRecords(rows: QueryRecord[]) {
  const counts: Record<string, number> = Object.create(null);
  const byCommand = new Map<string, QueryRecord[]>();
  for (const row of rows) {
    counts[row.outcome] = (counts[row.outcome] || 0) + 1;
    const group = byCommand.get(row.commandId) || [];
    group.push(row);
    byCommand.set(row.commandId, group);
  }
  const summarize = (items: QueryRecord[]) => {
    const admitted = items.filter(row => row.admitted && row.outcome !== 'pending');
    const durations = admitted.filter(row=>row.outcome !== 'interrupted').map(row => row.durationMs).sort((a,b) => a-b);
    const percentile = (q: number) => durations.length ? durations[Math.ceil(durations.length*q)-1] : null;
    const success = admitted.filter(row => row.outcome === 'success').length;
    const unknown = admitted.filter(row => row.outcome === 'unknown').length;
    return { recognized: items.length, admitted: items.filter(row => row.admitted).length, finalizedAdmitted: admitted.length, pending: items.filter(row => row.outcome === 'pending').length, success, unknown,
      replyRate: admitted.length ? success/admitted.length : null,
      p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
  };
  const stageTotals: Record<string, { total: number; samples: number }> = Object.create(null);
  for (const row of rows) for (const [stage, ms] of Object.entries(row.stages)) {
    const entry = stageTotals[stage] ||= { total: 0, samples: 0 };
    entry.total += ms; entry.samples++;
  }
  const stages = Object.entries(stageTotals).map(([stage, value]) => ({ stage, averageMs: value.total / value.samples, samples: value.samples }));
  const groupBy = (key: (row: QueryRecord) => string | undefined) => {
    const groups = new Map<string, QueryRecord[]>();
    for (const row of rows) { const id = key(row); if (!id) continue; const items = groups.get(id) || []; items.push(row); groups.set(id, items); }
    return [...groups].map(([id, items]) => ({id, ...summarize(items)})).sort((a,b)=>b.recognized-a.recognized);
  };
  return { ...summarize(rows), counts, stages, groups: groupBy(row=>row.groupAlias).slice(0,100), versions: groupBy(row=>row.build || 'unknown').slice(0,20), commands: [...byCommand].map(([commandId, items]) => ({commandId, ...summarize(items)})).sort((a,b)=>b.recognized-a.recognized) };
}
