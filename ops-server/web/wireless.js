(function () {
  "use strict";
  const $ = (id) => document.getElementById(id),
    M = OpsModel,
    e = (v) =>
      String(v ?? "").replace(
        /[&<>"']/g,
        (c) =>
          ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;",
          })[c],
      ),
    n = (v) => (typeof v === "number" ? v.toLocaleString("zh-CN") : "—"),
    date = (v) => (v ? String(v).replace("T", " ").slice(0, 19) : "未取得"),
    rate = (v) =>
      typeof v !== "number"
        ? "未取得"
        : v > 1e6
          ? (v / 1e6).toFixed(2) + " Mbps"
          : v > 1e3
            ? (v / 1e3).toFixed(1) + " Kbps"
            : Math.round(v) + " bps",
    badge = (t, c = "muted") => `<span class="badge ${c}">${e(t)}</span>`;
  const vm = {
    data: null,
    view: "aps",
    page: 0,
    limit: 25,
    busy: false,
    failed: false,
    selected: null,
  };
  const params = new URL(location.href).searchParams;
  let initial = true;
  function current(c) {
    return !vm.failed && !c.retained && M.fresh(c.seenAt, 20);
  }
  function radioCount(r, c) {
    if (!current(c)) return "—";
    if (r.clients != null) return n(r.clients);
    return c.clientsByRadio?.has(r.id)
      ? n(c.clientsByRadio.get(r.id)) + "（关联表）"
      : "—";
  }
  function apState(a, c) {
    if (
      current(c) &&
      ["join", "joinConfirm", "download", "config"].includes(a.state)
    )
      return [
        {
          join: "加入中",
          joinConfirm: "等待确认",
          download: "下载中",
          config: "配置中",
        }[a.state],
        "warning",
        "unknown",
      ];
    return !current(c) || a.online === null || a.online === undefined
      ? ["状态待核", "warning", "unknown"]
      : a.online
        ? ["在线", "good", "online"]
        : ["离线 / 本轮未见", "danger", "offline"];
  }
  function all() {
    return (vm.data?.controllers || []).flatMap((c) =>
      (c[vm.view] || []).map((r) => ({ ...r, c })),
    );
  }
  function draw() {
    if (!vm.data) return;
    const cs = vm.data.controllers || [],
      counts = M.wirelessCounts(cs, vm.failed),
      control = $("controller").value;
    $("controller").innerHTML =
      '<option value="">两套无线</option>' +
      cs.map((c) => `<option>${e(c.name)}</option>`).join("");
    $("controller").value = control;
    $("controllers").innerHTML = cs
      .map((c) => {
        const summary = M.wirelessCounts([c], vm.failed);
        const complete = Object.values(summary).every((m) => m.complete);
        const status = !current(c)
          ? "状态待更新"
          : complete
            ? "无线表已读取"
            : Object.values(summary).some((m) => m.value != null)
              ? "部分采样"
              : "无线表缺测";
        return `<section class="card controller-card"><div><h2>${e(c.name)}</h2><p>${e(c.model)} · ${e(c.address)}<br>${date(c.seenAt)}</p></div>${badge(status, complete ? "good" : "warning")}<dl><div><dt>本轮在线 AP</dt><dd>${M.wirelessTotal(summary.online)}</dd></div><div><dt>离线或本轮未见</dt><dd>${M.wirelessTotal(summary.offline)}</dd></div><div><dt>关联表终端</dt><dd>${M.wirelessTotal(summary.associated)}</dd></div></dl></section>`;
      })
      .join("");
    const aps = cs.flatMap((c) => c.aps || []);
    $("metrics").innerHTML = [
      ["已知 AP 记录", n(aps.length), "含本轮未见的留存记录"],
      ["本轮在线 AP", M.wirelessTotal(counts.online), "仅统计有效采样窗口"],
      [
        "本轮射频记录",
        M.wirelessTotal(counts.radios),
        "信道、占用与负载分项查看",
      ],
      [
        "本轮关联终端",
        M.wirelessTotal(counts.associated),
        "仅统计有效关联，缺测不计零",
      ],
    ]
      .map(
        ([l, v, h]) =>
          `<div class="metric"><span class="metric-label">${l}</span><span class="metric-value">${v}</span><span class="metric-caption">${h}</span></div>`,
      )
      .join("");
    $("coverage").innerHTML = cs
      .flatMap((c) =>
        (c.coverage || []).map(
          (t) =>
            `<tr><td>${e(c.name)}<small>${e(t.table)}</small></td><td>${e({ complete: "本表已读取", partial: "部分取得", "empty-or-unsupported": "空表或不支持", unavailable: "未取得", limited: "达到上限" }[t.status] || t.status)}</td><td>${n(t.rows)}</td><td>${date(t.at)}</td></tr>`,
        ),
      )
      .join("");
    drawTable();
    // Opening a deep link is a one-time action. Closing the detail must survive refreshes.
  }
  function drawTable() {
    const q = $("query").value,
      controller = $("controller").value,
      state = $("state").value;
    let items = all().filter(
      (r) =>
        (!controller || r.c.name === controller) &&
        M.searchScore(q, [r.name, r.mac, r.ip].filter(Boolean), [
          r.name,
          r.mac,
          r.ip,
          r.ssid,
          r.apName,
          r.group,
          r.location,
          r.c.name,
          r.channel,
          r.vlan,
        ]) &&
        (vm.view !== "aps" || !state || apState(r, r.c)[2] === state),
    );
    const sort = $("sort").value;
    items.sort(
      sort === "clients"
        ? (a, b) => (b.clients ?? -1) - (a.clients ?? -1)
        : sort === "traffic"
          ? (a, b) =>
              Math.max(b.rxBps || 0, b.txBps || 0) -
              Math.max(a.rxBps || 0, a.txBps || 0)
          : sort === "name"
            ? (a, b) =>
                String(a.name || a.apName || a.mac).localeCompare(
                  String(b.name || b.apName || b.mac),
                  "zh",
                  { numeric: true },
                )
            : (a, b) =>
                vm.view === "aps"
                  ? Number(apState(b, b.c)[2] !== "online") -
                      Number(apState(a, a.c)[2] !== "online") ||
                    (b.clients || 0) - (a.clients || 0)
                  : 0,
    );
    const pages = Math.max(1, Math.ceil(items.length / vm.limit));
    vm.page = Math.max(0, Math.min(vm.page, pages - 1));
    const shown = items.slice(vm.page * vm.limit, (vm.page + 1) * vm.limit);
    $("count").textContent = items.length + " 条记录";
    $("pages").textContent = vm.page + 1 + " / " + pages;
    $("prev").disabled = vm.page === 0;
    $("next").disabled = vm.page >= pages - 1;
    $("stateLabel").hidden = vm.view !== "aps";
    const apLink = (r, id, title) =>
      `<button class="link-button" data-controller="${e(r.c.name)}" data-ap="${e(id || "")}">${e(title || "AP 待对齐")}</button>`;
    const locate = (r) =>
      `<a href="other-devices.html?q=${encodeURIComponent(r.mac || r.ip || r.name || "")}">定位</a>`;
    if (vm.view === "aps") {
      $("tableHead").innerHTML =
        '<tr><th>AP / 管理地址</th><th>控制器 / 型号</th><th>状态</th><th class="num">终端数</th><th>AP 收发流量</th><th>观测时间</th></tr>';
      $("tableBody").innerHTML = shown
        .map((r) => {
          const s = apState(r, r.c);
          return `<tr><td>${apLink(r, r.id, r.name)}<small class="mono">${e(r.ip || r.mac || "地址未取得")}</small></td><td>${e(r.c.name)}<small>${e(r.model || "型号未取得")}</small></td><td>${badge(s[0], s[1])}</td><td class="num">${n(r.clients)}</td><td>RX ${current(r.c) ? rate(r.rxBps) : "已过期"}<small>TX ${current(r.c) ? rate(r.txBps) : "已过期"}</small></td><td class="small">${date(r.seenAt)}${r.retained ? "<br>历史留存" : ""}</td></tr>`;
        })
        .join("");
    }
    if (vm.view === "radios") {
      $("tableHead").innerHTML =
        '<tr><th>所属 AP / 射频</th><th>控制器</th><th>信道</th><th class="num">终端数</th><th>信道占用</th><th>功率</th><th>收发流量</th></tr>';
      $("tableBody").innerHTML = shown
        .map(
          (r) =>
            `<tr><td>${apLink(r, r.apId, r.apName)}<small>射频 ${e(r.id.split(".").at(-1))}</small></td><td>${e(r.c.name)}<small>${date(r.c.seenAt)}</small></td><td>${n(r.channel)}</td><td class="num">${radioCount(r, r.c)}</td><td>${!(r.utilization >= 0 && r.utilization <= 100 && r.utilization != null) ? "未取得" : n(r.utilization) + " %"}</td><td>${r.powerDbm == null ? (r.powerRaw == null ? "未取得" : n(r.powerRaw) + "（厂商原值）") : n(r.powerDbm) + " dBm"}</td><td>RX ${current(r.c) ? rate(r.rxBps) : "已过期"}<small>TX ${current(r.c) ? rate(r.txBps) : "已过期"}</small></td></tr>`,
        )
        .join("");
    }
    if (vm.view === "stations") {
      $("tableHead").innerHTML =
        "<tr><th>终端 IP / MAC</th><th>所连 AP / 控制器</th><th>SSID / VLAN</th><th>SNR / 信道</th><th>关联时长</th><th>观测时间</th><th>操作</th></tr>";
      $("tableBody").innerHTML = shown
        .map(
          (r) =>
            `<tr><td class="mono">${e(r.ip || "IP 未提供")}<small>${e(r.mac)}</small></td><td>${apLink(r, r.apId, r.apName)}<small>${e(r.c.name)}</small></td><td>${e(r.ssid || "未提供")}<small>VLAN ${e(r.vlan ?? "未提供")}</small></td><td>${r.snr == null ? "未取得" : n(r.snr) + " dB"}<small>信道 ${n(r.channel)}</small></td><td>${r.uptime == null ? "未取得" : M.duration(r.uptime)}</td><td class="small">${date(r.seenAt)}<small>${current(r.c) && r.associated ? "采样窗口内关联" : "上次关联 / 待核"}</small></td><td>${locate(r)}</td></tr>`,
        )
        .join("");
    }
    if (!shown.length)
      $("tableBody").innerHTML =
        '<tr><td colspan="8" class="empty">没有符合条件的记录。缺少记录不代表不存在该设备。</td></tr>';
    for (const b of $("tableBody").querySelectorAll("[data-ap]"))
      b.onclick = () => openAP(b.dataset.controller, b.dataset.ap);
  }
  async function openAP(controller, id, show = true) {
    const c = vm.data.controllers.find((c) => c.name === controller),
      a = c?.aps?.find((a) => a.id === id);
    if (!a) return;
    vm.selected = { controller, id };
    $("apTitle").textContent = a.name;
    $("apSubtitle").textContent = [c.name, a.model, a.ip]
      .filter(Boolean)
      .join(" · ");
    const s = apState(a, c),
      radios = (c.radios || []).filter((r) => r.apId === id),
      stations = (c.stations || []).filter(
        (r) => r.apId === id && (!current(c) || r.associated === true),
      );
    const association = M.wirelessCounts([c], vm.failed).associated;
    const mapping =
      c.kind === "aruba-ac"
        ? "wlsxWlanAPBssidEntry"
        : "hh3cDot11StationAPRelationEntry";
    const mapped =
      association.complete &&
      c.coverage?.some(
        (r) =>
          r.table === mapping &&
          r.status === "complete" &&
          M.fresh(r.at || c.seenAt, 20),
      ) &&
      (c.stations || []).every((r) => !r.associated || r.apId);
    const summary = !current(c)
      ? "历史关联 · " + stations.length + " 条"
      : "关联终端 · " +
        M.wirelessTotal(
          { value: stations.length || (mapped ? 0 : null), complete: mapped },
          " 条",
        );
    const fields = [
      ["采样时间", date(a.seenAt)],
      ["IP", a.ip || "未取得"],
      ["MAC", a.mac || "未取得"],
      ["软件版本", a.version || "未取得"],
      ["序列号", a.serial || "未取得"],
      [
        "分组 / 位置",
        [a.group, a.location].filter(Boolean).join(" / ") || "未登记",
      ],
      [
        "运行时间",
        typeof a.uptime === "number"
          ? (a.uptime / 86400).toFixed(1) + " 天"
          : "未取得",
      ],
      [
        "温度",
        a.temperature == null ? "未取得" : a.temperature + "（厂商原值）",
      ],
      ["终端数", a.clients ?? "未取得"],
    ];
    $("apDetail").innerHTML =
      `${badge(s[0], s[1])}<dl class="meta-grid">${fields.map(([k, v]) => `<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join("")}</dl><div class="drawer-section"><h3>射频与负载</h3>${radios.map((r) => `<div class="ap-radio"><strong>射频 ${e(r.id.split(".").at(-1))} · 信道 ${n(r.channel)}</strong><span class="radio-chip">终端 ${radioCount(r, c)}</span><span class="radio-chip">占用 ${!(r.utilization >= 0 && r.utilization <= 100 && r.utilization != null) ? "未取得" : n(r.utilization) + " %"}</span><span class="radio-chip">RX ${current(c) ? rate(r.rxBps) : "已过期"}</span><span class="radio-chip">TX ${current(c) ? rate(r.txBps) : "已过期"}</span><small>${r.rxBps == null || r.txBps == null ? e([r.rxReason, r.txReason].filter((v) => v && v !== "有效差值").join(" / ")) + "<br>" : ""}累计重传 ${n(r.retries)} · 累计错误 ${n(r.errors)} · 累计丢弃 ${n(r.drops)}<br>认证/关联请求 ${n(r.associationRequests)} · 成功 ${n(r.associationSuccess)}</small></div>`).join("") || '<p class="small">本轮未取得射频记录。</p>'}</div><div class="drawer-section"><h3>${summary}</h3><div class="ap-clients"><table><thead><tr><th>IP / MAC</th><th>SSID / VLAN</th><th>无线质量</th></tr></thead><tbody>${stations.map((r) => `<tr><td><a href="other-devices.html?q=${encodeURIComponent(r.mac || r.ip || "")}">${e(r.ip || r.mac)}</a><small>${e(r.mac)}</small></td><td>${e(r.ssid)}<small>VLAN ${e(r.vlan ?? "未取得")}</small></td><td>SNR ${r.snr == null ? "未取得" : n(r.snr) + " dB"}<small>RSSI 原值 ${n(r.rssi)} · 噪声原值 ${n(r.noise)}<br>厂商速率原值 TX ${n(r.txRateRaw)} / RX ${n(r.rxRateRaw)}<br>累计重传 RX ${n(r.rxRetries)} / TX ${n(r.txRetries)}</small></td></tr>`).join("") || '<tr><td colspan="3">本轮未取得终端关联。</td></tr>'}</tbody></table></div></div><div class="ap-series"><h3>已保存的 AP 历史</h3><p class="small">采样起始于本次接入；不补造过去的曲线。</p><div style="height:190px"><canvas id="apHistoryChart" role="img" aria-label="AP 历史关联终端数"></canvas></div><div id="apHistory" class="small">读取中…</div></div>`;
    if (show && !$("apDialog").open) $("apDialog").showModal();
    try {
      const r = await fetch(
        "api/series?kind=ap&device=" +
          encodeURIComponent(c.seriesKey || c.name) +
          "&port=" +
          encodeURIComponent(a.id) +
          "&hours=24",
      );
      if (!r.ok) throw Error();
      const d = await r.json();
      if (vm.selected?.id !== id || vm.selected.controller !== controller)
        return;
      window.OpsCharts?.draw("apHistoryChart", d.points || [], "clients");
      $("apHistory").innerHTML = d.points?.length
        ? '<div class="table-wrap"><table><thead><tr><th>时间</th><th>终端数</th><th>RX / TX</th></tr></thead><tbody>' +
          d.points
            .map(
              (p) =>
                `<tr><td>${window.OpsCharts.clock(p.at)}</td><td>${n(p.clients)}</td><td>${rate(p.rx)} / ${rate(p.tx)}</td></tr>`,
            )
            .join("") +
          "</tbody></table></div>"
        : "尚无已保存历史，后续采样会持续累积。";
      if (d.legacyPoints?.length)
        $("apHistory").append(
          " 升级前的 " + d.legacyPoints.length + " 个样本另行留存。",
        );
    } catch {
      if (
        vm.selected?.id === id &&
        vm.selected.controller === controller &&
        $("apHistory")
      )
        $("apHistory").textContent = "历史暂未取得；上方保留当前采样。";
    }
  }
  async function load() {
    if (vm.busy) return;
    vm.busy = true;
    $("refresh").disabled = true;
    try {
      const read = await M.feeds();
      const d = await read("data/wireless.json");
      if (!Array.isArray(d.controllers)) throw Error();
      for (const c of d.controllers) c.clientsByRadio = M.radioLoads(c);
      vm.data = d;
      vm.failed = false;
      if (initial && params.get("controller") && !$("controller").value) {
        $("controller").innerHTML =
          "<option>" + e(params.get("controller")) + "</option>";
        $("controller").value = params.get("controller");
      }
      draw();
      $("status").textContent =
        "采样 " + date(d.generatedAt) + " · 原始表与设备状态各保留原时间";
      $("status").className = "small";
      if (initial && params.get("ap"))
        void openAP(params.get("controller"), params.get("ap"));
      initial = false;
    } catch {
      vm.failed = true;
      $("status").className = "status warn";
      $("status").textContent = vm.data
        ? "刷新失败，以下为上次采样；当前在线和关联状态待核。"
        : "尚未取得无线采样。请稍后刷新。";
      if (vm.data) draw();
    } finally {
      vm.busy = false;
      $("refresh").disabled = false;
    }
  }
  for (const b of document.querySelectorAll("[data-view]"))
    b.onclick = () => {
      vm.view = b.dataset.view;
      vm.page = 0;
      for (const tab of document.querySelectorAll("[data-view]"))
        tab.setAttribute("aria-selected", String(tab === b));
      $("wirelessPanel").setAttribute("aria-labelledby", b.id);
      drawTable();
    };
  for (const id of ["query", "controller", "state", "sort"])
    $(id).addEventListener(id === "query" ? "input" : "change", () => {
      vm.page = 0;
      drawTable();
    });
  $("reset").onclick = () => {
    $("query").value = "";
    $("controller").value = "";
    $("state").value = "";
    $("sort").value = "attention";
    vm.page = 0;
    drawTable();
  };
  $("prev").onclick = () => {
    vm.page--;
    drawTable();
  };
  $("next").onclick = () => {
    vm.page++;
    drawTable();
  };
  $("refresh").onclick = load;
  $("closeAP").onclick = () => $("apDialog").close();
  $("apDialog").addEventListener("close", () => (vm.selected = null));
  void load();
  setInterval(() => {
    if (!document.hidden) void load();
  }, 60000);
})();
