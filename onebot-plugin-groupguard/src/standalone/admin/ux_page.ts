import { detectUxIssues } from '../../services/query_ux_analysis';
import { storageAdapter } from '../../storage_adapter';
import { flushQueryRecords, queryObservationHealth, summarizeQueryRecords } from '../../services/query_delivery_observability';
import { getBuildInfo } from '../../build_info';

export function saveUxFeedback(traceId: string, category: string): boolean { return storageAdapter.addUxFeedback(traceId,category); }

export async function getUxOverview(hours: number) {
  await flushQueryRecords();
  const windowHours = [24,168,720].includes(hours) ? hours : 24;
  const now=Date.now();
  const since=now-windowHours*3600000;
  const rows = storageAdapter.readUxQueryRecords(since,50000,now+1);
  const previous=windowHours===720?[]:storageAdapter.readUxQueryRecords(since-windowHours*3600000,25000,since);
  const summary = summarizeQueryRecords(rows);
  return {
    schemaVersion: 1, windowHours, build: getBuildInfo().commit_sha,
    health: queryObservationHealth(),
    ...summary,
    issues: detectUxIssues(rows,previous),
    comparisonSampleLimited: previous.length>=25000 || windowHours===720,
    trend: storageAdapter.readUxTrend(windowHours),
    feedback: storageAdapter.getUxFeedback(Date.now() - windowHours*3600000),
    recent: rows.filter(row => row.outcome !== 'success' && row.outcome !== 'pending').slice(0, 100),
    recentSuccess: rows.filter(row=>row.outcome==='success').slice(0,50),
    historyLimitReached: rows.length >= queryObservationHealth().maxRows
  };
}

