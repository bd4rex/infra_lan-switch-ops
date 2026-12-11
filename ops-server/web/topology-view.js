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
  let cy,
    data = {},
    model = null,
    dirty = false,
    editing = false,
    focus = null,
    selected = null,
    shownGroups = [],
    allGroups = [],
    dragging = false,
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
    '<span class="legend-direction"><b>箭头指向接收端</b><span>箭头数值＝该方向平均流量</span><span>灰字＝速率 / 线路特征</span><span>拖节点改位置 · 拖空白平移</span></span><span id="topologyMode"></span><span id="graphStatus" role="status"></span>';
  const dialog = document.createElement("dialog");
  dialog.id = "topologySaveDialog";
  dialog.className = "topology-save-dialog";
  dialog.setAttribute("aria-labelledby", "topologySaveTitle");
  dialog.innerHTML =
    '<form method="dialog"><h2 id="topologySaveTitle">保存拓扑位置与结构</h2><p class="small">当前位置按视图保存。设备离线仍保留节点，采集只更新状态与流量；每次保存保留上一版。</p><label>维护密钥<input type="password" id="topologyKey" autocomplete="off" required></label><label class="check"><input id="topologyConfirmed" type="checkbox">已按现场核对连接结构</label><p class="small">密钥位于服务器 relations/site/topology-edit.key，不会保存在浏览器。</p><p id="topologySaveError" role="alert"></p><div class="page-actions"><button type="button" id="cancelSave">取消</button><button type="button" id="confirmTopologySave" class="primary">保存</button></div></form>';
  document.body.append(dialog);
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
          ? ((data.current?.devices || []).find((d) => d.n === n.name)?.area ||
              n.name.replace("convergence_", "")) + "汇聚"
          : n.name,
        sourceName: n.name,
        address: n.address || "",
        role: n.role || "",
        tier: n.tier,
        area:
          (data.current?.devices || []).find((d) => d.n === n.name)?.area || "",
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
    const b = (data.current?.devices || []).find((d) => d.n === sourceName(n));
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
  function defaultPositions(nodes) {
    const result = {},
      controllers = nodes.filter((n) => /控制器/.test(n.role || "")),
      others = nodes.filter((n) => !controllers.includes(n)),
      lanes = new Map();
    for (const n of others) {
      const tier = Number.isInteger(n.tier) ? Math.min(4, n.tier) : 3;
      if (!lanes.has(tier)) lanes.set(tier, []);
      lanes.get(tier).push(n);
    }
    let y = 65;
    for (const tier of [...lanes.keys()].sort()) {
      const list = lanes
          .get(tier)
          .sort((a, b) =>
            a.name.localeCompare(b.name, "zh-CN", { numeric: true }),
          ),
        cols = Math.min(nodes.length <= 12 ? 6 : 5, list.length);
      list.forEach(
        (n, i) =>
          (result[n.id] = {
            x: 70 + (i % cols) * 148 + (6 - cols) * 74,
            y: y + Math.floor(i / cols) * 140,
          }),
      );
      y += Math.ceil(list.length / cols) * 140 + 65;
    }
    controllers.forEach((n, i) => (result[n.id] = { x: 920, y: 55 + i * 125 }));
    return result;
  }
  function visible() {
    let nodes = model.nodes,
      scope = $("graphScope").value;
    if (focus) {
      const ids = new Set([focus]),
        queue = [focus];
      for (const e of model.edges) {
        const peer = e.a === focus ? e.b : e.b === focus ? e.a : null;
        if (peer && !ids.has(peer)) {
          ids.add(peer);
          queue.push(peer);
        }
      }
      while (queue.length) {
        const id = queue.shift(),
          at = model.nodes.find((n) => n.id === id);
        for (const e of model.edges) {
          const peer = e.a === id ? e.b : e.b === id ? e.a : null,
            n = model.nodes.find((n) => n.id === peer);
          if (n && !ids.has(peer) && (n.tier ?? 9) < (at?.tier ?? 9)) {
            ids.add(peer);
            queue.push(peer);
          }
        }
      }
      nodes = nodes.filter((n) => ids.has(n.id));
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
        for (const e of model.edges) {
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
      edges: model.edges.filter((e) => ids.has(e.a) && ids.has(e.b)),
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
      detailToken++;
    }
  }
  function evidence(g) {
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
  function styles() {
    const dark = document.documentElement.dataset.theme === "dark",
      text = dark ? "#e7eef5" : "#243342",
      labelBg = dark ? "#0b1018" : "#ffffff";
    return [
      {
        selector: "node",
        style: {
          shape: "round-rectangle",
          width: 46,
          height: 46,
          "background-opacity": 0,
          "background-image": "data(icon)",
          "background-fit": "contain",
          "background-image-containment": "inside",
          "border-width": 1.5,
          "border-color": "data(color)",
          "border-opacity": 0.9,
          label: "data(label)",
          "text-valign": "bottom",
          "text-halign": "center",
          "text-margin-y": 6,
          "font-family": "Microsoft YaHei, Segoe UI, sans-serif",
          "font-size": 13,
          "font-weight": 500,
          color: text,
          "text-wrap": "wrap",
          "text-max-width": 125,
          "text-outline-color": labelBg,
          "text-outline-width": 2,
          "min-zoomed-font-size": 9,
        },
      },
      {
        selector: "edge",
        style: {
          width: 2.1,
          "curve-style": "bezier",
          "control-point-step-size": 24,
          "line-color": "data(color)",
          "target-arrow-color": "data(color)",
          "target-arrow-shape": "triangle",
          "arrow-scale": 1.25,
          label: "",
          "font-size": 11.5,
          "font-family": "Segoe UI, Microsoft YaHei, sans-serif",
          color: text,
          "text-rotation": "none",
          "text-background-color": labelBg,
          "text-background-opacity": 0.9,
          "text-background-padding": 2,
          "text-border-width": 0,
          "min-zoomed-font-size": 9,
        },
      },
      {
        selector: ".forward",
        style: {
          color: dark ? "#8cc5ff" : "#1767ad",
          "target-label": "data(label)",
          "target-text-offset": "data(outOffset)",
          "target-text-rotation": "none",
        },
      },
      {
        selector: ".reverse",
        style: {
          color: dark ? "#85dfb6" : "#18754f",
          "source-label": "data(label)",
          "source-text-offset": "data(inOffset)",
          "source-text-rotation": "none",
        },
      },
      {
        selector: ".spec",
        style: {
          width: 1,
          "line-opacity": 0,
          "target-arrow-shape": "none",
          "target-label": "data(spec)",
          "target-text-offset": "data(specOffset)",
          "target-text-rotation": "none",
          "font-size": 10.5,
          color: dark ? "#adbcc9" : "#536675",
          events: "no",
        },
      },
      {
        selector: ".forward.horizontal",
        style: {
          label: "data(label)",
          "target-label": "",
          "text-margin-y": -18,
        },
      },
      {
        selector: ".reverse.horizontal",
        style: {
          label: "data(label)",
          "source-label": "",
          "text-margin-y": 18,
        },
      },
      {
        selector: ".spec.horizontal",
        style: { label: "data(spec)", "target-label": "", "text-margin-y": 0 },
      },
      {
        selector: ".missing",
        style: {
          "line-style": "dashed",
          "line-color": "#677788",
          "target-arrow-color": "#677788",
          color: "#93a1b0",
        },
      },
      {
        selector: ".down",
        style: {
          "line-style": "dashed",
          "line-color": "#e57f7d",
          "target-arrow-shape": "none",
        },
      },
      {
        selector: "node:selected",
        style: { "border-width": 3, "border-color": "#f2cf7b" },
      },
      { selector: "edge:selected", style: { width: 3.5 } },
      { selector: ".dimmed", style: { opacity: 0.16 } },
      {
        selector: ".labels-off",
        style: { label: "", "target-label": "", "source-label": "" },
      },
    ];
  }
  function fit(readable = false) {
    if (!cy) return;
    sizeCanvas();
    cy.resize();
    cy.fit(undefined, 34);
    if (
      readable === true &&
      $("networkGraph").offsetWidth < 760 &&
      cy.zoom() < 0.8
    ) {
      cy.zoom(0.8);
      cy.center();
    }
    if (cy.zoom() > 1.25) {
      cy.zoom(1.25);
      cy.center();
    }
  }
  function sizeCanvas() {
    const canvas = $("networkGraph");
    if (!canvas.offsetWidth) return false;
    const panel = $("graphPanel");
    const footer = panel.querySelector(".graph-footer").offsetHeight;
    const summary = panel.querySelector(".graph-table summary").offsetHeight;
    const top = canvas.getBoundingClientRect().top + window.scrollY;
    canvas.style.height =
      Math.max(320, window.innerHeight - top - footer - summary - 56) + "px";
    return true;
  }
  function draw(doFit = false) {
    if (!model || !window.cytoscape || dragging) return;
    if (!sizeCanvas()) return;
    const v = visible(),
      defaults = defaultPositions(v.nodes),
      saved = model.layouts?.[layoutKey()] || {},
      positions = {};
    for (const n of v.nodes)
      positions[n.id] =
        saved[n.id] ||
        (Number.isFinite(n.x) && Number.isFinite(n.y)
          ? { x: n.x, y: n.y }
          : defaults[n.id]);
    allGroups = T.groups(model.nodes, model.edges, data.telemetry, {
      split: $("graphMembers").checked,
    });
    const allowed = new Set(v.nodes.map((n) => n.id));
    shownGroups = allGroups.filter((g) => allowed.has(g.a) && allowed.has(g.b));
    const elements = v.nodes.map((n) => {
      const st = state(n),
        connected = model.edges.some((e) => e.a === n.id || e.b === n.id);
      return {
        group: "nodes",
        data: {
          id: n.id,
          label:
            n.name +
            (st.code !== "up"
              ? "\n" + st.label
              : !connected
                ? "\n连线待确认"
                : ""),
          color: st.color,
          icon: "vendor/cisco/" + T.kind(n) + ".png",
        },
        position: positions[n.id],
      };
    });
    for (const g of shownGroups) {
      const a = positions[g.a],
        b = positions[g.b],
        distance = Math.hypot(b.x - a.x, b.y - a.y),
        horizontal = Math.abs(b.x - a.x) > 2 * Math.abs(b.y - a.y),
        base = {
          groupId: g.id,
          outOffset: Math.min(112, distance * 0.48),
          inOffset: Math.min(72, distance * 0.3),
          specOffset: Math.min(34, distance * 0.14),
        },
        classes =
          (horizontal ? " horizontal" : "") +
          (g.status === "down" ? " down" : "");
      elements.push({
        group: "edges",
        data: {
          ...base,
          id: "f:" + g.id,
          source: g.a,
          target: g.b,
          label: g.forwardLabel,
          color: "#73b9ff",
        },
        classes: "forward" + classes + (g.forward === null ? " missing" : ""),
      });
      elements.push({
        group: "edges",
        data: {
          ...base,
          id: "s:" + g.id,
          source: g.a,
          target: g.b,
          spec:
            g.spec +
            (g.status === "partial"
              ? " · " + g.up + "/" + g.count + " UP"
              : ""),
          color: "#76889b",
        },
        classes: "spec" + classes,
      });
      elements.push({
        group: "edges",
        data: {
          ...base,
          id: "r:" + g.id,
          source: g.b,
          target: g.a,
          label: g.reverseLabel,
          color: "#70d7aa",
        },
        classes: "reverse" + classes + (g.reverse === null ? " missing" : ""),
      });
    }
    if (!cy) {
      cy = cytoscape({
        container: $("networkGraph"),
        elements,
        style: styles(),
        layout: { name: "preset", fit: false },
        minZoom: 0.25,
        maxZoom: 2.5,
        selectionType: "single",
      });
      cy.on("tap", "node", (evt) => {
        selected = { kind: "node", id: evt.target.id() };
        showNode(selected.id);
        cy.elements().removeClass("dimmed");
        cy.elements().not(evt.target.closedNeighborhood()).addClass("dimmed");
      });
      cy.on("tap", "edge", (evt) => {
        selected = { kind: "link", id: evt.target.data("groupId") };
        showLink(selected.id);
        cy.elements().removeClass("dimmed");
        cy.edges()
          .filter((edge) => edge.data("groupId") !== selected.id)
          .addClass("dimmed");
      });
      cy.on("tap", (evt) => {
        if (evt.target === cy) {
          cy.elements().removeClass("dimmed");
          detail(false);
        }
      });
      cy.on("grab", "node", () => {
        dragging = true;
      });
      cy.on("dragfree", "node", (evt) => {
        dragging = false;
        model.layouts = model.layouts || {};
        const key = layoutKey();
        model.layouts[key] = model.layouts[key] || {};
        model.layouts[key][evt.target.id()] = { ...evt.target.position() };
        changed("位置已调整，尚未保存。");
        draw(false);
      });
    } else {
      const ids = new Set(elements.map((x) => x.data.id));
      cy.batch(() => {
        cy.elements()
          .filter((x) => !ids.has(x.id()))
          .remove();
        for (const item of elements) {
          const existing = cy.getElementById(item.data.id);
          if (existing.length) {
            existing.data(item.data);
            existing.classes(item.classes || "");
            if (item.position) existing.position(item.position);
          } else cy.add(item);
        }
        cy.style(styles());
      });
    }
    cy.nodes().grabify();
    if (!$("graphValues").checked)
      cy.edges().not(".spec").addClass("labels-off");
    else cy.edges().removeClass("labels-off");
    if (doFit) requestAnimationFrame(() => fit(true));
    renderLinks();
    const physical = shownGroups.reduce((n, g) => n + g.count, 0);
    $("graphStatus").textContent =
      v.nodes.length +
      " 个设备 · " +
      shownGroups.length +
      " 组 / " +
      physical +
      " 条链路";
    $("topologyMode").textContent =
      (model.confirmed ? "现场固定" : "发现草案 · 未现场确认") +
      " v" +
      (model.version || 0);
    if (!editing && selected?.kind === "node") showNode(selected.id);
    else if (!editing && selected?.kind === "link") showLink(selected.id);
  }
  function closeButton() {
    return '<button class="quiet-button close-graph-detail" data-close-detail aria-label="关闭拓扑明细">收起</button>';
  }
  function renderLinks() {
    $("graphLinks").innerHTML =
      shownGroups
        .map(
          (g) =>
            `<tr><td><button class="link-button" data-node="${esc(g.a)}">${esc(g.aNode.name)}</button><small>${g.members.map((m) => esc(m.edge.aPort)).join("<br>")}</small></td><td><button class="link-button" data-node="${esc(g.b)}">${esc(g.bNode.name)}</button><small>${g.members.map((m) => esc(m.edge.bPort)).join("<br>")}</small></td><td><button class="link-button" data-link="${esc(g.id)}">${esc(g.aNode.name)} → ${esc(g.bNode.name)}：${T.flow(g.forward)}</button><br><span>${esc(g.bNode.name)} → ${esc(g.aNode.name)}：${T.flow(g.reverse)}</span><small>${esc(g.spec)}</small></td><td>${esc(evidence(g).text)}</td></tr>`,
        )
        .join("") || '<tr><td colspan="4">此范围没有已保存的连线。</td></tr>';
  }
  function showNode(id) {
    const n = model.nodes.find((n) => n.id === id);
    if (!n) return;
    detail(true);
    const st = state(n),
      links = allGroups.filter((g) => g.a === id || g.b === id);
    $("graphDetail").innerHTML =
      closeButton() +
      `<h3>${esc(n.name)}</h3><span class="badge ${st.code === "up" ? "good" : st.code === "down" ? "danger" : "warning"}">${st.label}</span><dl><dt>管理地址</dt><dd class="mono">${esc(n.address || "未登记")}</dd><dt>区域 / 角色</dt><dd>${esc(n.area || "未登记")} · ${esc(n.role || "未登记")}</dd><dt>备注</dt><dd>${esc(n.note || "无")}</dd></dl><a href="other-devices.html?device=${encodeURIComponent(n.id)}">基础信息与终端位置 →</a><h3 style="margin-top:12px">相邻链路</h3>${links.map((g) => `<button class="link-button" data-link="${esc(g.id)}">${esc(g.a === id ? g.bNode.name : g.aNode.name)} · ${esc(g.spec)}</button>`).join("") || "<p>已登记节点保留，当前没有确认的连线。</p>"}${editing ? nodeEditor(n) : ""}`;
    bindEditors();
  }
  function sourceSummary(g) {
    if (!g.observers.length) return "没有同一观察端的完整流量样本";
    const first = g.observers[0];
    return (
      first.node.name +
      " · " +
      g.observers.map((o) => o.portName).join("、") +
      " · " +
      date(first.at)
    );
  }
  function showLink(id) {
    const g = allGroups.find((g) => g.id === id);
    if (!g) return;
    detail(true);
    const ev = evidence(g);
    $("graphDetail").innerHTML =
      closeButton() +
      `<h3>${esc(g.aNode.name)} ↔ ${esc(g.bNode.name)}</h3><p class="line-spec">${esc(g.spec)}${g.status === "partial" ? " · 部分成员断开" : g.status === "down" ? " · 接口报告断开" : ""}</p><div class="flow-readout"><span>${esc(g.aNode.name)} <span class="arrow">→</span> ${esc(g.bNode.name)}</span><strong>${T.flow(g.forward)}</strong></div><div class="flow-readout"><span>${esc(g.bNode.name)} <span class="arrow">→</span> ${esc(g.aNode.name)}</span><strong>${T.flow(g.reverse)}</strong></div><dl><dt>采样设备 / 端口 / 时间</dt><dd>${esc(sourceSummary(g))}</dd><dt>利用率（较高方向）</dt><dd>${Number.isFinite(g.utilization) ? g.utilization.toFixed(2) + "%" : "带宽或流量样本缺失"}</dd><dt>结构依据</dt><dd>${esc(ev.text)} · ${date(ev.at)}</dd><dt>说明</dt><dd>${g.count > 1 ? "两向分别汇总同一观察端的独立成员接口；没有把链路两端重复相加。" : "箭头指向接收端，数值为采样区间平均速率。"}</dd></dl><h3>成员与线路特征</h3>${g.members.map((m) => `<div class="link-member"><b>${esc(m.edge.aPort || "端口未登记")} ↔ ${esc(m.edge.bPort || "端口未登记")}</b><small>${esc(T.media[m.raw.medium] || "介质待确认")} · ${esc(m.raw.feature || m.raw.note || "无附加特征")}</small><button class="link-button" data-trend-group="${esc(g.id)}" data-trend-edge="${esc(m.raw.id)}">查看此接口历史</button>${editing ? ` <button class="link-button" data-edit-edge="${esc(m.raw.id)}">修改端口 / 特征</button>` : ""}</div>`).join("")}<div id="linkTrend"></div>`;
  }
  async function historyPlot(groupId, edgeId) {
    const token = ++detailToken,
      g = allGroups.find((x) => x.id === groupId),
      m = g?.members.find((x) => x.raw.id === edgeId);
    if (!m) return;
    const observer = m.A.valid ? m.A : m.B.valid ? m.B : m.A.port ? m.A : m.B;
    const side = observer === m.A ? "A" : "B";
    $("linkTrend").innerHTML =
      '<h3 style="margin-top:10px">' +
      esc(observer.node.name) +
      " · " +
      esc(observer.portName) +
      '</h3><div style="height:170px"><canvas id="linkTrafficChart" aria-label="接口两个方向的历史流量" role="img"></canvas></div><p id="linkHistoryMessage" class="small">读取最近 24 小时历史…</p>';
    try {
      const response = await fetch(
        "api/series?device=" +
          encodeURIComponent(observer.sourceName) +
          "&port=" +
          encodeURIComponent(observer.portName) +
          "&hours=24",
      );
      if (!response.ok) throw Error();
      const d = await response.json();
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
      );
      $("linkHistoryMessage").textContent = d.points.length
        ? d.points.length + " 个采样点；间断保留为空。"
        : "历史尚未累积。";
    } catch {
      if ($("linkHistoryMessage"))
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
    if (
      !model ||
      (!dirty &&
        next.saved?.nodes?.length &&
        next.saved.version !== model.version)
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
    draw(!cy);
  }
  $("graphPanel").addEventListener("click", (evt) => {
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
      cy?.elements().removeClass("dimmed");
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
  $("graphFit").onclick = fit;
  $("graphZoomIn").onclick = () =>
    cy && cy.zoom(Math.min(2.5, cy.zoom() * 1.2));
  $("graphZoomOut").onclick = () =>
    cy && cy.zoom(Math.max(0.25, cy.zoom() / 1.2));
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
      model.confirmed = $("topologyConfirmed").checked;
      const response = await fetch("api/topology", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Topology-Key": key,
          },
          body: JSON.stringify(model),
        }),
        value = await response.json();
      if (!response.ok) throw Error(value.error || "保存失败");
      model = value;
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
  window.addEventListener("ops-theme", () => {
    if (cy) cy.style(styles());
  });
  window.addEventListener("resize", () => {
    if (cy && !dragging && sizeCanvas()) cy.resize();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !dialog.open) detail(false);
  });
  window.OpsTopology = {
    update,
    resize: () =>
      requestAnimationFrame(() => {
        if (!cy) draw(true);
        else if (sizeCanvas()) {
          cy.resize();
          if (!dirty) fit(true);
        }
      }),
  };
})();
