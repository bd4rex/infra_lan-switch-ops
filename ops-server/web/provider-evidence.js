'use strict';
const ui = (id) => document.getElementById(id);
const state = {
  summary: null,
  rows: [],
  detailFile: null,
  selected: null,
  page: 0,
  perPage: 20,
  busy: false,
  sourcePage: 0,
};
const names = { netdisco: 'Netdisco', librenms: 'LibreNMS' };
const statuses = {
  ok: '完成',
  running: '执行中',
  deferred: '为既有任务让行',
  failed: '取数失败',
  timeout: '超时',
  unverified: '暂无作业回执',
};
const text = (tag, value, cls) => {
  const n = document.createElement(tag);
  if (value !== undefined) n.textContent = String(value);
  if (cls) n.className = cls;
  return n;
};
const num = (v) => (v == null ? '待取' : Number(v).toLocaleString('zh-CN'));
const date = (v) => (v ? String(v).replace('T', ' ').slice(0, 19) : '未取得');
const small = (parent, v) => parent.append(text('small', v));
function option(parent, value, label) {
  const o = text('option', label);
  o.value = value;
  parent.append(o);
}
function anchor(id, title) {
  const a = text('a', title);
  a.href = 'other-devices.html?device=' + encodeURIComponent(id);
  return a;
}
function platformLabel(v) {
  return names[v] || v;
}
function seedMap() {
  return new Map((state.summary?.devices || []).map((s) => [s.key, s]));
}
function renderSources() {
  const d = state.summary,
    m = d.counts || {};
  if(!state.archived)m.nearBoth=state.rows.filter(r=>r.locations.some(l=>l.near)).length;
  ui('metrics').replaceChildren();
  for (const [field, name] of [
    ['keys', '按管理域与 VLAN 去重的地址'],
    ['unmatched', '待识别地址记录'],
    ['nearBoth', state.archived?'归档两源同时段':'当前两源同时段'],
    ['registeredIds', '匹配的登记外设'],
  ]) {
    const c = text('div', undefined, 'stat');
    c.append(text('span', name), text('b', num(m[field])));
    ui('metrics').append(c);
  }
  const eligible=state.rows.filter(r=>r.access).length;
  ui('directionHint').textContent=state.archived ? '归档视图，时间按当轮回执判定。' : '两小时内双源唯一接入方向 '+eligible+' 条，过期或待核 '+Math.max(0,(m.accessHints||0)-eligible)+' 条。双源观测相差不超过 10 分钟，转发方向仍需核实。';
  const tb = ui('sourceRows');
  tb.replaceChildren();
  const nb = ui('neighbors');
  nb.replaceChildren();
  let bad = 0;
  const sourceQuery = ui('sourceQuery').value.trim().toLowerCase();
  const sourceList = d.devices.filter(
    (s) =>
      !sourceQuery ||
      (
        s.display +
        ' ' +
        Object.values(s.sources)
          .map((p) => statuses[p.pollStatus] || p.pollStatus)
          .join(' ') + ' ' + Object.values(s.sources).flatMap((p) => p.omissions || []).join(' ')
      )
        .toLowerCase()
        .includes(sourceQuery),
  );
  const totalPages = Math.max(1, Math.ceil(sourceList.length / 10));
  state.sourcePage = Math.max(0, Math.min(state.sourcePage, totalPages - 1));
  ui('sourcePages').textContent =
    sourceList.length + ' 台来源 · ' + (state.sourcePage + 1) + ' / ' + totalPages + ' 组';
  ui('sourcePrev').disabled = state.sourcePage === 0;
  ui('sourceNext').disabled = state.sourcePage >= totalPages - 1;
  for (const seed of sourceList.slice(state.sourcePage * 10, (state.sourcePage + 1) * 10)) {
    let firstSource = true;
    for (const [id, s] of Object.entries(seed.sources)) {
      const row = text('tr'),
        name = text('td');
      name.append(anchor(seed.nativeId, seed.display));
      const plat = text('td', platformLabel(id));
      small(plat, d.versions?.[id] || '');
      const quality = text('td', s.pollStatus === 'ok' && s.collectionScope === 'interfaces-fdb' ? '接口与 MAC 完成' : statuses[s.pollStatus] || '当前未知');
      for (const omission of s.omissions || []) small(quality, omission);
      small(quality, '观测于 ' + date(s.observedAt));
      if (s.apiIssue) {
        small(quality, 'API ' + s.apiIssue + '，当前待复核');
        bad++;
      }
      if (s.pollStatus !== 'ok') small(quality, '最近尝试 ' + date(s.pollAt));
      const amount = text('td', num(s.raw) + ' / ' + num(s.aligned));
      small(
        amount,
        '接口 ' +
          num(s.ports) +
          (id === 'netdisco' && !s.allLinkRows ? ' · 邻居自动发现已关闭' : ' · 邻居记录 ' + num(s.allLinkRows)),
      );
      if (s.arpRows != null) small(amount, '网关 ARP ' + num(s.arpRows) + ' 条');
      if (s.linkIssue || s.arpIssue) small(amount, '附加表有缺项');
      const compare = text('td', num(seed.overlap) + ' / ' + num(seed.nearOverlap));
      const base = text(
        'td',
        seed.nativeComparable ? num(s.sameAsNative) + ' / ' + num(seed.nativeComparable) : '无可比样本',
      );
      if (seed.nativeUnaligned) small(base, '另有 ' + num(seed.nativeUnaligned) + ' 条本地记录缺少可比字段');
      if (firstSource) {
        name.rowSpan = compare.rowSpan = Object.keys(seed.sources).length;
        name.className = compare.className = 'sharedCell';
        row.append(name);
      }
      row.append(plat, quality, amount);
      if (firstSource) row.append(compare);
      row.append(base);
      tb.append(row);
      firstSource = false;
    }
    for (const n of seed.links || []) {
      const row = text('tr'),
        near = text('td'),
        far = text('td');
      near.append(anchor(seed.nativeId, seed.display));
      small(near, n.port || '接口待核');
      far.append(anchor(n.peerId, '查看目录对端'));
      small(far, n.peerPort || '接口待核');
      const info = text('td', n.method);
      small(info, date(n.at));
      row.append(text('td', platformLabel(n.source)), near, far, info);
      nb.append(row);
    }
  }
  ui('sourceHint').textContent =
    '同一管理域内，按观察设备、VLAN、MAC 和端口核对。Netdisco 节点视图会过滤互联方向，LibreNMS FDB 保留转发记录，原始行数不能直接比大小。地址记录不能直接换算成设备台数。本地取证窗口 ' +
    date(d.snapshotAt) +
    '。';
  bad = d.devices.reduce((n, s) => n + Object.values(s.sources).filter((p) => p.apiIssue).length, 0);
  const late = d.devices.some((seed) =>
    Object.values(seed.sources).some(
      (s) => s.pollStatus !== 'ok' || !s.observedAt || Date.now() - Date.parse(s.observedAt) > 2 * 3600000,
    ),
  );
  ui('status').classList.toggle('warn', !!bad || late);
  const archiveReport = d.campaignReport;
  ui('status').textContent =
    '汇总时间 ' +
    date(d.generatedAt) +
    '　·　' +
    d.devices.length +
    ' 个登记观察设备　·　' +
    (bad
      ? bad + ' 个 API 暂未取得本轮数据'
      : late
        ? '部分来源待补采或已过期，详见各自回执'
        : '两套平台均有有效回执') +
    (d.lastCycle?.status === 'deferred' ? '　·　最近调度已为既有任务让行' : '');
  if (archiveReport) {
    ui('status').textContent =
      '本轮归档 · ' + date(archiveReport.start) + ' 至 ' + date(archiveReport.end) +
      ' · ' + archiveReport.deviceCoverage + ' 台，按各来源时刻核验。';
  }
}
function matches(r) {
  if (
    (ui('binding').value === 'known' && !r.registeredId) ||
    (ui('binding').value === 'unknown' && r.registeredId)
  )
    return false;
  const seed = ui('seed').value,
    prov = ui('platform').value;
  const direction = ui('direction').value;
  const locs = (r.locations || []).filter((l) => {
    if (seed && l.seed !== seed) return false;
    if (prov && !(prov === 'near' ? l.near : Object.hasOwn(l.reports, prov))) return false;
    if(direction==='old')return l.wasHint&&!l.accessHint;
    if (direction === 'unique') return r.locationStatus === '唯一接入口线索' && l.accessHint;
    if (direction === 'edge') return l.accessHint;
    if (direction === 'wireless') return l.attachment === 'wireless';
    if (direction === 'transit') return /互联|共享/.test(l.direction);
    return true;
  });
  if (!locs.length) return false;
  const q = ui('query').value.trim().toLowerCase();
  if (!q) return true;
  return [r.id, r.vendor || '', r.vlan == null ? '' : String(r.vlan), ...locs.flatMap((l) => [l.port, l.accessPoint || ''])].some((v) =>
    String(v).toLowerCase().includes(q),
  );
}
function renderRecords() {
  const list = state.rows.filter(matches),
    pages = Math.max(1, Math.ceil(list.length / state.perPage));
  state.page = Math.min(Math.max(state.page, 0), pages - 1);
  const tb = ui('records');
  tb.replaceChildren();
  const display = list.slice(state.page * state.perPage, (state.page + 1) * state.perPage);
  if (!display.some((x) => x.id === state.selected)) state.selected = display[0]?.id || null;
  for (const r of display) {
    const tr = text('tr');
    if (r.id === state.selected) tr.className = 'chosen';
    const id = text('td');
    const btn = text('button', r.id, 'rowBtn');
    btn.addEventListener('click', () => {
      state.selected = r.id;
      renderRecords();
      ui('selected').scrollIntoView({ block: 'nearest' });
    });
    id.append(btn);
    small(id, r.scope);
    const b = text(
      'td',
      r.identityConflict
        ? '登记冲突'
        : r.registeredId
          ? '已对齐登记标识'
          : r.registeredAddressHint
            ? '登记地址线索'
            : '未对齐登记',
    );
    const src = [...new Set(r.locations.flatMap((v) => Object.keys(v.reports)))].map(platformLabel);
    const tally = text('td', src.join(' / '));
    small(tally,r.access?'当前双源唯一方向':r.locations.some(l=>l.wasHint)?'旧线索待核':r.locations.length+' 个观察位置');
    tr.append(
      id,
      text('td', r.vlan ?? '待核'),
      text('td', r.vendor || '未提供'),
      b,
      tally,
      text('td', date(r.last)),
    );
    tb.append(tr);
  }
  if (!display.length) {
    const r = text('tr'),
      c = text('td', '没有符合筛选条件的地址记录。');
    c.colSpan = 6;
    r.append(c);
    tb.append(r);
  }
  ui('pages').textContent = num(list.length) + ' 个地址记录 · ' + (state.page + 1) + ' / ' + pages + ' 页';
  ui('prev').disabled = state.page === 0;
  ui('next').disabled = state.page >= pages - 1;
  showSelected(display.find((x) => x.id === state.selected));
}
function showSelected(r) {
  const b = ui('selected');
  b.replaceChildren();
  if (!r) return;
  b.append(text('h3', r.id + ' 的观察位置'));
  const back = text('a', '返回筛选区');
  back.href = '#directory';
  b.append(back);
  if (r.registeredId)
    b.append(document.createTextNode('　'), anchor(r.registeredId, '查看已登记外设的本地取证'));
  b.append(
    text(
      'p',
      '试点首见 ' +
        date(r.first) +
        '　·　最近见到 ' +
        date(r.last) +
        '　·　地址线索 ' +
        num(r.ipHints) +
        ' 项。厂商标注来自地址前缀。',
    ),
  );
  const wrap = text('div', undefined, 'scroller'),
    t = text('table'),
    head = text('thead'),
    hr = text('tr');
  for (const v of ['观察设备 / 接口', '端口性质', 'Netdisco 记录时刻', 'LibreNMS 表项时刻', '时间关系'])
    hr.append(text('th', v));
  head.append(hr);
  t.append(head);
  const body = text('tbody'),
    seeds = seedMap();
  for (const l of r.locations) {
    const row = text('tr'),
      ob = text('td'),
      s = seeds.get(l.seed);
    if (s) ob.append(anchor(s.nativeId, s.display));
    small(ob, l.port);
    if (l.attachment === 'wireless') small(ob, 'AP ' + (l.accessPoint || '待解析') + (l.radio ? ' · 射频 ' + l.radio : ''));
    row.append(
      ob,
      text('td', l.direction),
      text('td', date(l.reports.netdisco)),
      text('td', date(l.reports.librenms)),
      text(
        'td',
        !state.archived&&!l.current?'已过期 / 缺测':l.near ? '10 分钟内同口' : Object.keys(l.reports).length === 2 ? '两源时刻或 VLAN 待对齐' : '单方记录',
      ),
    );
    body.append(row);
  }
  t.append(body);
  wrap.append(t);
  b.append(wrap);
}
async function read(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw Error('fetch');
  return r.json();
}
async function accessSummary(){
  const host=ui('accessCoverage');
  host.hidden=false;
  try{
    const feed=await read('api/access?summary=1');
    ui('accessSummary').textContent=AccessModel.quality(feed);
    ui('accessTime').textContent='接入层直接采样 · '+date(feed.generatedAt)+' · 与下方双源记录分别统计。连续同口须两轮一致，未核实直连。';
    const t=text('table'),head=text('tr');
    for(const k of ['设备','采集状态','动态学习条数','观测时间'])head.append(text('th',k));
    t.append(head);
    for(const s of feed.sources||[]){
      const tr=text('tr'),cell=text('td');cell.append(anchor(s.id,s.name));
      tr.append(cell,text('td',s.status==='complete'?'完整':s.reason||'采集不完整'),text('td',num(s.rows)),text('td',date(s.at)));t.append(tr);
    }
    ui('accessDevices').replaceChildren(t);
  }catch{ui('accessSummary').textContent='接入层采样暂不可用';ui('accessDevices').replaceChildren();ui('accessTime').textContent='';}
}
async function refresh() {
  if (state.busy) return;
  state.busy = true;
  ui('refresh').disabled = true;
  try {
    const archived = new URL(location.href).searchParams.get('campaign') === 'last';
    const d = await read(archived ? 'data/relations/campaign-summary.json' : 'data/relations/provider-evidence.json');
    if (
      d.schema !== 1 ||
      !Array.isArray(d.devices) ||
      !/^data\/relations\/providers\/candidates-[a-f0-9]{20}\.json$/.test(d.detailPath)
    )
      throw Error('invalid');
    const detail = d.detailPath === state.detailFile ? { records: state.raw } : await read(d.detailPath);
    if (!Array.isArray(detail.records)) throw Error('invalid');
    if (!state.summary) {
      const params = new URL(location.href).searchParams;
      if (['edge', 'unique', 'transit', 'wireless'].includes(params.get('direction')))
        ui('direction').value = params.get('direction');
      if (params.get('q')) ui('query').value = params.get('q').slice(0, 150);
      if (['known', 'unknown'].includes(params.get('binding'))) ui('binding').value = params.get('binding');
    }
    const chosen = ui('seed').value;
    state.summary = d;
    state.raw=detail.records;
    state.archived=archived;
    state.rows = archived ? detail.records : AccessModel.assess(detail.records,d);
    if(!archived) void accessSummary();
    state.detailFile = d.detailPath;
    ui('seed').replaceChildren();
    option(ui('seed'), '', '全部设备');
    for (const s of d.devices) option(ui('seed'), s.key, s.display);
    ui('seed').value = chosen;
    const deep = new URL(location.href).searchParams.get('device');
    if (deep && !state.hasDeep) {
      const seed = d.devices.find((s) => s.nativeId === deep),
        keyList = d.registered?.[deep];
      if (seed) ui('seed').value = seed.key;
      else if (keyList?.length) ui('query').value = keyList[0];
      state.hasDeep = true;
    }
    renderSources();
    renderRecords();
  } catch {
    ui('status').className = 'status warn';
    ui('status').textContent = state.summary
      ? '未取得新版本，下面保留上次汇总 ' + date(state.summary.generatedAt) + '。'
      : '尚未取得开源来源的有效汇总，当前结果未知。';
  } finally {
    state.busy = false;
    ui('refresh').disabled = false;
  }
}
for (const id of ['query', 'seed', 'platform', 'binding', 'direction'])
  ui(id).addEventListener(id === 'query' ? 'input' : 'change', () => {
    state.page = 0;
    renderRecords();
  });
