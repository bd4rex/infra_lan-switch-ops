'use strict';
const $=id=>document.getElementById(id);
const vm={data:null,nodes:new Map(),adj:new Map(),selected:null,page:0,limit:12,loading:false,readFailed:false};
const statusNames={complete:'已读取',partial:'部分取得',limited:'达到本轮上限','empty-or-unsupported':'空表或设备未提供',unavailable:'未取得',deferred:'已让行','no-keys':'没有可核对的身份键',historical:'历史留存'};
const when=v=>v?String(v).replace('T',' ').replace(/([+-]\d\d:\d\d|Z)$/,''):'未取得';
const make=(tag,txt,cls)=>{const n=document.createElement(tag);if(txt!==undefined)n.textContent=txt;if(cls)n.className=cls;return n;};
function jump(id){
  if(!vm.nodes.has(id))return;
  vm.selected=id;
  const url=new URL(location.href);url.searchParams.set('device',id);history.replaceState(null,'',url);
  renderList();renderObject();
}
function deviceLink(id){const n=vm.nodes.get(id);const b=make('button',n?n.name:'未登记对象','drill');b.type='button';b.addEventListener('click',()=>jump(id));return b;}
function liveWindow(){
  if(!vm.data||vm.readFailed||!['completed','partial'].includes(vm.data.attempt?.status))return false;
  const age=Date.now()-Date.parse(vm.data.finishedAt||vm.data.observedAt);
  return Number.isFinite(age)&&age>=-60000&&age<=65*60000;
}
function fresh(e){return !!e.current&&liveWindow();}
function accepted(e){return fresh(e)||$('history').checked;}
function compareName(a,b){return a.localeCompare(b,'zh-CN',{numeric:true});}
function byCategory(n){return n.category==='登记外设'?0:n.category==='邻居发现'?1:2;}
function listRows(){
  const category=$('category').value, importance=$('importance').value, q=$('search').value.trim().toLocaleLowerCase();
  return [...vm.nodes.values()].filter(n=>{
    if(category==='other'&&n.category==='基础设备')return false;
    if(category!=='all'&&category!=='other'&&category!==n.category)return false;
    if(importance&&importance!==n.importance)return false;
    if(!$('history').checked&&n.category==='邻居发现'&&(n.status==='historical'||!liveWindow()))return false;
    if(!q)return true;
    if([n.name,n.address,n.vendor,n.role].some(v=>String(v||'').toLocaleLowerCase().includes(q)))return true;
    return (vm.adj.get(n.id)||[]).some(e=>accepted(e)&&[e.aPort,e.bPort].some(v=>(v||'').toLowerCase().includes(q)));
  }).sort((a,b)=>byCategory(a)-byCategory(b)||compareName(a.name,b.name)||compareName(a.id,b.id));
}
function renderList(){
  const rows=listRows(),pages=Math.max(1,Math.ceil(rows.length/vm.limit));
  vm.page=Math.max(0,Math.min(vm.page,pages-1));const root=$('list');root.replaceChildren();
  for(const n of rows.slice(vm.page*vm.limit,(vm.page+1)*vm.limit)){
    const b=make('button',undefined,'pick'+(vm.selected===n.id?' active':''));b.type='button';b.setAttribute('aria-pressed',String(vm.selected===n.id));
    b.append(make('strong',n.name),make('small',n.role+' · '+n.category));b.addEventListener('click',()=>jump(n.id));root.append(b);
  }
  if(!rows.length)root.append(make('p','没有符合筛选条件的设备。'));
  $('pages').textContent=rows.length+' 个对象 · '+(vm.page+1)+' / '+pages+' 页';
  $('previous').disabled=vm.page===0;$('next').disabled=vm.page>=pages-1;
}
function parentEdges(id){
  return (vm.adj.get(id)||[]).filter(e=>fresh(e)&&(
    e.kind==='fdb' ? e.b===id&&e.candidate : (e.upper==='a'&&e.b===id)||(e.upper==='b'&&e.a===id)
  ));
}
function peer(id,e){return e.a===id?e.b:e.a;}
function direction(id,e){
  if(e.kind==='fdb'){
    if(!e.candidate)return e.a===id?'从此口方向可见':'转发观察点';
    return e.a===id?'下游接入口候选':'上游接入口候选';
  }
  if(e.upper==='peer')return '同层邻居';
  if(e.upper==='unknown')return '邻居 · 层级待确认';
  return e[e.upper]===id?'下层邻居':'上层邻居';
}
function renderPaths(id){
  const root=$('paths');root.replaceChildren();const found=[];let clipped=false;
  // Each route walks only evidenced upstream edges, preserving parallel uplinks and ambiguity.
  function visit(at,nodes,edges){
    if(found.length>=6){clipped=true;return;}
    const choices=parentEdges(at).filter(e=>!nodes.includes(peer(at,e)));
    if(!choices.length||nodes.length>=7){if(edges.length)found.push({nodes,edges});return;}
    for(const e of choices)visit(peer(at,e),[...nodes,peer(at,e)],[...edges,e]);
  }
  visit(id,[id],[]);
  if(!found.length){
    const flow=(vm.adj.get(id)||[]).filter(e=>fresh(e)&&e.kind==='fdb'&&e.b===id);
    const observed=new Set(flow.map(e=>e.a)), limits=[];
    for(const e of flow){
      const hops=e.via||[];
      if(!hops.length)limits.push([e,null]);
      else for(const next of hops)if(!observed.has(next))limits.push([e,next]);
    }
    if(flow.length){
      root.append(make('p','外设的直属上层待确认。下面列出转发表在本轮可追到的观察边界。'));
      for(const [edge,hop] of limits.slice(0,6)){
        const div=make('div',undefined,'route');div.append(deviceLink(edge.a),make('span',edge.aPort+' →','relation'));
        if(hop)div.append(deviceLink(hop),make('small','该邻居没有同轮可继续追踪的外设学习记录。','subtle'));
        else div.append(make('small','此端口方向可见，下一跳未识别。','subtle'));
        root.append(div);
      }
      if(!limits.length)root.append(make('small','记录落在已知互联之间，末端边界尚未辨明。','subtle'));
      if(limits.length>6)root.append(make('small','先列六个观察边界，其余可在端口表检查。','subtle'));
    }else root.append(make('p',vm.nodes.get(id).tier===0?'已到登记核心层。':'本轮缺少能确定上层方向的证据。已看到的邻居与转发路径列在下表。'));
    return;
  }
  for(const path of found){
    const div=make('div',undefined,'route');
    for(let i=path.nodes.length-1;i>=0;i--){
      div.append(deviceLink(path.nodes[i]));
      if(i){const e=path.edges[i-1];div.append(make('span','→ '+(e.kind==='fdb'?e.confidence:e.confidence==='双方端口互证'?'LLDP 双端':'LLDP 单端')+' →','relation'));}
    }
    root.append(div);
  }
  if(clipped)root.append(make('small','先展示六条路径，可在端口表逐跳查看其余分支。','subtle'));
}
let platformSummary=null;
async function loadPlatformSummary(){
  try{
    const response=await fetch('data/relations/provider-evidence.json',{cache:'no-store'});
    if(!response.ok)return;
    const data=await response.json();
    if(data.schema===1&&Array.isArray(data.devices)){platformSummary=data;showPlatformEvidence();}
  }catch{/* Independent provider data may be unavailable. */}
}
function showPlatformEvidence(){
  const area=$('platformEvidence');if(!area)return;
  area.replaceChildren();const d=platformSummary,id=vm.selected;if(!d||!id)return;
  const seed=d.devices.find(s=>s.nativeId===id),keys=d.registered?.[id]||[];
  if(!seed&&!keys.length)return;
  const link=make('a',seed?'查看该设备的 Netdisco / LibreNMS 对照':'查看该登记外设的跨来源地址记录');
  link.href='provider-evidence.html?device='+encodeURIComponent(id);
  area.append(link,make('small',seed?' · 两平台同键 '+(seed.overlap??'待取')+' 条，观察时刻见明细。':' · 同硬件标识与作用域匹配，末端直连单独核验。'));
}
function renderObject(){
  showPlatformEvidence();
  const n=vm.nodes.get(vm.selected);
  if(!n){
    $('objectName').textContent='暂无设备记录';$('objectMeta').textContent='';$('notice').replaceChildren();$('paths').replaceChildren();$('connections').replaceChildren();$('edgePages').textContent='';return;
  }
  $('objectName').textContent=n.name;$('objectSource').textContent=n.category+' · '+n.role;
  $('objectMeta').textContent=[n.vendor,n.address?'管理地址 '+n.address:'','重要性 '+n.importance+'（'+(n.importanceBasis||'待核')+'）',n.discovery,'最近有效观测 '+when(n.seenAt)].filter(Boolean).join('　·　');
  const all=(vm.adj.get(n.id)||[]).filter(accepted);
  const cand=all.filter(e=>fresh(e)&&e.kind==='fdb'&&e.b===n.id&&e.candidate);
  const count=new Set(cand.map(e=>e.a+'|'+e.aPort)).size;
  const notices=[];
  if(n.identityConflict)notices.push('本轮身份来源有冲突。请核对登记条目和网关回执。');
  if(count)notices.push('已取证范围内有 '+count+' 个接入口候选；终端侧物理直连待确认。');
  if(liveWindow()&&n.category==='登记外设'&&n.status!=='complete')notices.push('本轮未取得该设备自己的 SNMP 应答。');
  if(!all.length)notices.push('当前筛选下，尚无能定位对端及端口的记录。');
  if(!count&&n.category==='登记外设'&&all.some(e=>e.kind==='fdb'&&fresh(e)))notices.push('仅在转发路径上看到此地址，最末接入口仍待确认。');
  $('notice').replaceChildren(...notices.map(s=>make('p',s,'note')));
  renderPaths(n.id);
  const tb=$('connections');tb.replaceChildren();
  all.sort((x,y)=>Number(y.current)-Number(x.current)||Number(!!y.candidate)-Number(!!x.candidate)||Number(y.kind==='lldp')-Number(x.kind==='lldp')||compareName(x.aPort,y.aPort));
  for(const e of all){
    const mine=e.a===n.id,j=peer(n.id,e),row=make('tr');
    const other=make('td');other.append(deviceLink(j),make('small',mine?e.bPort:e.aPort));
    const summary=make('td');summary.append(make('span',e.confidence,'badge'+(e.kind==='fdb'?' warn':'')),make('small',e.methods.join(' · ')));
    const observers=(e.observers||[e.a]).map(i=>vm.nodes.get(i)?.name).filter(Boolean);
    summary.append(make('small','证据源 '+observers.join('、')+(e.kind==='fdb'?' · VLAN '+(e.vlan??'未核'):'')));
    if(e.via?.length){
      const hop=make('small','该口通向 ');for(const id of e.via)hop.append(deviceLink(id));summary.append(hop);
    }
    const date=make('td',when(e.seenAt));date.append(make('small',fresh(e)?'本轮取得':'历史留存'));if(e.alsoAt)date.append(make('small','另一端 '+when(e.alsoAt)));
    row.append(make('td',direction(n.id,e)),make('td',mine?e.aPort:e.bPort),other,summary,date);tb.append(row);
  }
  $('edgePages').textContent=all.length+' 条关系。邻居通告和转发表学习分别计数；观察到同一地址的多个上联不另算终端。';
}
function stats(d){
  const c=d.counts||{},x=$('stats');x.replaceChildren();
  for(const [label,field] of [['登记外设','enrolled'],['被动发现的邻居标识','neighbors'],['双方端口互证的链路','reciprocal'],['有接入口候选的外设','located']]){
    const tile=make('div',undefined,'stat');tile.append(make('span',label),make('b',Number.isInteger(c[field])?String(c[field]):'—'));if(field==='located'&&Number.isInteger(c.fdbVisibleDevices))tile.append(make('small','转发表中可见 '+c.fdbVisibleDevices+' 个登记外设','subtle'));x.append(tile);
  }
}
function renderCoverage(d){
  const c=d.coverage||{},p=d.policy||{};
  $('coverage').textContent='发起方 '+(d.collector||'登记管理服务器')+' · '+(p.job||'扩展发现')+' · '+(p.priority||'P3 例行')+'。本轮 '+(c.sourcesIncomplete??'—')+' 个基础来源取证不完整，'+(c.endpointNoReply??'—')+' 个登记外设未返回自身读数。交换机发送邻居通告并维护转发表；网关提供 ARP 关联。';
  const tb=$('sourceRows');tb.replaceChildren();
  for(const s of d.sources||[]){
    const row=make('tr'),dev=make('td');dev.append(deviceLink(s.id));
    const cell=make('td',statusNames[s.fdb]||s.fdb);if(s.fdbReason)cell.append(make('small',s.fdbReason));
    row.append(dev,make('td',statusNames[s.lldp]||s.lldp),cell,make('td',when(s.observedAt)));tb.append(row);
  }
}
function statusBar(d){
  const a=d.attempt||{};const age=Date.now()-Date.parse(d.finishedAt||d.observedAt);
  const old=!Number.isFinite(age)||age<0||age>65*60000;
  const state={completed:'已完成',partial:'已完成，部分来源缺测',deferred:'已为基础巡检让行',failed:'扩展采集失败'}[a.status]||'等待首轮';
  const status=$('status');status.classList.toggle('warn',old||a.status!=='completed');
  status.textContent='发起方 '+(d.collector||'登记管理服务器')+'　·　扩展任务 '+state+'　·　最近尝试 '+when(a.at)+'　·　数据窗口 '+when(d.observedAt)+' 至 '+when(d.finishedAt)+(old?'　·　待补采':'')+(a.reason?'　·　'+a.reason:'');
}
async function load(){
  if(vm.loading)return;vm.loading=true;$('refresh').disabled=true;
  try{
    const res=await fetch('data/relations/other-devices.json',{cache:'no-store'});if(!res.ok)throw Error('source');
    const d=await res.json();if(d.schema!==1||!Array.isArray(d.nodes)||!Array.isArray(d.edges))throw Error('schema');
    vm.readFailed=false;vm.data=d;vm.nodes=new Map(d.nodes.map(n=>[n.id,n]));vm.adj=new Map();
    for(const e of d.edges){
      if(!vm.nodes.has(e.a)||!vm.nodes.has(e.b))continue;
      for(const id of [e.a,e.b]){if(!vm.adj.has(id))vm.adj.set(id,[]);vm.adj.get(id).push(e);}
    }
    const deep=new URL(location.href).searchParams.get('device');
    if(!vm.nodes.has(vm.selected))vm.selected=vm.nodes.has(deep)?deep:listRows()[0]?.id||null;
    statusBar(d);stats(d);renderList();renderObject();renderCoverage(d);
    void loadPlatformSummary();
  }catch{
    vm.readFailed=true;if(vm.data){renderList();renderObject();}
    $('status').className='status warn';$('status').textContent=vm.data?'刷新未取得有效结果。保留下方上次的数据，采样时间 '+when(vm.data.observedAt)+'。':'尚未取得扩展发现结果。基础巡检可在上方单独查看。';
  }finally{vm.loading=false;$('refresh').disabled=false;}
}
for(const id of ['category','importance','history','search']){
  $(id).addEventListener(id==='search'?'input':'change',()=>{vm.page=0;const rows=listRows();if(!rows.some(n=>n.id===vm.selected))vm.selected=rows[0]?.id||null;renderList();renderObject();});
}
$('previous').addEventListener('click',()=>{vm.page--;renderList();});$('next').addEventListener('click',()=>{vm.page++;renderList();});
$('refresh').addEventListener('click',load);load();setInterval(()=>{if(!document.hidden)load();},60000);
