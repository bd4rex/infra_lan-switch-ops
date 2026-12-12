"use strict";
const M = OpsModel,
  $ = (id) => document.getElementById(id);
const esc = (v) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const num = (v) => (M.finite(v) ? v.toLocaleString("zh-CN") : "—");
const date = (v) =>
  v
    ? String(v)
        .replace("T", " ")
        .replace(/(Z|[+-]\d\d:\d\d)$/, "")
    : "未取得";
const ago = (v) =>
  Number.isFinite(M.age(v))
    ? Math.max(0, Math.floor(M.age(v))) + " 分钟前"
    : "时间未知";
const rate = (v) =>
  !M.finite(v)
    ? "未取得"
    : v >= 1e9
      ? (v / 1e9).toFixed(2) + " Gbps"
      : v >= 1e6
        ? (v / 1e6).toFixed(2) + " Mbps"
        : v >= 1e3
          ? (v / 1e3).toFixed(1) + " Kbps"
          : Math.round(v) + " bps";
const badge = (s, t = "muted") => `<span class="badge ${t}">${esc(s)}</span>`;
const displayName = (n) => {
  const id = vm.current?.devices?.find((x) => x.n === n)?.id;
  return (
    vm.saved?.nodes?.find((x) => (id ? x.id === id : x.sourceName === n))
      ?.name || n
  );
};
const dev = (n) =>
  `<button class="link-button" data-device="${esc(n)}" title="${esc(n)}">${esc(displayName(n))}</button>`;
const vm = {
  index: null,
  current: null,
  previous: null,
  earlier: null,
  events: [],
  rollup: null,
  relations: null,
  telemetry: null,
  wireless: null,
  saved: null,
  busy: false,
  failed: false,
  optional: {},
  cache: new Map(),
  eventLimit: 60,
  historyLimit: 48,
  drawer: null,
  compareToken: 0,
};
const quality = (value) =>
  ({
    complete: "本表已读取",
    partial: "部分取得",
    unavailable: "本轮未取得",
    deferred: "本轮已让行",
    "empty-or-unsupported": "空表或设备不支持",
    limited: "达到采集上限",
  })[value] || value;
