(function () {
  "use strict";
  const $ = (id) => document.getElementById(id),
    M = OpsModel,
    T = TopologyData;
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
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const iconOptions = [
    ["", "自动识别"],
    ["router", "路由器"],
    ["layer3-switch", "三层交换机"],
    ["switch", "交换机"],
    ["wireless-controller", "无线控制器"],
    ["access-point", "无线 AP"],
  ];
  let data = {},
    model = null,
    dirty = false,
    editing = false,
    focus = null,
    selected = null,
    shownGroups = [],
    allGroups = [],
    detailToken = 0;
  const tools = $("graphPanel").querySelector(".graph-tools");
  const switches = document.createElement("div");
  switches.className = "graph-extra-controls";
  switches.style.display = "contents";
  switches.innerHTML =
    '<label class="check"><input id="graphMembers" type="checkbox">展开成员</label><label class="check"><input id="graphValues" type="checkbox" checked>流量</label>';
  tools.append(switches);
  const controls = document.createElement("div");
  controls.className = "topology-maintain";
  controls.innerHTML =
    '<button id="editTopology" aria-label="编辑拓扑">维护</button><button id="addTopologyNode" hidden>加设备</button><button id="saveTopology" hidden>保存位置 / 结构</button><button id="cancelTopology" hidden>放弃修改</button><span id="topologyMessage" role="status"></span>';
  tools.append(controls);
  $("graphPanel").querySelector(".graph-footer").innerHTML =
    '<span class="legend-direction"><b>箭头指向接收端</b><span id="mapLegend">单击链路查看两端口与流量</span></span><span id="topologyMode"></span><span id="graphStatus" role="status"></span>';
  const dialog = document.createElement("dialog");
  dialog.id = "topologySaveDialog";
  dialog.className = "topology-save-dialog";
  dialog.setAttribute("aria-labelledby", "topologySaveTitle");
  dialog.innerHTML =
    '<form method="dialog"><h2 id="topologySaveTitle">保存拓扑位置与结构</h2><p class="small">当前位置按视图保存。设备离线仍保留节点，采集只更新状态与流量；每次保存保留上一版。</p><label>维护密钥<input type="password" id="topologyKey" autocomplete="off" required></label><label class="check"><input id="topologyConfirmed" type="checkbox">已按现场核对连接结构</label><p class="small">密钥位于服务器 relations/site/topology-edit.key，不会保存在浏览器。</p><p id="topologySaveError" role="alert"></p><div class="page-actions"><button type="button" id="cancelSave">取消</button><button type="button" id="confirmTopologySave" class="primary">保存</button></div></form>';
  document.body.append(dialog);
  const review = document.createElement("div");
  review.id = "topologyHintReview";
  $("topologyConfirmed").closest("label").after(review);
  let reviewed = [],
    baseline = M.deviceLookup();
  function sourceName(n) {
    return (
      n?.sourceName ||
      (data.relations?.nodes || []).find((x) => x.id === n?.id)?.name ||
      n?.name ||
      ""
    );
  }
  function draft() {
    const nodes = (data.relations?.nodes || [])
      .filter((n) => n.category === "基础设备")
      .map((n) => ({
        id: n.id,
        name: n.name.startsWith("convergence_")
          ? (baseline(n.id, n.name)?.area ||
              n.name.replace("convergence_", "")) + "汇聚"
          : n.name,
        sourceName: n.name,
        address: n.address || "",
        role: n.role || "",
        tier: n.tier,
        area: baseline(n.id, n.name)?.area || "",
        note: "",
      }));
    const ids = new Set(nodes.map((n) => n.id));
    return {
      schema: 1,
      version: 0,
      confirmed: false,
      nodes,
      edges: (data.relations?.edges || [])
        .filter((x) => x.kind === "lldp" && ids.has(x.a) && ids.has(x.b))
        .map((x, i) => ({
          id: "observed-" + i,
          a: x.a,
          b: x.b,
          aPort: x.aPort,
          bPort: x.bPort,
          confidence: x.confidence,
        })),
      layouts: {},
    };
  }
  function state(n) {
    const b = baseline(n.id, sourceName(n));
    if (!data.current || !M.fresh(data.current.ts) || !b)
      return { label: "状态待核", color: "#8c9db0", code: "unknown" };
    return b.on === 1
      ? { label: "在线", color: "#54ce8b", code: "up" }
      : b.on === 0
        ? { label: "不可达", color: "#f37d79", code: "down" }
        : { label: "状态待核", color: "#8c9db0", code: "unknown" };
  }
  function layoutKey() {
    return focus ? "focus:" + focus : $("graphScope").value || "backbone";
  }
  const branch = document.createElement("div");
  branch.id = "branchPath";
  branch.hidden = true;
  tools.after(branch);
  let fast = null,
    updating = false;
  function displayEdges() {
    return T.withHints(model, data.telemetry, fast?.hints);
  }
  function hintTime(h) {
    const minutes = M.age(h.observedAt);
    if (!Number.isFinite(minutes) || minutes < -1) return "观测时间待核";
    const elapsed =
      minutes >= 1440
        ? Math.floor(minutes / 1440) + " 天前"
        : minutes >= 60
          ? Math.floor(minutes / 60) + " 小时前"
          : Math.floor(Math.max(0, minutes)) + " 分钟前";
    return date(h.observedAt) + "（" + elapsed + "）";
  }
  function showReview() {
    const confirmed = $("topologyConfirmed").checked;
    const endpoint = (id, port) =>
      esc(model.nodes.find((n) => n.id === id)?.name || id) +
      " · " +
      esc(port || "端口未登记");
    reviewed = displayEdges().filter((e) => e.inferred);
    review.innerHTML =
      !confirmed || !reviewed.length
        ? ""
        : "<p>虚线仅表示推断。请逐条核对，保存逻辑连接不会自动配对物理成员。</p>" +
          reviewed
            .map(
              (h) =>
                `<label>${endpoint(h.a, h.aPort)} ↔ ${endpoint(h.b, h.bPort)}<small>${esc(h.label)} · ${esc(hintTime(h))} · ${h.vlans.length} 个 VLAN</small><select><option value="">请选择处理方式</option><option value="verified"${h.aPort && h.bPort ? "" : " disabled"}>已现场核对，保存这条逻辑连接</option><option value="omit">不纳入，确认后隐藏</option></select></label>`,
            )
            .join("");
  }
  $("topologyConfirmed").onchange = showReview;
  function openBranch(id) {
    detail(false);
    focus = id;
    $("graphQuery").value = model.nodes.find((n) => n.id === id)?.name || "";
    $("graphScope").value = "backbone";
    draw(true);
  }
  async function pollFast() {
    if (
      document.hidden ||
      updating ||
      !["topology", "overview"].includes(document.body.dataset.view)
    )
      return;
    updating = true;
    try {
      const response = await fetch("api/fast", {
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw Error();
      const incoming = await response.json();
      if (
        incoming.generatedAt !== fast?.generatedAt ||
        !fast ||
        JSON.stringify(incoming.hints) !== JSON.stringify(fast.hints)
      ) {
        fast = incoming;
        data.onFast?.(incoming);
        if (model && !editing) draw(false);
      } else if (!M.fresh(fast.generatedAt, 1.25) && model && !editing)
        draw(false);
    } catch {
      if (model && !editing && !M.fresh(fast?.generatedAt, 1.25)) draw(false);
    } finally {
      updating = false;
    }
  }
  window.setInterval(pollFast, 10000);
  document.addEventListener("visibilitychange", pollFast);
  window.addEventListener("hashchange", pollFast);
  function branchTitle() {
    const node = model.nodes.find((n) => n.id === focus);
    branch.hidden = !node;
    if (!node) return;
    const trail = [];
    const { parent } = T.paths(model);
    for (
      let id = parent.get(focus);
      id && parent.has(id);
      id = parent.get(id)
    ) {
      trail.unshift(
        '<button data-branch="' +
          esc(id) +
          '">' +
          esc(model.nodes.find((n) => n.id === id)?.name) +
          " ›</button>",
      );
    }
    branch.innerHTML =
      '<button id="backbone">‹ 返回主干</button>' +
      trail.join("") +
      "<strong>" +
      esc(node.name) +
      "</strong> · 下挂 " +
      T.below(model, node.id).length +
      " 台 · 单击设备查看端口或继续展开";
    $("backbone").onclick = () => openBranch(null);
  }
  function visible() {
    const edges = displayEdges();
    let nodes = model.nodes,
      scope = $("graphScope").value;
    if (focus) {
      // Only the direct upstream and downstream are drawn. Earlier hops stay in the breadcrumb.
      const { adj, distance } = T.paths({ nodes, edges });
      const ids = new Set([focus, ...(adj.get(focus) || [])]);
      nodes = nodes
        .filter((n) => ids.has(n.id))
        .map((n) => ({ ...n, tier: distance.get(n.id) ?? n.tier }));
    } else if (scope === "backbone")
      nodes = nodes.filter(
        (n) =>
          (Number.isInteger(n.tier) && n.tier <= 1) ||
          /控制器/.test(n.role || ""),
      );
    else if (scope.startsWith("area:")) {
      const ids = new Set(
        nodes.filter((n) => n.area === scope.slice(5)).map((n) => n.id),
      );
      for (let i = 0; i < 6; i++)
        for (const e of edges) {
          const a = model.nodes.find((n) => n.id === e.a),
            b = model.nodes.find((n) => n.id === e.b);
          if (ids.has(e.a) && b && (b.tier ?? 9) < (a?.tier ?? 9)) ids.add(e.b);
          if (ids.has(e.b) && a && (a.tier ?? 9) < (b?.tier ?? 9)) ids.add(e.a);
        }
      nodes = nodes.filter((n) => ids.has(n.id));
    }
    const ids = new Set(nodes.map((n) => n.id));
    return {
      nodes,
      edges: edges.filter((e) => ids.has(e.a) && ids.has(e.b)),
    };
  }
  function message(text) {
    $("topologyMessage").textContent = text;
    $("topologyMessage").classList.toggle("dirty-layout", dirty);
  }
  function startEdit() {
    editing = true;
    $("editTopology").hidden = true;
    for (const id of ["addTopologyNode", "saveTopology", "cancelTopology"])
      $(id).hidden = false;
  }
  function changed(text, structure = false) {
    startEdit();
    dirty = true;
    if (structure) model.confirmed = false;
    message(text || "位置已调整，点击保存。");
  }
  function detail(open) {
    $("networkGraph").parentElement.classList.toggle("has-selection", open);
    if (!open) {
      selected = null;
      canvas.highlight(null);
      detailToken++;
    }
  }
  function evidence(g) {
    if (g.inferred) {
      const e = g.members[0].raw;
      return {
        text:
          "聚合口推断 · " +
          (e.label || "方向线索") +
          " · " +
          e.vlans.length +
          " 个 VLAN 学到控制器地址 · " +
          hintTime(e),
        at: e.observedAt,
        live: false,
      };
    }
    const fresh =
      ["completed", "partial"].includes(data.relations?.attempt?.status) &&
      M.fresh(data.relations?.finishedAt, 65);
    const observed = g.members.map((m) =>
      (data.relations?.edges || []).find(
        (e) =>
          e.kind === "lldp" &&
          ((e.a === m.edge.a &&
            e.b === m.edge.b &&
            e.aPort === m.edge.aPort &&
            e.bPort === m.edge.bPort) ||
            (e.a === m.edge.b &&
              e.b === m.edge.a &&
              e.aPort === m.edge.bPort &&
              e.bPort === m.edge.aPort)),
      ),
    );
    return observed.every((e) => e?.current) && fresh
      ? {
          text: observed.every((e) => e.confidence === "双方端口互证")
            ? "双端端口互证"
            : "单端邻居通告",
          at: observed
            .map((e) => e.seenAt)
            .sort()
            .at(-1),
          live: true,
        }
      : {
          text: model.confirmed ? "现场固定关系" : "发现草案 · 待现场确认",
          at: observed
            .map((e) => e?.seenAt)
            .filter(Boolean)
            .sort()
            .at(-1),
          live: false,
        };
  }
  function placementKey() {
    return ($("networkGraph").clientWidth < 850 ? "narrow:" : "") + layoutKey();
  }
  function sizeCanvas() {
    const canvas = $("networkGraph");
    if (!canvas.offsetWidth) return false;
    const panel = $("graphPanel");
    const footer = panel.querySelector(".graph-footer").offsetHeight;
    const summary = panel.querySelector(".graph-table summary").offsetHeight;
    const top = canvas.getBoundingClientRect().top + window.scrollY;
    canvas.style.height =
      Math.min(
        layoutKey() === "backbone" && canvas.clientWidth >= 850
          ? $("graphMembers").checked
            ? 374
            : 306
          : 610,
        Math.max(300, window.innerHeight - top - footer - summary - 56),
      ) + "px";
    return true;
  }

  const canvas = TopologyMap.create($("networkGraph"), {
    state,
    node(id) {
      if (
        !editing &&
        !focus &&
        layoutKey() === "backbone" &&
        T.below(model, id).length &&
        model.nodes.find((n) => n.id === id)?.tier === 1
      ) {
        openBranch(id);
        return;
      }
      selected = { kind: "node", id };
      showNode(id);
    },
    link(id) {
      selected = { kind: "link", id };
      showLink(id);
    },
    close() {
      detail(false);
    },
    move(id, point) {
      const views = (model.layouts ??= {});
      const view = (views[placementKey()] ??= {});
      view[id] = point;
      changed("位置已调整，尚未保存");
      draw(false);
    },
    redraw() {
      draw(false);
    },
  });
  let drawn = false,
    previousView;
  function draw(doFit = false) {
    if (!model) return;
    branchTitle();
    if (!sizeCanvas()) return;
    const v = visible();
    if (previousView !== document.body.dataset.view) {
      previousView = document.body.dataset.view;
      $("graphPanel").querySelector(".graph-table").open =
        previousView === "topology" && window.innerWidth >= 850;
    }
    allGroups = T.groups(model.nodes, displayEdges(), data.telemetry, {
      fast,
      split: $("graphMembers").checked,
    });
    const allowed = new Set(v.nodes.map((n) => n.id));
    shownGroups = allGroups.filter((g) => allowed.has(g.a) && allowed.has(g.b));
    if (
      selected &&
      !editing &&
      (selected.kind === "node"
        ? !allowed.has(selected.id)
        : !shownGroups.some((g) => g.id === selected.id))
    )
      detail(false);
    canvas.render(
      {
        nodes: v.nodes.map((n) =>
          !editing &&
          ((n.tier === 1 && !focus && layoutKey() === "backbone") ||
            (focus && n.id !== focus && T.below(model, focus).includes(n.id)))
            ? { ...n, subCount: T.below(model, n.id).length }
            : n,
        ),
        groups: shownGroups,
        view: layoutKey(),
        saved: model.layouts?.[placementKey()] || {},
        rates: $("graphValues").checked,
        selection: selected,
      },
      doFit || !drawn,
    );
    drawn = true;
    const fastCount = shownGroups.filter(
      (g) =>
        g.rapid && Number.isFinite(g.forward) && Number.isFinite(g.reverse),
    ).length;
    $("mapLegend").textContent =
      (layoutKey() === "backbone" ? "点汇聚看下挂 · " : "") +
      (fastCount
        ? "30 秒快采 " +
          fastCount +
          "/" +
          shownGroups.length +
          " 组 · " +
          date(fast.generatedAt).slice(11)
        : "10 分钟流量或缺测") +
      (fastCount && fastCount < shownGroups.length
        ? " · 其余 10 分钟或缺测"
        : "");
    if (
      fast &&
      M.fresh(fast.generatedAt, 1.25) &&
      (fast.failed || fast.skipped)
    ) {
      $("mapLegend").textContent +=
        " · 快采未取得 " + fast.failed + " 口，未尝试 " + fast.skipped + " 口";
    }
    if (fast?.recovered && M.fresh(fast.generatedAt, 1.25))
      $("mapLegend").textContent +=
        " · " + fast.recovered + " 口跨缺测按实测间隔平均";
    renderLinks();
    const physical = shownGroups.reduce(
      (n, g) => n + (g.inferred ? 0 : g.count),
      0,
    );
    const estimated = shownGroups.filter((g) => g.inferred).length;
    $("graphStatus").textContent =
      v.nodes.length +
      " 台 · " +
      shownGroups.length +
      " 组 / " +
      physical +
      " 条成员" +
      (estimated ? " + " + estimated + " 组推断" : "");
    $("topologyMode").textContent =
      (model.confirmed ? "现场固定" : "发现草案 · 未现场确认") +
      " v" +
      (model.version || 0);
    if (!editing && selected?.kind === "node") showNode(selected.id);
    else if (!editing && selected?.kind === "link") showLink(selected.id, true);
  }
  function closeButton() {
    return '<button class="quiet-button close-graph-detail" data-close-detail aria-label="关闭拓扑明细">收起</button>';
  }
  function renderLinks() {
    const status = {
      up: "已连接",
      partial: "部分断开",
      down: "断开",
      unknown: "待核对",
    };
    const sorted = shownGroups.slice().sort(
      (a, b) =>
        a.aNode.name.localeCompare(b.aNode.name, "zh-CN", {
          numeric: true,
        }) ||
        a.bNode.name.localeCompare(b.bNode.name, "zh-CN", { numeric: true }),
    );
    $("graphLinks").innerHTML =
      sorted
        .map((g) => {
          const cell = (k) =>
            '<td><button class="link-button" data-node="' +
            esc(g[k]) +
            '" title="' +
            esc(g.members.map((m) => m.edge[k + "Port"]).join("、")) +
            '">' +
            esc(g[k + "Node"].name) +
            "</button></td>";
          const rate = (flow) =>
            '<td><button class="link-button" data-link="' +
            esc(g.id) +
            '">' +
            esc(flow) +
            "</button></td>";
          const label =
            g.status === "partial"
              ? g.up + "/" + g.count + " 已连接"
              : status[g.status];
          const at = g.observers[0]?.at;
          const time =
            g.rapid && at
              ? new Date(at).toLocaleTimeString("zh-CN", {
                  hour12: false,
                  timeZone: "Asia/Shanghai",
                })
              : at
                ? date(at).slice(11, 19)
                : "—";
          return (
            "<tr>" +
            cell("a") +
            cell("b") +
            '<td class="route-' +
            g.status +
            '">' +
            label +
            "</td><td>" +
            esc(g.spec) +
            (g.rapid
              ? " · " + g.period + "秒" + (g.recovered ? "跨缺测" : "")
              : " · 10分") +
            "</td>" +
            rate(g.forwardLabel) +
            rate(g.reverseLabel) +
            "<td>" +
            esc(T.percent(g.utilization)) +
            '</td><td title="采样端在用成员的错误增量">' +
            (g.errorDelta ?? "—") +
            '</td><td title="' +
            esc(sourceSummary(g)) +
            '">' +
            esc(time) +
            "</td><td>" +
            esc(evidence(g).text) +
            "</td></tr>"
          );
        })
        .join("") || '<tr><td colspan="10">此范围没有已保存的连线。</td></tr>';
  }
  function showNode(id) {
    canvas.highlight({ kind: "node", id });
    const n = model.nodes.find((n) => n.id === id);
    if (!n) return;
    detail(true);
    const st = state(n),
      links = allGroups.filter((g) => g.a === id || g.b === id);
    const device = data.telemetry?.devices?.find((v) => v.id === id);
    const inspected = baseline(id, sourceName(n));
    const more =
      (n.tier >= 1 && T.below(model, id).length && !editing && focus !== id
        ? '<button data-branch="' +
          esc(id) +
          '">展开下挂 ' +
          T.below(model, id).length +
          " 台</button> "
        : "") +
      (device?.poeCount
        ? '<a class="power-link" href="power.html?device=' +
          encodeURIComponent(id) +
          '">PoE 供电与 AP · ' +
          device.poeCount +
          " 口 →</a>"
        : "") +
      (device && inspected
        ? '<button class="link-button" data-inspect="' +
          esc(inspected.n) +
          '">端口状态与流量 →</button>'
        : "");
    $("graphDetail").innerHTML =
      closeButton() +
      `<h3>${esc(n.name)}</h3><span class="badge ${st.code === "up" ? "good" : st.code === "down" ? "danger" : "warning"}">${st.label}</span><dl><dt>管理地址</dt><dd class="mono">${esc(n.address || "未登记")}</dd><dt>区域 / 角色</dt><dd>${esc(n.area || "未登记")} · ${esc(n.role || "未登记")}</dd><dt>备注</dt><dd>${esc(n.note || "无")}</dd></dl>${data.relations?.nodes?.some((row) => row.id === n.id) ? `<a href="other-devices.html?device=${encodeURIComponent(n.id)}">基础信息与终端位置 →</a>` : `<small>暂无该设备的定位记录</small>`}<div>${more}</div><h3 style="margin-top:12px">相邻链路</h3>${links.map((g) => `<button class="link-button" data-link="${esc(g.id)}">${esc(g.a === id ? g.bNode.name : g.aNode.name)} · ${esc(g.spec)}</button>`).join("") || "<p>已登记节点保留，当前没有确认的连线。</p>"}${editing ? nodeEditor(n) : ""}`;
    bindEditors();
  }
  function sourceSummary(g) {
    if (!g.observers.length) return "缺少同一观察端的有效流量样本";
    const first = g.observers[0];
    return (
      first.node.name +
      " · " +
      g.observers.map((o) => o.portName).join("、") +
      " · " +
      (g.rapid
        ? new Date(first.at).toLocaleString("zh-CN", {
            hour12: false,
            timeZone: "Asia/Shanghai",
          }) +
          " · " +
          Number(first.port.intervalSeconds || 0).toFixed(1) +
          " 秒"
        : date(first.at) + " · 10 分钟")
    );
  }
  function showLink(id, preserve = false) {
    const trend = preserve && $("linkTrafficChart") ? $("linkTrend") : null;
    const y = preserve ? $("graphDetail").scrollTop : 0;
    if (!preserve) detailToken++;
    canvas.highlight({ kind: "link", id });
    const g = allGroups.find((g) => g.id === id);
    if (!g) return;
    detail(true);
    const ev = evidence(g);
    $("graphDetail").innerHTML =
      closeButton() +
      `<h3>${esc(g.aNode.name)} ↔ ${esc(g.bNode.name)}</h3><p class="line-spec">${esc(g.spec)}${g.status === "partial" ? " · 部分成员断开" : g.status === "down" ? " · 接口报告断开" : ""}</p><div class="flow-readout"><span>${esc(g.aNode.name)} <span class="arrow">→</span> ${esc(g.bNode.name)}</span><strong>${T.flow(g.forward)}</strong></div><div class="flow-readout"><span>${esc(g.bNode.name)} <span class="arrow">→</span> ${esc(g.aNode.name)}</span><strong>${T.flow(g.reverse)}</strong></div><dl><dt>采样设备 / 端口 / 时间</dt><dd>${esc(sourceSummary(g))}</dd><dt>运行成员估算带宽 / 较高方向占用</dt><dd>${g.activeMbps ? T.speed(g.activeMbps) + " · " : ""}${Number.isFinite(g.utilization) ? esc(T.percent(g.utilization)) : "暂不能可靠估算"}</dd><dt>采样端新增错误 · 10 分钟</dt><dd>${g.errorDelta == null ? "未取得可比样本" : g.errorDelta}</dd><dt>结构依据</dt><dd>${esc(ev.text)}${ev.live || !g.inferred ? " · " + esc(date(ev.at)) : ""}</dd>${g.inferred ? `<dt>核心侧成员</dt><dd>${esc(Array.isArray(g.members[0].raw.members) ? g.members[0].raw.members.join("、") : "待核")}<br>VLAN ${esc(g.members[0].raw.vlans.join("、"))}。没有 LLDP 直连通告，物理口配对待现场确认。</dd>` : ""}<dt>说明</dt><dd>${g.count > 1 ? "两向分别汇总同一观察端的独立成员接口；没有把链路两端重复相加。" : "箭头指向接收端，数值为采样区间平均速率。"}</dd></dl><h3>成员与线路特征</h3>${g.members.map((m) => `<div class="link-member"><b>${esc(m.edge.aPort || "端口未登记")} ↔ ${esc(m.edge.bPort || "端口未登记")}</b><small>${esc(T.media[m.raw.medium] || "介质待确认")} · ${esc(m.raw.feature || m.raw.note || "无附加特征")}</small><button class="link-button" data-trend-group="${esc(g.id)}" data-trend-edge="${esc(m.raw.id)}">查看此接口历史</button>${editing && !g.inferred ? ` <button class="link-button" data-edit-edge="${esc(m.raw.id)}">修改端口 / 特征</button>` : ""}</div>`).join("")}<div id="linkTrend"></div>`;
    if (trend) $("linkTrend").replaceWith(trend);
    $("graphDetail").scrollTop = y;
  }
  async function historyPlot(groupId, edgeId, hours = 24) {
    const token = ++detailToken,
      g = allGroups.find((x) => x.id === groupId),
      m = g?.members.find((x) => x.raw.id === edgeId);
    if (!m) return;
    const observer = g.observerSide
      ? m[g.observerSide]
      : m.A.valid
        ? m.A
        : m.B.valid
          ? m.B
          : m.A.port
            ? m.A
            : m.B;
    const side = observer === m.A ? "A" : "B";
    const rapid =
      /核心交换机|汇聚交换机/.test(observer.device?.role || "") &&
      [1, 2].includes(observer.port?.oper);
    $("linkTrend").innerHTML =
      '<h3 style="margin-top:10px">' +
      esc(observer.node.name) +
      " · " +
      esc(observer.portName) +
      "</h3>" +
      (rapid
        ? '<div class="periods">' +
          [
            [1, "1小时"],
            [24, "24小时"],
            [168, "7天"],
            [2160, "90天"],
            [9600, "13个月"],
          ]
            .map(
              ([h, t]) =>
                '<button data-window="' +
                h +
                '" class="' +
                (hours === h ? "active" : "") +
                '">' +
                t +
                "</button>",
            )
            .join("") +
          "</div>"
        : "") +
      '<div style="height:145px"><canvas id="linkTrafficChart" aria-label="接口两个方向的历史流量" role="img"></canvas></div><p id="linkHistoryMessage" class="small">正在读取历史…</p>';
    $("graphDetail").scrollTop = $("graphDetail").scrollHeight;
    for (const b of $("linkTrend").querySelectorAll("[data-window]"))
      b.onclick = () => historyPlot(groupId, edgeId, Number(b.dataset.window));
    try {
      const q = new URLSearchParams({
        device: observer.device?.seriesKey || observer.sourceName,
        port: observer.port?.seriesKey || observer.portName,
        hours,
      });
      const url = rapid ? "api/trend?kind=uplink&" + q : "api/series?" + q;
      const response = await fetch(url);
      if (!response.ok) throw Error();
      let d = await response.json();
      if (rapid && !d.points.length && hours <= 24) {
        const fallback = await fetch("api/series?" + q);
        if (fallback.ok) d = await fallback.json();
      }
      if (token !== detailToken || !$("linkHistoryMessage")) return;
      const labels =
        side === "A"
          ? {
              rx: g.bNode.name + " → " + g.aNode.name,
              tx: g.aNode.name + " → " + g.bNode.name,
            }
          : {
              rx: g.aNode.name + " → " + g.bNode.name,
              tx: g.bNode.name + " → " + g.aNode.name,
            };
      window.OpsCharts?.draw(
        "linkTrafficChart",
        d.points || [],
        "traffic",
        labels,
        d.period || 600,
      );
      $("linkHistoryMessage").textContent = d.points.length
        ? (d.period === 30
            ? "30 秒速率"
            : d.period === 3600
              ? "小时均值"
              : "10 分钟速率") +
          " · " +
          d.points.length +
          " 点，缺测留空。"
        : "该时段暂无历史。";
      if (d.legacyPoints?.length)
        $("linkHistoryMessage").textContent += " 升级前样本单独保存。";
    } catch {
      if (token === detailToken && $("linkHistoryMessage"))
        $("linkHistoryMessage").textContent = "历史暂未取得。";
    }
  }
  function nodeEditor(n) {
    return `<div class="topology-editor"><h3>设备与图标</h3><label>显示名称<input id="nodeName" value="${esc(n.name)}" maxlength="180"></label><label>区域<input id="nodeArea" value="${esc(n.area)}"></label><label>角色<input id="nodeRole" value="${esc(n.role)}"></label><label>Cisco 图标<select id="nodeIcon">${iconOptions.map(([v, l]) => `<option value="${v}"${(n.icon || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label><label>备注<input id="nodeNote" value="${esc(n.note)}"></label><button id="applyNode">应用修改</button><h3>增加连线</h3><label>对端<select id="newPeer">${model.nodes
      .filter((x) => x.id !== n.id)
      .map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`)
      .join(
        "",
      )}</select></label><label>本端接口<input id="newPortA"></label><label>对端接口<input id="newPortB"></label><button id="addEdge">加入草案</button></div>`;
  }
  function bindEditors() {
    if (!$("applyNode")) return;
    const n = model.nodes.find((n) => n.id === selected?.id);
    if (!n) return;
    $("applyNode").onclick = () => {
      n.name = $("nodeName").value.trim() || n.name;
      n.area = $("nodeArea").value.trim();
      n.role = $("nodeRole").value.trim();
      n.icon = $("nodeIcon").value;
      n.note = $("nodeNote").value.trim();
      changed("设备显示信息已修改。");
      refreshChoices();
      draw(false);
    };
    $("addEdge").onclick = () => {
      const b = $("newPeer").value;
      if (!b) return;
      model.edges.push({
        id:
          "manual-" +
          Date.now().toString(36) +
          "-" +
          Math.random().toString(36).slice(2, 8),
        a: n.id,
        b,
        aPort: $("newPortA").value.trim(),
        bPort: $("newPortB").value.trim(),
        confidence: "现场维护",
      });
      changed("连线已加入草案，保存后生效。", true);
      draw(false);
      showNode(n.id);
    };
  }
  function editEdge(id) {
    const edge = model.edges.find((e) => e.id === id);
    if (!edge) return;
    startEdit();
    detail(true);
    const a = model.nodes.find((n) => n.id === edge.a),
      b = model.nodes.find((n) => n.id === edge.b);
    $("graphDetail").innerHTML =
      closeButton() +
      `<h3>线路属性</h3><p>${esc(a.name)} ↔ ${esc(b.name)}</p><label>${esc(a.name)} 的接口<input id="edgePortA" value="${esc(edge.aPort)}"></label><label>${esc(b.name)} 的接口<input id="edgePortB" value="${esc(edge.bPort)}"></label><label>介质（采集或现场确认）<select id="edgeMedium"><option value="">待确认</option>${Object.entries(
        T.media,
      )
        .map(
          ([k, v]) =>
            `<option value="${k}"${edge.medium === k ? " selected" : ""}>${v}</option>`,
        )
        .join(
          "",
        )}</select></label><label>线路特征<input id="edgeFeature" maxlength="96" value="${esc(edge.feature)}" placeholder="例如：楼宇上联、备用、LACP（已确认）"></label><label>备注<input id="edgeNote" value="${esc(edge.note)}"></label><p class="small">速率读取接口报告；聚合标记读取聚合成员表。介质和其它特征按确认结果填写。</p><button id="applyEdge">应用修改</button><button id="removeEdge">从草案移除此连线</button>`;
    $("applyEdge").onclick = () => {
      edge.aPort = $("edgePortA").value.trim();
      edge.bPort = $("edgePortB").value.trim();
      edge.medium = $("edgeMedium").value;
      edge.feature = $("edgeFeature").value.trim();
      edge.note = $("edgeNote").value.trim();
      changed("线路属性已修改。", true);
      selected = null;
      draw(false);
      detail(false);
    };
    $("removeEdge").onclick = () => {
      model.edges = model.edges.filter((x) => x.id !== id);
      changed("连线已从草案移除，放弃修改可恢复。", true);
      selected = null;
      draw(false);
      detail(false);
    };
  }
  function refreshChoices() {
    const old = $("graphScope").value;
    $("graphScope").innerHTML =
      '<option value="backbone">核心与汇聚</option><option value="all">全部结构设备</option>' +
      [...new Set(model.nodes.map((n) => n.area).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }))
        .map((a) => `<option value="area:${esc(a)}">${esc(a)}</option>`)
        .join("");
    $("graphScope").value = [...$("graphScope").options].some(
      (o) => o.value === old,
    )
      ? old
      : "backbone";
    $("graphDevices").innerHTML = model.nodes
      .map(
        (n) => `<option value="${esc(n.name)}">${esc(n.area || "")}</option>`,
      )
      .join("");
  }
  function update(next) {
    data = next;
    baseline = M.deviceLookup(next.current?.devices);
    if (fast) data.onFast?.(fast);
    if (!fast) void pollFast();
    if (
      !model ||
      (!dirty && !model.nodes.length && next.relations?.nodes?.length) ||
      (!dirty &&
        next.saved?.nodes?.length &&
        (!model.nodes.length || next.saved.version !== model.version))
    ) {
      model = clone(next.saved?.nodes?.length ? next.saved : draft());
      model.layouts = model.layouts || {};
      refreshChoices();
    }
    if (!model.nodes.length) {
      $("graphStatus").textContent = "尚无结构数据";
      return;
    }
    if (
      dirty &&
      next.saved?.version !== undefined &&
      next.saved.version !== model.version
    )
      message("服务器拓扑版本已变化；请保存前核对，当前改动仍保留。");
    draw(!drawn);
  }
  $("graphPanel").addEventListener("click", (evt) => {
    const branchButton = evt.target.closest("[data-branch]");
    if (branchButton) return openBranch(branchButton.dataset.branch);
    const inspect = evt.target.closest("[data-inspect]");
    if (inspect) return void window.openDevice(inspect.dataset.inspect);
    const node = evt.target.closest("[data-node]");
    if (node) {
      selected = { kind: "node", id: node.dataset.node };
      showNode(selected.id);
    }
    const link = evt.target.closest("[data-link]");
    if (link) {
      selected = { kind: "link", id: link.dataset.link };
      showLink(selected.id);
    }
    const edit = evt.target.closest("[data-edit-edge]");
    if (edit) editEdge(edit.dataset.editEdge);
    const trend = evt.target.closest("[data-trend-edge]");
    if (trend)
      void historyPlot(trend.dataset.trendGroup, trend.dataset.trendEdge);
    if (evt.target.closest("[data-close-detail]")) {
      detail(false);
    }
  });
  $("graphScope").onchange = () => {
    focus = null;
    selected = null;
    $("graphQuery").value = "";
    detail(false);
    draw(true);
  };
  $("graphMembers").onchange = () => {
    selected = null;
    detail(false);
    draw(false);
  };
  $("graphValues").onchange = () => draw(false);
  $("graphFind").onclick = () => {
    const q = M.norm($("graphQuery").value);
    if (!q) {
      focus = null;
      detail(false);
      draw(true);
      return;
    }
    const n =
      model?.nodes.find((n) =>
        [n.name, sourceName(n), n.address].some((v) => M.norm(v) === q),
      ) || model?.nodes.find((n) => M.norm(n.name).includes(q));
    if (!n) {
      message("固定结构中未找到；可用顶栏终端搜索查发现记录。");
      return;
    }
    focus = n.id;
    selected = { kind: "node", id: n.id };
    draw(true);
    showNode(n.id);
  };
  $("graphQuery").onkeydown = (evt) => {
    if (evt.key === "Enter") $("graphFind").click();
  };
  $("graphFit").onclick = () => canvas.fit();
  $("graphReset").onclick = () => openBranch(null);
  $("graphZoomIn").onclick = () => canvas.zoom(1.18);
  $("graphZoomOut").onclick = () => canvas.zoom(1 / 1.18);
  $("editTopology").onclick = () => {
    if (!model) return;
    startEdit();
    message("直接拖动设备调整位置；选设备或连线可编辑。");
    if (selected?.kind === "node") showNode(selected.id);
    else if (selected?.kind === "link") showLink(selected.id);
  };
  $("addTopologyNode").onclick = () => {
    detail(true);
    const candidates = (data.relations?.nodes || []).filter(
      (n) => !model.nodes.some((x) => x.id === n.id),
    );
    $("graphDetail").innerHTML =
      closeButton() +
      `<h3>加入设备</h3><label>发现结果<select id="newDiscovered"><option value="">手工登记</option>${candidates.map((n) => `<option value="${esc(n.id)}">${esc(n.name)} · ${esc(n.role)}</option>`).join("")}</select></label><label>名称<input id="newNodeName"></label><label>管理地址<input id="newNodeAddress"></label><label>区域<input id="newNodeArea"></label><label>Cisco 图标<select id="newNodeIcon">${iconOptions.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label><button id="applyNewNode">加入草案</button><p class="small">手工登记仅修改显示结构，不触发设备扫描。</p>`;
    $("newDiscovered").onchange = () => {
      const n = candidates.find((n) => n.id === $("newDiscovered").value);
      if (n) {
        $("newNodeName").value = n.name;
        $("newNodeAddress").value = n.address || "";
      }
    };
    $("applyNewNode").onclick = () => {
      const n = candidates.find((n) => n.id === $("newDiscovered").value),
        name = $("newNodeName").value.trim();
      if (!name) {
        $("newNodeName").focus();
        return;
      }
      const id =
        n?.id ||
        "manual-" +
          Date.now().toString(36) +
          "-" +
          Math.random().toString(36).slice(2, 8);
      model.nodes.push({
        id,
        name,
        sourceName: n?.name || name,
        address: $("newNodeAddress").value.trim(),
        area: $("newNodeArea").value.trim(),
        role: n?.role || "现场登记",
        tier: n?.tier ?? null,
        icon: $("newNodeIcon").value,
        note: "",
      });
      const ids = new Set(model.nodes.map((x) => x.id));
      for (const edge of data.relations?.edges || []) {
        if (
          edge.kind === "lldp" &&
          (edge.a === id || edge.b === id) &&
          ids.has(edge.a) &&
          ids.has(edge.b)
        )
          model.edges.push({
            id: "added-" + Date.now().toString(36) + "-" + model.edges.length,
            a: edge.a,
            b: edge.b,
            aPort: edge.aPort,
            bPort: edge.bPort,
            confidence: edge.confidence,
          });
      }
      changed("设备已加入草案。", true);
      refreshChoices();
      focus = id;
      selected = { kind: "node", id };
      draw(true);
      showNode(id);
    };
  };
  $("cancelTopology").onclick = () => {
    if (focus && !data.saved?.nodes?.some((n) => n.id === focus)) focus = null;
    model = clone(data.saved?.nodes?.length ? data.saved : draft());
    model.layouts = model.layouts || {};
    editing = false;
    dirty = false;
    $("editTopology").hidden = false;
    for (const id of ["addTopologyNode", "saveTopology", "cancelTopology"])
      $(id).hidden = true;
    message("已放弃未保存修改。");
    detail(false);
    refreshChoices();
    draw(true);
  };
  $("saveTopology").onclick = () => {
    $("topologyConfirmed").checked = !!model.confirmed;
    showReview();
    $("topologySaveError").textContent = "";
    dialog.showModal();
  };
  $("cancelSave").onclick = () => dialog.close();
  $("topologyKey").onkeydown = (evt) => {
    if (evt.key === "Enter") {
      evt.preventDefault();
      $("confirmTopologySave").click();
    }
  };
  $("confirmTopologySave").onclick = async () => {
    const key = $("topologyKey").value;
    if (!key) {
      $("topologySaveError").textContent = "请输入维护密钥。";
      return;
    }
    $("confirmTopologySave").disabled = true;
    try {
      const confirmed = $("topologyConfirmed").checked;
      if (
        confirmed &&
        JSON.stringify(reviewed) !==
          JSON.stringify(displayEdges().filter((e) => e.inferred))
      ) {
        showReview();
        throw Error("推断连线已变化，请按最新记录重新核对。");
      }
      const proposed = T.proposal(
        model,
        confirmed,
        reviewed,
        [...review.querySelectorAll("select")].map((el) => el.value),
      );
      const response = await fetch("api/topology", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Topology-Key": key,
          },
          body: JSON.stringify(proposed),
        }),
        value = await response.json();
      if (!response.ok) throw Error(value.error || "保存失败");
      model = clone(value);
      model.layouts = model.layouts || {};
      data.saved = value;
      data.onSaved?.(value);
      editing = false;
      dirty = false;
      dialog.close();
      $("editTopology").hidden = false;
      for (const id of ["addTopologyNode", "saveTopology", "cancelTopology"])
        $(id).hidden = true;
      message("已保存位置与结构 · v" + value.version);
      draw(false);
    } catch (error) {
      $("topologySaveError").textContent = error.message;
    } finally {
      $("topologyKey").value = "";
      $("confirmTopologySave").disabled = false;
    }
  };
  dialog.addEventListener("close", () => {
    $("topologyKey").value = "";
  });
  window.addEventListener("beforeunload", (event) => {
    if (dirty) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  let pending = 0;
  function resize() {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => draw(false));
  }
  window.addEventListener("resize", resize);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !dialog.open) detail(false);
  });
  window.OpsTopology = { update, resize };
})();