export function renderUxPage(): string {
  return String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GroupGuard 用户体验</title>
<style>
body{font-family:system-ui,sans-serif;margin:0}.wrap{max-width:1200px;margin:auto;padding:20px}.card{margin:12px 0;padding:16px;border:1px solid #94a3b8;border-radius:12px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}.metric{padding:12px;border:1px solid #94a3b8;border-radius:9px}.metric strong{display:block;font-size:26px;margin-top:6px}.scroll{overflow:auto}table{width:100%;border-collapse:collapse}td,th{padding:8px;text-align:left;border-bottom:1px solid #94a3b855}td{overflow-wrap:anywhere}button{padding:8px 12px}pre{white-space:pre-wrap;word-break:break-word}.hint{opacity:.8}
</style></head><body><div class="wrap">
<div class="top"><div><h1>用户体验</h1><p>仅显示当前节点采集的匿名查询记录，不代表用户阅读或满意。</p></div><a href="/">返回控制台</a></div>
<section class="card"><h2>时间范围</h2><div><button data-ux-hours="24">24 小时</button> <button data-ux-hours="168">7 天</button> <button data-ux-hours="720">30 天</button></div><p id="uxNotice" role="status">正在读取数据</p><div class="grid" id="uxMetrics"></div></section>
<section class="card"><h2>历史使用趋势</h2><p class="hint">已结束请求的 UTC 小时/日聚合；当前时间桶尚未结束。</p><div id="uxTrend" class="scroll"></div></section>
<section class="card"><h2>查询结果分布</h2><div id="uxOutcomes"></div></section>
<section class="card"><h2>指令表现</h2><div class="scroll"><table><thead><tr><th>指令</th><th>识别</th><th>受理</th><th>有效回复确认率</th><th>P95</th></tr></thead><tbody id="uxCommands"></tbody></table></div></section>
<section class="card"><h2>匿名群级分析</h2><div class="scroll"><table><thead><tr><th>匿名群</th><th>识别</th><th>受理</th><th>确认率</th><th>P95</th></tr></thead><tbody id="uxGroups"></tbody></table></div></section>
<section class="card"><h2>构建版本对比</h2><div class="scroll"><table><thead><tr><th>提交</th><th>识别</th><th>受理</th><th>确认率</th><th>P95</th></tr></thead><tbody id="uxVersions"></tbody></table></div></section>
<section class="card"><h2>阶段平均耗时</h2><p class="hint">仅计算存在该阶段的样本；重复阶段累计，不将平均值相加当成端到端耗时。</p><div id="uxStages"></div></section>
<section class="card"><h2>自动问题发现</h2><p class="hint">本地统计规则生成候选开发任务；阶段相关性并非根因证明。低样本不告警。</p><div id="uxIssues"></div><button id="uxExport">导出匿名分析与候选任务 JSON</button></section>
<section class="card"><h2>近期请求</h2><button id="uxFailedOnly">异常 / 未确认</button> <button id="uxSuccessOnly">已确认</button><div class="scroll"><table><thead><tr><th>时间</th><th>指令</th><th>结果</th><th>耗时</th><th>链路</th></tr></thead><tbody id="uxRecent"></tbody></table></div><pre id="uxDetail"></pre><p>管理员体验标记：</p><select id="uxFeedbackCategory"><option value="slow">太慢</option><option value="missing">无回复</option><option value="incorrect">结果不准确</option><option value="format">显示异常</option><option value="other">其他</option></select><button id="uxFeedbackButton" disabled>标记当前请求</button><p id="uxFeedbackStatus"></p><div id="uxFeedbackCounts"></div></section>
</div><script>
(function(){
var sequence=0,selectedTrace='',lastData=null,labels={success:'有效回复确认',error_replied:'业务失败已回复',rejected:'拒绝',delivery_failed:'交付失败',no_reply:'未确认回复',unknown:'未知',interrupted:'中断',recognition:'识别',admission:'受理',query_queue:'查询排队',api:'API往返',payload:'载荷处理',send_queue:'发送排队',risk_delay:'风控延迟',token_wait:'令牌等待',onebot:'OneBot动作'};
function el(id){return document.getElementById(id)}
function node(tag,value){var n=document.createElement(tag);n.textContent=String(value);return n}
function ms(value){return value==null?'无数据':(value/1000).toFixed(2)+'s'}
function pct(value){return value==null?'无数据':(value*100).toFixed(1)+'%'}
function row(body,values){var tr=document.createElement('tr');values.forEach(function(v){tr.appendChild(node('td',v))});body.appendChild(tr);return tr}
function metric(label,value){var div=node('div',label);div.className='metric';div.appendChild(node('strong',value));el('uxMetrics').appendChild(div)}
async function load(hours){var seq=++sequence;selectedTrace='';lastData=null;el('uxFeedbackButton').disabled=true;el('uxNotice').textContent='正在读取 '+hours+' 小时数据';['uxMetrics','uxOutcomes','uxCommands','uxStages','uxRecent','uxDetail','uxGroups','uxVersions','uxTrend','uxFeedbackCounts','uxIssues'].forEach(function(id){el(id).replaceChildren()});try{
var response=await fetch('/api/ux/overview?hours='+hours,{credentials:'same-origin',cache:'no-store'});if(!response.ok)throw Error('HTTP '+response.status);var data=await response.json();if(seq!==sequence)return;lastData=data;
el('uxNotice').textContent='当前构建 '+data.build+'；样本 '+data.recognized+'；观测丢失 '+data.health.lostSinceStart+'（本次启动）'+(data.historyLimitReached?'；历史达到保留上限':'')+(data.recognized===0?'；无数据':'');
metric('执行中',data.pending);metric('重复事件（本次启动）',data.health.duplicateEvents);metric('识别指令',data.recognized);metric('受理查询',data.admitted);metric('有效回复确认率',pct(data.replyRate));metric('P50端到端',ms(data.p50));metric('P95端到端',ms(data.p95));metric('P99端到端',ms(data.p99));metric('未知',data.unknown);metric('未确认回复',data.counts.no_reply||0);
Object.entries(data.counts).forEach(function(x){el('uxOutcomes').appendChild(node('p',(labels[x[0]]||x[0])+'：'+x[1]))});
data.commands.forEach(function(c){row(el('uxCommands'),[c.commandId,c.recognized,c.admitted,pct(c.replyRate),ms(c.p95)])});
data.groups.forEach(function(g){row(el('uxGroups'),[g.id.slice(0,12),g.recognized,g.admitted,pct(g.replyRate),ms(g.p95)])});data.versions.forEach(function(g){row(el('uxVersions'),[g.id.slice(0,12),g.recognized,g.admitted,pct(g.replyRate),ms(g.p95)])});
data.stages.forEach(function(s){el('uxStages').appendChild(node('p',(labels[s.stage]||s.stage)+'：'+ms(s.averageMs)+'（'+s.samples+' 样本）'))});
data.trend.forEach(function(t){el('uxTrend').appendChild(node('p',new Date(t.bucket_ms).toISOString().slice(0,16)+' UTC：'+t.recognized+' 次 / 受理 '+t.admitted+' / 确认 '+t.success))});data.feedback.forEach(function(f){el('uxFeedbackCounts').appendChild(node('p',f.category+'：'+f.count))});
data.issues.forEach(function(issue){var item=document.createElement('div');item.className='metric';item.appendChild(node('strong',issue.priority+' '+issue.commandId+' / '+issue.kind));item.appendChild(node('p','影响 '+issue.affected+' / '+issue.sampleCount+'；参考样本 '+issue.baselineCount+'；候选阶段 '+(issue.suggestedStage||'未知')));item.appendChild(node('p',issue.acceptance));el('uxIssues').appendChild(item)});if(!data.issues.length)el('uxIssues').textContent='暂无满足阈值的问题（不代表服务完全正常）';
showRecent(data.recent);
}catch(error){if(seq===sequence)el('uxNotice').textContent='读取失败：'+String(error)}}
function showRecent(records){selectedTrace='';el('uxFeedbackButton').disabled=true;el('uxRecent').replaceChildren();el('uxDetail').replaceChildren();records.forEach(function(r){var tr=row(el('uxRecent'),[new Date(r.startedAt).toLocaleString(),r.commandId,labels[r.outcome]||r.outcome,ms(r.durationMs)]);var td=document.createElement('td'),b=node('button','详情');b.onclick=function(){selectedTrace=r.traceId;el('uxDetail').textContent=JSON.stringify(r,null,2);el('uxFeedbackButton').disabled=false};td.appendChild(b);tr.appendChild(td)})}
el('uxFailedOnly').onclick=function(){if(lastData)showRecent(lastData.recent)};
el('uxSuccessOnly').onclick=function(){if(lastData)showRecent(lastData.recentSuccess)};
el('uxExport').onclick=function(){if(!lastData)return;var url=URL.createObjectURL(new Blob([JSON.stringify(lastData,null,2)],{type:'application/json'}));var a=document.createElement('a');a.href=url;a.download='groupguard-ux-'+Date.now()+'.json';a.click();setTimeout(function(){URL.revokeObjectURL(url)},1000)};
el('uxFeedbackButton').onclick=async function(){if(!selectedTrace)return;try{var resp=await fetch('/api/ux/feedback',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({traceId:selectedTrace,category:el('uxFeedbackCategory').value})});if(!resp.ok)throw Error('HTTP '+resp.status);el('uxFeedbackStatus').textContent='已标记（同类标记去重）'}catch(e){el('uxFeedbackStatus').textContent='标记失败：'+String(e)}};
document.querySelectorAll('[data-ux-hours]').forEach(function(b){b.addEventListener('click',function(){load(Number(b.dataset.uxHours))})});load(24)
})();
</script></body></html>`;
}
