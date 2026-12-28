export function renderSalesPage(): string {
  return String.raw`<!doctype html><html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>智能销售托管 · GroupGuard</title>
<style>
#sales{min-width:0;overflow-wrap:anywhere}
#sales .sale-actions,#sales .links{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-block:12px}
@media(max-width:600px){#sales #desk .sale-actions button{width:auto!important;min-width:0!important;padding:7px 10px!important}#sales #desk .sale-actions>b{width:100%}#sales .links{flex-wrap:nowrap;overflow:auto}}
#sales .links{border-bottom:1px solid #8899aa50;padding-bottom:14px}
#sales .links button{flex:none;white-space:nowrap;font-size:13px;padding:7px 11px}
#sales .fields,#sales .numbers{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(235px,100%),1fr));gap:14px;margin-block:16px}
#sales .numbers{grid-template-columns:repeat(auto-fit,minmax(min(155px,100%),1fr))}
#sales .numbers>div{padding:15px;border:1px solid #8496ad55;border-radius:12px;background:#4785e208}
#sales strong{display:block;font-size:23px;margin-top:6px}
#sales label{display:grid;gap:6px;font-size:13px;min-width:0}
#sales input,#sales textarea,#sales select{width:100%;min-width:0}
#sales textarea{min-height:96px;resize:vertical}
#sales .wide{grid-column:1/-1}
#sales .scroll{max-width:100%;overflow:auto}
#sales table{width:100%;text-align:left;border-collapse:collapse}
#sales td,#sales th{border-bottom:1px solid #8295a340;padding:10px;white-space:nowrap}
#sales td{max-width:330px;white-space:normal;min-width:82px}
#sales td:last-child{min-width:125px}
#sales .danger{background:#ae3038;color:white}
#sales small{opacity:.85;line-height:1.65}
#sales #notice:not(:empty){display:block;padding:10px;background:#538ce915;border-radius:8px}
#sales .conflict:not(:empty){padding:12px;border-left:4px solid #c88722;background:#d994151a;border-radius:6px}
#sales .sale-actions label{max-width:100%}
#sales .auth{max-width:430px;margin:7vh auto}
#sales h2,#sales h3{margin:16px 0 10px}
#sales button{cursor:pointer}
</style></head><body><div class="wrap"><div id="sales" class="card"><h2>销售工作台</h2>
<div id="notice" role="status" aria-live="polite"></div><div id="desk"></div></div></div>
<script>
(()=>{
'use strict'
const desk=document.getElementById('desk'),notice=document.getElementById('notice')
const tabs=['营业概览','托管控制','商品管理','卡密库存','订单管理','客户会话','AI 客服','知识库','支付管理','安卓设备','售后与人工处理','营业统计','安全与审计','系统诊断']
const statuses={AWAITING_PAYMENT:'待支付',PAYMENT_PENDING_REVIEW:'待核账',PAID:'已付款',FULFILLING:'发货中',DELIVERED:'已交付',MANUAL_REVIEW:'待人工',EXPIRED:'已过期',CANCELLED:'已取消',REFUNDED:'已退款',AVAILABLE:'可用',DISABLED:'已停用',RESERVED:'已锁定',SOLD:'已售',REVIEW_REQUIRED:'待复核'}
const money=n=>n==null?'—':'¥'+Math.trunc(n/100)+'.'+String(n%100).padStart(2,'0')
const date=n=>n?new Date(n).toLocaleString('zh-CN',{hour12:false}):'—'
const channel=c=>({wechat:'微信',alipay:'支付宝',any:'微信或支付宝'}[c]||c)
let dirty=false,token='',tab=0,busy=false,page=1,query='',status='',sku='',timer
function add(parent,tag,text,cls){
 const n=document.createElement(tag)
 if(text!=null)n.textContent=text
 if(cls)n.className=cls
 parent.append(n);return n
}
const row=p=>add(p,'div','','sale-actions')
async function run(fn){
 if(busy)return
 busy=true;desk.inert=true;notice.textContent='处理中…'
 try{const msg=await fn();notice.textContent=typeof msg==='string'?msg:''}
 catch(e){notice.textContent=e.message||'操作失败';notice.scrollIntoView({block:'nearest'})}
 finally{busy=false;desk.inert=false}
}
function btn(p,label,fn,cls='secondary'){
 const b=add(p,'button',label,cls);b.type='button';b.onclick=()=>run(fn);return b
}
async function api(action,p={}){
 const r=await fetch('/api/sales',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(20000),
 headers:{'content-type':'application/json','X-Sales-Token':token},body:JSON.stringify({action,p})})
 const j=await r.json().catch(()=>({}))
 if(!r.ok||!j.success)throw Error(j.error||j.message||'请求失败，请检查登录状态及销售权限')
 return j.data
}
function form(parent,spec,values={},label,submit){
 const f=add(parent,'form'),fields=add(f,'div','','fields'),read=[]
 f.autocomplete='off'
 for(const [key,name,type='text',required=false] of spec){
  const l=add(fields,'label',name,type==='area'?'wide':'')
  const options=type==='bool'?{true:'是',false:'否'}:typeof type==='object'?type:null
  const n=add(l,options?'select':type==='area'?'textarea':'input')
  let v=values[key]??''
  if(options){for(const [id,t] of Object.entries(options))add(n,'option',t).value=id}
  else if(type==='number'){n.type='number';n.min=0;n.step=1}
  else if(type==='password'){n.type='password';n.autocomplete='new-password';v=''}
  else if(type==='list'){n.placeholder='用逗号分隔';v=Array.isArray(v)?v.join(', '):v}
  else if(type==='datetime-local'){n.type=type;v=v?new Date(v-new Date(v).getTimezoneOffset()*60000).toISOString().slice(0,16):''}
  else if(type!=='area')n.type=type
  if(v!==''||!options)n.value=v
  if(type!=='password')n.name=key;n.required=required
  read.push(p=>{
   const s=n.value.trim()
   if(type==='password'&&!s)return
   p[key]=type==='bool'?s==='true':type==='list'?s.split(/[,，\n]/).map(x=>x.trim()).filter(Boolean):type==='number'?Number(s):type==='datetime-local'?(s?Date.parse(s):0):s
  })
 }
 add(f,'button',label).type='submit'
 f.onsubmit=e=>{e.preventDefault();const p={};read.forEach(r=>r(p));run(()=>submit(p))}
 return f
}
function table(p,labels,rows,render,actions){
 if(!rows.length){add(p,'p','暂无符合条件的记录');return}
 const t=add(add(p,'div','','scroll'),'table'),h=add(add(t,'thead'),'tr'),body=add(t,'tbody')
 for(const x of labels.concat(actions?['操作']:[]))add(h,'th',x)
 rows.forEach(x=>{const tr=add(body,'tr');render(x).forEach(v=>add(tr,'td',v??'—'));if(actions)actions(row(add(tr,'td')),x)})
}
function numbers(p,data){
 const grid=add(p,'div','','numbers')
 for(const [label,v] of Object.entries(data))add(add(grid,'div',label),'strong',v??'—')
}
desk.addEventListener('input',e=>{if(token&&e.target.closest('form')&&e.target.name!=='q'&&e.target.name!=='status')dirty=true})
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue=''}})
function discard(){return !dirty||confirm('当前编辑尚未保存，确定离开？')}
function lock(){
 dirty=false
 clearTimeout(timer);token='';query=status=sku='';page=1;tab=0
 desk.replaceChildren();notice.textContent=''
 const p=add(desk,'div','','auth')
 add(p,'h2','进入销售工作台')
 add(p,'small','仅限销售管理员。口令只在本页使用，离开页面后需重新输入。')
 form(p,[['secret','销售管理口令','password',true]],{},'解锁工作台',async v=>{
 token=v.secret
 try{await show()}catch(e){lock();throw e}
 })
}
window.addEventListener('pagehide',lock)
async function change(action,p,confirmText){
 if(confirmText&&!confirm(confirmText))return
 const result=await api(action,p);await show();return result?.status==='PAYMENT_PENDING_REVIEW'?'尚未核销，请复核账单和订单时间':'操作已保存'
}
function pager(p,rows){
 const bar=row(p)
 btn(bar,'上一页',()=>{page--;return show()}).disabled=page<=1
 add(bar,'span','第 '+page+' 页')
 btn(bar,'下一页',()=>{page++;return show()}).disabled=rows.length<30
}
async function show(){
 clearTimeout(timer);timer=setTimeout(lock,10*60*1000)
 const state=await api('state'),c=state.config,h=state.health,s=state.stats
 const host=document.createElement('div'),head=row(host)
 add(head,'b',!state.enabled?'○ 已停止接待':state.accepting?'● 正在接待':!h.qq?'○ QQ 离线':'◷ 等待接待时段')
 btn(head,state.enabled?'停止接待':'开启托管',()=>change(state.enabled?'stop':'start',{},state.enabled?'停止新接待？已付款订单仍将履约。':'确认开始对符合规则的真实客户自动接待？'),'primary')
 btn(head,'紧急停止',()=>change('emergency',{},'立即停止接待？已付款订单仍会履约，请及时人工核对待处理订单。'),'danger')
 btn(head,'刷新',()=>discard()&&show());btn(head,'锁定',lock)
 const links=add(host,'div','','links')
 tabs.forEach((t,i)=>btn(links,t,()=>{if(!discard())return;tab=i;page=1;query=status='';return show()},tab===i?'primary':'secondary'))
 const p=add(host,'div')
 add(p,'h2',tabs[tab])
 const save=v=>change('save',v,'确认更新当前实例配置？')
 const diagnostic=()=>numbers(p,{'QQ 连接':h.qq?'在线':'离线','二合一码文件':h.qr?'可用':'未就绪','收款助手':h.device?'在线':'离线','AI 上次请求':h.ai?'成功':'未成功或未调用','数据存储':h.storage?'可用':'未就绪','DeepSeek 密钥':h.key?'已配置':'未配置'})
 if(tab===0||tab===11){
  const r=await api('report',{since:state.since})
  add(p,'small','本次开始时间 '+date(state.since)+' · 仅计入已核实的成交')
  numbers(p,{'今日营业额':money(r.today),'本次营业额':money(r.session),'累计成交':money(r.total),'待人工客户':s.pending})
  if(tab===0){if(!state.enabled&&state.summary)add(p,'p','停止时营业额 '+money(state.summary.session)+' · 结束于 '+date(state.summary.end));add(p,'h3','运行检查');diagnostic()}
  else{
   numbers(p,{'咨询人数':s.customers,'订单总数':r.created,'已成交':r.paid,'已取消':r.cancelled,'订单转化率':r.created?(r.paid/r.created*100).toFixed(1)+'%':'—','已交付':r.delivered,'交付率':r.paid?(r.delivered/r.paid*100).toFixed(1)+'%':'—','异常订单':r.review,'今日 AI 请求':s.calls,'今日 Token 用量':s.tokens,'预算预留（Token）':s.reserved})
   add(p,'h3','测试成交')
   add(p,'small','测试订单单独统计，不计入正式营业额。')
   numbers(p,{'测试成交单数':r.testPaid,'测试成交金额':money(r.testAmount)})
   add(p,'h3','正式商品销量')
   table(p,['商品','销量','销售额'],r.sales,x=>[x.sku,x.qty,money(x.amount)])
  }
  const products=await api('products')
  add(p,'h3','库存预警')
  table(p,['商品','剩余','预警线'],products.filter(x=>x.stock<=x.threshold),x=>[x.name,x.stock,x.threshold])
 }
 if(tab===1){
  add(p,'small','名单留空表示不限。群内仅响应明确提及，订单和卡密通过私聊处理。')
  form(p,[['scope','接待范围',{private:'仅私聊',group:'仅群聊',both:'私聊和群聊'}],['strategy','接待策略',{strict:'精准销售意图',loose:'宽松',history:'历史客户',keywords:'关键词'}],['keywords','关键词','list'],['users','指定 QQ','list'],['groups','指定群','list'],['exclude','排除 QQ','list'],['until','结束时间','datetime-local'],['minutes','临时托管分钟数（填写后覆盖结束时间）','number'],['from','每日开始','time'],['to','每日结束','time'],['retention','保留天数','number',true]],c,'保存策略',v=>{if(v.minutes)v.until=Date.now()+v.minutes*60000;delete v.minutes;return save(v)})
 }

 if(tab===2||tab===7){
  const product=tab===2,data=await api(product?'products':'knowledge')
  const normalize=q=>String(q||'').normalize('NFKC').toLowerCase().replace(/\s+/gu,'').replace(/[。.!?]+$/u,'')
  const phrases=x=>[...new Set([x.question,...(x.aliases||[])].map(normalize).filter(Boolean))]
  const index=new Map()
  if(!product)for(const x of data)for(const q of phrases(x)){
   if(!index.has(q))index.set(q,[])
   index.get(q).push(x)
  }
  const clashes=x=>phrases(x).filter(q=>index.get(q)?.some(other=>other.id!==x.id))
  const conflicts=[...index].filter(([,items])=>items.length>1)
  const editor=add(p,'details')
  const caption=add(editor,'summary',product?'新增商品':'新增知识')
  const box=add(editor,'div')
  function edit(x){
   box.replaceChildren()
   const spec=product?[
    ['id','商品 ID','text',true],['name','名称','text',true],['category','分类'],['aliases','别名','list'],['price','标准售价（分）','number',true],['minPrice','最低价（分，留空同售价）','number'],['negotiable','允许议价','bool'],['discount','每单最大优惠（分）','number'],['suffixMin','每单加价下限（分）','number'],['suffixMax','每单加价上限（分）','number'],['duration','使用期限'],['platform','适用平台'],['image','商品图片地址','url'],['download','下载地址','url'],['parts','套餐内商品 ID（单品留空）','list'],['limit','每人限购数量（0 不限）','number'],['threshold','库存预警线','number'],['enabled','上架销售','bool'],['test','测试商品（单独统计）','bool'],['description','商品描述','area'],['intro','AI 可见介绍','area'],['tutorial','安装教程','area'],['usage','使用说明','area'],['afterSale','售后政策','area'],['template','发货模板，使用 {cards} 插入卡密','area']
   ]:[['title','标题','text',true],['question','标准问题','text',true],['aliases','相似问题','list'],['sku','关联商品 ID'],['category','分类'],['source','来源'],['version','适用版本'],['priority','优先级','number'],['enabled','审核通过并启用','bool'],['answer','标准答案','area',true]]
   const f=form(box,spec,{test:false,suffixMin:0,suffixMax:0,...x},'保存',v=>{
    if(product){
     v.channels=Array.from(f.querySelectorAll('input[value=wechat]:checked,input[value=alipay]:checked')).map(i=>i.value)
     if(!v.channels.length)throw Error('请至少选择一种付款方式')
     if(!f.elements.namedItem('minPrice').value)v.minPrice=v.price
     if(v.suffixMin>v.suffixMax||v.suffixMax>99||v.suffixMax&&v.discount)throw Error('加价上下限须为 0～99 分，下限不超过上限，不能同时设优惠')
     if(v.price<=0||v.minPrice<=0||v.minPrice>v.price||v.discount>v.price-v.minPrice)throw Error('请检查售价、最低价和优惠范围')
    }else if(x.id)v.id=x.id
    if(product&&v.test)return change('product',v,'确认保存为测试商品？订单金额将单独统计。请仅使用测试库存。')
    return change(product?'product':'article',v,v.enabled?'确认启用并向客户提供此内容？':'确认保存此内容？')
   })
   if(product){
    if(x.id)f.querySelector('input').readOnly=true
    const fields=f.querySelector('.fields')
    const preview=add(fields,'div','','wide')
    add(preview,'small','每单只调整一次。售价 2500 分，加价 1～99 分，单件应付 25.01～25.99 元。加价与优惠二选一，均填 0 为固定价。')
    f.elements.namedItem('suffixMax').parentElement.after(preview)
    const range=add(preview,'p')
    for(const k of ['suffixMin','suffixMax'])f.elements.namedItem(k).max=99
    const update=()=>{
     const n=k=>Number(f.elements.namedItem(k).value)
     const price=n('price'),lo=n('suffixMin'),hi=n('suffixMax'),off=n('discount')
     range.textContent=lo>hi||hi>99||hi&&off||off>price-(n('minPrice')||price)?'请检查加价或优惠范围':price?'单件应付 '+money(price+lo-off)+' ～ '+money(price+hi)+'，两件合计 '+money(price*2+lo-off)+' ～ '+money(price*2+hi):''
    }
    f.addEventListener('input',update);update()
    const channels=row(f.querySelector('.fields'))
    for(const c of ['wechat','alipay']){
     const box=add(add(channels,'label',channel(c)),'input')
     box.type='checkbox';box.checked=x.channels.includes(c);box.value=c
    }
   }
   if(!product){
    const warning=add(box,'p','','conflict')
    warning.setAttribute('role','status');f.before(warning)
    const check=()=>{
     const terms=clashes({id:x.id,question:f.elements.namedItem('question').value,aliases:f.elements.namedItem('aliases').value.split(/[,，\n]/)})
     const matches=new Set(terms.flatMap(q=>index.get(q)).filter(item=>item.id!==x.id))
     warning.textContent=matches.size?'问法冲突 · '+[...matches].slice(0,6).map(item=>item.title||item.question).join('、')+'。请核对已有答案，避免重复启用。':''
    }
    f.addEventListener('input',check);check()
   }
   if(x.id)btn(f,'取消编辑',()=>{dirty=false;reset();editor.open=false})
  }
  function reset(){caption.textContent=product?'新增商品':'新增知识';edit({channels:['wechat','alipay'],enabled:false,negotiable:false,template:'{cards}'})}
  reset()
  if(!product){
   const dl=add(p,'details');add(dl,'summary','导入销售问答')
   add(dl,'small','仅导入已脱敏销售问答，每行用制表符分隔问题和答案，审核后方可启用。')
   form(dl,[['text','问答文本','area',true]],{},'提交待审核',async v=>{const result=await api('learn',v);await show();return '新增 '+result.added+' 条候选知识'})
  }
  const search=add(row(p),'input');search.type='search';search.placeholder=product?'搜索商品 ID、名称或别名':'搜索标准问题、相似问题、标题或商品'
  let conflictFilter
  if(!product){
   const line=row(p)
   add(line,'small',conflicts.length?'发现 '+conflicts.length+' 个跨条目重复问法，包含待审核知识。':'未发现跨条目重复问法。')
   if(conflicts.length){
    conflictFilter=add(add(line,'label','查找问法冲突'),'select')
    add(conflictFilter,'option','全部知识').value=''
    add(conflictFilter,'option','仅显示冲突条目').value='all'
    conflicts.forEach(([q,items],i)=>{add(conflictFilter,'option',q+' · '+items.length+' 条').value=String(i)})
    conflictFilter.onchange=()=>{page=1;search.value='';list()}
   }
  }
  const grid=add(p,'div')
  function list(){
   grid.replaceChildren()
   const filter=conflictFilter?.value
   const source=!filter?data:filter==='all'?data.filter(x=>clashes(x).length):conflicts[Number(filter)][1]
   const needle=normalize(search.value)
   const rows=needle?source.filter(x=>[x.id,x.name,x.title,x.question,...(x.aliases||[]),x.sku].some(v=>normalize(v).includes(needle))):source
   table(grid,product?['编号','名称','售价','库存','状态']:['标题','问题','相似问题','重复问法','商品','审核'],rows.slice((page-1)*30,page*30),x=>product?[x.id,(x.test?'【测试商品】':'')+x.name,money(x.price)+(x.suffixMax?'（每单加 '+x.suffixMin+'～'+x.suffixMax+' 分）':x.discount?'（最多减 '+x.discount+' 分）':''),x.stock,x.enabled?'在售':'下架']:[x.title,x.question,x.aliases.join('、')||'—',clashes(x).join('、')||'—',x.sku,x.enabled?'已启用':'未启用'],(bar,x)=>{
    btn(bar,'编辑',()=>{if(!discard())return;caption.textContent=product?'编辑商品':'审核知识';edit(x);editor.open=true;editor.scrollIntoView()})
    if(product)btn(bar,'库存',()=>{sku=x.id;tab=3;page=1;return show()})
   })
   const b=row(grid)
   btn(b,'上一页',()=>{page--;list()}).disabled=page<=1
   add(b,'span','第 '+page+' 页 · 共 '+rows.length+' 条')
   btn(b,'下一页',()=>{page++;list()}).disabled=rows.length<=page*30
  }
  search.oninput=()=>{page=1;list()};list()
 }
 if(tab===3){
  const products=(await api('products')).filter(x=>!x.parts?.length)
  if(!products.length)add(p,'p','请先创建独立商品。')
  else{
   const select=add(row(p),'select')
   products.forEach(x=>add(select,'option',x.name+' · '+x.id).value=x.id)
   if(products.some(x=>x.id===sku))select.value=sku
   sku=select.value
   select.onchange=()=>run(()=>{sku=select.value;page=1;return show()})
   const file=add(p,'input');file.type='file';file.accept='.txt'
   const input=add(add(p,'label','粘贴卡密，每行一张，或选择 UTF-8 TXT 文件'),'textarea')
   input.autocomplete='off';input.spellcheck=false
   const info=add(p,'small')
   const actions=row(p)
   btn(actions,'预览导入',async()=>{
    submit.disabled=true
    const r=await api('preview',{sku,text:input.value})
    info.textContent='可导入 '+r.added+' 张 · 重复 '+r.duplicates+' 张 · 错误行 '+(r.errors.join(', ')||'无')
    submit.disabled=!r.added||!!r.errors.length
   })
   const submit=btn(actions,'确认入库',()=>change('import',{sku,text:input.value},'确认导入当前商品库存？'),'primary')
   submit.disabled=true
   input.oninput=()=>{submit.disabled=true;info.textContent=''}
   file.onchange=()=>run(async()=>{
    input.value='';input.oninput()
    const f=file.files[0];if(!f)return
    if(!/\.txt$/i.test(f.name)||f.size>512*1024)throw Error('仅支持 512 KB 以内的 TXT 文件')
    input.value=new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer())
   })
   const cards=await api('cards',{sku,page})
   table(p,['记录编号','批次','状态'],cards,x=>[x.id,x.batch,statuses[x.status]||x.status],(b,x)=>{if(x.status==='AVAILABLE')btn(b,'停用',()=>change('disable',{id:x.id},'停用该卡密？'))})
   pager(p,cards)
  }
 }
 if(tab===4||tab===10){
  const filters={'':'所有状态',...statuses}
  for(const k of ['AVAILABLE','DISABLED','RESERVED','SOLD','REVIEW_REQUIRED'])delete filters[k]
  form(p,[['q','完整订单号、商品 ID 或客户 QQ'],['status','订单状态',filters]],{q:query,status},'筛选订单',v=>{query=v.q;status=v.status;page=1;return show()})
  const orders=await api('orders',{page,q:query,status})
  const reconciliation=add(p,'div')
  table(p,['订单号 / 时间','客户 QQ','商品','应付','渠道','进度','备注 / 原因'],orders,x=>[x.id+' · '+date(x.created),x.user,(x.test?'【测试订单】':'')+x.name+' × '+x.qty,money(x.amount)+(x.amount===x.standard?'':'（原价 '+money(x.standard)+(x.amount>x.standard?' 加 ':' 减 ')+money(Math.abs(x.amount-x.standard))+'）'),x.paidChannel?'实收 · '+channel(x.paidChannel):channel(x.channel),statuses[x.status]||x.status,[x.note,x.reason].filter(Boolean).join(' / ')],(b,x)=>{
   const id=x.id
   if(['AWAITING_PAYMENT','PAYMENT_PENDING_REVIEW'].includes(x.status)){
    btn(b,'核账',()=>{
     if(!discard())return
     dirty=false;reconciliation.replaceChildren()
     add(reconciliation,'h3','核对到账 · '+(x.test?'【测试订单】':'')+x.name+' × '+x.qty)
     add(reconciliation,'p',id+' · 客户 '+x.user+' · 应付 '+money(x.amount))
     add(reconciliation,'small','请根据官方账单选择实际收款渠道，并填写流水号与实收金额。通知和聊天截图不能证明到账。')
     const methods=x.channel==='any'?{'':'请选择实际收款渠道',wechat:'微信',alipay:'支付宝'}:{[x.channel]:channel(x.channel)}
     const verify=form(reconciliation,[['channel','实际收款渠道',methods,true],['reference','账单流水号','text',true],['amount','实收金额（分）','number',true]],{},'确认到账',v=>{
      if(!v.reference||!['wechat','alipay'].includes(v.channel))throw Error('请核对收款渠道和流水号')
      if(v.amount!==x.amount)throw Error('金额不符，无法确认')
      return change('confirm',{id,...v},(x.test?'确认测试订单 ':'确认订单 ')+id+' 已通过'+channel(v.channel)+'实际收到 '+money(x.amount)+'？确认后将安排发货。')
     })
     btn(verify,'取消核账',()=>{dirty=false;reconciliation.replaceChildren()})
     reconciliation.scrollIntoView({block:'nearest'})
    })
    btn(b,'释放',()=>change('reject',{id},'已核实未到账并释放库存？'),'danger')
   }
   if(['MANUAL_REVIEW','DELIVERED'].includes(x.status))btn(b,'重发',()=>change('resend',{id},'确认向原客户重发同一卡密？'))
   if(['DELIVERED','MANUAL_REVIEW','PAID'].includes(x.status))btn(b,'登记退款',()=>change('refund',{id},'请确认线下退款已完成，此操作只登记退款状态。'),'danger')
   btn(b,'备注',()=>{const note=prompt('管理员备注',x.note||'');if(note!=null)return change('note',{id,note})})
  })
  pager(p,orders)
 }
 if(tab===5||tab===10){
  add(p,'h3',tab===5?'接待记录':'待人工处理')
  const sessions=await api('sessions')
  const draft=add(p,'div')
  table(p,['客户 QQ','最近活动','接待状态','待办','未解问题'],sessions.filter(x=>tab===5||x.pending||x.question),x=>[x.user,date(x.updated),x.pending?'等待人工处理':x.pausedUntil===-1?'永久暂停':x.pausedUntil>Date.now()?'暂停至 '+date(x.pausedUntil):'按策略接待',x.reason,x.question],(b,x)=>{
   if(x.question)btn(b,'整理答复',()=>{
    if(!discard())return
    draft.replaceChildren()
    dirty=false
    add(draft,'h3','待审核问答')
    add(draft,'p',x.question)
    add(draft,'small','请去除卡密、账号和私人信息。提交后仅生成待审核知识，不会直接发送给客户。')
    const editor=form(draft,[['answer','答复备注','area',true]],{},'提交待审核',async v=>{
     if(!v.answer||v.answer.length>500)throw Error('请填写 1 至 500 字的答复备注')
     await api('draft',{user:x.user,question:x.question,answer:v.answer})
     await show()
     return '已提交，请前往知识库审核后启用'
    })
    btn(editor,'取消',()=>{if(discard()){dirty=false;draft.replaceChildren()}})
    draft.scrollIntoView({block:'nearest'})
   })
   const pause=pausedUntil=>change('pause',{user:x.user,pausedUntil},pausedUntil===-1?'永久暂停此客户？':undefined)
   btn(b,'接管',()=>{const n=prompt('暂停接待分钟数','60');if(n==null)return;if(!/^\d{1,6}$/.test(n)||+n<=0)throw Error('请输入有效时长');return pause(Date.now()+Number(n)*60000)})
   btn(b,'恢复',()=>pause(0));btn(b,'永久暂停',()=>pause(-1))
  })
 }
 if(tab===6){
  numbers(p,{'今日 AI 请求':s.calls,'今日 Token 用量':s.tokens,'预算预留（Token）':s.reserved})
  add(p,'small','启用后，系统会将脱敏后的客户问题和候选答案标签发送至 DeepSeek。请先确认可共享的内容。预算预留与已统计用量分开显示。')
  form(p,[['ai','启用 DeepSeek','bool'],['endpoint','API 地址','url',true],['model','模型','text',true],['apiKey','密钥，留空保留','password'],['style','回复风格',{'简洁':'简洁','亲切':'亲切'}],['timeout','请求超时（秒）','number',true],['daily','每日调用上限','number',true],['perUser','单客户限额','number',true],['tokenBudget','Token 预算','number',true]],c,'保存客服配置',save)
 }
 if(tab===8){
  add(p,'small','通知自动发货适用于全部商品。配对手机的收款通知在有效期内唯一匹配渠道与金额即发货，不验证官方流水和付款人，存在误报和同额错配风险。异常单请核对官方账单。')
  numbers(p,{'二合一码文件':h.qr?'可用':'未就绪'})
  add(p,'small','开启后，指定微信、指定支付宝和任选渠道的订单都会私聊发送二合一码。指定渠道时仅匹配该渠道。图片不可用时仅发送文字收款指引。文件状态以本次实例启动时的校验结果为准。')
  form(p,[['sendQr','自动发送二合一码','bool'],['mode','核验方式',{MANUAL:'人工核账',ASSISTED:'通知辅助核账',NOTICE_AUTO:'通知自动发货（全部商品）'}],['wechat','微信收款指引','area'],['alipay','支付宝收款指引','area']],{...c,sendQr:c.sendQr===true},'保存收款设置',save)
  table(p,['时间','渠道','金额','事件编号','关联订单','状态'],await api('payments'),x=>[date(x.time),channel(x.channel),money(x.amount),x.eventId,x.orderId,statuses[x.status]||x.status])
 }
 if(tab===9){
  const d=await api('device.status')
  numbers(p,{'接收服务':d.listening?'监听中':d.configured?'未启动':'未配置','设备配对':d.paired?'已配对':'未配对','心跳':d.online?'在线':'离线','最后在线':date(d.lastSeen)})
  add(p,'p',d.error||d.address)
  if(d.listening&&!d.paired)btn(p,'生成一次性配对码',async()=>{
   const {code,expiresAt}=await api('device.pair')
   prompt('仅在本人设备使用，过期时间 '+date(expiresAt),code)
  })
  if(d.paired)btn(p,'撤销设备',()=>change('device.revoke',{},'撤销后，原设备将不能再上报通知。'),'danger')
 }
 if(tab===12)table(p,['时间','操作','对象'],await api('audit'),x=>[date(x.time),x.action,x.target])
 if(tab===13){diagnostic();add(p,'small','数据更新于 '+date(Date.now())+'，点击刷新重新检查。')}
 if(token){dirty=false;desk.replaceChildren(host)}
}
lock()
})()
</script></body></html>`
}
