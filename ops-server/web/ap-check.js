(function (root) {
  "use strict";
  const node = typeof module === "object" && module.exports;
  const M = node ? require("./ops-model.js") : root.OpsModel;
  const labels = [
    "复测仍丢包",
    "仅首轮丢包",
    "离线",
    "测试不完整",
    "身份待核",
    "无管理地址",
    "正常",
  ];
  const pending = new Set(["测试不完整", "身份待核", "无管理地址"]);
  const collator = new Intl.Collator("zh-CN", { numeric: true });
  const compare = (a, b) => collator.compare(a || "", b || "");
  const name = (r) => r.name || r.ip || r.mac || "未命名 AP";
  const verdict = (r) =>
    labels.includes(r.verdict) ? r.verdict : "测试不完整";
  const device = (r) => [r.switchName, r.switchIp].filter(Boolean).join(" · ");
  const packets = [
    ["small", "首轮 56 B"],
    ["large", "首轮 1350 B"],
    ["reSmall", "复测 56 B"],
    ["reLarge", "复测 1350 B"],
  ];

  function rate(miss, sent) {
    return Number.isSafeInteger(miss) &&
      Number.isSafeInteger(sent) &&
      sent > 0 &&
      miss >= 0 &&
      miss <= sent
      ? (miss * 100) / sent
      : null;
  }
  function worst(row, repeat) {
    const keys = repeat ? ["reSmall", "reLarge"] : ["small", "large"];
    return Math.max(
      ...keys.map((k) => rate(row[k + "Miss"], row[k + "Sent"]) ?? -1),
    );
  }
  function matches(row, scope) {
    if (!scope || scope === "all") return true;
    return scope === "pending"
      ? pending.has(verdict(row))
      : verdict(row) === scope;
  }
  function select(
    rows,
    {
      query = "",
      controller = "",
      switchName = "",
      scope = "all",
      order = "priority",
    } = {},
  ) {
    const terms = M.norm(query).split(/\s+/).filter(Boolean);
    const byDevice = (a, b) =>
      compare(device(a), device(b)) || compare(a.port, b.port);
    return rows
      .filter((row) => {
        if (
          (controller && row.controller !== controller) ||
          (switchName && device(row) !== switchName) ||
          !matches(row, scope)
        )
          return false;
        if (!terms.length) return true;
        const exact = [row.ip, row.mac, row.switchIp];
        const fields = [
          ...exact,
          row.name,
          row.model,
          row.controller,
          row.switchName,
          row.port,
          row.basis,
          row.remark,
          verdict(row),
        ];
        return terms.every((term) => M.searchScore(term, exact, fields));
      })
      .sort((a, b) => {
        const diff =
          order === "port"
            ? byDevice(a, b)
            : order === "name"
              ? 0
              : order === "first" || order === "repeat"
                ? worst(b, order === "repeat") - worst(a, order === "repeat")
                : labels.indexOf(verdict(a)) - labels.indexOf(verdict(b)) ||
                  worst(b, true) - worst(a, true) ||
                  worst(b, false) - worst(a, false);
        return (
          diff ||
          compare(name(a), name(b)) ||
          compare(a.controller, b.controller)
        );
      });
  }
  function extraMiss(r) {
    return (r.follow || []).reduce(
      (sum, a) => sum + (a.smallMiss || 0) + (a.largeMiss || 0),
      0,
    );
  }
  if (node) {
    module.exports = { rate, worst, select, verdict, device, extraMiss };
    return;
  }

  const $ = (id) => document.getElementById(id);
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
  const text = (v) => esc(v || "—");
  const clock = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const stamp = (v) =>
    Number.isFinite(Date.parse(v)) ? clock.format(Date.parse(v)) : "—";
  const watts = (v) =>
    Number.isFinite(v) && v >= 0 ? v.toFixed(2) + " W" : "—";
  const speed = (v) =>
    Number.isFinite(v) && v > 0
      ? v >= 1000
        ? v / 1000 + " Gbps"
        : v + " Mbps"
      : "—";
  const state = (r) =>
    r.online === true ? "在线" : r.online === false ? "未在线" : "状态待核";
  const tone = (v) =>
    v === "正常"
      ? "good"
      : v === "复测仍丢包" || v === "离线"
        ? "danger"
        : "warning";
  const totals = [
    ["all", "全部 AP"],
    ["复测仍丢包"],
    ["仅首轮丢包"],
    ["离线"],
    ["pending", "待核或缺测"],
    ["正常"],
  ];

  function cell(row, [key, label]) {
    const miss = row[key + "Miss"],
      sent = row[key + "Sent"];
    const value = rate(miss, sent);
    const display =
      value == null
        ? "—"
        : "<b>" +
          Number(value.toFixed(1)) +
          "%</b><small>" +
          miss +
          " / " +
          sent +
          "</small>";
    return (
      '<td data-label="' +
      label +
      '" class="rate' +
      (value > 0 ? " loss" : "") +
      '">' +
      display +
      "</td>"
    );
  }
  function row(r, i) {
    const v = verdict(r);
    return `<tr>
      <td><button type="button" class="link-button" data-row="${i}">${esc(name(r))}</button><small>${text(r.controller)}</small></td>
      <td>${text(r.ip)}<small>${text(r.mac)}</small></td>
      <td><span class="badge ${tone(v)}">${v}</span><small>${state(r)}${extraMiss(r) > 0 ? " · 追加有丢包" : ""}</small></td>
      <td>${text(r.switchName || r.switchIp)}
        <small> ${r.deviceId && r.portIndex ? '<a href="power.html?device=' + encodeURIComponent(r.deviceId) + "&port=" + encodeURIComponent(r.portIndex) + '">' + text(r.port) + "</a>" : text(r.port)}</small>
        ${r.switchName && !r.portIndex ? "<small>仅上游方向 · 末端待核</small>" : ""}</td>
      <td>${speed(r.speed)}<small>${watts(r.watts)}</small></td>
      ${packets.map((p) => cell(r, p)).join("")}</tr>`;
  }
  function inspect(r) {
    $("title").textContent = name(r);
    const fields = [
      ["检测结论", verdict(r)],
      ["记录状态", state(r)],
      ["首轮时间", stamp(r.at)],
      ["复测时间", stamp(r.reAt)],
      ["控制器", r.controller],
      ["AP 型号", r.model],
      ["管理地址", r.ip],
      ["MAC", r.mac],
      ["交换机", r.switchName],
      ["交换机地址", r.switchIp],
      ["端口线索", r.port],
      ["协商速率 / 功率", speed(r.speed) + " / " + watts(r.watts)],
      ["关联依据", r.basis],
      ["报告备注", r.remark],
      ...(r.follow || []).map((p, i) => [
        "追加 " + (i + 1) + " · " + stamp(p.at),
        "小包丢 " +
          p.smallMiss +
          "/" +
          p.sent +
          " · 大包丢 " +
          p.largeMiss +
          "/" +
          p.sent,
      ]),
    ];
    $("evidence").innerHTML =
      "<dl>" +
      fields
        .map(
          ([k, v]) => "<div><dt>" + k + "</dt><dd>" + text(v) + "</dd></div>",
        )
        .join("") +
      "</dl><p>交换机和端口仅提供接入线索。沿途各段都可能影响 ICMP 应答，无法据此判定末端故障。</p>";
    $("detail").showModal();
    $("detail").scrollTop = 0;
  }

  let rows = [],
    visible = [],
    page = 0;
  function options(id, label, values) {
    $(id).replaceChildren(new Option(label, ""));
    for (const v of [...new Set(values.filter(Boolean))].sort(compare))
      $(id).add(new Option(v, v));
  }
  function render(reset = true) {
    if (reset) page = 0;
    const active = select(rows, {
      query: $("query").value,
      controller: $("controller").value,
      switchName: $("switch").value,
      order: $("order").value,
    });
    const scope = $("verdict").value;
    for (const button of $("totals").querySelectorAll("button")) {
      const key = button.dataset.scope;
      const count = active.filter((r) => matches(r, key)).length;
      button.querySelector("strong").textContent = count;
      button.classList.toggle(
        "alert",
        count > 0 && ["复测仍丢包", "离线"].includes(key),
      );
      button.setAttribute("aria-pressed", String(key === scope));
    }
    const selected = active.filter((r) => matches(r, scope));
    const size = Number($("limit").value) || rows.length;
    const pages = Math.max(1, Math.ceil(selected.length / size));
    page = Math.max(0, Math.min(page, pages - 1));
    visible = selected.slice(page * size, (page + 1) * size);
    $("rows").innerHTML =
      visible.map(row).join("") ||
      '<tr><td colspan="9" class="empty">没有符合条件的 AP，请调整筛选条件。</td></tr>';
    $("list").scrollTop = 0;
    $("count").textContent =
      "符合条件 " + selected.length + " / " + rows.length + " 台";
    $("pages").textContent = "第 " + (page + 1) + " / " + pages + " 页";
    $("prev").disabled = page === 0;
    $("next").disabled = page >= pages - 1;
  }
  function turn(delta) {
    page += delta;
    render(false);
    if ($("list").getBoundingClientRect().top < 55) $("list").scrollIntoView();
  }
  function show(report) {
    rows = report.rows;
    const extra = rows
      .filter((r) => r.follow?.length)
      .sort((a, b) => extraMiss(b) - extraMiss(a));
    if (extra.length) {
      $("supplement").hidden = false;
      $("followTitle").textContent =
        "追加对照 · " +
        stamp(report.followAt) +
        " · " +
        extra.length +
        " 台中 " +
        extra.filter((r) => extraMiss(r) > 0).length +
        " 台有未回应 · 展开核对";
      $("followRows").innerHTML = extra
        .map(
          (r, i) =>
            '<div class="follow"><button class="link-button" data-follow="' +
            i +
            '">' +
            esc(name(r)) +
            "</button>" +
            r.follow
              .map(
                (p) =>
                  "<span><small>" +
                  esc(stamp(p.at)) +
                  "</small>" +
                  [p.smallMiss, p.largeMiss]
                    .map((v) =>
                      v ? "<em>" + v + "/" + p.sent + "</em>" : "0/" + p.sent,
                    )
                    .join("　") +
                  "</span>",
              )
              .join("") +
            "<span>" +
            text(r.switchName) +
            " · " +
            text(r.port) +
            "<small>" +
            text(r.basis) +
            "</small></span></div>",
        )
        .join("");
      $("followRows").onclick = (e) => {
        const b = e.target.closest("[data-follow]");
        if (b) inspect(extra[Number(b.dataset.follow)]);
      };
    }
    $("source").textContent = report.source || "未登记";
    $("window").textContent =
      stamp(report.startedAt) + " 至 " + stamp(report.endedAt);
    options(
      "controller",
      "全部控制器",
      rows.map((r) => r.controller),
    );
    options("switch", "全部交换机", rows.map(device));
    $("verdict").add(new Option("全部结论", "all"));
    $("verdict").add(new Option("待核或缺测", "pending"));
    for (const v of labels) $("verdict").add(new Option(v, v));
    $("totals").innerHTML = totals
      .map(
        ([key, label]) =>
          '<button type="button" data-scope="' +
          key +
          '">' +
          (label || key) +
          "<strong></strong></button>",
      )
      .join("");
    $("totals").onclick = (event) => {
      const b = event.target.closest("[data-scope]");
      if (!b) return;
      $("verdict").value =
        $("verdict").value === b.dataset.scope ? "all" : b.dataset.scope;
      render();
    };
    $("rows").onclick = (event) => {
      const b = event.target.closest("[data-row]");
      if (b) inspect(visible[b.dataset.row]);
    };
    $("query").oninput = () => render();
    for (const id of ["controller", "switch", "verdict", "order", "limit"])
      $(id).onchange = () => render();
    $("reset").onclick = () => {
      $("query").value = "";
      for (const id of ["controller", "switch", "verdict", "order"])
        $(id).selectedIndex = 0;
      render();
    };
    $("prev").onclick = () => turn(-1);
    $("next").onclick = () => turn(1);
    render();
    $("notice").hidden = true;
    $("report").hidden = false;
  }
  async function load() {
    const empty = "暂无已保存的 AP Ping 报告。可返回 AP 接入监测查看日常采样。";
    try {
      const response = await fetch("api/ap-check", {
        cache: "no-store",
        signal: AbortSignal.timeout(18000),
      });
      if (response.status === 404 || response.status === 204) {
        $("notice").textContent = empty;
        return;
      }
      if (!response.ok) throw Error();
      const report = await response.json();
      if (!Array.isArray(report?.rows)) throw Error();
      if (!report.rows.length) $("notice").textContent = empty;
      else show(report);
    } catch {
      $("notice").classList.add("warn");
      $("notice").textContent =
        "暂时无法读取 AP Ping 报告，请稍后重新打开本页。";
    }
  }
  void load();
})(typeof window === "object" ? window : globalThis);