ui('prev').onclick = () => {
  state.page--;
  renderRecords();
};
ui('next').onclick = () => {
  state.page++;
  renderRecords();
};
ui('refresh').onclick = refresh;
ui('sourceQuery').oninput = () => {
  state.sourcePage = 0;
  renderSources();
};
ui('sourcePrev').onclick = () => {
  state.sourcePage--;
  renderSources();
};
ui('sourceNext').onclick = () => {
  state.sourcePage++;
  renderSources();
};
async function campaignStatus() {
  try {
    const d = await read('data/relations/provider-batch.json');
    if (d.schema !== 1 || !Number.isInteger(d.total)) return;
    ui('campaign').hidden = false;
    ui('campaignTitle').textContent = d.state === 'complete' ? '全网轮次归档' : '全网分批取数';
    ui('campaignProgress').max = d.total;
    ui('campaignProgress').value = d.completed;
    const states = { running: '采集中', waiting: '等待错峰窗口', complete: '本轮取数已结束' };
    ui('campaignStatus').textContent =
      (states[d.state] || d.state) +
      ' · 已处理 ' +
      d.completed +
      ' / ' +
      d.total +
      ' 台 · 两平台成功来源 ' +
      d.sourcesOK +
      ' / ' +
      d.total * 2;
    ui('campaignSummary').textContent =
      '开始 ' +
      date(d.startedAt) +
      ' · 最多并发 ' +
      d.concurrency +
      ' 台 · 累计让行约 ' +
      Math.round(d.waitSeconds / 60) +
      ' 分钟。各来源观测时间分列，分批留存覆盖整个任务时段。';
    if (d.report) {
      const r = d.report;
      ui('campaignSummary').textContent +=
        ' 本轮 MAC 标识 ' + r.uniqueInterfaces + '，新增 ' + r.newInterfaces +
        '。本轮地址记录 ' +
        r.after +
        '，相对开始快照新增 ' +
        r.added +
        '、本轮未再观察到 ' +
        r.absent +
        '。唯一接入口线索 ' +
        r.uniquePorts +
        (r.newInterfacesWithUniquePort == null ? '' : '，其中本轮新增 MAC 标识 ' + r.newInterfacesWithUniquePort + ' 个') +
        '。MAC 标识不等于物理设备台数；物理直连仍按独立证据核验。';
      const link = document.createElement('a');
      link.href = 'provider-evidence.html?campaign=last&direction=unique#directory';
      link.textContent = ' 查看本轮归档的唯一端口线索';
      ui('campaignSummary').append(link);
    }
  } catch {
    /* A one-off campaign is optional. */
  }
}
campaignStatus();
setInterval(()=>{if(!document.hidden&&!state.archived)refresh();},60000);
setInterval(() => {
  if (!document.hidden) campaignStatus();
}, 15000);
refresh();

async function investigationStatus() {
  try {
    const d = await read('data/relations/provider-investigation.json');
    if (d.schema !== 1 || !Array.isArray(d.items)) return;
    ui('investigation').hidden = false;
    ui('investigationSummary').textContent = d.summary;
    ui('investigationScope').textContent = d.scope;
    ui('investigationFindings').replaceChildren(...d.findings.map((v) => text('li', v)));
    const body = ui('investigationRows');
    body.replaceChildren();
    for (const item of d.items) {
      const row = text('tr'), id = text('td'), evidence = text('td');
      const link = text('a', item.id);
      link.href = 'provider-evidence.html?campaign=last&q=' + encodeURIComponent(item.id) + '#directory';
      id.append(link);
      for (const e of item.evidence || []) {
        evidence.append(text('div', e.location));
        small(evidence, e.method + ' · ' + date(e.at));
      }
      if (!item.evidence?.length) evidence.append(text('span', '仍待确认'));
      row.append(id, text('td', item.originalReason), evidence, text('td', item.missing));
      body.append(row);
    }
  } catch { /* A follow-up investigation is optional. */ }
}
investigationStatus();
