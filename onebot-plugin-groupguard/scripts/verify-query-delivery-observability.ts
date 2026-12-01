import assert from 'node:assert/strict';
import { captureQuery, admitQuery, rejectQuery, queryBusiness, observeOneBot, queryRequestId, queryClock, runWithQueryTrace, currentQueryTrace, summarizeQueryRecords, initializeUxIdentity, type QueryRecord } from '../src/services/query_delivery_observability';
const rows: QueryRecord[] = [];
const sink = (r: QueryRecord) => rows.push(r);
await Promise.all([
  captureQuery('builtin.query.battle', queryClock(), async () => {
    admitQuery(); queryBusiness(true);
    const id = queryRequestId();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(queryRequestId(), id);
    await observeOneBot(async () => ({ message_id: 123 }));
  }, sink),
  captureQuery('builtin.query.shard', queryClock(), async () => {
    admitQuery(); queryBusiness(false);
    await observeOneBot(async () => ({ message_id: '456' }));
  }, sink),
  captureQuery('builtin.query.aram', queryClock(), async () => {
    admitQuery(); queryBusiness(true);
    await assert.rejects(observeOneBot(async () => { throw new Error('onebot_action_timeout:send_group_msg'); }));
  }, sink),
  captureQuery('builtin.query.ban', queryClock(), async () => {
    rejectQuery('rate_limited');
  }, sink),
  captureQuery('builtin.query.no_reply', queryClock(), async () => {
    admitQuery(); queryBusiness(true);
    await runWithQueryTrace(undefined, () => observeOneBot(async () => ({ message_id: 999 })));
  }, sink)
]);
assert.equal(currentQueryTrace(), undefined);
assert.equal(new Set(rows.map(r=>r.traceId)).size, 5);
assert.equal(rows.find(r=>r.commandId.endsWith('.battle'))?.outcome, 'success');
assert.equal(rows.find(r=>r.commandId.endsWith('.shard'))?.outcome, 'error_replied');
assert.equal(rows.find(r=>r.commandId.endsWith('.aram'))?.outcome, 'unknown');
assert.equal(rows.find(r=>r.commandId.endsWith('.ban'))?.outcome, 'rejected');
assert.equal(rows.find(r=>r.commandId.endsWith('.no_reply'))?.outcome, 'no_reply');
assert.equal(summarizeQueryRecords(rows).replyRate, .25);
assert.equal(summarizeQueryRecords([]).replyRate, null);
initializeUxIdentity('a'.repeat(64));
const event = { groupId:'raw-group-123', eventId:'raw-message-234', selfId:'raw-bot-345' };
let executions=0;
await captureQuery('builtin.query.dedup', queryClock(), async()=>{ executions++; admitQuery(); }, sink, event);
await captureQuery('builtin.query.dedup', queryClock(), async()=>{ executions++; }, sink, event);
assert.equal(executions,2,'telemetry dedup must not change behavior');
assert.equal(rows.filter(r=>r.commandId.endsWith('.dedup')).length,1);
const groupRow=rows.find(r=>r.commandId.endsWith('.dedup'))!;
assert.match(groupRow.groupAlias!,/^[0-9a-f]{32}$/);
assert.ok(!JSON.stringify(groupRow).includes('raw-group-123'));
initializeUxIdentity('');
console.log('query delivery observability tests passed');
