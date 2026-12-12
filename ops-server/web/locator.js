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
    date = (v) => (v ? String(v).replace("T", " ").slice(0, 19) : "未取得"),
    badge = (v, t = "muted") => `<span class="badge ${t}">${e(v)}</span>`;
  const vm = {
    native: null,
    providers: null,
    records: [],
    identities: new Map(),
    wireless: null,
    docs: [],
    nodes: new Map(),
    adj: new Map(),
    page: 0,
    limit: 10,
    selected: null,
    busy: false,
    errors: [],
    failed: false,
  };
  const params = new URL(location.href).searchParams;
  let requested = params.has("device") ? "node:" + params.get("device") : null;
  $("search").value = params.get("q") || "";
  async function json(p) {
    const r = await fetch(p, {
      cache: "no-store",
      signal: AbortSignal.timeout(18000),
    });
    if (!r.ok) throw Error(r.status);
    return r.json();
  }
  function live(at, minutes = 65) {
    return !vm.failed && M.fresh(at, minutes);
  }
  function nativeLive() {
    return (
      ["completed", "partial"].includes(vm.native?.attempt?.status) &&
      !vm.errors.includes("native") &&
      live(vm.native?.finishedAt)
    );
  }
  function edgeLive(x) {
    return !!x.current && nativeLive();
  }
  function nodeHref(id) {
    return "other-devices.html?device=" + encodeURIComponent(id);
  }
  function build() {
    vm.nodes = new Map((vm.native?.nodes || []).map((n) => [n.id, n]));
    vm.adj = new Map();
    for (const x of vm.native?.edges || [])
      for (const id of [x.a, x.b]) {
        if (!vm.adj.has(id)) vm.adj.set(id, []);
        vm.adj.get(id).push(x);
      }
    const docs = [];
    const model = vm.layout;
    const overlay =
      model?.nodes &&
      model?.edges &&
      vm.quick &&
      vm.controllers &&
      !vm.errors.some((k) => ["layout", "quick", "controllers"].includes(k))
        ? TopologyData.withHints(model, vm.controllers, vm.quick.hints)
        : [];
    const bindingsByNode = new Map();
    for (const edge of overlay) {
      if (
        !edge.inferred &&
        !(
          model.confirmed &&
          (edge.medium === "virtual" || edge.feature === "现场核对的逻辑聚合")
        )
      )
        continue;
      for (const side of ["a", "b"]) {
        const id = edge[side];
        if (!/控制器/.test(vm.nodes.get(id)?.role || "")) continue;
        const far = side === "a" ? "b" : "a";
        const name = vm.nodes.get(edge[far])?.name;
        if (name)
          bindingsByNode.set(id, {
            text: name + " " + edge[far + "Port"] + " ↔ " + edge[side + "Port"],
            at: edge.observedAt || model.updatedAt,
            label: edge.inferred ? "聚合方向推断" : "已维护逻辑连接",
          });
      }
    }
    for (const n of vm.nodes.values()) {
      const edges = vm.adj.get(n.id) || [],
        location = edges
          .filter(edgeLive)
          .map((x) => [x.aPort, x.bPort].join(" "))
          .join(" ");
      docs.push({
        id: "node:" + n.id,
        kind: n.category === "邻居发现" ? "neighbor" : "registered",
        title: n.name,
        ip: n.address || "",
        mac: "",
        type: n.role,
        source: n.category,
        hint: bindingsByNode.get(n.id),
        at: n.seenAt || bindingsByNode.get(n.id)?.at,
        current: nativeLive() && n.status === "complete",
        exact: [n.name, n.address],
        fields: [
          n.name,
          n.address,
          n.vendor,
          n.role,
          n.area,
          n.location,
          location,
        ],
        raw: n,
      });
    }
    const seeds = new Map((vm.providers?.devices || []).map((s) => [s.key, s]));
    const stations = AccessModel.claims(
      vm.errors.includes("wireless") ? [] : vm.wireless?.controllers,
      vm.nodes,
    );
    const evidence = AccessModel.assess(
      vm.records,
      vm.errors.includes("providers") ? null : vm.providers,
    );
    for (const r of evidence) {
      const ident = vm.identities.get(r.id) || {};
      const native = vm.nodes.get(seeds.get(r.locations?.[0]?.seed)?.nativeId);
      const n =
        nativeLive() &&
        AccessModel.binding(r, vm.nodes.get(r.registeredId), native?.scope);
      if (!n) r.registeredId = null;
      const address = AccessModel.evidence(ident, native?.scope, stations);
      const ips = address.ips;
      const locations = r.locations,
        loc = locations
          .map((l) =>
            [
              seeds.get(l.seed)?.display,
              vm.nodes.get(seeds.get(l.seed)?.nativeId)?.name,
              l.port,
              l.direction,
            ].join(" "),
          )
          .join(" ");
      docs.push({
        id: "wired:" + r.id,
        kind: "wired",
        title: n?.name || ips[0] || ident.mac || r.id,
        ip: ips.join(" / "),
        mac: ident.mac || "",
        type: r.vendor || "未登记地址",
        source: "双源核对",
        at: r.last,
        current: r.current && !vm.failed && !vm.errors.includes("records"),
        exact: [r.id, ident.mac, ...ips, n?.name].filter(Boolean),
        fields: [r.id, ident.mac, ...ips, n?.name, r.vendor, r.vlan, loc],
        address,
        raw: r,
      });
    }
    for (const rec of vm.access?.records || []) {
      const current =
        live(rec.at, 20) &&
        live(vm.access.generatedAt, 20) &&
        !vm.errors.includes("access");
      const address = AccessModel.evidence(rec, rec.scope, stations);
      const node = vm.nodes.get(rec.device);
      docs.push({
        id: "edge:" + rec.key,
        kind: "wired",
        title: node?.name ? node.name + " · " + rec.port : rec.mac,
        ip: address.ips.join(" / "),
        mac: rec.mac,
        type: "接入层采样",
        source: rec.ambiguous
          ? "位置待核"
          : rec.stable
            ? "连续同口"
            : rec.aggregationUnknown
              ? "聚合成员待核"
              : !rec.vlan
                ? "VLAN 待核"
                : "单轮学习",
        at: rec.at,
        current,
        raw: rec,
        edge: true,
        address,
        exact: [rec.mac, ...address.ips],
        fields: [rec.mac, ...address.ips, rec.name, rec.port, rec.vlan],
      });
    }
    // Enrich a wireless record with a registered name only through the provider's
    // verified hardware binding, matching management scope and VLAN. IP alone is not identity.
    const bindings = new Map();
    for (const r of evidence) {
      const registered = vm.nodes.get(r.registeredId),
        identity = vm.identities.get(r.id);
      if (
        !registered ||
        !identity?.mac ||
        r.identityConflict ||
        !r.vlan ||
        !registered.scope
      )
        continue;
      const key = registered.scope + "|" + r.vlan + "|" + M.mac(identity.mac);
      if (!bindings.has(key)) bindings.set(key, new Set());
      bindings.get(key).add(registered.id);
    }
    for (const c of vm.wireless?.controllers || []) {
      const scope = vm.nodes.get(c.id)?.scope;
      for (const s of c.stations || []) {
        const ids = bindings.get(scope + "|" + s.vlan + "|" + M.mac(s.mac));
        const registered = ids?.size === 1 ? vm.nodes.get([...ids][0]) : null;
        docs.push({
          id: "station:" + c.id + ":" + s.id,
          kind: "wireless",
          title: registered?.name || s.ip || s.mac || "无线终端",
          registeredId: registered?.id,
          ip: s.ip || "",
          mac: s.mac || "",
          type: "无线终端",
          source: "无线关联",
          at: s.seenAt,
          current:
            !vm.errors.includes("wireless") &&
            !c.retained &&
            !s.retained &&
            s.associated === true &&
            live(s.seenAt, 20) &&
            live(c.seenAt, 20),
          exact: [registered?.name, s.ip, s.mac].filter(Boolean),
          fields: [
            registered?.name,
            s.ip,
            s.mac,
            s.apName,
            s.ssid,
            s.vlan,
            s.vendor,
            c.name,
          ],
          raw: s,
          controller: c,
        });
      }
      for (const a of c.aps || []) {
        docs.push({
          id: "ap:" + c.id + ":" + a.id,
          kind: "wireless",
          title: a.name,
          ip: a.ip || "",
          mac: a.mac || "",
          type: "无线 AP",
          source: "控制器 AP 表",
          at: a.seenAt,
          current:
            !vm.errors.includes("wireless") &&
            !c.retained &&
            !a.retained &&
            a.online === true &&
            live(a.seenAt, 20) &&
            live(c.seenAt, 20),
          exact: [a.name, a.ip, a.mac].filter(Boolean),
          fields: [a.name, a.ip, a.mac, a.model, a.group, a.location, c.name],
          raw: a,
          controller: c,
        });
      }
    }
    vm.docs = docs;
  }
  function summary(d) {
    if (d.historicalIP) return "仅历史或待核地址，不用于判定当前接入位置";
    if (d.id.startsWith("station:"))
      return (
        (d.current ? "关联 AP：" : "上次关联 AP：") +
        (d.raw.apName || "尚未对齐") +
        (d.raw.ssid ? " · " + d.raw.ssid : "")
      );
    if (d.id.startsWith("ap:"))
      return (
        "归属控制器：" +
        d.controller.name +
        " · " +
        (d.current && d.raw.online === true
          ? "在线"
          : d.raw.online === false
            ? "离线"
            : "状态待核")
      );
    if (d.edge)
      return (
        (d.current ? "" : "上次观测 · ") +
        (d.raw.ambiguous
          ? "多处学习或身份冲突 · 待核"
          : d.raw.stable
            ? "连续同口"
            : d.raw.aggregationUnknown
              ? "聚合成员待核"
              : !d.raw.vlan
                ? "VLAN 待核"
                : "单轮线索") +
        " · " +
        d.raw.name +
        " " +
        d.raw.port
      );
    if (d.kind === "wired") {
      const candidates = d.raw.locations?.filter((x) => x.accessHint) || [];
      const visible = (d.raw.locations || []).filter(
        (l) => $("historical").checked || l.current,
      );
      return candidates.length
        ? "有 " + candidates.length + " 个接入方向线索"
        : "在 " + visible.length + " 个方向可见，末端待确认";
    }
    const edges = (vm.adj.get(d.raw.id) || []).filter(edgeLive),
      cand = edges.filter(
        (x) => x.kind === "fdb" && x.b === d.raw.id && x.candidate,
      ),
      lldp = edges.filter((x) => x.kind === "lldp");
    return cand.length
      ? "有 " + cand.length + " 个接入口候选"
      : lldp.length
        ? lldp.length + " 条邻居关系可核对"
        : edges.length
          ? "仅有转发方向，末端待确认"
          : d.hint
            ? d.hint.label + " · " + d.hint.text
            : "本轮缺少连接位置证据";
  }
  function filtered() {
    const q = $("search").value,
      kind = $("category").value;
    return vm.docs
      .map((d) => AccessModel.match(q, d, $("historical").checked))
      .filter(
        (d) =>
          d &&
          (!kind || kind === "all" || kind === d.kind) &&
          ($("historical").checked || d.current),
      )
      .sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.current) - Number(a.current) ||
          priority(a) - priority(b) ||
          a.title.localeCompare(b.title, "zh", { numeric: true }),
      );
  }
  function priority(d) {
    if (d.id.startsWith("station:") && d.registeredId) return -1;
    if (d.edge) return d.raw.stable ? 2.5 : 3.5;
    return d.raw.category === "登记外设"
      ? 0
      : d.kind === "registered"
        ? 1
        : d.id.startsWith("station:")
          ? 2
          : d.id.startsWith("ap:")
            ? 3
            : d.kind === "wired"
              ? 4
              : 5;
  }
  function renderResults() {
    const all = filtered(),
      pages = Math.max(1, Math.ceil(all.length / vm.limit));
    vm.page = Math.max(0, Math.min(vm.page, pages - 1));
    const warning = AccessModel.selectionWarning($("search").value, all);
    if (!all.some((d) => d.id === vm.selected))
      vm.selected = requested || warning ? null : all[0]?.id || null;
    const shown = all.slice(vm.page * vm.limit, (vm.page + 1) * vm.limit);
    $("resultTitle").textContent = $("search").value.trim()
      ? "检索结果"
      : "设备目录";
    $("resultCount").textContent =
      all.length + " 条匹配记录 · " + (warning || "不同来源可能指向同一设备");
    $("pages").textContent = vm.page + 1 + " / " + pages;
    $("prev").disabled = vm.page === 0;
    $("next").disabled = vm.page >= pages - 1;
    $("results").innerHTML =
      shown
        .map(
          (d) =>
            `<button class="result-item" data-result="${e(d.id)}" aria-pressed="${d.id === vm.selected}"><span class="result-top"><strong>${e(d.title)}</strong>${badge(d.source, d.current ? "info" : "muted")}</span><small>${e([d.ip, d.mac, d.type].filter(Boolean).join(" · "))}</small><span class="result-location">${e(summary(d))}</span><small>${d.current ? "观测于" : "上次记录"} ${date(d.at)}</small></button>`,
        )
        .join("") ||
      '<div class="empty"><strong>没有找到匹配记录</strong>请核对名称或地址，或清除筛选。尚未登记、离线及覆盖外设备可能没有记录。</div>';
    for (const b of $("results").querySelectorAll("button"))
      b.onclick = () => select(b.dataset.result, true);
    if (warning && !vm.selected && !requested) {
      $("detail").innerHTML =
        '<div class="status warn">' + e(warning) + "</div>";
    } else renderDetail(all.find((d) => d.id === vm.selected));
  }
  function select(id, scroll = false) {
    requested = id.startsWith("node:") ? id : null;
    vm.selected = id;
    const d = vm.docs.find((d) => d.id === id);
    if (!d) return;
    const u = new URL(location.href);
    if (d.id.startsWith("node:")) u.searchParams.set("device", d.raw.id);
    else u.searchParams.delete("device");
    u.searchParams.set("q", $("search").value);
    history.replaceState(null, "", u);
    renderResults();
    if (scroll && window.innerWidth < 760)
      $("detail").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function facts(items) {
    return (
      '<dl class="meta-grid">' +
      items
        .map(
          ([label, value]) =>
            `<div><dt>${e(label)}</dt><dd>${e(value ?? "未取得")}</dd></div>`,
        )
        .join("") +
      "</dl>"
    );
  }
  function nativeDetail(d) {
    const n = d.raw,
      all = (vm.adj.get(n.id) || []).filter(
        (x) => $("historical").checked || edgeLive(x),
      ),
      active = all.filter(edgeLive),
      cand = active.filter(
        (x) => x.kind === "fdb" && x.b === n.id && x.candidate,
      ),
      neighbors = active.filter((x) => x.kind === "lldp"),
      best = cand.length
        ? cand
        : neighbors.length
          ? neighbors.slice(0, 8)
          : (active.length ? active : all)
              .filter((x) => x.kind === "fdb")
              .sort(
                (a, b) =>
                  (vm.nodes.get(b.a)?.tier ?? -1) -
                  (vm.nodes.get(a.a)?.tier ?? -1),
              )
              .slice(0, 6);
    const verdict = cand.length
      ? "接入口候选，待现场核对"
      : neighbors.length
        ? "已取得邻居关系"
        : active.length
          ? "只能定位转发方向"
          : d.hint
            ? d.hint.label
            : "暂时不能确认连接位置";
    const details = (x) => {
      const mine = x.a === n.id,
        peer = vm.nodes.get(mine ? x.b : x.a);
      return `<div class="location-item"><div><a href="${nodeHref(peer?.id || "")}" data-native="${e(peer?.id || "")}">${e(peer?.name || "未登记对象")}</a><div class="port">${e(mine ? x.bPort : x.aPort)}</div><small>${e(x.confidence)}${x.vlan ? " · VLAN " + x.vlan : ""}<br>${e((x.methods || []).join(" · "))}</small></div><span>${edgeLive(x) ? "本轮取得" : "历史留存"}<br>${date(x.seenAt)}</span></div>`;
    };
    return (
      (d.hint
        ? '<div class="location-item"><div><b>' +
          e(d.hint.text) +
          "</b><small>" +
          e(d.hint.label) +
          " · " +
          e(date(d.hint.at)) +
          ' · 未取得物理口配对证据</small></div><a href="dashboard.html#topology">查看拓扑 →</a></div>'
        : "") +
      facts([
        ["管理地址", n.address || "未登记"],
        ["设备角色", n.role],
        ["厂商", n.vendor || "未取得"],
        ["管理重要性", n.importance + " · " + (n.importanceBasis || "待核")],
        ["身份来源", n.discovery],
        ["最近有效观测", date(n.seenAt)],
      ]) +
      `<div class="location-verdict"><strong>${verdict}</strong><p>${cand.length ? "候选端口基于当前取证范围；不能仅凭转发表认定物理直连。" : neighbors.length ? "双端互证与单端通告分别标注，按端口和原时间判断。" : "上联、聚合与共享方向都可能看到同一地址；以下线索不等于终端直接接入这些端口。"}</p></div><h3>优先核对的连接线索</h3>${best.map(details).join("") || (d.hint && "暂无独立的 LLDP 直连通告。") || '<div class="detail-empty">尚无有效连接记录。可查看采集覆盖，或补充现场接线信息。</div>'}<div class="detail-links"><a href="inventory.html?q=${encodeURIComponent(n.name)}">资产台账</a><a href="provider-evidence.html?device=${encodeURIComponent(n.id)}">跨来源核对</a>${n.category === "基础设备" ? '<a href="dashboard.html#devices">设备运行状态</a>' : ""}</div><details><summary>全部 ${all.length} 条关系与取证时间</summary>${all.map(details).join("")}</details>`
    );
  }
  function addressDetail(d) {
    const a = d.address;
    if (!a) return "";
    const rows = a.labels.map(
      (c) =>
        `<li>${e(c.ip)} · ${e(c.source)} · 行观测 ${e(date(c.at))}${c.tableAt ? " · 表读取 " + e(date(c.tableAt)) : ""} · ${c.otherMac ? "AC 在同域同 VLAN 记录了其他 MAC" : c.disagree ? "与 AC 地址不同" : c.usable ? "网关采样" : "历史或待核"}</li>`,
    );
    if (a.disagree && a.wireless.length)
      rows.unshift(
        "<li>AC 当前关联地址 " +
          e(a.wireless.join(" / ")) +
          "，记录有差异，不能据此认定地址冲突。</li>",
      );
    for (const ip of a.other)
      if (!a.labels.some((c) => c.ip === ip))
        rows.push("<li>" + e(ip) + " · 旧索引没有独立观测时间</li>");
    return rows.length ? "<h3>IP 证据</h3><ul>" + rows.join("") + "</ul>" : "";
  }
  function accessDetail(d) {
    const r = d.raw;
    return (
      '<div class="location-verdict"><strong>' +
      e(summary(d)) +
      "</strong><p>来自接入交换机动态地址表。连续同口表示两轮观察一致，不能单凭此记录认定直连。</p></div>" +
      facts([
        ["交换机", r.name],
        ["端口", r.port],
        ["MAC", d.mac],
        ["VLAN", r.vlan || "未取得"],
        ["采样时间", date(r.at)],
        ["前次同口", r.stable ? date(r.previous) : "暂无可比记录"],
      ]) +
      '<a href="' +
      nodeHref(r.device) +
      '">查看交换机与相邻设备 →</a>' +
      addressDetail(d)
    );
  }
  function wiredDetail(d) {
    if (d.edge) return accessDetail(d);
    const r = d.raw,
      seeds = new Map((vm.providers?.devices || []).map((s) => [s.key, s])),
      locs = (r.locations || [])
        .filter((l) => $("historical").checked || l.current)
        .sort(
          (a, b) =>
            Number(b.current) - Number(a.current) ||
            Number(b.accessHint) - Number(a.accessHint) ||
            Number(b.near) - Number(a.near),
        );
    return (
      facts([
        ["网关当前 IP", d.address?.ips.join(" / ") || "未取得"],
        ["MAC", d.mac || "当前未发布身份索引"],
        ["VLAN", r.vlan ?? "未确定"],
        ["厂商前缀", r.vendor || "未取得"],
        ["首次 / 最近出现", date(r.first) + " / " + date(r.last)],
        [
          "身份核对",
          r.identityConflict
            ? "存在冲突，暂缓认领"
            : r.registeredId
              ? "已匹配登记硬件标识"
              : "未匹配登记设备",
        ],
      ]) +
      addressDetail(d) +
      `<div class="location-verdict"><strong>${locs.some((x) => x.accessHint) ? "存在接入方向线索" : "末端接入口尚未确认"}</strong><p>以下是交换机学习地址的方向。两套软件读取同一交换机的同口记录，只能交叉核对读表结果。</p></div><h3>在哪台交换机、哪个端口看到</h3>${locs
        .map((l) => {
          const s = seeds.get(l.seed),
            n = vm.nodes.get(s?.nativeId);
          return `<div class="location-item"><div><a href="${nodeHref(s?.nativeId || "")}">${e(n?.name || s?.display || l.seed)}</a><div class="port">${e(l.port)}</div><small>${e(l.direction)} · ${l.near ? "两源 10 分钟内同口" : "按各来源原时刻核对"}</small>${Object.entries(
            l.reports || {},
          )
            .map(([k, t]) => `<small>${e(k)} · ${date(t)}</small>`)
            .join(
              "",
            )}</div>${badge(l.accessHint ? "接入方向线索" : !l.current ? "历史留存" : l.wasHint ? "接入口待核" : "转发方向", l.accessHint ? "warning" : "muted")}</div>`;
        })
        .join(
          "",
        )}<div class="detail-links"><a href="provider-evidence.html?q=${encodeURIComponent(r.id)}">查看来源回执</a>${r.registeredId ? `<a href="${nodeHref(r.registeredId)}">查看登记设备</a>` : ""}</div>`
    );
  }
  function wirelessDetail(d) {
    const r = d.raw,
      c = d.controller,
      isAP = d.id.startsWith("ap:"),
      ap = isAP ? r : (c.aps || []).find((a) => a.id === r.apId),
      items = isAP
        ? [
            ["IP / MAC", [r.ip, r.mac].filter(Boolean).join(" / ")],
            [
              "型号 / 软件版本",
              [r.model, r.version].filter(Boolean).join(" / "),
            ],
            ["序列号", r.serial || "未取得"],
            [
              "位置 / 分组",
              [r.location, r.group].filter(Boolean).join(" / ") || "未登记",
            ],
            ["关联终端数", r.clients ?? "未取得"],
            [
              "运行时间",
              typeof r.uptime === "number"
                ? (r.uptime / 86400).toFixed(1) + " 天"
                : "未取得",
            ],
          ]
        : [
            ["IP", r.ip || "控制器未提供"],
            ["MAC", r.mac],
            [
              "SSID / VLAN",
              [r.ssid, r.vlan]
                .filter((v) => v !== undefined && v !== null)
                .join(" / "),
            ],
            [
              "信噪比",
              r.snr === undefined || r.snr === null ? "未取得" : r.snr + " dB",
            ],
            [
              "关联时长",
              typeof r.uptime === "number" ? M.duration(r.uptime) : "未取得",
            ],
            [
              "信道 / 射频",
              [r.channel, r.radio]
                .filter((v) => v !== undefined && v !== null)
                .join(" / ") || "未取得",
            ],
          ];
    return (
      facts(items) +
      `<div class="location-verdict"><strong>${isAP ? "归属控制器：" + e(c.name) : (d.current ? "关联 AP：" : "上次关联 AP：") + e(r.apName || "待对齐")}</strong><p>${isAP ? "由控制器 AP 表提供在线状态、型号和负载。" : "依据控制器的终端关联表。"}<br>观测于 ${date(d.at)}${d.current ? "" : " · 当前关联或在线状态待更新"}</p></div>${
        !isAP
          ? facts([
              ["控制器", c.name],
              ["AP 管理地址", ap?.ip || "未取得"],
              ["AP 名称", ap?.name || r.apName || "待对齐"],
              [
                "AP 分组 / 位置",
                [ap?.group, ap?.location].filter(Boolean).join(" / ") ||
                  "未登记",
              ],
            ])
          : ""
      }<div class="detail-links"><a href="wireless.html?controller=${encodeURIComponent(c.name)}&ap=${encodeURIComponent(ap?.id || "")}">查看 AP、射频与终端 →</a></div>`
    );
  }
  function renderDetail(d) {
    if (!d) {
      $("detail").innerHTML = requested
        ? '<div class="empty"><strong>指定设备不存在或当前不可见</strong>请核对设备标识、采集状态和筛选条件，没有自动改选其他设备。</div>'
        : '<div class="empty"><strong>没有可查看的设备</strong>调整搜索词或筛选条件后重试。</div>';
      return;
    }
    $("detail").innerHTML =
      (d.historicalIP
        ? '<div class="status warn">该 IP 只在历史或冲突记录中出现。下方位置属于此 MAC，不代表该 IP 的当前使用者。</div>'
        : "") +
      `<div class="source-label">${e(d.source)} · ${e(d.type)}</div><h2>${e(d.title)}</h2>${badge(d.current ? "采样窗口内取得" : "上次记录 · 当前待核", d.current ? "good" : "warning")}${d.id.startsWith("node:") ? nativeDetail(d) : d.kind === "wired" ? wiredDetail(d) : wirelessDetail(d)}`;
    if (d.mac && M.mac(d.mac)) {
      const lookup = document.createElement("button");
      lookup.textContent = "查看接入历史";
      lookup.onclick = () => openTrace(d.mac);
      $("detail").append(lookup);
    }
    const box = $("detail"),
      factsEl = box.querySelector(".meta-grid"),
      verdict = box.querySelector(".location-verdict");
    if (verdict && factsEl) {
      factsEl.before(verdict);
      if (d.kind === "wireless")
        verdict.append(box.querySelector(".detail-links"));
    }
    for (const a of $("detail").querySelectorAll("[data-native]"))
      a.onclick = (evt) => {
        if (!vm.nodes.has(a.dataset.native)) return;
        evt.preventDefault();
        $("search").value = "";
        $("category").value = "all";
        vm.page = 0;
        vm.selected = "node:" + a.dataset.native;
        const index = filtered().findIndex((x) => x.id === vm.selected);
        if (index >= 0) vm.page = Math.floor(index / vm.limit);
        select(vm.selected);
      };
  }
  let traceToken = 0;
  function openTrace(mac) {
    $("traceMac").value = M.mac(mac) ? mac : "";
    $("traceList").replaceChildren();
    $("traceStatus").textContent =
      "需要现有拓扑维护密钥。只在可信管理网络使用，页面不保存密钥。";
    $("traceDialog").showModal();
  }
  $("trace").onclick = () => openTrace($("search").value);
  $("traceClose").onclick = () => $("traceDialog").close();
  $("traceDialog").onclose = () => {
    traceToken++;
    $("traceForm").reset();
    $("traceList").replaceChildren();
    $("traceStatus").textContent = "";
  };
  $("traceForm").onsubmit = async (event) => {
    event.preventDefault();
    const id = ++traceToken;
    const mac = M.mac($("traceMac").value),
      detail = $("traceRange").value === "detail";
    $("traceList").replaceChildren();
    if (!mac) {
      $("traceStatus").textContent = "请输入完整 MAC 地址。";
      return;
    }
    const key = $("traceKey").value;
    $("traceKey").value = "";
    $("traceStatus").textContent = "正在查询…";
    try {
      const r = await fetch("api/locations", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Topology-Key": key },
        body: JSON.stringify({ mac, detail }),
        cache: "no-store",
      });
      const v = await r.json();
      if (!r.ok) throw Error(v.error || "查询失败");
      if (id !== traceToken) return;
      const when = (t) =>
        new Date(1000 * t).toLocaleString("zh-CN", {
          hour12: false,
          timeZone: "Asia/Shanghai",
        });
      $("traceStatus").textContent = v.records.length
        ? "已取得 " +
          v.records.length +
          " 条，最近观测在前" +
          (v.records.length === 2100 ? "，仅展示前 2100 条" : "")
        : "所选时段没有可核实的接入记录。";
      $("traceList").innerHTML = v.records
        .map(
          (r) =>
            `<div class="location-item"><div><b>${e(r.site[0])} · ${e(r.site[1])}</b><small>${e(r.site[2])} ${r.site[3] ? "VLAN " + e(r.site[3]) : ""} · ${e(r.scope)}</small><small>${r.earlier ? "更早" : when(r.first)}${r.last !== r.first ? " — " + when(r.last) : ""}</small></div>${badge(r.kind === "wifi" ? "无线关联" : r.kind === "learned" ? "连续同口" : "双源方向")}</div>`,
        )
        .join("");
    } catch (err) {
      if (id === traceToken) $("traceStatus").textContent = err.message;
    }
  };
  async function load() {
    if (vm.busy) return;
    vm.busy = true;
    $("refresh").disabled = true;
    const files = {
      native: "data/relations/other-devices.json",
      layout: "api/topology",
      quick: "api/fast",
      controllers: "api/summary",
      providers: "data/relations/provider-evidence.json",
      access: "api/access",
      identities: "data/relations/endpoint-search.json",
      wireless: "data/wireless.json",
    };
    try {
      const readFeed = await M.feeds();
      const pairs = Object.entries(files),
        r = await Promise.allSettled(pairs.map(([, p]) => readFeed(p)));
      vm.errors = [];
      let success = 0;
      for (let i = 0; i < pairs.length; i++) {
        const k = pairs[i][0];
        if (r[i].status === "fulfilled") {
          success++;
          if (k === "identities") vm.index = r[i].value;
          else vm[k] = r[i].value;
        } else vm.errors.push(k);
      }
      vm.failed = success === 0;
      if (
        vm.providers?.detailPath &&
        /^data\/relations\/providers\/candidates-[a-f0-9]{20}\.json$/.test(
          vm.providers.detailPath,
        )
      ) {
        try {
          if (vm.detailPath !== vm.providers.detailPath) {
            vm.records = (await json(vm.providers.detailPath)).records || [];
            vm.detailPath = vm.providers.detailPath;
          }
        } catch {
          vm.errors.push("records");
        }
      }
      const identityMap = AccessModel.identities(vm.providers, vm.index);
      if (
        !identityMap ||
        vm.errors.some((k) =>
          ["providers", "identities", "records"].includes(k),
        )
      ) {
        vm.identities = new Map();
        vm.records = [];
        vm.detailPath = null;
        vm.errors.push("identityVersion");
      } else vm.identities = identityMap;
      if (vm.errors.includes("access")) vm.access = null;
      build();
      if (!vm.selected && requested) vm.selected = requested;
      if (vm.selected) {
        const index = filtered().findIndex((d) => d.id === vm.selected);
        if (index >= 0) vm.page = Math.floor(index / vm.limit);
      }
      renderResults();
      $("status").textContent =
        AccessModel.quality(vm.access) +
        " · " +
        vm.docs.length +
        " 条来源记录 · 连接观测 " +
        date(vm.native?.finishedAt) +
        " · 无线观测 " +
        date(vm.wireless?.generatedAt) +
        (vm.errors.includes("identityVersion")
          ? " · 身份与来源版本未对齐，双源地址暂未合并"
          : "") +
        (vm.errors.length ? " · 部分来源缺测，保留原时间" : "");
      $("status").className =
        "small" + (vm.errors.length ? " status warn" : "");
    } catch {
      $("status").textContent = "读取失败，请重试。";
      vm.failed = true;
    } finally {
      vm.busy = false;
      $("refresh").disabled = false;
    }
  }
  function releaseTarget() {
    requested = null;
    const url = new URL(location.href);
    if (url.searchParams.has("device")) {
      url.searchParams.delete("device");
      history.replaceState(null, "", url);
    }
  }
  let timer;
  $("search").addEventListener("input", () => {
    releaseTarget();
    clearTimeout(timer);
    timer = setTimeout(() => {
      vm.page = 0;
      vm.selected = null;
      renderResults();
    }, 120);
  });
  $("searchForm").onsubmit = (evt) => {
    releaseTarget();
    evt.preventDefault();
    clearTimeout(timer);
    vm.page = 0;
    vm.selected = null;
    renderResults();
    const u = new URL(location.href);
    u.searchParams.set("q", $("search").value);
    u.searchParams.delete("device");
    history.replaceState(null, "", u);
  };
  for (const id of ["category", "historical"])
    $(id).onchange = () => {
      releaseTarget();
      vm.page = 0;
      vm.selected = null;
      renderResults();
    };
  $("clearSearch").onclick = () => {
    releaseTarget();
    $("search").value = "";
    $("category").value = "all";
    $("historical").checked = true;
    vm.page = 0;
    vm.selected = null;
    history.replaceState(null, "", location.pathname);
    renderResults();
    $("search").focus();
  };
  $("prev").onclick = () => {
    vm.page--;
    renderResults();
  };
  $("next").onclick = () => {
    vm.page++;
    renderResults();
  };
  $("refresh").onclick = load;
  void load();
  setInterval(() => {
    if (!document.hidden) void load();
  }, 60000);
})();
