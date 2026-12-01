import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { contextStateService } from '../src/core/state-services/context_state_service.ts';
import { configStateService } from '../src/core/state-services/config_state_service.ts';
import { send } from '../src/dynamic-commands/response_capture_runtime.ts';
import { pluginState } from '../src/state.ts';
import { storageAdapter } from '../src/storage_adapter.ts';
import { captureQuery, admitQuery, queryBusiness, queryClock, initializeUxIdentity, recordQueryApiMeta, type QueryRecord } from '../src/services/query_delivery_observability.ts';
import { detectUxIssues } from '../src/services/query_ux_analysis.ts';
import { getUxOverview, renderUxPage } from '../src/standalone/admin/ux_page.ts';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(),'gg-ux-integration-'));
const originalConfig = structuredClone(configStateService.getConfig());
const originalActions = contextStateService.getActions();
const originalDataDir = contextStateService.getDataDir();
const rows: QueryRecord[]=[];
const sink=(record:QueryRecord)=>{ rows.push(record); };
let callCount=0;
let releaseFirst:()=>void=()=>{};
let firstStarted:()=>void=()=>{};
const started=new Promise<void>(resolve=>{firstStarted=resolve;});
const blockerGate=new Promise<void>(resolve=>{releaseFirst=resolve;});
const deliver=(text:string)=>send({channel:'group',targetId:'test-group',scene:'external_query',segments:[{type:'text',data:{text}}],force:true,applyTemplate:false,skipProbability:true,requireDelivery:true});
try {
  contextStateService.setDataDir(tempDir);
  storageAdapter.init(tempDir);
  initializeUxIdentity(storageAdapter.initializeUxQueryStore());
  const config=structuredClone(originalConfig) as any;
  config.global={...(config.global||{}),queueMode:'global',queueConcurrency:1,randomDelayMin:0,randomDelayMax:0,globalMaxPerMinute:100000,replyProbability:100,disableReplyTemplate:true,autoRecallSelf:false,selfRecall:{...(config.global?.selfRecall||{}),enabled:false}};
  config.groups={};
  configStateService.setConfig(config);
  pluginState.resumeSendQueue();
  contextStateService.setActions({
    __groupGuardSendWrapper:true,
    call: async (action:string)=>{
      assert.ok(['send_group_msg','send_group_forward_msg'].includes(action));
      callCount++;
      if(callCount===1){firstStarted();await blockerGate;}
      if(callCount===3)throw new Error('onebot_action_failed:send_group_msg:100');
      return {message_id:String(1000+callCount)};
    }
  });
  const blocker=deliver('blocker');
  await started;
  const queued=captureQuery('builtin.query.battle',queryClock(),async()=>{admitQuery();queryBusiness(true);recordQueryApiMeta({source:'cache',timing:{query_ms:12,render_ms:5,delivery_prepare_ms:-1,api_total_ms:Infinity,secret:'do-not-store'}});await deliver('normal');},sink);
  await new Promise<void>(resolve=>setTimeout(resolve,20));
  releaseFirst();
  await Promise.all([blocker,queued]);
  const success=rows[0];
  assert.equal(success.outcome,'success');
  assert.deepEqual(success.apiTiming,{query_ms:12,render_ms:5});
  assert.equal(success.dataMode,'cache');
  assert.ok(!JSON.stringify(success).includes('do-not-store'));
  for(const mark of ['T4','T5','T6','T7','T8','T9'] as const) assert.ok(success.marks?.[mark]!==undefined,mark+' missing');
  assert.ok((success.marks?.T6||0)>(success.marks?.T5||0),'queued worker wait must be observable');
  assert.ok((success.stages.send_queue||0)>0);
  await assert.rejects(captureQuery('builtin.query.aram',queryClock(),async()=>{admitQuery();queryBusiness(true);await deliver('failed');},sink),/onebot_action_failed/);
  assert.equal(rows[1].outcome,'delivery_failed');
  await captureQuery('builtin.query.shard',queryClock(),async()=>{
    admitQuery();queryBusiness(true);
    await send({channel:'group',targetId:'test-group',scene:'external_query',forwardNodes:[{type:'node',data:{content:[{type:'text',data:{text:'forward'}}]}}],force:true,applyTemplate:false,skipProbability:true});
  },sink);
  const forward=rows[2];
  assert.equal(forward.outcome,'success');
  assert.equal(forward.marks?.T5,undefined,'direct forward must not invent queue timestamps');
  assert.ok(forward.marks?.T8!==undefined && forward.marks?.T9!==undefined);
  storageAdapter.insertUxQueryRecords(rows,50000);
  storageAdapter.insertUxQueryRecords(rows,50000);
  assert.equal(storageAdapter.readUxQueryRecords(Date.now()-60000).length,3,'terminal insert must be idempotent');
  const trend=storageAdapter.readUxTrend(24);
  assert.equal(trend.reduce((n,row)=>n+Number(row.recognized),0),3,'rollup must not double count');
  assert.equal(storageAdapter.addUxFeedback(success.traceId,'slow'),true);
  assert.equal(storageAdapter.addUxFeedback(success.traceId,'slow'),true);
  assert.equal(storageAdapter.addUxFeedback(success.traceId,'arbitrary user text'),false);
  assert.equal(storageAdapter.addUxFeedback(randomUUID(),'slow'),false);
  assert.equal(Number(storageAdapter.getUxFeedback(Date.now()-60000)[0]?.count),1);
  const interrupted={...success,traceId:randomUUID(),outcome:'pending' as const,durationMs:0};
  storageAdapter.insertUxQueryRecords([interrupted],50000);
  storageAdapter.initializeUxQueryStore();
  assert.equal(storageAdapter.readUxQueryRecords(Date.now()-60000).find(r=>r.traceId===interrupted.traceId)?.outcome,'interrupted');
  const overview=await getUxOverview(24);
  assert.equal(overview.recognized,4);
  assert.equal(overview.success,2);
  assert.equal(overview.pending,0);
  assert.equal(overview.feedback.length,1);
  assert.equal(overview.trend.reduce((n,row)=>n+Number(row.recognized),0),4);
  assert.ok(renderUxPage().includes('/api/ux/overview'));
  const baseline=Array.from({length:25},(_,i)=>({...success,traceId:randomUUID(),durationMs:1000+i}));
  const degraded=baseline.map((row,i)=>({...row,traceId:randomUUID(),durationMs:5000+i,outcome:i<8?'no_reply' as const:'success' as const}));
  const issues=detectUxIssues(degraded,baseline);
  assert.ok(issues.some(issue=>issue.kind==='reply_regression'));
  assert.ok(issues.some(issue=>issue.kind==='latency_regression'));
  assert.ok(issues.some(issue=>issue.kind==='unconfirmed_replies'));
  assert.equal(detectUxIssues(degraded.slice(0,3),baseline).length,0);
  console.log('UX real queue, SQLite, trend, feedback and incident integration passed');
} finally {
  releaseFirst();
  pluginState.clearSelfRecallTimers();
  configStateService.setConfig(originalConfig as any);
  contextStateService.setActions(originalActions);
  storageAdapter.close();
  contextStateService.setDataDir(originalDataDir);
  initializeUxIdentity('');
  fs.rmSync(tempDir,{recursive:true,force:true});
}
