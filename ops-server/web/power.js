(function () {
  "use strict";
  const $ = (id) => document.getElementById(id),
    M = OpsModel;
  const esc = (v) =>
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
    );
  const date = (v) => (v ? String(v).replace("T", " ").slice(0, 19) : "未取得");
  const watts = (v, precision = 2) =>
    Number.isFinite(v) ? v.toFixed(precision) + " W" : "—";
  const pct = (v) => (Number.isFinite(v) ? v.toFixed(1) + "%" : "—");
  function budgetNote(g) {
    if (!g.live) return "上次观测";
    if (g.state === 3) return "电源故障";
    if (g.conflict) return "上报可用功率为零，与已分配或实测功率矛盾，请核实";
    if (g.state === 2) return "电源关闭";
    if (g.zero) return "上报可用功率为零，请核实";
    if (g.full) return "余量耗尽";
    if (g.high) return "到达预警线";
    if (g.nominalOnly) return "可用功率缺测，仅按额定值显示占用";
    return g.state === 1 ? "供电中" : "电源状态未知";
  }
  const params = new URL(location.href).searchParams;
  let groups = [],
    visible = [],
    chosen = params.get("device") || "",
    sort = 0,
    token = 0,
    first = true,
    busy = false;
  const gid = (g) => g.device.id + "." + g.id;
  const label = (g) =>
    g.device.name + (g.device.power.groups.length > 1 ? " · " + g.id : "");
  const meter = (g) =>
    `<div class="meter ${g.attention ? "alert" : ""}"><i style="width:${Math.min(100, Math.max(0, g.ratio || 0))}%"></i></div>`;
  function select(group = null, scope = "all") {
    chosen = group ? gid(group) : "*";
    $("q").value = "";
    $("scope").value = scope;
    const u = new URL(location.href);
    for (const key of ["device", "port"]) u.searchParams.delete(key);
    u.searchParams.delete("group");
    if (group) {
      u.searchParams.set("device", group.device.id);
      u.searchParams.set("group", group.id);
    }
    $("missingTarget").hidden = true;
    first = false;
    history.replaceState(null, "", u);
    render();
  }
  function stats() {
    const live = groups.filter((g) => g.live),
      ports = live.flatMap((g) => g.ports),
      on = ports.filter((p) => p.state === 3),
      active = live.filter((g) => g.state === 1),
      denied = ports.filter(
        (p) => p.denied > 0 || p.hpState === 1 || p.overload > 0 || p.short > 0,
      ),
      valid = ports.filter((p) =>
        [p.denied, p.overload, p.short].every(Number.isFinite),
      ).length,
      read = active.filter((g) => Number.isFinite(g.watts)),
      risks = live.filter((g) => g.attention);
    const items = [
      ["交换机供电中", active.length + " / " + groups.length, "all"],
      ["供电端口", on.length + " / " + ports.length, "on"],
      [
        "整机实测合计",
        read.length
          ? watts(
              read.reduce((n, g) => n + g.watts, 0),
              0,
            )
          : "—",
        "all",
      ],
      ["预算或电源预警", risks.length, "budget"],
      ["拒供或过载等", denied.length || (valid ? 0 : "待比较"), "denied"],
      ["端口待排查", ports.filter((p) => p.issues.length).length, "issue"],
    ];
    $("counts").textContent =
      "本轮 " +
      valid +
      "/" +
      ports.length +
      " 口可比较" +
      (ports.length - valid
        ? "，" + (ports.length - valid) + " 口待比较。"
        : "。");
    $("stats").innerHTML = items
      .map(
        ([k, v, key], i) =>
          `<button data-filter="${key}" class="metric ${i >= 3 && Number(v) > 0 ? "issue" : ""}"><span class="metric-label">${k}</span><b class="metric-value">${v}</b></button>`,
      )
      .join("");
  }
  function render() {
    const group = groups.find((g) => gid(g) === chosen),
      query = M.norm($("q").value),
      scope = $("scope").value;
    const filtered = groups.filter((g) => scope !== "budget" || g.attention);
    $("selectGroup").innerHTML =
      '<option value="*">全部交换机</option>' +
      groups
        .map(
          (g) =>
            `<option value="${esc(gid(g))}" ${group === g ? "selected" : ""}>${esc(label(g))} · ${g.alerts ? g.alerts + " 待查" : g.live ? g.active + " 口供电 · " + pct(g.ratio) : "采样过期"}</option>`,
        )
        .join("");
    $("groups").innerHTML =
      filtered
        .map(
          (g) =>
            `<button class="switch ${g === group ? "chosen" : ""}" aria-pressed="${group === g}" data-id="${esc(gid(g))}"><span><b>${esc(label(g))}</b><span class="${g.attention ? "bad-status" : ""}">${!g.live ? "已过期" : g.state === 2 ? "未启用" : g.state === 3 ? "电源故障" : g.conflict ? "功率矛盾" : g.zero ? "零功率" : pct(g.ratio)}</span></span>${meter(g)}<span><small>${watts(g.watts, 0)} / ${watts(g.capacity, 0)}</small><small>${g.live ? g.active + " 口供电" : "上次观测"}${g.alerts ? '<b class="bad-status"> · ' + g.alerts + " 待查</b>" : ""}</small></span></button>`,
        )
        .join("") || '<p class="small">没有预算预警或电源故障</p>';
    $("title").textContent = group
      ? label(group)
      : scope === "budget"
        ? "预算或电源预警"
        : "全部供电端口";
    if (group) {
      const g = group;
      $("budget").innerHTML =
        `<div class="row"><div class="values"><span>实测<b>${watts(g.watts, 0)}</b></span><span>${g.nominalOnly ? "额定" : "上报可用"}<b>${watts(g.capacity, 0)}</b></span><span>${g.allocated != null ? "分配后余量" : "实测余量"}<b>${watts(g.available, 0)}</b></span><span>占用<b>${pct(g.ratio)}</b></span></div><button class="item" id="budgetHistory">整机功率曲线 →</button></div>${meter(g)}<div class="row"><span class="note">${esc(g.device.model)} · ${esc(g.device.address)} · ${g.threshold ? "设备预警线 " + g.threshold + "%" : "参考预警线 80%"}${g.allocated != null ? " · 已分配 " + watts(g.allocated, 0) : ""}</span><span class="${!g.live || g.attention ? "bad-status" : "note"}">${budgetNote(g)} · ${esc(date(g.device.power.at).slice(11))}</span></div>`;
      $("budgetHistory").onclick = () => inspect(g, null);
    } else {
      $("budget").innerHTML =
        '<span class="small">各交换机独立供电，空闲功率不能跨机使用。选择交换机查看功率预算、预警线和整机曲线。</span>';
    }
    visible = [];
    for (const g of group ? [group] : filtered)
      for (const p of g.ports) {
        if (
          query &&
          !M.norm(
            [
              g.device.name,
              g.device.address,
              g.device.model,
              p.name,
              p.peer?.name,
              p.peer?.controller,
            ].join(" "),
          ).includes(query)
        )
          continue;
        if (
          !{
            all: true,
            budget: true,
            on: g.live && p.state === 3,
            issue: p.issues.length,
            denied:
              g.live &&
              (p.denied > 0 ||
                p.overload > 0 ||
                p.short > 0 ||
                p.hpState === 1),
            off: g.live && [1, 2].includes(p.state),
            baseline:
              g.live &&
              [p.denied, p.overload, p.short].some((v) => !Number.isFinite(v)),
            unknown: !g.live || p.watts == null || p.state == null,
          }[scope]
        )
          continue;
        visible.push({ g, p });
      }
    if (sort)
      visible.sort((a, b) => sort * ((a.p.watts ?? -1) - (b.p.watts ?? -1)));
    $("count").textContent =
      visible.length +
      " 口 · " +
      visible.filter((r) => r.g.live && r.p.state === 3).length +
      " 供电";
    $("ports").innerHTML =
      visible
        .map(({ g, p }, i) => {
          const ap = p.peer;
          const state = PowerModel.apStatus(ap);
          const tag =
            state === "在线" || state === "运行"
              ? state + " · " + (ap.clients ?? "—") + " 终端"
              : state
                ? "AP " + state
                : ap
                  ? ap.verified ? "AP 状态待核" : "邻居线索"
                  : "";
          const link =
            p.link === 1
              ? p.speed
                ? p.speed + " M"
                : "已连接"
              : p.link === 2
                ? "断开"
                : "—";
          return `<tr data-line="${i}"><td><button class="item" data-line="${i}">${esc(p.name)}</button>${group ? "" : "<small>" + esc(label(g)) + "</small>"}</td><td><span class="badge ${p.tone}">${esc(p.label)}</span></td><td class="watts">${g.live ? watts(p.watts) : "—"}</td><td title="${esc(ap?.source)}">${esc(ap?.name || "—")}<small>${esc(tag)}</small></td><td>${g.live ? esc(link) : "—"}</td><td>${p.pdClass ? "Class " + (p.pdClass - 1) : "—"} / ${["—", "关键", "高", "低"][p.priority] || "—"}</td><td>${g.live ? [p.denied, p.overload, p.short].map((v) => v ?? "—").join(" / ") : "—"}</td></tr>`;
        })
        .join("") || '<tr><td colspan="7">没有符合条件的端口。</td></tr>';
    $("scroll").scrollTop = 0;
  }
  function inspect(g, p) {
    const d = g.device;
    $("itemTitle").textContent =
      label(g) + (p ? " · 端口 " + p.name : " · 整机");
    $("itemTag").textContent =
      date(d.power.at) + (g.live ? " 采样" : " 历史样本");
    const fields = p
      ? [
          ["供电状态", p.label],
          ["实测功率", watts(p.watts, 3)],
          ["设备上报峰值", watts(p.peak, 3)],
          ["端口配置上限", watts(p.limit)],
          ["端口 / PSE 索引", p.name + " / " + p.id],
          [
            "数据口 / PoE 管理状态",
            [p.dataAdmin, p.admin]
              .map((i) => ({ 1: "启用", 2: "禁用" })[i] || "未知")
              .join(" / "),
          ],
          [
            "本轮拒供 / 过载 / 短路",
            [p.denied, p.overload, p.short].map((v) => v ?? "—").join(" / "),
          ],
          [
            "累计次数",
            [p.deniedTotal, p.overloadTotal, p.shortTotal]
              .map((v) => v ?? "—")
              .join(" / "),
          ],
          [
            "邻居 / 证据",
            [p.peer?.name, p.peer?.source].filter(Boolean).join(" · ") ||
              "未取得",
          ],
          [
            "控制器 / 终端数",
            [p.peer?.controller, p.peer?.clients]
              .filter((v) => v != null)
              .join(" · ") || "—",
          ],
        ]
      : [
          ["实测 / 额定", watts(g.watts) + " / " + watts(g.nominalCapacity)],
          ["设备上报可用功率", watts(g.reportedCapacity)],
          ["已分配 / 余量", watts(g.allocated) + " / " + watts(g.available)],
          ["预算状态", budgetNote(g)],
        ];
    $("info").innerHTML =
      `<dl class="meta-grid">${fields.map(([k, v]) => "<div><dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd></div>").join("")}</dl>${p?.peer?.name ? '<a href="other-devices.html?q=' + encodeURIComponent(p.peer.name) + '">查看邻居和终端位置 →</a>' : ""}<h3>功率变化</h3><div class="periods"><button data-h="24">24小时</button><button data-h="168">7天</button><button data-h="2160">90天</button><button data-h="9600">13个月</button></div><div class="plot"><canvas id="powerPlot" aria-label="供电功率曲线"></canvas></div><p class="small" id="status"></p><p id="intervals"></p><p class="small">功率按 10 分钟采样。端口峰值取自设备，统计起点可能早于所选时段。累计拒供等计数只用于对照，重启或回落时不计算增量。</p>`;
    if (!$("inspector").open) $("inspector").showModal();
    async function plot(h) {
      const request = ++token;
      for (const b of $("info").querySelectorAll("button"))
        b.classList.toggle("active", +b.dataset.h === h);
      $("intervals").textContent = "";
      $("status").textContent = "正在读取…";
      try {
        const r = await fetch(
          "api/trend?" +
            new URLSearchParams({
              kind: p ? "power" : "budget",
              device: d.seriesKey,
              port: p ? p.key : g.id,
              hours: h,
            }),
        );
        if (!r.ok) throw Error();
        const v = await r.json();
        if (request !== token) return;
        OpsCharts.draw("powerPlot", v.points, "power", {}, v.period);
        if (p) {
          const totals = ["denied", "overload", "short"].map((k) => {
            const vals = v.points.map((r) => r[k]).filter(Number.isFinite);
            return vals.length ? vals.reduce((a, b) => a + b, 0) : "—";
          });
          $("intervals").textContent =
            "有效区间新增拒供 / 过载 / 短路  " + totals.join(" / ");
        }
        const vals = v.points
          .map((x) => x.wattsMax ?? x.watts)
          .filter(Number.isFinite);
        $("status").textContent =
          (v.period === 3600 ? "按小时汇总" : "10 分钟明细") +
          " · " +
          v.points.length +
          " 点" +
          (vals.length
            ? " · 时段最高 " + watts(Math.max(...vals))
            : " · 暂无有效读数");
      } catch {
        if (request === token) $("status").textContent = "功率历史暂不可读";
      }
    }
    for (const b of $("info").querySelectorAll("button"))
      b.onclick = () => plot(+b.dataset.h);
    void plot(24);
  }
  async function load() {
    if (busy) return;
    busy = true;
    $("refresh").disabled = true;
    try {
      const read = await M.feeds();
      const [a, b, c, disk] = await Promise.allSettled(
        [
          "api/power",
          "data/relations/other-devices.json",
          "api/ap-health",
          "api/fast",
        ].map((path) => read(path)),
      );
      if (!a.value?.devices?.length) throw Error();
      groups = PowerModel.build(a.value, b.value, c.value);
      const partial = groups.filter(
        (g) => !g.live || g.device.status !== "complete",
      ).length;
      const free = disk.value?.freeGiB,
        current = M.fresh(disk.value?.generatedAt, 2);
      $("capacity").textContent =
        current && Number.isFinite(free)
          ? " · 存储可用 " + free.toFixed(1) + " GiB"
          : "";
      const low = current && Number.isFinite(free) && free < 10;
      $("notice").hidden = Boolean(b.value && c.value && !partial && !low);
      $("notice").textContent = [
        low
          ? free <= 5
            ? "存储余量不足，暂停新增趋势历史"
            : "存储余量低于 10 GiB，请核对备份和数据库增长"
          : "",
        partial ? partial + " 组采集过期或部分完成" : "",
        !b.value || !c.value ? "邻居或控制器数据暂未取得" : "",
      ]
        .filter(Boolean)
        .join(" · ");
      $("time").textContent = "每 10 分钟 · " + date(a.value.generatedAt);
      const explicit = first && (params.has("device") || params.has("port"));
      const requested = explicit
        ? PowerModel.target(
            groups,
            params.get("device"),
            params.get("port"),
            params.get("group"),
          )
        : null;
      if (
        (explicit && !requested) ||
        (!first && chosen !== "*" && !groups.some((g) => gid(g) === chosen))
      ) {
        $("missingTarget").hidden = false;
        if ($("inspector").open) $("inspector").close();
        chosen = "*";
      } else if (requested) {
        chosen = gid(requested.group);
        $("missingTarget").hidden = true;
      } else if (!chosen) chosen = groups[0] ? gid(groups[0]) : "*";
      const scroll = $("scroll").scrollTop;
      stats();
      render();
      if (!first) $("scroll").scrollTop = scroll;
      if (first) {
        $("groups")
          .querySelector(".chosen")
          ?.scrollIntoView({ block: "nearest", inline: "nearest" });
        if (requested?.port) inspect(requested.group, requested.port);
      }
      if (!explicit || requested) first = false;
    } catch {
      $("notice").hidden = false;
      $("notice").textContent = "本轮供电数据未取得，请稍后刷新。";
      if (groups.length) {
        groups.forEach((g) => {
          g.live = false;
          g.active = 0;
          g.attention = false;
          g.ports.forEach((p) => Object.assign(p, PowerModel.status(p, false)));
        });
        stats();
        render();
      }
    } finally {
      busy = false;
      $("refresh").disabled = false;
    }
  }
  $("q").oninput = () => {
    chosen = "*";
    first = false;
    $("missingTarget").hidden = true;
    render();
  };
  $("scope").onchange = render;
  $("order").onclick = () => {
    sort = sort === -1 ? 1 : -1;
    $("order").textContent = "实测功率 " + (sort < 0 ? "↓" : "↑");
    render();
  };
  $("selectGroup").onchange = () =>
    select(groups.find((g) => gid(g) === $("selectGroup").value));
  $("groups").onclick = (evt) => {
    const b = evt.target.closest("[data-id]");
    if (b) select(groups.find((g) => gid(g) === b.dataset.id));
  };
  $("stats").onclick = (evt) => {
    const b = evt.target.closest("[data-filter]");
    if (b) select(null, b.dataset.filter);
  };
  $("ports").onclick = (evt) => {
    const row = visible[evt.target.closest("[data-line]")?.dataset.line];
    if (row) inspect(row.g, row.p);
  };
  $("close").onclick = () => $("inspector").close();
  $("inspector").onclose = () => token++;
  $("all").onclick = () => select();
  $("reset").onclick = () => {
    sort = 0;
    $("order").textContent = "实测功率 ↕";
    select(groups[0]);
  };
  $("refresh").onclick = load;
  setInterval(() => {
    if (!document.hidden) void load();
  }, 60000);
  void load();
})();
