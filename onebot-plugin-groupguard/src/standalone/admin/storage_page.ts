export function renderStoragePage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>GroupGuard 数据存储管理</title>
<style>
.storage-wrap{max-width:1180px;margin:0 auto;padding:22px;color:var(--gg-text,#e5e7eb)}
.storage-head{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;margin-bottom:18px}
.storage-head h1{font-size:23px;margin:0 0 7px}
.storage-muted{color:var(--gg-muted,#94a3b8);font-size:13px;line-height:1.6}
.storage-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin:14px 0}
.storage-card{background:var(--gg-card,#172033);border:1px solid var(--gg-border,#334155);border-radius:13px;padding:15px;min-width:0}
.storage-card .k{font-size:12px;color:var(--gg-muted,#94a3b8)}
.storage-card .v{font-size:23px;font-weight:700;margin:7px 0;overflow-wrap:anywhere}
.storage-card .d{font-size:11px;color:var(--gg-muted,#94a3b8)}
.storage-section{background:var(--gg-card,#172033);border:1px solid var(--gg-border,#334155);border-radius:13px;padding:16px;margin:14px 0}
.storage-section h2{font-size:17px;margin:0 0 12px}
.storage-toolbar{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.storage-btn{border:0;border-radius:9px;padding:9px 13px;background:#2563eb;color:white;font-weight:600;cursor:pointer}
.storage-btn.secondary{background:#334155}
.storage-btn.danger{background:#b91c1c}
.storage-btn:disabled{opacity:.45;cursor:not-allowed}
.storage-table-wrap{overflow:auto}
.storage-table{width:100%;border-collapse:collapse;min-width:520px}
.storage-table th,.storage-table td{padding:9px 10px;text-align:left;border-bottom:1px solid var(--gg-border,#334155);font-size:13px}
.storage-table th{color:#93c5fd;font-weight:600}
.storage-pill{display:inline-block;padding:3px 8px;border-radius:999px;background:#334155;font-size:11px}
.storage-ok{color:#86efac}.storage-warn{color:#fbbf24}.storage-error{color:#fca5a5}
.storage-notice{padding:12px;border-radius:10px;background:rgba(37,99,235,.12);border:1px solid rgba(59,130,246,.3);font-size:13px;line-height:1.6}
.storage-history{display:grid;gap:8px}
.storage-history-item{padding:10px;border:1px solid var(--gg-border,#334155);border-radius:9px;font-size:12px}
.storage-actions{display:flex;gap:8px;flex-wrap:wrap}
@media(max-width:600px){.storage-wrap{padding:14px}.storage-card .v{font-size:19px}.storage-head h1{font-size:20px}}
</style>
</head>
<body>
<main class="storage-wrap">
  <header class="storage-head">
    <div><h1>数据生命周期与存储管理</h1><div class="storage-muted">查看实际磁盘、SQLite、持久化文件和备份占用。首次升级只扫描，不会自动删除历史数据。</div></div>
    <div class="storage-actions"><button class="storage-btn secondary" id="storageRefresh">刷新扫描</button><button class="storage-btn secondary" id="storagePreview">重新预览清理</button></div>
  </header>
  <div id="storageNotice" class="storage-notice">正在读取存储资产…</div>
  <div id="storageMetrics" class="storage-grid"></div>
  <section class="storage-section">
    <h2>SQLite 数据库状态</h2>
    <div id="storageDbSummary" class="storage-muted">等待扫描</div>
    <div class="storage-table-wrap"><table class="storage-table"><thead><tr><th>数据表</th><th>记录数</th><th>分类</th></tr></thead><tbody id="storageTables"></tbody></table></div>
  </section>
  <section class="storage-section">
    <h2>清理预览</h2>
    <div class="storage-notice">仅治理明确设定保留期限的审计、发送、队列、玩法历史及体验观测数据。群配置、授权、积分、签到、邀请关系、风控名单和未完成任务均受保护。SQLite 删除后产生的空闲页可供后续写入复用；在线维护不执行阻塞式 VACUUM。</div>
    <div id="storagePreviewSummary" class="storage-muted" style="margin:12px 0">尚未生成预览</div>
    <div class="storage-table-wrap"><table class="storage-table"><thead><tr><th>数据表</th><th>当前记录</th><th>预计清理</th><th>策略</th></tr></thead><tbody id="storagePreviewRows"></tbody></table></div>
    <div id="storageBackupPreview" class="storage-muted" style="margin-top:12px"></div>
    <div class="storage-toolbar">
      <button class="storage-btn danger" id="storageRun" disabled>执行预览中的安全清理</button>
      <button class="storage-btn secondary" id="storageBackup">创建一致性备份快照</button>
      <button class="storage-btn secondary" id="storageAuto">启用自动维护</button>
    </div>
    <div class="storage-muted">自动维护默认关闭。启用后每 6 小时执行一次固定保留策略；首次安装不会未经确认清理旧数据。</div>
  </section>
  <section class="storage-section">
    <h2>维护历史</h2>
    <div id="storageHistory" class="storage-history storage-muted">暂无维护记录</div>
  </section>
</main>
<script>
(function(){
  var overview=null,preview=null;
  var $=function(id){return document.getElementById(id)};
  function bytes(value){var n=Math.max(0,Number(value)||0);if(n<1024)return n+' B';var u=['KB','MB','GB','TB'];var i=-1;do{n/=1024;i++}while(n>=1024&&i<u.length-1);return n.toFixed(1)+' '+u[i]}
  function esc(value){return String(value??'').replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  async function request(url,options){var response=await fetch(url,Object.assign({credentials:'same-origin',headers:{'content-type':'application/json'}},options||{}));var body=await response.json();if(!response.ok||body.ok===false)throw new Error(body.error||('HTTP '+response.status));return body}
  function metric(label,value,desc){return '<div class="storage-card"><div class="k">'+esc(label)+'</div><div class="v">'+esc(value)+'</div><div class="d">'+esc(desc||'')+'</div></div>'}
  function renderOverview(data){
    overview=data;
    var disk=data.disk||{},dataDisk=disk.data||{},backupDisk=disk.backups||{},assets=data.assets||{},db=data.database||{},sqlite=db.database||{};
    $('storageMetrics').innerHTML=[
      metric('磁盘可用空间',dataDisk.available?bytes(dataDisk.availableBytes):'不可读取',dataDisk.available?'GroupGuard 数据目录所在分区':'需要检查文件系统权限'),
      metric('数据目录占用',bytes(assets.data?.totalBytes),String(assets.data?.fileCount||0)+' 个文件'),
      metric('备份目录占用',bytes(assets.backups?.totalBytes),String(assets.backups?.fileCount||0)+' 个文件'),
      metric('SQLite 数据库',bytes(sqlite.dbBytes),String(Object.keys(db.tableCounts||{}).length)+' 张数据表'),
      metric('WAL 文件',bytes(sqlite.walBytes),'共享写前日志'),
      metric('可复用空闲页',bytes(sqlite.reclaimableBytes),String(sqlite.freePages||0)+' / '+String(sqlite.pageCount||0)+' 页')
    ].join('');
    $('storageDbSummary').innerHTML='数据库模式：<b>'+esc(sqlite.journalMode||'未知')+'</b> · 页面大小：'+bytes(sqlite.pageSize)+' · WAL 大小限制：'+bytes(sqlite.journalSizeLimit)+' · SHM：'+bytes(sqlite.shmBytes)+' · 数据库文件：'+esc(db.dbPath||'');
    var protectedTables=new Set((data.policy?.protectedBusinessData)||[]);
    $('storageTables').innerHTML=Object.entries(db.tableCounts||{}).sort(function(a,b){return b[1]-a[1]}).map(function(row){return '<tr><td>'+esc(row[0])+'</td><td>'+Number(row[1]||0).toLocaleString()+'</td><td>'+(protectedTables.has(row[0])?'<span class="storage-pill storage-ok">业务保护</span>':'<span class="storage-pill">历史 / 系统</span>')+'</td></tr>'}).join('')||'<tr><td colspan="3">没有数据表统计</td></tr>';
    $('storageAuto').textContent=data.automaticMaintenanceEnabled?'关闭自动维护':'启用自动维护';
    $('storageAuto').dataset.enabled=data.automaticMaintenanceEnabled?'1':'0';
    $('storageHistory').innerHTML=(data.history||[]).map(function(item){return '<div class="storage-history-item"><b>'+esc(item.status||'unknown')+'</b> · '+esc(new Date(Number(item.completedAt||0)).toLocaleString())+'<br>清理 '+Number(item.database?.totalDeletedRows||0).toLocaleString()+' 条记录 · 备份淘汰 '+Number(item.backups?.removedCount||0)+' 个</div>'}).join('')||'暂无维护记录';
    var diskWarn=dataDisk.available&&(dataDisk.usedPercent>=90||dataDisk.availableBytes<512*1024*1024);var scanWarn=Boolean(assets.data?.truncated||assets.backups?.truncated||Number(preview.backups?.sizeBudgetDisabledCount||0)>0);
    $('storageNotice').innerHTML='扫描时间：'+esc(new Date(data.generatedAt).toLocaleString())+' · 自动维护：'+(data.automaticMaintenanceEnabled?'<span class="storage-ok">已启用</span>':'<span class="storage-warn">未启用</span>')+(diskWarn?' · <span class="storage-error">磁盘空间紧张，请优先检查可用空间</span>':'')+(scanWarn?' · <span class="storage-warn">目录扫描达到安全上限，容量统计为下界</span>':'');
  }
  function renderPreview(data){
    preview=data;
    var db=data.database||{},items=db.items||[];
    $('storagePreviewSummary').textContent='预计删除 '+Number(db.totalPlannedDeleteRows||0).toLocaleString()+' 条历史记录；历史入群回答脱敏 '+Number(db.privacyRedactionRows||0).toLocaleString()+' 条；已完成任务 '+Number((db.terminalTasks?.self_recall_tasks||0)+(db.terminalTasks?.recall_tasks||0)).toLocaleString()+' 条。所有删除仅在点击执行后发生。';
    $('storagePreviewRows').innerHTML=items.map(function(item){return '<tr><td>'+esc(item.table)+'</td><td>'+Number(item.totalRows||0).toLocaleString()+'</td><td>'+Number(item.plannedDeleteRows||0).toLocaleString()+'</td><td>'+Number(item.maxAgeDays||0)+' 天 / '+Number(item.maxRows||0).toLocaleString()+' 条</td></tr>'}).join('')||'<tr><td colspan="4">没有需要清理的历史记录</td></tr>';
    var backups=data.backups||{};
    $('storageBackupPreview').textContent='备份轮换：发现 '+Number(backups.candidateCount||0)+' 个可淘汰快照，预计释放 '+bytes(backups.candidateBytes||0)+'。'+(Number(backups.sizeScanTruncatedCount||0)>0?' 有 '+Number(backups.sizeScanTruncatedCount)+' 个备份目录无法完整计量，容量预算已停用，仍只按期限/数量判断。':'')+' 未知命名、损坏隔离副本及其他目录不会自动删除。Docker/NapCat 容器日志由宿主机日志策略管理，不在插件清理范围内。';
    $('storageRun').disabled=!(Number(db.totalPlannedDeleteRows||0)>0||Number(db.privacyRedactionRows||0)>0||Number(backups.candidateCount||0)>0);
  }
  async function load(){try{var result=await request('/api/storage/overview');renderOverview(result);var plan=await request('/api/storage/preview');renderPreview(plan)}catch(error){$('storageNotice').textContent='存储信息读取失败：'+String(error.message||error)}}
  async function post(payload){return request('/api/storage/maintenance',{method:'POST',body:JSON.stringify(payload)})}
  $('storageRefresh').addEventListener('click',load);
  $('storagePreview').addEventListener('click',async function(){try{renderPreview(await request('/api/storage/preview'));}catch(error){$('storageNotice').textContent=String(error.message||error)}});
  $('storageRun').addEventListener('click',async function(){if(!preview)return;this.disabled=true;try{var result=await post({action:'run',confirmed:true});$('storageNotice').textContent='维护完成：清理 '+Number(result.database?.totalDeletedRows||0)+' 条历史记录，淘汰 '+Number(result.backups?.removedCount||0)+' 个备份；脱敏 '+Number(result.database?.joinLogPrivacyRedacted||0)+' 条旧入群记录。';await load()}catch(error){$('storageNotice').textContent='维护失败：'+String(error.message||error);this.disabled=false}});
  $('storageAuto').addEventListener('click',async function(){try{await post({action:this.dataset.enabled==='1'?'disable':'enable'});await load()}catch(error){$('storageNotice').textContent='自动维护设置失败：'+String(error.message||error)}});
  $('storageBackup').addEventListener('click',async function(){this.disabled=true;try{var result=await request('/api/backups/snapshot',{method:'POST',body:'{}'});$('storageNotice').textContent='一致性快照已创建，包含 SQLite 完整性校验。文件数：'+(result.copied||[]).length;await load()}catch(error){$('storageNotice').textContent='快照创建失败：'+String(error.message||error)}finally{this.disabled=false}});
  load();
})();
</script>
</body>
</html>`;
}
