import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export type QueryStage = 'recognition' | 'admission' | 'query_queue' | 'api' | 'payload' | 'send_queue' | 'risk_delay' | 'token_wait' | 'onebot';
export type QueryOutcome = 'success' | 'error_replied' | 'rejected' | 'delivery_failed' | 'no_reply' | 'unknown' | 'interrupted';
type Business = 'success' | 'failure' | 'unknown';
type Attempt = 'confirmed' | 'failed' | 'unknown';
export interface QueryRecord {
  traceId: string;
  commandId: string;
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
}
const scope = new AsyncLocalStorage<QueryTrace | undefined>();
const pending: QueryRecord[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let flushing = false;
let lost = 0;
const MAX_PENDING = 1024;
const BATCH = 64;
const MAX_ROWS = 50000;
export const currentQueryTrace = () => { const trace = scope.getStore(); return trace && !trace.closed ? trace : undefined; };
export const queryRequestId = () => currentQueryTrace()?.record.traceId || randomUUID();
export const queryClock = () => performance.now();
export function runWithQueryTrace<T>(trace: QueryTrace | undefined, operation: () => T): T {
  return scope.run(trace, operation);
}
export function addQueryStage(stage: QueryStage, start: number, trace = currentQueryTrace()): void {
  if (!trace || trace.closed) return;
  const ms = Math.max(0, performance.now() - start);
  trace.record.stages[stage] = (trace.record.stages[stage] || 0) + ms;
}
export function admitQuery(): void {
  const trace = currentQueryTrace();
  if (trace && !trace.closed) trace.record.admitted = true;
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
  if (trace && !trace.closed) trace.record.apiCalls++;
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
      trace.record[outcome]++;
    }
  }
}
function scheduleFlush(): void {
  if (timer || flushing || !pending.length) return;
  timer = setTimeout(() => { timer = undefined; void flushQueryRecords(); }, 250);
  timer.unref();
}
function enqueueRecord(record: QueryRecord): void {
  if (pending.length >= MAX_PENDING) { lost++; return; }
  pending.push(record);
  scheduleFlush();
}
export async function flushQueryRecords(): Promise<void> {
  if (flushing || !pending.length) return;
  flushing = true;
  try {
    const { storageAdapter } = await import('../storage_adapter');
    while (pending.length) {
      const batch = pending.splice(0, BATCH);
      try { storageAdapter.insertUxQueryRecords(batch, MAX_ROWS); }
      catch { lost += batch.length; }
    }
  } catch {
    lost += pending.length;
    pending.length = 0;
  } finally {
    flushing = false;
    scheduleFlush();
  }
}
export function queryObservationHealth() {
  return { pending: pending.length, lostSinceStart: lost, maxRows: MAX_ROWS };
}
export async function captureQuery<T>(
  commandId: string,
  receivedAt: number,
  operation: () => Promise<T>,
  sink: (record: QueryRecord) => void = enqueueRecord
): Promise<T> {
  const started = Math.min(queryClock(), receivedAt);
  const trace: QueryTrace = {
    started, closed: false,
    record: {
      traceId: randomUUID(), commandId: /^[a-zA-Z0-9_.:-]{1,128}$/.test(commandId) ? commandId : 'other',
      startedAt: Date.now() - Math.round(queryClock() - started), durationMs: 0,
      admitted: false, outcome: 'unknown', business: 'unknown', reason: '', apiCalls: 0,
      confirmed: 0, failed: 0, unknown: 0, stages: {}
    }
  };
  addQueryStage('recognition', started, trace);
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
    const admitted = items.filter(row => row.admitted);
    const durations = admitted.map(row => row.durationMs).sort((a,b) => a-b);
    const percentile = (q: number) => durations.length ? durations[Math.ceil(durations.length*q)-1] : null;
    const success = admitted.filter(row => row.outcome === 'success').length;
    const unknown = admitted.filter(row => row.outcome === 'unknown').length;
    return { recognized: items.length, admitted: admitted.length, success, unknown,
      replyRate: admitted.length ? success/admitted.length : null,
      p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
  };
  const stageTotals: Record<string, { total: number; samples: number }> = Object.create(null);
  for (const row of rows) for (const [stage, ms] of Object.entries(row.stages)) {
    const entry = stageTotals[stage] ||= { total: 0, samples: 0 };
    entry.total += ms; entry.samples++;
  }
  const stages = Object.entries(stageTotals).map(([stage, value]) => ({ stage, averageMs: value.total / value.samples, samples: value.samples }));
  return { ...summarize(rows), counts, stages, commands: [...byCommand].map(([commandId, items]) => ({commandId, ...summarize(items)})).sort((a,b)=>b.recognized-a.recognized) };
}
