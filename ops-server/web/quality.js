(function (root) {
  "use strict";
  const node = typeof module === "object" && module.exports;
  const M = node ? require("./ops-model.js") : root.OpsModel;
  const finite = Number.isFinite;
  const text = (v) => String(v ?? "").trim();
  const esc = (v) =>
    text(v).replace(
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
  const num = (v) => (finite(v) ? v.toLocaleString("zh-CN") : "—");
  const duration = (v) => (finite(v) ? v.toFixed(2) + " 秒" : "—");
  const ms = (v) => (finite(v) ? num(v) + " ms" : "—");
  const format = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
  const stamp = (v) => (finite(v) && v > 0 ? format.format(v * 1000) : "—");
  const rate = (n) =>
    !finite(n)
      ? "—"
      : n === 100 || n === 0
        ? n + "%"
        : n > 99.99
          ? ">99.99%"
          : n < 0.01
            ? "<0.01%"
            : n.toFixed(2) + "%";
  const sourceNames = {
    fast: "主干速率",
    metrics: "详细采集",
    access: "接入交换机",
    baseline: "基础巡检",
    relations: "邻居与转发",
  };
  const reasonNames = {
    controller_unavailable: "控制器未取得",
    controller_stale: "控制器过期",
    unknown_controller: "控制器类型未知",
    scope_missing: "缺少管理域",
    association_invalid: "关联无效或过期",
    ap_unresolved: "AP 映射不唯一或缺失",
    ap_unavailable: "AP 状态无效",
    invalid_mac: "无效地址",
    conflicting_associations: "关联冲突",
    duplicate: "重复观测",
    already_saved: "已入库",
  };
  function reason(v) {
    const s = text(v);
    if (!s) return "—";
    // Keep technical labels, never render connection strings, credentials or tracebacks.
    if (
      /(?:community|password|passwd|secret|authorization|bearer|token|api[-_ ]?key|口令|密码|密钥|凭据|:\/\/|traceback|[\r\n])/i.test(
        s,
      )
    )
      return "请核对采集日志";
    return Object.hasOwn(reasonNames, s) ? reasonNames[s] : s.slice(0, 350);
  }
  const stateNames = {
    up: ["已连接", "good"],
    down: ["已断开", "danger"],
    disabled: ["已禁用", ""],
    unknown: ["待核", ""],
  };
  function state(r, stale = false) {
    return !stale && Object.hasOwn(stateNames, r.state) ? r.state : "unknown";
  }
  function flags(r, links, stale = false) {
    if (!links)
      return {
        all: true,
        issue: r.bad > 0 || r.skipped > 0,
        bad: r.bad > 0,
        skipped: r.skipped > 0,
      };
    const current = state(r, stale);
    const frequent = r.down >= 2;
    return {
      all: true,
      frequent,
      down: current === "down",
      recovered: frequent && current === "up",
      disabled: current === "disabled",
      unknown: current === "unknown",
      up: current === "up",
    };
  }
  const collator = new Intl.Collator("zh-CN", { numeric: true });
  function filter(
    rows,
    links,
    { query = "", source = "", scope = "all", order = "priority" } = {},
    stale = false,
  ) {
    const keys = M.norm(query).split(/\s+/);
    function score(r) {
      if (order === "name") return 0;
      if (order === "duration") return r.maxMs ?? -1;
      if (order === "recent") return (links ? r.lastDown : r.lastBad) ?? -1;
      if (order === "down") return Number(state(r, stale) === "down");
      if (!links) return (r.bad || 0) + (r.skipped || 0);
      return r.down || 0;
    }
    return rows
      .filter((r) => {
        if ((source && r.source !== source) || !flags(r, links, stale)[scope])
          return false;
        const hay = M.norm(
          [
            r.name,
            r.port,
            r.peer,
            reason(r.reason),
            sourceNames[r.source],
          ].join(" "),
        );
        return keys.every((term) => hay.includes(term));
      })
      .sort(
        (a, b) =>
          score(b) - score(a) ||
          (order === "name"
            ? 0
            : links
              ? (b.down || 0) - (a.down || 0)
              : (b.bad || 0) - (a.bad || 0)) ||
          collator.compare(a.name, b.name) ||
          collator.compare(a.port || "", b.port || ""),
      );
  }
  function deviceIssues(issues, r) {
    if (!r.id) return [];
    return issues
      .filter((e) => e.id === r.id && e.source === r.source)
      .sort((a, b) => b.at - a.at);
  }
  function bucket(b) {
    return b.bad > 0
      ? "bad"
      : b.skipped > 0
        ? "skip"
        : b.good > 0
          ? "good"
          : "blank";
  }
  function total(s) {
    return finite(s.runs) && finite(s.missing) ? s.runs + s.missing : null;
  }
  if (node) {
    module.exports = {
      reason,
      rate,
      state,
      flags,
      filter,
      deviceIssues,
      bucket,
      total,
    };
    return;
  }
  const $ = (id) => document.getElementById(id);
  const names = (k) =>
    esc(
      data.sources.find((s) => s.key === k)?.title ||
        sourceNames[k] ||
        "未登记来源",
    );
  const small = (v) => `<small>${v}</small>`;
  const options = (items) =>
    items
      .map(
        ([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`,
      )
      .join("");
  const badge = (label, tone = "") =>
    `<span class="badge ${tone}">${esc(label)}</span>`;
  const cell = (value, detail) => value + small(detail);
  const period = (s) => (s >= 60 ? num(s / 60) + " 分钟" : num(s) + " 秒");
  const scopes = [
    ["all", "有变化的端口"],
    ["frequent", "反复中断"],
    ["recovered", "反复后已恢复"],
    ["down", "当前断开"],
    ["unknown", "状态待核"],
    ["disabled", "已禁用"],
  ];
  const deviceScopes = [
    ["all", "全部设备回执"],
    ["issue", "需要排查"],
    ["bad", "有未完整记录"],
    ["skipped", "有未尝试记录"],
  ];
  const defaults = () => ({
    query: "",
    source: "",
    scope: "all",
    order: "priority",
    page: 0,
  });
  const views = { links: defaults(), collection: defaults() };
  let links = false,
    view = views.collection,
    data = null,
    stale = false,
    visible = [],
    request = null;
  const limit = 20;
  const stateBadge = (r) => badge(...stateNames[state(r, stale)]);
  const summary = (b) =>
    stamp(b.at) +
    " · 完整 " +
    num(b.good) +
    " · 未完整或缺轮 " +
    num(b.bad) +
    " · 让行 " +
    num(b.skipped);
  function drawSources() {
    const list = data.sources;
    $("sources").innerHTML =
      list
        .map((s, i) => {
          const blocks = s.buckets || [];
          return `<div class="source-row">
        <button class="link-button" data-filter="${esc(s.key)}" aria-pressed="${view.source === s.key}">${cell(names(s.key), period(s.period) + " / 轮")}</button>
        <div class="completion">${cell("<b>" + esc(rate(s.rate)) + "</b>", "完整 " + num(s.good) + " / " + num(total(s)) + " 轮")}</div>
        <div class="quality-counts"><span>未完整 / 让行 / 缺轮</span><b class="${s.partial > 0 ? "attention" : ""}">${num(s.partial)}</b> / ${num(s.skipped)} / ${num(s.missing)}</div>
        <button class="strip" data-source-detail="${i}" aria-label="${names(s.key)}分时回执">${blocks.map((b) => `<i class="${bucket(b)}" title="${summary(b)}"></i>`).join("") || "暂无分时记录"}</button>
        <div class="received">${cell(num(s.lastReceived) + " / " + num(s.lastExpected) + (s.key === "fast" ? " 口" : " 台"), "首条 " + stamp(s.historyFrom))}</div>
        <div class="recent">${cell(stamp(s.last), duration(s.elapsed))}</div>
      </div>`;
        })
        .join("") || '<p class="empty">本时段尚无采集回执。</p>';
    const fast = list.find((s) => s.key === "fast"),
      p = data.position;
    const counters =
      !fast || fast.valid == null
        ? "暂无端口统计"
        : `双向速率有效 <b>${num(fast.valid)}</b> · 断开 <b>${num(fast.down)}</b> · 已读无速率 <b>${num(fast.warm)}</b>`;
    const warnings = list
      .filter((s) => s.warning)
      .map(
        (s) =>
          `<span class="attention">${names(s.key)} · ${esc(reason(s.warning))}</span>`,
      )
      .join("");
    $("receipts").innerHTML =
      `${warnings}<span><strong>最近快采</strong>${counters}</span>
      <span><strong>最近无线位置</strong>${p ? `读取 <b>${num(p.read)}</b> · 入库 <b>${num(p.accepted)}</b> · 跳过 <b>${num(p.skipped)}</b> <button class="link-button" data-position>原因明细</button>` : "暂无回执"}</span>`;
  }
  function drawLinks() {
    const rows = filter(
      data.links,
      true,
      { query: view.query, source: view.source },
      stale,
    );
    $("linkTotals").innerHTML = scopes
      .map(([key, label]) => {
        const count = rows.filter((r) => flags(r, true, stale)[key]).length;
        const value =
          stale && !["all", "frequent"].includes(key) ? "—" : num(count);
        return `<button data-scope="${key}" aria-pressed="${view.scope === key}">${label}<b class="${count && ["down", "frequent"].includes(key) ? "attention" : ""}">${value}</b></button>`;
      })
      .join("");
  }
  function controls() {
    $("query").value = view.query;
    $("query").placeholder = links ? "设备、端口或邻居" : "设备或采集原因";
    const keys = links ? ["fast", "metrics"] : Object.keys(sourceNames);
    $("source").innerHTML = options([
      ["", "全部来源"],
      ...keys.map((k) => [k, sourceNames[k]]),
    ]);
    $("source").value = view.source;
    $("scope").innerHTML = options(
      links ? [...scopes, ["up", "当前连接"]] : deviceScopes,
    );
    $("scope").value = view.scope;
    $("order").innerHTML = options([
      ["priority", links ? "中断次数优先" : "异常优先"],
      ["recent", "最近异常优先"],
      links ? ["down", "当前断开优先"] : ["duration", "耗时最高优先"],
      ["name", "按名称"],
    ]);
    $("order").value = view.order;
    $("listTitle").textContent = links ? "端口变化记录" : "逐设备回执";
    $("foot").textContent = links
      ? "点击端口查看断开和恢复的原始时刻。快采与详细采集的周期不同，短于采样间隔的变化可能未被记录。"
      : "点击设备查看失败、未尝试与重试明细。未完整包括部分读回和全部未读回，已取得的有效数据仍会保留。让行表示任务主动跳过，缺轮表示未取得预期回执。";
  }
  function row(r, i, labels) {
    const open = (label) =>
      `<button class="link-button" data-row="${i}">${esc(label || "未命名")}</button>`;
    const cells = links
      ? [
          cell(open(r.port), esc(r.name)),
          cell(stateBadge(r), stamp(r.seenAt)),
          cell(
            r.down >= 2
              ? badge(num(r.down) + " 次 · 反复", "warning")
              : num(r.down) + " 次",
            "恢复 " + num(r.up) + " 次",
          ),
          cell(stamp(r.lastDown), "恢复 " + stamp(r.lastUp)),
          cell(esc(r.peer || "邻居待核"), names(r.source)),
        ]
      : [
          cell(
            open(r.name),
            names(r.source) +
              (String(r.id).startsWith("legacy:") ? " · 旧标识" : ""),
          ),
          num(r.runs) + " 轮",
          (r.bad > 0
            ? badge(num(r.bad) + " 轮", "warning")
            : num(r.bad) + " 轮") + small("跳过 " + num(r.skipped) + " 轮"),
          cell(ms(r.meanMs), "最高 " + ms(r.maxMs)),
          cell(stamp(r.last), "异常 " + stamp(r.lastBad)),
          esc(reason(r.reason)),
        ];
    return (
      "<tr>" +
      cells.map((v, j) => `<td data-label="${labels[j]}">${v}</td>`).join("") +
      "</tr>"
    );
  }
  function table(reset = false) {
    if (!data) return;
    if (reset) {
      view.page = 0;
      $("list").scrollTop = 0;
    }
    if (links) drawLinks();
    else
      for (const button of $("sources").querySelectorAll("[data-filter]"))
        button.setAttribute(
          "aria-pressed",
          String(button.dataset.filter === view.source),
        );
    const selected = filter(
      links ? data.links : data.devices,
      links,
      view,
      stale,
    );
    const pages = Math.max(1, Math.ceil(selected.length / limit));
    view.page = Math.max(0, Math.min(view.page, pages - 1));
    visible = selected.slice(view.page * limit, (view.page + 1) * limit);
    $("count").textContent = links
      ? num(selected.length) + " 个端口"
      : num(selected.length) +
        " 条设备回执 · " +
        num(selected.filter((r) => flags(r, false).issue).length) +
        " 条需排查";
    const labels = links
      ? [
          "端口 / 设备",
          "当前状态 / 观测",
          "中断 / 恢复",
          "最近断开 / 恢复",
          "邻居 / 来源",
        ]
      : [
          "设备 / 来源",
          "采集轮次",
          "未完整 / 跳过",
          "平均 / 最长耗时",
          "最近采集 / 异常",
          "最近原因",
        ];
    $("cols").innerHTML =
      "<tr>" + labels.map((s) => "<th>" + s + "</th>").join("") + "</tr>";
    $("rows").innerHTML =
      visible.map((r, i) => row(r, i, labels)).join("") ||
      `<tr><td class="empty" colspan="${labels.length}">${links ? "没有符合条件的变化记录。缺测时无法判断是否发生中断。" : "没有符合条件的设备回执。"}</td></tr>`;
    $("pages").textContent = view.page + 1 + " / " + pages;
    $("prev").disabled = view.page === 0;
    $("next").disabled = view.page >= pages - 1;
  }
  function render() {
    $("collectionView").hidden = links;
    $("linksView").hidden = !links;
    if (!data) return;
    $("contents").hidden = false;
    $("window").textContent =
      (stale ? "上次窗口 " : "") +
      stamp(data.at - data.hours * 3600) +
      " – " +
      stamp(data.at) +
      " · 北京时间";
    if (!links) drawSources();
    table();
  }
  function route() {
    links = location.hash === "#links";
    view = links ? views.links : views.collection;
    for (const a of document.querySelectorAll(".tabs a")) {
      if (a.hash === (links ? "#links" : "#collection"))
        a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    if ($("detail").open) $("detail").close();
    controls();
    render();
    $("list").scrollTop = 0;
  }
  function modal(title, body) {
    $("title").textContent = title;
    $("asOf").textContent =
      (stale ? "上次回执" : "打开时的快照") + " · " + stamp(data.at);
    $("drill").innerHTML = body;
    $("detail").showModal();
    $("detail").scrollTop = 0;
  }
  const listOf = (rows, empty) =>
    rows.length
      ? "<ul>" + rows.map((s) => "<li>" + s + "</li>").join("") + "</ul>"
      : `<p class="note">${empty}</p>`;
  function inspect(r) {
    if (links) {
      const events = [...(r.events || [])].sort((a, b) => b.at - a.at);
      modal(
        [r.name, r.port].join(" · "),
        `${stateBadge(r)} ${names(r.source)} · 最近观测 ${stamp(r.seenAt)}
        <p>邻居 ${esc(r.peer || "待核")} · 中断 ${num(r.down)} 次 · 恢复 ${num(r.up)} 次</p>
        ${r.down + r.up > events.length ? '<p class="note">仅展示最近 ' + num(events.length) + " 条变化。</p>" : ""}
        ${listOf(
          events.map(
            (e) =>
              stamp(e.at) +
              " " +
              (e.kind === "down"
                ? badge("断开", "danger")
                : badge("恢复", "good")) +
              (e.legacy ? " 旧记录 · 未留存管理状态" : ""),
          ),
          "未取得事件明细。",
        )}`,
      );
      return;
    }
    const issues = deviceIssues(data.issues, r),
      unit = r.source === "fast" ? "口" : "台";
    modal(
      r.name,
      `<p>${names(r.source)} · 最近采集 ${stamp(r.last)}</p>
      <p>共 ${num(r.runs)} 轮 · 未完整 ${num(r.bad)} 轮 · 跳过 ${num(r.skipped)} 轮</p>
      <h3>异常回执 · 最近在前</h3>
      ${data.issues.length >= 500 ? '<p class="note">本次共返回最近 500 条，较早的异常可能未列出。</p>' : ""}
      ${listOf(
        issues.map(
          (
            e,
          ) => `<b>${stamp(e.at)}</b> · 用时 ${ms(e.elapsedMs)}<br>${esc(reason(e.reason))}
        ${small("失败或无效 " + num(e.failed) + " " + unit + " · 未尝试 " + num(e.skipped) + " " + unit + " · 重试 " + num(e.retries) + " 次")}`,
        ),
        r.bad || r.skipped
          ? "本次返回未包含该设备的异常明细。"
          : "本时段没有该设备的异常回执。",
      )}`,
    );
  }
  async function refresh() {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const timer = setTimeout(() => controller.abort(), 18000),
      hours = Number($("hours").value);
    $("refresh").disabled = true;
    if (data?.hours !== hours) {
      data = null;
      $("contents").hidden = true;
      $("window").textContent = "正在读取回执…";
      $("notice").hidden = true;
    }
    try {
      const result = await fetch("api/quality?hours=" + hours, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!result.ok) throw Error();
      const next = await result.json();
      if (request !== controller) return;
      if (
        next.hours !== hours ||
        !finite(next.at) ||
        ![next.sources, next.devices, next.issues, next.links].every(
          Array.isArray,
        )
      )
        throw Error();
      data = next;
      stale = !M.fresh(new Date(data.at * 1000).toISOString(), 5);
      $("notice").hidden = !stale;
      $("notice").textContent = stale
        ? "回执时间过期或异常，当前链路状态待核。"
        : "";
      render();
    } catch {
      if (request !== controller) return;
      stale = true;
      $("notice").hidden = false;
      $("notice").textContent = data
        ? "刷新失败，保留上一窗口的回执，当前链路状态待核。"
        : "暂时无法读取采集质量，请刷新重试。";
      if (!data) $("window").textContent = "未取得回执";
      render();
    } finally {
      clearTimeout(timer);
      if (request === controller) {
        request = null;
        $("refresh").disabled = false;
      }
    }
  }
  $("contents").onclick = (e) => {
    const button = e.target.closest("button");
    if (!button || !data) return;
    const d = button.dataset;
    if (d.row != null) inspect(visible[d.row]);
    if (d.filter) {
      $("source").value = view.source === d.filter ? "" : d.filter;
      $("source").onchange();
    }
    if (d.scope) {
      $("scope").value = view.scope === d.scope ? "all" : d.scope;
      $("scope").onchange();
    }
    if (d.position != null) {
      const reasons = Object.entries(data.position?.reasons || {}).sort(
        (a, b) => b[1] - a[1],
      );
      modal(
        "最近无线位置回执",
        listOf(
          reasons.map(([k, v]) => esc(reason(k)) + " · " + num(v) + " 条"),
          "未返回跳过原因。",
        ),
      );
    }
    if (d.sourceDetail != null) {
      const s = data.sources[d.sourceDetail];
      const issues = data.issues.filter(
        (e) => !e.id && e.source === s.key && e.name === "整轮",
      );
      modal(
        s.title + " · 分时回执",
        `<p>窗口内首条 ${stamp(s.historyFrom)} · 每 ${period(s.period)} 一轮</p>
        <p>整轮异常可能来自旧版汇总。逐设备明细仅覆盖实际保存了设备回执的轮次。</p>
        ${issues.length ? "<h3>整轮异常</h3>" + listOf(issues.map((e) => stamp(e.at) + " · " + esc(reason(e.reason)))) : ""}
        <h3>分时记录 · 最近在前</h3>
        ${listOf([...(s.buckets || [])].reverse().map(summary), "没有分时记录。")}`,
      );
    }
  };
  for (const id of ["source", "scope", "order"])
    $(id).onchange = () => {
      view[id] = $(id).value;
      table(true);
    };
  $("query").oninput = () => {
    view.query = $("query").value;
    table(true);
  };
  $("reset").onclick = () => {
    Object.assign(view, defaults());
    controls();
    table(true);
  };
  function turn(delta) {
    view.page += delta;
    table();
    $("list").scrollTop = 0;
    if ($("list").getBoundingClientRect().top < 0)
      $("list").scrollIntoView({ block: "start" });
  }
  $("prev").onclick = () => turn(-1);
  $("next").onclick = () => turn(1);
  $("close").onclick = () => $("detail").close();
  $("refresh").onclick = refresh;
  $("hours").onchange = refresh;
  window.addEventListener("hashchange", route);
  const poll = () => {
    if (!document.hidden && !request) void refresh();
  };
  document.addEventListener("visibilitychange", poll);
  setInterval(poll, 60000);
  route();
  void refresh();
})(typeof window === "object" ? window : globalThis);