const views = {
  overview: ["值班概览", "先看关键链路、无线和设备健康，再定位变化。"],
  topology: ["网络拓扑", "现场确认的结构保持固定；在线状态和流量独立更新。"],
  devices: ["设备状态", "找到设备，查看本轮变化、端口和硬件信息。"],
  events: ["事件记录", "连续两轮仅代表当时的观察，不等于当前故障仍在持续。"],
  compare: ["快照对比", "比较同一设备的两个时间点，识别变化与计数重置。"],
  history: ["历史记录", "回看持续保存的巡检结果。"],
  about: ["判读说明", "理解采集覆盖、时间和证据边界。"],
};
function rows() {
  const p = M.deviceLookup(vm.previous?.devices),
    o = M.deviceLookup(vm.earlier?.devices),
    nodes = M.deviceLookup(vm.relations?.nodes);
  return (vm.current?.devices || []).map((b) => ({
    b,
    a: p(b.id, b.n),
    node: nodes(b.id, b.n),
    st: M.state(
      b,
      p(b.id, b.n),
      o(b.id, b.n),
      vm.failed ? null : vm.current,
      vm.previous,
      vm.earlier,
    ),
  }));
}
function reason(r) {
  if (r.st.key === "unknown") return "保留上次采样，请先核对采集";
  if (r.st.key === "online")
    return r.b.quality === "partial"
      ? "端口读表不完整，待取得可比样本"
      : "等待同范围的相邻有效样本";
  if (r.st.key === "offline") return "本轮未获得设备应答";
  if (r.st.key === "recovered") return "上轮不可达，本轮恢复应答";
  return (
    r.st.reasons
      .map(
        (k) =>
          ({
            restart: "运行时间与采样间隔不符，疑似重启",
            err: `新增错误 入 ${num(M.delta(r.a, r.b, "err_in"))} / 出 ${num(M.delta(r.a, r.b, "err_out"))}`,
            portdown: `活跃端口 ${num(r.a?.port_up)} → ${num(r.b.port_up)}`,
            reset: "计数回落，需核对重置",
          })[k],
      )
      .join("；") || "未观察到新变化"
  );
}
function advice(r) {
  return r.st.key === "offline"
    ? "先查上联、供电与相邻设备"
    : r.st.reasons.includes("err")
      ? "查看端口增量与对端"
      : r.st.reasons.includes("portdown")
        ? "核对端口用途与终端开关机"
        : "查看采样依据";
}
async function json(path) {
  const r = await fetch(path, {
    cache: "no-store",
    signal: AbortSignal.timeout(18000),
  });
  if (!r.ok) throw Error("HTTP " + r.status);
  return r.json();
}
function path(r) {
  const p = r?.p || "history/" + r?.file;
  if (!/^history\/\d{8}\/snap-(?:\d{8}-)?\d{6}\.json$/.test(p))
    throw Error("快照路径无效");
  return p;
}
async function snap(r) {
  const p = path(r);
  if (vm.cache.has(p)) return vm.cache.get(p);
  const d = await json("data/" + p);
  if (!Array.isArray(d.devices) || d.ts !== r.ts)
    throw Error("快照与索引不一致");
  vm.cache.set(p, d);
  if (vm.cache.size > 24) vm.cache.delete(vm.cache.keys().next().value);
  return d;
}
function notice(s, t = "warn") {
  $("loadNotice").hidden = !s;
  $("loadNotice").className = "status " + t;
  $("loadNotice").textContent = s;
}
async function refresh() {
  if (vm.busy) return;
  vm.busy = true;
  $("refresh").disabled = true;
  $("refreshStatus").textContent = "正在更新…";
  try {
    const readFeed = await M.feeds();
    const paths = {
        index: "data/index.json",
        events: "data/events.json",
        health: "data/health.json",
        rollup: "data/rollup.json",
        relations: "data/relations/other-devices.json",
        telemetry: "api/summary",
        wireless: "data/wireless.json",
        saved: "api/topology",
      },
      entries = Object.entries(paths),
      results = await Promise.allSettled(entries.map(([, p]) => readFeed(p))),
      d = {};
    entries.forEach(([k], i) => {
      vm.optional[k] = results[i].status !== "fulfilled";
      if (!vm.optional[k]) d[k] = results[i].value;
    });
    if (!d.index?.snapshots?.length) throw Error("暂未取得有效快照索引");
    d.index.snapshots.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const samples = await Promise.all(
      d.index.snapshots
        .slice(-3)
        .map((row, i, rows) =>
          i === rows.length - 1 ? snap(row) : snap(row).catch(() => null),
        ),
    );
    const gap = samples.some((x) => !x);
    vm.index = d.index;
    vm.current = samples.at(-1);
    vm.previous = samples.at(-2) || null;
    vm.earlier = samples.at(-3) || null;
    vm.failed = false;
    for (const k of ["rollup", "relations", "telemetry", "wireless", "saved"])
      if (d[k]) vm[k] = d[k];
    if (d.events) vm.events = d.events.events || [];
    const missing = [
      "events",
      "relations",
      "telemetry",
      "wireless",
      "saved",
      "health",
    ].filter((k) => vm.optional[k]);
    const alarm =
      d.health?.ok === 0 &&
      (M.fresh(d.health.ts) || d.health.ts === vm.current.ts);
    notice(
      (gap ? "历史快照缺失，暂停缺口区间比较。 " : "") +
        (alarm
          ? "基础巡检告警 · " +
            (d.health.reason || "在线设备低于阈值") +
            " · 连续 " +
            (d.health.fail || 1) +
            " 轮。 "
          : "") +
        (missing.length
          ? "部分来源未取得：" +
            missing
              .map(
                (k) =>
                  ({
                    events: "事件",
                    health: "巡检告警",
                    saved: "保存的拓扑",
                    relations: "连接关系",
                    telemetry: "详细指标",
                    wireless: "无线",
                  })[k],
              )
              .join("、") +
            "。保留原采样时间，缺测不表示正常。"
          : ""),
      alarm ? "error" : "warn",
    );
    render();
    $("refreshStatus").textContent = "基础巡检 " + ago(vm.current.ts);
  } catch (e) {
    vm.failed = true;
    notice(
      "更新失败：" +
        e.message +
        "。" +
        (vm.current ? "下方保留上次结果，当前状态待核。" : "请稍后重试。"),
      "error",
    );
    if (vm.current) render();
    else
      $("attention").innerHTML =
        '<div class="empty">暂未取得巡检结果，请重新读取。</div>';
    $("refreshStatus").textContent = "读取失败";
  } finally {
    vm.busy = false;
    $("refresh").disabled = false;
  }
}
function render() {
  overview();
  devices();
  events();
  historyView();
  compareOptions();
  void compare();
  window.OpsTopology?.update({
    relations: vm.optional.relations ? null : vm.relations,
    telemetry: vm.optional.telemetry ? null : vm.telemetry,
    current: vm.failed ? null : vm.current,
    saved: vm.saved,
    onSaved: (d) => (vm.saved = d),
    onFast: (value) => {
      if (vm.fast !== value) {
        vm.fast = value;
        priorities();
      }
    },
  });
  // An open detail view is an explicitly timestamped snapshot; do not erase user filters or charts.
}
function overview() {
  const all = rows(),
    prior = all.filter((r) => ["offline", "persistent"].includes(r.st.key)),
    changed = all.filter((r) => ["change", "recovered"].includes(r.st.key)),
    fresh = M.fresh(vm.current.ts) && !vm.failed,
    c = vm.current.counts || vm.index.snapshots.at(-1),
    tiles = [
      [
        "本轮在线设备",
        fresh ? num(c.online) : "—",
        " / " + num(c.total),
        fresh ? "应答表示管理面可达" : "采样过期或读取失败",
        fresh ? "good" : "warning",
        "",
      ],
      [
        "优先核查",
        num(prior.length),
        " 台",
        "不可达与持续变化分开判读",
        prior.length ? "danger" : "",
        "attention",
      ],
      [
        "本轮变化",
        num(changed.length),
        " 台",
        "含恢复应答与单次变化",
        changed.length ? "warning" : "",
        "change",
      ],
      [
        "基础采样",
        ago(vm.current.ts),
        "",
        date(vm.current.ts),
        fresh ? "" : "warning",
        "unknown",
      ],
    ];
  $("metrics").innerHTML = tiles
    .map(
      ([l, v, u, h, t, f]) =>
        `<button class="metric ${t}" data-state="${f}"><span class="metric-label">${l}</span><span class="metric-value"${l === "基础采样" ? ' style="font-size:22px"' : ""}>${v}<small>${u}</small></span><span class="metric-caption">${h}</span></button>`,
    )
    .join("");
  $("attention").innerHTML =
    all
      .filter((r) => r.st.rank >= 2)
      .sort((a, b) => b.st.rank - a.st.rank)
      .slice(0, 5)
      .map(
        (r) =>
          `<div class="attention-item">${badge(r.st.label, r.st.tone)}<div class="attention-name">${dev(r.b.n)}<small>${esc(r.b.area || r.node?.role || "区域未登记")}</small></div><div class="attention-observation"><span>${esc(reason(r))}</span>${advice(r)}</div><button class="quiet-button" data-device="${esc(r.b.n)}">查看</button></div>`,
      )
      .join("") ||
    `<div class="empty"><strong>${fresh ? "本轮没有需优先核查的变化" : "当前状态待更新"}</strong>${fresh ? "继续核对关键链路与无线情况。" : "请先检查采样时间。"}</div>`;
  $("sourceHealth").innerHTML = [
    ["基础巡检", vm.current.ts, 25, vm.failed],
    ["连接发现", vm.relations?.finishedAt, 65, vm.optional.relations],
    ["详细指标", vm.telemetry?.generatedAt, 20, vm.optional.telemetry],
    ["无线关联", vm.wireless?.generatedAt, 20, vm.optional.wireless],
  ]
    .map(
      ([n, at, m, fail]) =>
        `<div class="source-row"><span>${n}<small>${date(at)}</small></span>${badge(fail ? "读取失败" : !at ? "未取得" : M.fresh(at, m) ? "有采样" : "已过期", fail || !M.fresh(at, m) ? "warning" : "good")}</div>`,
    )
    .join("");
  $("recentEvents").innerHTML =
    vm.events
      .filter((e) => e.type !== "平台计数")
      .slice(0, 4)
      .map(
        (e) =>
          `<div class="recent-row"><time>${date(e.t)}</time>${dev(e.n)}<span>${esc(e.type)}</span><span class="muted">${esc(e.d)}</span></div>`,
      )
      .join("") || '<p class="small">尚无已导出事件。</p>';
  priorities();
}
function priorities() {
  if (!$("priorityGroups")) {
    const n = document.createElement("section");
    n.id = "priorityGroups";
    n.className = "priority-groups";
    $("metrics").after(n);
  }
  const ds = vm.telemetry?.devices || [],
    cs = vm.wireless?.controllers || [],
    wireless = M.wirelessCounts(cs, vm.optional.wireless),
    structure = vm.saved?.nodes?.length ? vm.saved : vm.relations,
    backbone = new Set(
      (structure?.nodes || [])
        .filter(
          (n) =>
            (Number.isInteger(n.tier) && n.tier <= 1) ||
            /控制器/.test(n.role || ""),
        )
        .map((n) => n.id),
    ),
    links = TopologyData.groups(
      structure?.nodes || [],
      (structure?.nodes && structure?.edges
        ? TopologyData.withHints(structure, vm.telemetry, vm.fast?.hints)
        : []
      ).filter(
        (e) =>
          (!e.kind || e.kind === "lldp") &&
          backbone.has(e.a) &&
          backbone.has(e.b),
      ),
      vm.optional.telemetry ? null : vm.telemetry,
      { fast: vm.fast },
    ),
    top = links
      .filter((g) => M.finite(g.forward) || M.finite(g.reverse))
      .sort(
        (a, b) =>
          Math.max(b.forward || 0, b.reverse || 0) -
          Math.max(a.forward || 0, a.reverse || 0),
      )[0],
    validDs = ds.filter(
      (d) => !vm.optional.telemetry && !d.retained && M.fresh(d.seenAt, 20),
    ),
    health = validDs.filter((d) => d.alerts?.length),
    findings = health.reduce((total, d) => total + d.alerts.length, 0);
  const chip = (title, href, value, hint, state = "") =>
    `<a class="priority-chip" href="${href}"${state ? ' data-state="' + state + '"' : ""}><span>${title}</span><b>${value}</b><small>${hint}</small></a>`;
  $("priorityGroups").innerHTML =
    chip(
      "核心 / 上联",
      "#topology",
      top
        ? TopologyData.flow(Math.max(top.forward || 0, top.reverse || 0))
        : "待采样",
      top
        ? esc(
            top.forward >= top.reverse
              ? top.aNode.name + " → " + top.bNode.name
              : top.bNode.name + " → " + top.aNode.name,
          )
        : "骨干峰值",
    ) +
    chip(
      "无线",
      "wireless.html",
      wireless.online.value == null
        ? "AP 状态待核"
        : M.wirelessTotal(wireless.online, " AP 在线"),
      wireless.associated.value == null
        ? "关联表待核"
        : M.wirelessTotal(wireless.associated, " 条关联"),
    ) +
    chip(
      "设备健康",
      "#devices",
      validDs.length ? health.length + " 台 · " + findings + " 条" : "待更新",
      validDs.length + "/" + ds.length + " 已采样",
      "hardware",
    ) +
    chip("互联网出口", "#about", "待接入", "后续补充");
}
function hardwareDevice(name) {
  const id = vm.current?.devices?.find((d) => d.n === name)?.id;
  return vm.telemetry?.devices?.find((d) =>
    id ? d.id === id : d.name === name,
  );
}
function hardwareText(name) {
  const messages = {
    sfpRecvError: "光模块接收异常",
    sfpSendError: "光模块发送异常",
    sfpBothError: "光模块收发异常",
    sensorError: "传感器异常",
    psuError: "电源异常",
    fanError: "风扇异常",
    stackError: "堆叠异常",
    poeError: "PoE 异常",
    bad: "传感器异常",
    warning: "传感器预警",
  };
  const d = hardwareDevice(name);
  const labels = [
    ...new Set((d?.alerts || []).map((a) => messages[a.value] || a.value)),
  ];
  return labels.join("、") + " · " + (d?.alerts?.length || 0) + " 条";
}
function hardwareAlert(name) {
  const d = hardwareDevice(name);
  return (
    !vm.optional.telemetry &&
    d &&
    !d.retained &&
    M.fresh(d.seenAt, 20) &&
    d.alerts?.length
  );
}
function devices() {
  if (!vm.current) {
    $("deviceRows").innerHTML =
      '<tr><td colspan="6" class="empty">正在读取设备快照…</td></tr>';
    return;
  }
  const area = $("deviceArea").value,
    areas = [
      ...new Set(
        rows()
          .map((r) => r.b.area)
          .filter(Boolean),
      ),
    ].sort();
  $("deviceArea").innerHTML =
    '<option value="">全部区域</option>' +
    areas.map((a) => `<option>${esc(a)}</option>`).join("");
  $("deviceArea").value = area;
  const q = M.norm($("deviceQuery").value),
    s = $("deviceState").value,
    all = rows().filter(
      (r) =>
        (!area || r.b.area === area) &&
        (!s ||
          (s === "hardware"
            ? hardwareAlert(r.b.n)
            : s === "attention"
              ? ["offline", "persistent"].includes(r.st.key)
              : s === "change"
                ? ["change", "recovered"].includes(r.st.key)
                : s === "normal"
                  ? ["online", "normal"].includes(r.st.key)
                  : s === r.st.key)) &&
        (!q ||
          M.norm(
            [
              r.b.n,
              displayName(r.b.n),
              r.b.model,
              r.b.area,
              r.node?.address,
              r.node?.role,
            ].join(" "),
          ).includes(q)),
    );
  all.sort(
    $("deviceSort").value === "name"
      ? (a, b) => a.b.n.localeCompare(b.b.n, "zh", { numeric: true })
      : $("deviceSort").value === "ports"
        ? (a, b) => (b.b.port_up || 0) - (a.b.port_up || 0)
        : (a, b) =>
            b.st.rank - a.st.rank ||
            a.b.n.localeCompare(b.b.n, "zh", { numeric: true }),
  );
  $("deviceCount").textContent = `${all.length} / ${rows().length} 台设备`;
  $("deviceRows").innerHTML =
    all
      .map(
        (r) =>
          `<tr><td>${dev(r.b.n)}<small class="mono">${esc(r.node?.address || "地址未取得")}</small></td><td>${esc(r.b.area || "未登记")}<small>${esc(r.node?.role || r.b.role || r.b.model)}</small></td><td>${badge(r.st.label, r.st.tone)}</td><td>${hardwareAlert(r.b.n) ? badge(hardwareText(r.b.n), "warning") + (r.st.key === "normal" ? "" : " " + esc(reason(r))) : esc(reason(r))}</td><td class="num">${num(r.b.port_up)} / ${num(r.b.ports)}</td><td><a href="other-devices.html?${r.node ? "device=" + encodeURIComponent(r.node.id) : "q=" + encodeURIComponent(r.b.n)}">连接位置</a></td></tr>`,
      )
      .join("") ||
    '<tr><td colspan="6" class="empty">没有匹配设备，试试重置筛选。</td></tr>';
}
function events() {
  const q = M.norm($("eventQuery").value),
    t = $("eventType").value,
    h = Number($("eventRange").value),
    all = vm.events.filter(
      (e) =>
        (!q || M.norm(e.n).includes(q)) &&
        (!t || e.type === t) &&
        (!h || Date.parse(e.t) >= Date.now() - h * 3600000) &&
        (!$("eventPersistent").checked || e.persist) &&
        ($("eventPlatform").checked ||
          t === "平台计数" ||
          e.type !== "平台计数"),
    ),
    shown = all.slice(0, vm.eventLimit);
  $("eventCount").textContent =
    `已导出 ${vm.events.length} 条 · 匹配 ${all.length} 条 · 显示 ${shown.length} 条${vm.optional.events ? " · 本轮读取失败，以下为留存数据" : ""}`;
  $("eventRows").innerHTML =
    shown
      .map(
        (e) =>
          `<tr><td class="mono">${date(e.t)}</td><td>${dev(e.n)}</td><td>${esc(e.type)}</td><td>${esc(e.d)}</td><td>${badge(e.persist ? "当时连续两轮" : "单次", e.persist ? "warning" : "muted")}</td></tr>`,
      )
      .join("") ||
    '<tr><td colspan="5" class="empty">此范围内没有匹配的已导出事件。</td></tr>';
  $("moreEvents").hidden = shown.length >= all.length;
}
function historyView() {
  const all = vm.index.snapshots.slice().reverse(),
    shown = all.slice(0, vm.historyLimit);
  $("historyCount").textContent =
    `索引 ${all.length} 份 · 服务器保留 ${vm.index.kept ?? all.length} 份`;
  $("historyRows").innerHTML = shown
    .map(
      (r) =>
        `<tr><td class="mono">${date(r.ts)}</td><td class="num">${num(r.online)} / ${num(r.total)}</td><td class="num">${num(r.port_up)}</td><td><button class="link-button" data-compare="${esc(path(r))}">与上一轮对比</button></td></tr>`,
    )
    .join("");
  $("moreHistory").hidden = shown.length >= all.length;
  $("dayRows").innerHTML =
    (vm.rollup?.days || [])
      .slice()
      .reverse()
      .map(
        (d) =>
          `<tr><td>${esc(d.d)}</td><td class="num">${num(d.n)}</td><td class="num">${num(d.online_min)}–${num(d.online_max)}</td><td class="num">${num(d.port_up_min)}–${num(d.port_up_max)}</td></tr>`,
      )
      .join("") ||
    '<tr><td colspan="4" class="empty">每日汇总尚未取得。</td></tr>';
}
function compareOptions() {
  const opts = vm.index.snapshots
    .slice()
    .reverse()
    .map((r) => `<option value="${esc(path(r))}">${date(r.ts)}</option>`)
    .join("");
  for (const id of ["compareA", "compareB"]) {
    const old = $(id).value;
    $(id).innerHTML = opts;
    $(id).value = [...$(id).options].some((o) => o.value === old)
      ? old
      : $(id).options[
          id === "compareA" ? Math.min(1, $(id).options.length - 1) : 0
        ].value;
  }
}
async function compare() {
  const token = ++vm.compareToken,
    a = vm.index?.snapshots.find((r) => path(r) === $("compareA").value),
    b = vm.index?.snapshots.find((r) => path(r) === $("compareB").value);
  if (!a || !b) return;
  if (Date.parse(b.ts) <= Date.parse(a.ts)) {
    $("compareInfo").textContent = "请选择晚于基准的对比快照";
    $("compareRows").innerHTML = "";
    return;
  }
  try {
    const [A, B] = await Promise.all([snap(a), snap(b)]);
    if (token !== vm.compareToken) return;
    const elapsed = (Date.parse(B.ts) - Date.parse(A.ts)) / 1000;
    const key = (d) => d.id || "legacy:" + d.n;
    const ma = new Map(A.devices.map((d) => [key(d), d])),
      mb = new Map(B.devices.map((d) => [key(d), d])),
      current = M.deviceLookup(vm.current?.devices),
      name = (id) => (mb.get(id) || ma.get(id)).n;
    let count = 0;
    $("compareRows").innerHTML =
      [...new Set([...ma.keys(), ...mb.keys()])]
        .sort((a, b) =>
          name(a).localeCompare(name(b), "zh-CN", { numeric: true }),
        )
        .map((id) => {
          const x = ma.get(id),
            y = mb.get(id),
            today = current((y || x).id, name(id)),
            di = M.delta(x, y, "err_in", elapsed),
            do_ = M.delta(x, y, "err_out", elapsed),
            changed =
              !x ||
              !y ||
              x.on !== y.on ||
              x.port_up !== y.port_up ||
              M.changes(x, y, elapsed).length ||
              di ||
              do_;
          if ($("changedOnly").checked && !changed) return "";
          count++;
          const note =
            !x || !y
              ? "缺少一侧样本"
              : x.on !== 1 || y.on !== 1
                ? "存在不可达样本"
                : M.platform(y)
                  ? "平台计数，不作错误告警"
                  : di === null || do_ === null
                    ? "重启、清零或字段缺测"
                    : "同设备有效差值";
          return `<tr><td>${today ? dev(today.n) : esc(name(id))}</td><td>${x ? (x.on ? "在线" : "不可达") : "缺测"} → ${y ? (y.on ? "在线" : "不可达") : "缺测"}</td><td>${num(x?.port_up)} → ${num(y?.port_up)}</td><td class="num">${num(di)}</td><td class="num">${num(do_)}</td><td class="small">${note}</td></tr>`;
        })
        .join("") ||
      '<tr><td colspan="6" class="empty">所选快照没有符合条件的变化。</td></tr>';
    $("compareInfo").textContent =
      `间隔 ${Math.round((Date.parse(b.ts) - Date.parse(a.ts)) / 60000)} 分钟 · ${count} 台`;
  } catch {
    if (token === vm.compareToken) {
      $("compareInfo").textContent = "快照读取失败，请重选或刷新";
      $("compareRows").innerHTML = "";
    }
  }
}
function metricText(key, value, spec = {}) {
  if (value === null || value === undefined) return "未取得";
  const meaning = spec.enums?.[String(value)];
  if (meaning) return meaning;
  const scales = {
    hh3cTransceiverCurTXPower: [0.01, "dBm"],
    hh3cTransceiverMinRXPower: [0.01, "dBm"],
    hh3cTransceiverMaxRXPower: [0.01, "dBm"],
    hpicfXcvrTxPower: [0.001, "dBm"],
    hpicfXcvrRxPower: [0.001, "dBm"],
    hh3cTransceiverCurRXPower: [0.01, "dBm"],
    hpicfXcvrTemp: [0.001, "°C"],
    hpicfPoePethPsePortActualPower: [0.001, "W"],
  };
  if (scales[key] && typeof value === "number") {
    if (Math.abs(value) >= 2147483647) return "设备未提供有效值";
    return (
      (value * scales[key][0])
        .toFixed(3)
        .replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1") +
      " " +
      scales[key][1]
    );
  }
  if (key === "hh3cTransceiverTemperature")
    return Math.abs(value) >= 2147483647 ? "设备未提供有效值" : value + " °C";
  return (
    (typeof value === "object" ? JSON.stringify(value) : String(value)) +
    (spec.unit ? " " + spec.unit : "")
  );
}
function tables(d) {
  if (!d) return '<p class="small">等待详细采集；缺测不等于指标为零。</p>';
  return Object.entries(d.tables || {})
    .filter(
      ([, t]) =>
        !t.module?.startsWith("HH3C-DOT11") &&
        !["WLSX-WLAN-MIB", "WLSX-USER-MIB"].includes(t.module),
    )
    .map(
      ([key, t]) =>
        `<details class="telemetry-table"><summary>${esc(t.label || key)} <span class="small">${t.rows?.length || 0} 行 · ${esc(quality(t.status))}</span></summary><div class="scroller"><table><thead><tr><th>实例</th><th>已取得指标</th></tr></thead><tbody>${
          (t.rows || [])
            .map(
              (r) =>
                `<tr><td>${esc(r.index)}</td><td>${Object.entries(
                  r.values || {},
                )
                  .map(
                    ([k, v]) =>
                      `<div><span class="muted">${esc(t.fields?.[k]?.label || k)}：</span>${esc(r.unusable?.[k] || metricText(k, v, t.fields?.[k]))}</div>`,
                  )
                  .join("")}</td></tr>`,
            )
            .join("") || '<tr><td colspan="2">未取得表项。</td></tr>'
        }</tbody></table></div></details>`,
    )
    .join("");
}
function healthSummary(d, current = true) {
  if (!d) return "";
  const values = Object.values(d.tables || {})
    .flatMap((t) => t.rows || [])
    .flatMap((r) => Object.entries(r.values || {}));
  const peak = (names) => {
    const v = values
      .filter(
        ([k, v]) =>
          names.includes(k) && typeof v === "number" && v >= 0 && v <= 100,
      )
      .map(([, v]) => v);
    return v.length ? Math.max(...v) + " %" : "未取得";
  };
  const temps = values
    .filter(
      ([k, v]) =>
        [
          "hh3cEntityExtTemperature",
          "hpSystemAirCurrentTemp",
          "wlsxSysExtInternalTemparature",
        ].includes(k) &&
        typeof v === "number" &&
        v > 0 &&
        v < 160,
    )
    .map(([, v]) => v);
  for (const r of d.tables?.entPhySensorEntry?.rows || [])
    if (Number.isFinite(r.celsius)) temps.push(r.celsius);
  for (const [key, raw] of values) {
    if (key !== "wlsxSysExtInternalTemparature" || typeof raw !== "string")
      continue;
    const m = raw
      .trim()
      .match(/^(\d+(?:\.\d+)?)\s+degrees?\s+Celsius(?:\s+\([^()]+\))?$/i);
    if (m && +m[1] > 0 && +m[1] < 160) temps.push(+m[1]);
  }
  const memRows = (d.tables?.hpLocalMemEntry?.rows || [])
    .map((r) => r.values)
    .filter(
      (v) =>
        Number.isFinite(v.hpLocalMemTotalBytes) &&
        v.hpLocalMemTotalBytes > 0 &&
        Number.isFinite(v.hpLocalMemFreeBytes) &&
        v.hpLocalMemFreeBytes >= 0 &&
        v.hpLocalMemFreeBytes <= v.hpLocalMemTotalBytes,
    );
  const cpu = peak([
      "hh3cEntityExtCpuUsage",
      "hpSwitchCpuStat",
      "sysExtProcessorLoad",
      "wlsxSysExtCpuUsedPercent",
    ]),
    mem = memRows.length
      ? Math.max(
          ...memRows.map(
            (v) => 100 * (1 - v.hpLocalMemFreeBytes / v.hpLocalMemTotalBytes),
          ),
        ).toFixed(1) + " %"
      : peak(["hh3cEntityExtMemUsage", "wlsxSysExtMemoryUsedPercent"]);
  return `<dl class="meta-grid"><div><dt>CPU（实体中最高值）</dt><dd>${cpu}</dd></div><div><dt>内存使用率</dt><dd>${mem}</dd></div><div><dt>设备温度（已取得最高值）</dt><dd>${temps.length ? Math.max(...temps) + " °C" : "未取得，请查看各传感器原值"}</dd></div><div><dt>${current ? "本轮" : "上次"}健康提示</dt><dd>${d.alerts?.length ? d.alerts.map((a) => esc(a.value) + " · " + esc(a.index)).join("<br>") : "暂无已解析的异常提示；缺测项另列"}</dd></div></dl>`;
}
let portRequest = 0;
async function inspectPort(device, port, seriesKey) {
  const request = ++portRequest;
  if (!port) return;
  const host = $("portInspector");
  const labels = {
    admin: "启用状态原值",
    oper: "连接状态原值",
    speedMbps: "链路速率（Mbps）",
    inOctets: "累计接收字节",
    outOctets: "累计发送字节",
    inUcast: "累计接收单播包",
    outUcast: "累计发送单播包",
    inBroadcast: "累计接收广播包",
    outBroadcast: "累计发送广播包",
    inMulticast: "累计接收组播包",
    outMulticast: "累计发送组播包",
    inErrors: "累计接收错误",
    outErrors: "累计发送错误",
    inDiscards: "累计接收丢弃",
    outDiscards: "累计发送丢弃",
    deltaInBroadcast: "本区间新增接收广播包",
    deltaOutBroadcast: "本区间新增发送广播包",
    deltaInMulticast: "本区间新增接收组播包",
    deltaOutMulticast: "本区间新增发送组播包",
    intervalSeconds: "流量采样间隔（秒）",
    utilization: "接口利用率（%）",
  };
  host.innerHTML = `<div class="drawer-section"><h3>${esc(port.name)} · 端口明细</h3><p class="small">${esc(port.alias || "无端口备注")} · ${esc(port.rateReason || "")}<br>累计值只描述设备计数；当前问题请结合区间增量。光模块与聚合字段见下方设备表。</p><div style="height:210px"><canvas id="portHistoryChart" role="img" aria-label="端口历史收发流量"></canvas></div><p id="portHistoryStatus" class="small">读取最近 24 小时历史…</p><details><summary>查看报文、广播、组播和累计计数</summary><dl class="meta-grid">${Object.entries(
    labels,
  )
    .map(([k, label]) => `<div><dt>${label}</dt><dd>${num(port[k])}</dd></div>`)
    .join("")}</dl></details></div>`;
  try {
    const r = await fetch(
      (port.rapid ? "api/trend?kind=uplink&device=" : "api/series?device=") +
        encodeURIComponent(seriesKey || device) +
        "&port=" +
        encodeURIComponent(port.seriesKey || port.name) +
        "&hours=24",
    );
    if (!r.ok) throw Error();
    const d = await r.json();
    if (
      request !== portRequest ||
      vm.drawer !== device ||
      !$("portHistoryStatus")
    )
      return;
    window.OpsCharts?.draw(
      "portHistoryChart",
      d.points || [],
      "traffic",
      {},
      d.period || 600,
    );
    $("portHistoryStatus").textContent = d.points.length
      ? (d.period === 30 ? "30 秒流量" : "10 分钟流量") +
        " · " +
        d.points.length +
        " 点，无效区间留空。"
      : "尚无历史，后续采样将持续保存。";
    if (d.legacyPoints?.length)
      $("portHistoryStatus").textContent +=
        " 另有 " + d.legacyPoints.length + " 个升级前样本，已隔离保存。";
  } catch {
    if (
      request === portRequest &&
      vm.drawer === device &&
      $("portHistoryStatus")
    )
      $("portHistoryStatus").textContent = "历史暂未取得。";
  }
}
let drawerRequest = 0;
async function openDevice(name, show = true) {
  const r = rows().find((x) => x.b.n === name);
  if (!r) return;
  portRequest++;
  vm.drawer = name;
  const token = ++drawerRequest;
  let d = (vm.telemetry?.devices || []).find((x) =>
    r.b.id ? x.id === r.b.id : x.name === name,
  );
  if (d?.summaryOnly) {
    try {
      d = await json("api/device?id=" + encodeURIComponent(d.id));
    } catch {
      d = null;
    }
    if (token !== drawerRequest || vm.drawer !== name) return;
  }
  const b = r.b,
    n = r.node,
    detailedNow =
      d && !vm.optional.telemetry && !d.retained && M.fresh(d.seenAt, 20),
    quick = vm.fast?.devices?.find((z) => z.seriesKey === d?.seriesKey),
    ports = (d?.interfaces?.rows || []).map((p) => {
      const v = quick?.ports.find(
        (x) => x.key === p.seriesKey && x.index === p.index,
      );
      if (!v || !M.fresh(new Date(v.at * 1000).toISOString(), 1.25)) return p;
      if (
        v.oper === 1 &&
        !M.finite(v.rxBps) &&
        !M.finite(v.txBps) &&
        detailedNow &&
        p.oper === 1 &&
        (M.finite(p.rxBps) || M.finite(p.txBps))
      )
        return { ...p, rateReason: "30 秒速率缺测，沿用详细采样" };
      const utilization =
        v.speedMbps > 0 && M.finite(v.rxBps) && M.finite(v.txBps)
          ? Math.max(v.rxBps, v.txBps) / (v.speedMbps * 10000)
          : null;
      return {
        ...p,
        rxBps: v.rxBps,
        txBps: v.txBps,
        speedMbps: v.speedMbps,
        oper: v.oper,
        rapid: true,
        utilization,
        intervalSeconds: v.intervalSeconds,
        rateReason:
          (v.recovered ? "跨一次缺测，按实际间隔平均 · " : "主干快采 · ") +
          Number(v.intervalSeconds || 0).toFixed(1) +
          " 秒 · " +
          new Date(v.at * 1000).toLocaleTimeString("zh-CN", {
            timeZone: "Asia/Shanghai",
            hour12: false,
          }),
      };
    });
  $("drawerName").textContent = displayName(name);
  $("drawerSubtitle").textContent = [
    displayName(name) !== name ? name : null,
    n?.role || b.role,
    b.model,
    n?.address,
  ]
    .filter(Boolean)
    .join(" · ");
  const fields = [
    ["采样时间", date(vm.current.ts)],
    ["当前状态", r.st.label],
    ["管理地址", n?.address || "未取得"],
    ["台账区域", b.area || "未登记"],
    [
      "运行时间",
      M.finite(b.up_s) ? (b.up_s / 86400).toFixed(1) + " 天" : "未取得",
    ],
    ["活跃 / 全部端口", num(b.port_up) + " / " + num(b.ports)],
  ];
  $("drawerBody").innerHTML =
    `<div class="status ${r.st.rank >= 3 || hardwareAlert(name) ? "warn" : ""}">${hardwareAlert(name) ? esc(hardwareText(name)) + (r.st.key === "normal" ? "" : " · " + esc(reason(r))) : esc(reason(r))}<br><span class="small">${advice(r)}${M.platform(b) ? " · 此型号平台计数不参与错误告警" : ""}</span></div><dl class="meta-grid">${fields.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl><div class="drawer-actions">${d?.power ? '<a href="power.html?device=' + encodeURIComponent(d.id) + '">PoE 端口与 AP</a>' : ""}<a href="other-devices.html?${n ? "device=" + encodeURIComponent(n.id) : "q=" + encodeURIComponent(name)}">连接与终端位置</a><a href="inventory.html?q=${encodeURIComponent(name)}">历史资产台账</a><button class="quiet-button" data-device-events="${esc(name)}">此设备的事件</button></div><section class="drawer-section"><h3>端口状态与流量</h3><p class="small">${d ? (detailedNow ? "详细采样 " : "当前缺测，以下为历史采样 ") + date(d.seenAt) + " · " + esc(quality(d.status)) : "详细采样尚未取得"} · ${quick ? "标注 30 秒的流量取自核心与汇聚轮询，错误及其他指标为 10 分钟采样。" : "RX/TX 为 10 分钟区间平均值。"}详情保留打开时的采样。</p><div class="toolbar"><label>筛选端口<input type="search" id="portQuery" placeholder="名称 / 备注"></label><label class="check"><input id="portActive" type="checkbox" checked>只看连接或有新增错误的端口</label></div><div class="scroller"><table><thead><tr><th>端口 / 备注</th><th>状态 / 速率</th><th>RX / TX</th><th>错误增量 / 丢弃</th></tr></thead><tbody id="portRows"></tbody></table></div><div id="portInspector"></div></section><section class="drawer-section"><h3>设备基本信息与健康</h3>${healthSummary(d, detailedNow)}${tables(d)}</section><section class="drawer-section"><h3>最近的事件</h3>${
      vm.events
        .filter((e) => e.n === name && e.type !== "平台计数")
        .slice(0, 8)
        .map(
          (e) =>
            `<div class="drawer-event">${esc(e.type)} · ${esc(e.d)}<small>${date(e.t)} · ${e.persist ? "当时连续两轮" : "单次"}</small></div>`,
        )
        .join("") || '<p class="small">已导出范围内没有相关事件。</p>'
    }</section>`;
  const powered = new Map(
    (d?.power?.ports || []).filter((p) => p.index).map((p) => [p.index, p]),
  );
  function drawPorts() {
    const q = M.norm($("portQuery").value);
    $("portRows").innerHTML =
      ports
        .filter(
          (p) =>
            (!$("portActive").checked ||
              p.oper === 1 ||
              [3, 4, 6].includes(powered.get(p.index)?.state) ||
              powered.get(p.index)?.hpState === 1 ||
              p.deltaInErrors ||
              p.deltaOutErrors) &&
            (!q || M.norm(p.name + " " + p.alias).includes(q)),
        )
        .map(
          (p) =>
            `<tr><td class="mono"><button class="link-button" data-port="${esc(p.index)}">${esc(p.name)}</button><small>${esc(p.alias)}</small>${powered.has(p.index) ? '<a href="power.html?device=' + encodeURIComponent(d.id) + "&port=" + encodeURIComponent(p.index) + '">PoE ' + (detailedNow && Number.isFinite(powered.get(p.index).watts) ? powered.get(p.index).watts.toFixed(2) + " W" : "待核") + " →</a>" : ""}</td><td>${!detailedNow && !p.rapid ? badge("状态待核", "warning") : badge(p.oper === 1 ? "连接" : p.oper === 2 ? "断开" : "未知", p.oper === 1 ? "good" : "muted")}<small>${num(p.speedMbps)} Mbps · ${p.admin === 1 ? "已启用" : p.admin === 2 ? "已禁用" : "启用状态未知"}</small></td><td class="mono">${detailedNow || p.rapid ? rate(p.rxBps) : "—"}${p.rapid && p.intervalSeconds ? " · " + Math.round(p.intervalSeconds) + "秒" : ""}<small>TX ${detailedNow || p.rapid ? rate(p.txBps) : "—"}</small></td><td>${num(p.deltaInErrors)} / ${num(p.deltaOutErrors)}<small>丢弃 ${num(p.deltaInDiscards)} / ${num(p.deltaOutDiscards)} · ${esc(p.rateReason || "")}</small></td></tr>`,
        )
        .join("") ||
      '<tr><td colspan="4" class="empty">没有符合条件的有效端口样本。</td></tr>';
  }
  $("portRows").onclick = (event) => {
    const button = event.target.closest("[data-port]");
    if (button)
      void inspectPort(
        name,
        ports.find((p) => p.index === button.dataset.port),
        d.seriesKey,
      );
  };
  $("portQuery").oninput = drawPorts;
  $("portActive").onchange = drawPorts;
  drawPorts();
  if (show && !$("deviceDialog").open) $("deviceDialog").showModal();
}
function view() {
  let k = location.hash.slice(1) || "overview";
  if (!views[k]) k = "overview";
  const previous = document.body.dataset.view;
  document.body.dataset.view = k;
  if (previous && previous !== k) window.scrollTo(0, 0);
  for (const id of Object.keys(views)) $("v-" + id).hidden = id !== k;
  $("viewTitle").textContent = views[k][0];
  $("viewSubtitle").textContent = views[k][1];
  const p = $(k === "topology" ? "topologyGraph" : "overviewGraph");
  if ($("graphPanel").parentElement !== p) p.append($("graphPanel"));
  requestAnimationFrame(() => window.OpsTopology?.resize());
}
document.addEventListener("click", (e) => {
  const d = e.target.closest("[data-device]");
  if (d) openDevice(d.dataset.device);
  const s = e.target.closest("[data-state]");
  if (s) {
    $("deviceState").value = s.dataset.state;
    $("deviceQuery").value = "";
    $("deviceArea").value = "";
    devices();
    location.hash = "devices";
  }
  const ev = e.target.closest("[data-device-events]");
  if (ev) {
    $("eventQuery").value = ev.dataset.deviceEvents;
    $("eventRange").value = "0";
    events();
    $("deviceDialog").close();
    location.hash = "events";
  }
  const c = e.target.closest("[data-compare]");
  if (c) {
    const i = vm.index.snapshots.findIndex(
      (r) => path(r) === c.dataset.compare,
    );
    if (i < 1) {
      notice("此快照为索引窗口内最早一份，没有上一轮可比较。");
      return;
    }
    $("compareA").value = path(vm.index.snapshots[i - 1]);
    $("compareB").value = c.dataset.compare;
    void compare();
    location.hash = "compare";
  }
});
$("refresh").onclick = refresh;
$("closeDialog").onclick = () => $("deviceDialog").close();
$("deviceDialog").addEventListener("close", () => (vm.drawer = null));
for (const id of ["deviceQuery", "deviceState", "deviceArea", "deviceSort"])
  $(id).addEventListener(id === "deviceQuery" ? "input" : "change", devices);
