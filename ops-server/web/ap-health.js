(function (root) {
  "use strict";
  const node = typeof module === "object" && module.exports;
  const M = node ? require("./ops-model.js") : root.OpsModel;
  const finite = Number.isFinite;
  const title = (r) => r.name || r.mac || r.id || "未命名 AP";
  const group = (r) => r.controllerId || r.controller || "";
  const seconds = (at) => Date.parse(at) / 1000;
  const fresh = (at, end, minutes = 20) =>
    finite(at) && end >= at && end - at <= minutes * 60;
  const timeFormat = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const stamp = (at) => (finite(at) ? timeFormat.format(at * 1000) : "未取得");
  const clock = (at) => stamp(at).slice(-8);
  const lineRate = (v) =>
    finite(v) && v > 0
      ? v >= 1000
        ? v / 1000 + " Gbps"
        : v + " Mbps"
      : "待核";
  function timeline(points, end, h3c) {
    return (points || [])
      .filter((p) => fresh(p.at, end, 120))
      .sort((a, b) => a.at - b.at)
      .map((p) => ({
        at: p.at,
        position: (p.at - end + 7200) / 72,
        tone:
          p.online === true
            ? "up"
            : p.online !== false
              ? "gap"
              : h3c
                ? "left"
                : "down",
        label:
          p.online === true
            ? h3c
              ? "运行"
              : "在线"
            : p.online !== false
              ? "缺测"
              : h3c
                ? "非运行"
                : "离线",
      }));
  }
  function describe(r, end, stale = false) {
    const h3c = r.eventType === "leftRun";
    const online =
      !stale && fresh(seconds(r.seenAt), end) && typeof r.online === "boolean"
        ? r.online
        : null;
    const offline = !h3c && online === false,
      leftRun = h3c && online === false;
    const points = timeline(r.timeline, end, h3c);
    const comparable = points.some(
      (p, i) =>
        i &&
        p.tone !== "gap" &&
        points[i - 1].tone !== "gap" &&
        p.at > points[i - 1].at &&
        p.at - points[i - 1].at <= 900,
    );
    const frequent = !stale && r.frequent === true;
    const mapped = !!r.deviceId && r.index != null && String(r.index) !== "";
    const portLive = !stale && mapped && fresh(r.lldpAt, end, 65);
    const portSpeed = portLive && fresh(r.portAt, end) && finite(r.portSpeed) &&
      r.portSpeed > 0 ? r.portSpeed : null;
    const speed =
      portLive &&
      r.peerVerified !== false &&
      r.link === 1 &&
      fresh(r.speedAt, end) &&
      finite(r.speed) &&
      r.speed > 0
        ? r.speed
        : null;
    const downgraded =
      speed != null &&
      r.downgraded === true &&
      finite(r.previousSpeed) &&
      r.previousSpeed > speed;
    const slow = speed != null && speed < 1000;
    const portDrop = !downgraded && portSpeed != null && r.portDowngraded === true &&
      fresh(r.previousPortAt, r.portAt, 15) && r.previousPortAt < r.portAt &&
      finite(r.previousPortSpeed) && r.previousPortSpeed > portSpeed;
    const disconnected = portLive && r.link === 2;
    const issue =
      offline || leftRun || frequent || downgraded || portDrop || slow || disconnected;
    const health =
      online == null
        ? "状态待核"
        : offline
          ? "离线"
          : leftRun
            ? "非运行"
            : frequent
              ? "已恢复"
              : h3c
                ? "运行"
                : "在线";
    return {
      r,
      points,
      comparable,
      online,
      health,
      event: h3c ? "退出运行" : "离线",
      speed,
      portSpeed,
      watts: portLive && r.peerVerified !== false && finite(r.watts) ? r.watts : null,
      speedReason: stale
        ? "上次采样"
        : disconnected
          ? "数据口断开"
          : r.speedReason || "速率待核",
      flags: {
        all: true,
        issue,
        frequent,
        offline,
        leftRun,
        slow,
        downgraded,
        portDrop,
        unknown: online == null,
        noSpeed: speed == null,
      },
      priority:
        offline || leftRun
          ? 6
          : frequent
            ? 5
            : disconnected || downgraded || portDrop
              ? 4
              : slow
                ? 3
                : online == null
                  ? 2
                  : speed == null
                    ? 1
                    : 0,
      powerUrl: mapped
        ? "power.html?" +
          new URLSearchParams({ device: r.deviceId, port: r.index })
        : null,
      wirelessUrl:
        r.controller && r.id
          ? "wireless.html?" +
            new URLSearchParams({ controller: r.controller, ap: r.id })
          : null,
    };
  }
  const collator = new Intl.Collator("zh-CN", { numeric: true });
  function select(
    rows,
    { scope = "all", controller = "", query = "", order = "priority" } = {},
  ) {
    const count = (d) => (d.comparable ? d.r.drops : -1);
    return rows
      .filter(
        ({ r, flags }) =>
          flags[scope] &&
          (!controller || group(r) === controller) &&
          M.searchScore(
            query,
            [r.name, r.mac, r.device, r.port],
            [r.name, r.mac, r.model, r.controller, r.device, r.port],
          ),
      )
      .sort((a, b) => {
        const diff =
          order === "name"
            ? 0
            : order === "speed"
              ? (a.speed ?? Infinity) - (b.speed ?? Infinity)
              : order === "drops"
                ? count(b) - count(a)
                : b.priority - a.priority || count(b) - count(a);
        return (
          diff ||
          collator.compare(title(a.r), title(b.r)) ||
          collator.compare(group(a.r), group(b.r))
        );
      });
  }
  if (node) {
    module.exports = { describe, select, timeline, lineRate };
    return;
  }
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(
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
  const watt = (d) => (d.watts == null ? "—" : d.watts.toFixed(2) + " W");
  const filters = [
    ["all", "全部 AP"],
    ["offline", "当前离线"],
    ["leftRun", "H3C 非运行"],
    ["frequent", "反复异常"],
    ["downgraded", "AP 确认降速"],
    ["slow", "低于千兆"],
  ];
  const strip = (d) =>
    '<div class="timeline" role="img" aria-label="' +
    (d.points.map((p) => clock(p.at) + " " + p.label).join("，") ||
      "没有观测记录") +
    '">' +
    d.points
      .map(
        (p) =>
          `<i class="${p.tone}" style="left:${p.position}%" title="${clock(p.at)} ${p.label}"></i>`,
      )
      .join("") +
    "</div>";
  const badge = (d) =>
    `<span class="badge ${
      d.flags.offline
        ? "danger"
        : d.flags.leftRun
          ? "warning"
          : d.flags.unknown
            ? ""
            : "good"
    }">${d.health}</span>`;
  const dropText = (d) =>
    d.comparable
      ? d.r.drops === 0
        ? "未见新增"
        : d.event + " " + d.r.drops + " 次"
      : "样本不足";
  function row(d, i) {
    const r = d.r;
    const port = esc(r.device || "入口待核");
    const name = d.powerUrl ? `<a href="${esc(d.powerUrl)}">${port}</a>` : port;
    const change = d.flags.downgraded
      ? "AP 降速 · 原 " + lineRate(r.previousSpeed)
      : d.flags.portDrop
        ? "端口降速 · 原 " + lineRate(r.previousPortSpeed) + "，AP 待核"
      : d.speed == null && d.portSpeed != null
        ? "仅端口 · " + d.speedReason
      : d.flags.slow
        ? "低于千兆"
        : d.speed == null
          ? d.speedReason
          : "";
    return `<tr>
      <td><button class="link-button" data-ap="${i}">${esc(title(r))}</button><small>${esc(r.controller)} · ${esc(r.model || "型号待核")}</small></td>
      <td>${badge(d)}<small>${d.online === true && finite(r.clients) ? r.clients + " 终端" : esc(clock(seconds(r.seenAt)))}</small></td>
      <td>${strip(d)}<small>${esc(r.samples)} 次有效采样${d.comparable ? " · 变化 " + esc(r.changes) + " 次" : ""}</small></td>
      <td>${d.flags.frequent ? '<span class="alert">反复 · ' + esc(dropText(d)) + "</span>" : esc(dropText(d))}
        ${finite(r.lastDrop) ? "<small>最近 " + clock(r.lastDrop) + "</small>" : ""}</td>
      <td data-title="接入口">${name}<small>${esc(r.port || r.basis)}</small></td>
      <td data-title="协商速率">${lineRate(d.speed ?? d.portSpeed)}<small class="${d.flags.slow || d.flags.downgraded || d.flags.portDrop ? "alert" : ""}">${esc(change)}</small></td>
      <td data-title="实测功率">${watt(d)}</td></tr>`;
  }
  let data,
    rows = [],
    visible = [],
    page = 0,
    busy = false,
    stale = false;
  const limit = 24;
  function inspect(d) {
    const r = d.r;
    $("title").textContent = title(r);
    const state =
      {
        join: "加入中",
        joinConfirm: "等待确认",
        download: "下载中",
        config: "配置中",
        run: "运行",
      }[r.state] || r.state;
    const fields = [
      ["控制器 / 型号", [r.controller, r.model].filter(Boolean).join(" · ")],
      ["AP 地址", r.mac],
      ["AP 观测时间", stamp(seconds(r.seenAt))],
      ["控制器原状态", state],
      ["接入交换机 / 端口", [r.device, r.port].filter(Boolean).join(" · ")],
      ["邻居证据", r.basis],
      ["LLDP 观测时间", stamp(r.lldpAt)],
      ["本轮端口对应的 LLDP 时间", stamp(r.peerAt)],
      ["前轮端口对应的 LLDP 时间", stamp(r.previousPeerAt)],
      ["端口实测功率", watt(d)],
      [
        "AP 协商速率",
        d.speed == null
          ? d.speedReason
          : lineRate(d.speed) + (d.flags.slow ? " · 低于千兆" : ""),
      ],
      ["交换机端口速率", lineRate(d.portSpeed ?? d.speed)],
      ["交换机速率采样", stamp(r.portAt ?? r.speedAt)],
      ["端口速率变化", d.portSpeed != null && finite(r.previousPortSpeed)
        ? lineRate(r.previousPortSpeed) + " → " + lineRate(d.portSpeed) +
          (d.flags.portDrop ? "，仅确认端口降速，AP 身份待核" : "") : "待取得可比样本"],
      [
        "同一 AP 前次速率",
        d.speed != null && finite(r.previousSpeed)
          ? lineRate(r.previousSpeed) + (d.flags.downgraded ? " → 已降速" : "")
          : "待取得可比样本",
      ],
      ["前次速率采样", stamp(r.previousSpeedAt)],
    ];
    $("evidence").innerHTML =
      `${badge(d)} ${d.flags.frequent ? '<span class="badge warning">反复异常</span>' : ""}
      <p>${stale ? "上次记录，当前状态待核" : "打开时的快照"} · ${stamp(seconds(data.generatedAt))}</p>
      <dl>${fields.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v || "未取得")}</dd></div>`).join("")}</dl>
      <nav>${d.powerUrl ? '<a href="' + esc(d.powerUrl) + '">查看端口供电与历史 →</a>' : ""}
      ${d.wirelessUrl ? '<a href="' + esc(d.wirelessUrl) + '">查看射频与关联终端 →</a>' : ""}</nav>
      <h3>近 2 小时 · ${esc(dropText(d))}</h3>
      <p>${d.event === "退出运行" ? "H3C 退出运行态包含加入、下载与配置等过程。" : "离线次数只统计在线转为离线的记录。"}间隔超过 15 分钟或中间缺测时不跨段计数。</p>
      ${strip(d)}
      <ol>${d.points.map((p) => `<li class="${p.tone}">${clock(p.at)} · ${p.label}</li>`).join("")}</ol>`;
    $("detail").showModal();
    $("detail").scrollTop = 0;
  }
  function render(reset = true) {
    if (!data) return;
    if (reset) page = 0;
    const scope = $("scope").value;
    const active = select(rows, {
      controller: $("controller").value,
      query: $("query").value,
      order: $("order").value,
    });
    for (const [key] of filters) {
      const button = $("stats").querySelector('[data-scope="' + key + '"]');
      const count = active.filter((d) => d.flags[key]).length;
      const unknown =
        key === "offline" || key === "leftRun"
          ? !active.some((d) => d.online != null && d.r.eventType === key)
          : key === "frequent"
            ? !active.some((d) => d.comparable)
            : key === "slow"
              ? !active.some((d) => d.speed != null)
              : key === "downgraded" &&
                !active.some(
                  (d) => d.speed != null && finite(d.r.previousSpeed),
                );
      button.querySelector("strong").textContent =
        key !== "all" && (stale || unknown) ? "—" : count;
      button.classList.toggle("alert", key !== "all" && !stale && count > 0);
      button.setAttribute("aria-pressed", String(key === scope));
    }
    const selected = active.filter((d) => d.flags[scope]);
    const pages = Math.max(1, Math.ceil(selected.length / limit));
    page = Math.max(0, Math.min(page, pages - 1));
    visible = selected.slice(page * limit, (page + 1) * limit);
    $("rows").innerHTML =
      visible.map(row).join("") ||
      '<tr><td class="empty" colspan="7">' +
        (rows.length ? "没有符合筛选条件的 AP。" : "本轮没有取得 AP 记录。") +
        "</td></tr>";
    $("count").textContent =
      "显示 " +
      selected.length +
      " / " +
      rows.length +
      " 台 · " +
      active.filter((d) => d.flags.unknown).length +
      " 台状态待核";
    $("pages").textContent = page + 1 + " / " + pages;
    $("prev").disabled = page === 0;
    $("next").disabled = page >= pages - 1;
    if (reset) $("list").scrollTop = 0;
  }
  async function load() {
    if (busy) return;
    busy = true;
    $("refresh").disabled = true;
    try {
      const response = await fetch("api/ap-health", {
        cache: "no-store",
        signal: AbortSignal.timeout(18000),
      });
      if (!response.ok) throw Error();
      const incoming = await response.json();
      if (
        !Array.isArray(incoming.rows) ||
        !finite(seconds(incoming.generatedAt))
      )
        throw Error();
      data = incoming;
      stale = !M.fresh(data.generatedAt, 20);
      $("notice").hidden = !stale;
      $("notice").textContent = stale
        ? "监测快照已过期或时间异常，当前状态待核。"
        : "";
    } catch {
      stale = true;
      $("notice").hidden = false;
      $("notice").textContent = data
        ? "刷新失败，保留上次的时间线，当前状态待核。"
        : "未能读取 AP 监测数据，请刷新重试。";
      if (!data) $("count").textContent = "暂无监测数据";
    } finally {
      busy = false;
      $("refresh").disabled = false;
    }
    if (!data) return;
    const end = seconds(data.generatedAt);
    $("window").textContent =
      (stale ? "上次窗口 " : "采样窗口 ") +
      stamp(end - 7200) +
      " – " +
      stamp(end);
    const previous = $("controller").value;
    const groups = new Map(data.rows.map((r) => [group(r), r.controller]));
    if (previous && !groups.has(previous))
      groups.set(previous, "原控制器本轮缺测");
    $("controller").innerHTML =
      '<option value="">全部控制器</option>' +
      [...groups]
        .filter(([id]) => id)
        .map(
          ([id, name]) =>
            `<option value="${esc(id)}">${esc(name || id)}</option>`,
        )
        .join("");
    $("controller").value = previous;
    rows = data.rows.map((r) => describe(r, end, stale));
    render(false);
  }
  $("stats").innerHTML = filters
    .map(
      ([key, label]) =>
        `<button data-scope="${key}" aria-pressed="false">${label}<strong>—</strong></button>`,
    )
    .join("");
  $("stats").onclick = (event) => {
    const button = event.target.closest("[data-scope]");
    if (!button) return;
    $("scope").value =
      $("scope").value === button.dataset.scope ? "all" : button.dataset.scope;
    render();
  };
  $("rows").onclick = (event) => {
    const item = event.target.closest("[data-ap]");
    if (item) inspect(visible[item.dataset.ap]);
  };
  $("close").onclick = () => $("detail").close();
  $("query").oninput = () => render();
  for (const id of ["controller", "scope", "order"])
    $(id).onchange = () => render();
  $("reset").onclick = () => {
    $("query").value = $("controller").value = "";
    $("scope").value = "all";
    $("order").value = "priority";
    render();
  };
  function turn(step) {
    page += step;
    render(false);
    $("list").scrollTop = 0;
    if ($("list").getBoundingClientRect().top < 0)
      $("list").scrollIntoView({ block: "start" });
  }
  $("prev").onclick = () => turn(-1);
  $("next").onclick = () => turn(1);
  $("refresh").onclick = load;
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void load();
  });
  setInterval(() => {
    if (!document.hidden) void load();
  }, 60000);
  void load();
})(typeof window === "object" ? window : globalThis);