$("clearDevices").onclick = () => {
  for (const id of ["deviceQuery", "deviceState", "deviceArea"])
    $(id).value = "";
  devices();
};
for (const id of [
  "eventQuery",
  "eventType",
  "eventRange",
  "eventPersistent",
  "eventPlatform",
])
  $(id).addEventListener(id === "eventQuery" ? "input" : "change", () => {
    vm.eventLimit = 60;
    events();
  });
$("clearEvents").onclick = () => {
  $("eventQuery").value = "";
  $("eventType").value = "";
  $("eventRange").value = "24";
  $("eventPersistent").checked = false;
  $("eventPlatform").checked = false;
  events();
};
$("moreEvents").onclick = () => {
  vm.eventLimit += 100;
  events();
};
$("moreHistory").onclick = () => {
  vm.historyLimit += 100;
  historyView();
};
for (const id of ["compareA", "compareB", "changedOnly"])
  $(id).onchange = compare;
$("latestPair").onclick = () => {
  const a = vm.index?.snapshots;
  if (!a?.length) return;
  $("compareA").value = path(a.at(-2) || a[0]);
  $("compareB").value = path(a.at(-1));
  void compare();
};
window.addEventListener("hashchange", view);
view();
void refresh();
setInterval(() => {
  if (!document.hidden) void refresh();
}, 60000);
