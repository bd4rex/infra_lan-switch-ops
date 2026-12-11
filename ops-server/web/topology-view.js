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
      );
  const date = (v) => (v ? String(v).replace("T", " ").slice(0, 19) : "未取得"),
    rate = (v) =>
      !Number.isFinite(v)
        ? "未取得"
        : v >= 1e9
          ? (v / 1e9).toFixed(2) + " G"
          : v >= 1e6
            ? (v / 1e6).toFixed(1) + " M"
            : v >= 1e3
              ? (v / 1e3).toFixed(1) + " K"
              : Math.round(v) + " bps";
  let cy,
    data = {},
    model = null,
    editing = false,
    dirty = false,
    selected = null,
    focus = null,
    visibleEdges = [],
    key = "";
  const controls = document.createElement("div");
  controls.className = "topology-maintain";
  controls.innerHTML =
    '<span id="topologyMode" class="small"></span><button id="editTopology" class="quiet-button">编辑拓扑</button><button id="addTopologyNode" class="quiet-button" hidden>添加设备</button><button id="saveTopology" class="quiet-button" hidden>保存拓扑</button><button id="cancelTopology" class="quiet-button" hidden>取消修改</button><span id="topologyMessage" class="small" role="status"></span>';
  $("graphPanel").prepend(controls);
  const dialog = document.createElement("dialog");
  dialog.className = "topology-save-dialog";
  dialog.id = "topologySaveDialog";
  dialog.innerHTML =
    '<form method="dialog"><h2>保存现场拓扑</h2><p class="small">保存结构和布局。自动采集只更新状态，离线或未发现设备仍会保留。每次保存保留上一版。</p><label>维护密钥<input type="password" id="topologyKey" autocomplete="off" required></label><label class="check"><input id="topologyConfirmed" type="checkbox">已按现场核对，设为固定拓扑</label><p class="small">维护密钥位于服务器 relations/site/topology-edit.key；不会保存在浏览器。</p><p id="topologySaveError" role="alert"></p><div class="page-actions"><button value="cancel">取消</button><button type="button" id="confirmTopologySave" class="primary">保存</button></div></form>';
  document.body.append(dialog);
  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }
  function draft() {
    const nodes = (data.relations?.nodes || [])
        .filter((n) => n.category === "基础设备")
        .map((n) => ({
          id: n.id,
          name: n.name.startsWith("convergence_")
            ? ((data.current?.devices || []).find((d) => d.n === n.name)
                ?.area || n.name.replace("convergence_", "")) + "汇聚"
            : n.name,
          sourceName: n.name,
          address: n.address,
          role: n.role,
          tier: n.tier,
          area:
            (data.current?.devices || []).find((d) => d.n === n.name)?.area ||
            "",
          note: "",
        })),
      ids = new Set(nodes.map((n) => n.id));
    const edges = (data.relations?.edges || [])
      .filter((x) => x.kind === "lldp" && ids.has(x.a) && ids.has(x.b))
      .map((x, i) => ({
        id: "discovered-" + i,
        a: x.a,
        b: x.b,
        aPort: x.aPort,
        bPort: x.bPort,
        confidence: x.confidence,
      }));
    return { schema: 1, version: 0, confirmed: false, nodes, edges };
  }
  function nodeName(n) {
    return (
      n.sourceName ||
      (data.relations?.nodes || []).find((x) => x.id === n.id)?.name ||
      n.name
    );
  }
  function state(n) {
    const d = (data.current?.devices || []).find((d) => d.n === nodeName(n));
    if (!data.current || !M.fresh(data.current.ts))
      return { label: "状态待更新", color: "#94a3b4" };
    if (!d) return { label: "未采样 · 结构保留", color: "#94a3b4" };
    return {
      label: d.on === 1 ? "在线" : d.on === 0 ? "不可达" : "状态未知",
      color: d.on === 1 ? "#20a078" : d.on === 0 ? "#d85555" : "#94a3b4",
    };
  }
  function port(edge) {
    const n = model.nodes.find((n) => n.id === edge.a),
      d = data.telemetry?.devices?.find((d) => d.name === nodeName(n || {})),
      p = d?.interfaces?.rows?.find(
        (p) => p.name === edge.aPort || p.alias === edge.aPort,
      );
    if (!d || !M.fresh(d.seenAt, 20)) return { reason: "采样未取得或已过期" };
    return p ? { ...p, at: d.seenAt } : { reason: "此端口未取得流量字段" };
  }
  function evidence(edge) {
    const r = (data.relations?.edges || []).find(
      (x) =>
        x.kind === "lldp" &&
        ((x.a === edge.a &&
          x.b === edge.b &&
          x.aPort === edge.aPort &&
          x.bPort === edge.bPort) ||
          (x.a === edge.b &&
            x.b === edge.a &&
            x.aPort === edge.bPort &&
            x.bPort === edge.aPort)),
    );
    return r &&
      r.current &&
      ["completed", "partial"].includes(data.relations?.attempt?.status) &&
      M.fresh(data.relations.finishedAt, 65)
      ? { label: r.confidence, at: r.seenAt, live: true }
      : {
          label: model.confirmed
            ? "现场固定 · 本轮未互证"
            : "发现留存 · 本轮未互证",
          at: r?.seenAt,
          live: false,
        };
  }
  function layout(nodes) {
    const controllers = nodes.filter((n) => /控制器/.test(n.role || ""));
    const lanes = new Map(),
      positions = {};
    for (const node of nodes.filter((n) => !controllers.includes(n))) {
      const rank = Number.isInteger(node.tier)
        ? Math.max(0, Math.min(4, node.tier))
        : 3;
      if (!lanes.has(rank)) lanes.set(rank, []);
      lanes.get(rank).push(node);
    }
    let y = 70;
    for (const rank of [...lanes.keys()].sort()) {
      const members = lanes
        .get(rank)
        .sort((a, b) => a.name.localeCompare(b.name, "zh", { numeric: true }));
      const cols = Math.min(nodes.length <= 12 ? 6 : 4, members.length);
      members.forEach(
        (n, i) =>
          (positions[n.id] = {
            x: 80 + (i % cols) * 155 + (6 - cols) * 77.5,
            y: y + Math.floor(i / cols) * 100,
          }),
      );
      y += Math.ceil(members.length / cols) * 100 + 90;
    }
    controllers.forEach(
      (n, i) =>
        (positions[n.id] = {
          x: controllers.length === 1 ? 855 : i % 2 === 0 ? 80 : 855,
          y: 70 + Math.floor(i / 2) * 100,
        }),
    );
    return positions;
  }
  function detailVisible(open) {
    const layout = $("networkGraph").parentElement,
      changed = layout.classList.contains("has-selection") !== open;
    layout.classList.toggle("has-selection", open);
    if (changed)
      requestAnimationFrame(() => {
        if (cy) {
          cy.resize();
          cy.fit(undefined, 35);
        }
      });
  }
  $("graphDetail").addEventListener("click", (event) => {
    if (event.target.closest("[data-close-detail]")) {
      selected = null;
      detailVisible(false);
      cy?.elements().removeClass("dimmed");
    }
  });
  function selection() {
    let ns = model.nodes,
      scope = $("graphScope").value;
    if (focus) {
      const keep = new Set([focus]),
        queue = [focus];
      for (const edge of model.edges) {
        const peer =
          edge.a === focus ? edge.b : edge.b === focus ? edge.a : null;
        if (peer && !keep.has(peer)) {
          keep.add(peer);
          queue.push(peer);
        }
      }
      while (queue.length) {
        const at = queue.shift(),
          n = model.nodes.find((x) => x.id === at);
        for (const edge of model.edges) {
          const p = edge.a === at ? edge.b : edge.b === at ? edge.a : null,
            other = model.nodes.find((x) => x.id === p);
          if (other && !keep.has(p) && (other.tier ?? 10) < (n?.tier ?? 10)) {
            keep.add(p);
            queue.push(p);
          }
        }
      }
      ns = ns.filter((n) => keep.has(n.id));
    } else if (scope === "backbone")
      ns = ns.filter((n) => n.tier <= 1 || /控制器/.test(n.role));
    else if (scope.startsWith("area:")) {
      const keep = new Set(
        ns.filter((n) => n.area === scope.slice(5)).map((n) => n.id),
      );
      for (let i = 0; i < 5; i++)
        for (const edge of model.edges) {
          const a = model.nodes.find((n) => n.id === edge.a),
            b = model.nodes.find((n) => n.id === edge.b);
          if (keep.has(edge.a) && b && (b.tier ?? 10) < (a?.tier ?? 10))
            keep.add(edge.b);
          if (keep.has(edge.b) && a && (a.tier ?? 10) < (b?.tier ?? 10))
            keep.add(edge.a);
        }
      ns = ns.filter((n) => keep.has(n.id));
    }
    const ids = new Set(ns.map((n) => n.id));
    return {
      nodes: ns,
      edges: model.edges.filter((x) => ids.has(x.a) && ids.has(x.b)),
    };
  }
  function style() {
    const dark = document.documentElement.dataset.theme === "dark";
    return [
      {
        selector: "node",
        style: {
          label: "data(label)",
          shape: "round-rectangle",
          width: 140,
          height: 55,
          "background-color": dark ? "#223546" : "#ffffff",
          "border-width": 2,
          "border-color": "data(color)",
          color: dark ? "#e5eef6" : "#233a4a",
          "font-family": "Microsoft YaHei, sans-serif",
          "font-size": 14,
          "font-weight": 500,
          "text-wrap": "wrap",
          "text-max-width": 135,
          "text-valign": "center",
          "text-halign": "center",
          "text-outline-width": 0,
        },
      },
      {
        selector: "edge",
        style: {
          width: 2,
          "curve-style": "bezier",
          "line-color": dark ? "#5d8594" : "#98b7be",
          "target-arrow-shape": "none",
          label: "data(label)",
          "font-size": 12,
          color: dark ? "#d5e9ed" : "#34515b",
          "text-background-color": dark ? "#17212c" : "#ffffff",
          "text-background-opacity": 0.9,
          "text-background-padding": "2px",
          "text-rotation": "autorotate",
        },
      },
      {
        selector: "edge.uncertain",
        style: { "line-style": "dashed", "line-color": "#aab6c0" },
      },
      {
        selector: ":selected",
        style: {
          "border-color": "#087e8b",
          "border-width": 4,
          "line-color": "#087e8b",
          width: 4,
        },
      },
      { selector: ".dimmed", style: { opacity: 0.2 } },
    ];
  }
  function draw(fit = true) {
    if (!model || !window.cytoscape) return;
    const v = selection(),
      positions = layout(v.nodes);
    visibleEdges = v.edges;
    const elements = [
      ...v.nodes.map((n) => ({
        data: {
          id: n.id,
          label: n.name + "\n" + state(n).label,
          color: state(n).color,
        },
        position:
          Number.isFinite(n.x) && Number.isFinite(n.y)
            ? { x: n.x, y: n.y }
            : positions[n.id],
      })),
      ...v.edges.map((x) => {
        const p = port(x),
          ev = evidence(x);
        return {
          data: {
            id: x.id,
            source: x.a,
            target: x.b,
            label:
              Number.isFinite(p.rxBps) && Number.isFinite(p.txBps)
                ? "RX " + rate(p.rxBps) + " / TX " + rate(p.txBps)
                : "未采集",
          },
          classes: ev.live && ev.label === "双方端口互证" ? "" : "uncertain",
        };
      }),
    ];
    if (!cy) {
      cy = cytoscape({
        container: $("networkGraph"),
        elements,
        style: style(),
        layout: { name: "preset" },
        minZoom: 0.2,
        maxZoom: 2.4,
      });
      cy.on("tap", "node", (evt) => {
        selected = { kind: "node", id: evt.target.id() };
        showNode(selected.id);
        cy.elements().removeClass("dimmed");
        cy.elements().not(evt.target.closedNeighborhood()).addClass("dimmed");
      });
      cy.on("tap", "edge", (evt) => {
        selected = { kind: "edge", id: evt.target.id() };
        showEdge(selected.id);
      });
      cy.on("tap", (evt) => {
        if (evt.target === cy) {
          cy.elements().removeClass("dimmed");
          selected = null;
          detailVisible(false);
        }
      });
      cy.on("dragfree", "node", (evt) => {
        if (editing) {
          const n = model.nodes.find((n) => n.id === evt.target.id());
          Object.assign(n, evt.target.position());
          dirty = true;
          message("布局已修改，尚未保存。");
        }
      });
    } else {
      const z = cy.zoom(),
        p = cy.pan();
      cy.elements().remove();
      cy.add(elements);
      cy.style(style());
      cy.layout({ name: "preset", fit: false }).run();
      if (!fit) {
        cy.zoom(z);
        cy.pan(p);
      }
    }
    cy.nodes().grabify();
    if (fit) cy.fit(undefined, 35);
    renderLinks();
    $("graphStatus").textContent =
      `${v.nodes.length} 个节点 · ${v.edges.length} 条结构连线 · 关系观测 ${date(data.relations?.finishedAt)}`;
    if (
      selected?.kind === "node" &&
      model.nodes.some((n) => n.id === selected.id)
    )
      showNode(selected.id);
    else if (selected?.kind === "edge") showEdge(selected.id);
  }
  function showNode(id) {
    detailVisible(true);
    const n = model.nodes.find((n) => n.id === id);
    if (!n) return;
    const connected = model.edges.filter((x) => x.a === id || x.b === id);
    $("graphDetail").innerHTML =
      `<button class="quiet-button close-graph-detail" data-close-detail aria-label="关闭拓扑明细">收起</button><h3>${e(n.name)}</h3><span class="badge">${state(n).label}</span><dl><dt>管理地址</dt><dd>${e(n.address || "未登记")}</dd><dt>区域 / 角色</dt><dd>${e(n.area || "未登记")} · ${e(n.role || "未登记")}</dd><dt>结构备注</dt><dd>${e(n.note || "无")}</dd></dl><a href="other-devices.html?device=${encodeURIComponent(id)}">查看连接与基础信息 →</a><h3 style="margin-top:18px">${connected.length} 条结构连线</h3>${connected.map((x) => `<button class="link-button" data-edge="${e(x.id)}">${e(x.a === id ? x.aPort : x.bPort)} → ${e(model.nodes.find((n) => n.id === (x.a === id ? x.b : x.a))?.name || "未知")}</button>`).join("")}${editing ? nodeEditor(n) : ""}`;
    bindDetail();
  }
  function showEdge(id) {
    detailVisible(true);
    const x = model.edges.find((x) => x.id === id);
    if (!x) return;
    const a = model.nodes.find((n) => n.id === x.a),
      b = model.nodes.find((n) => n.id === x.b),
      p = port(x),
      ev = evidence(x);
    $("graphDetail").innerHTML =
      `<button class="quiet-button close-graph-detail" data-close-detail aria-label="关闭拓扑明细">收起</button><h3>链路明细</h3><dl><dt>观察端</dt><dd>${e(a?.name)}<br>${e(x.aPort || "端口未登记")}</dd><dt>另一端</dt><dd>${e(b?.name)}<br>${e(x.bPort || "端口未登记")}</dd><dt>观察端 RX / TX</dt><dd>${rate(p.rxBps)} / ${rate(p.txBps)}</dd><dt>接口带宽</dt><dd>${Number.isFinite(p.speedMbps) ? p.speedMbps + " Mbps" : "未取得"}</dd><dt>接口利用率（双向较高值）</dt><dd>${Number.isFinite(p.utilization) ? p.utilization + "%" : "未取得"}</dd><dt>本区间新增入错 / 出错</dt><dd>${p.deltaInErrors ?? "—"} / ${p.deltaOutErrors ?? "—"}</dd><dt>流量采样</dt><dd>${date(p.at)} · ${e(p.reason || p.rateReason || "有效差值")}</dd><dt>最近 24 小时流量</dt><dd><div style="height:160px"><canvas id="linkTrafficChart" aria-label="链路历史收发速率" role="img"></canvas></div><span id="linkHistoryMessage" class="small">读取历史…</span></dd><dt>关系证据</dt><dd>${e(ev.label)}<br>${date(ev.at)}</dd></dl>${editing ? `<label>观察端口<input id="edgePortA" value="${e(x.aPort)}"></label><label>另一端口<input id="edgePortB" value="${e(x.bPort)}"></label><label>备注<input id="edgeNote" value="${e(x.note)}"></label><button id="applyEdge">应用修改</button><button id="removeEdge">从草案移除此连线</button>` : ""}`;
    void linkHistory(x, a);
    if (editing) {
      $("applyEdge").onclick = () => {
        x.aPort = $("edgePortA").value.trim();
        x.bPort = $("edgePortB").value.trim();
        x.note = $("edgeNote").value.trim();
        dirty = true;
        draw(false);
      };
      $("removeEdge").onclick = () => {
        model.edges = model.edges.filter((y) => y.id !== id);
        dirty = true;
        selected = null;
        $("graphDetail").innerHTML =
          "<p>已从当前草案移除。取消修改可恢复；保存后仍保留历史版本。</p>";
        draw(false);
      };
    }
  }

  async function linkHistory(edge, node) {
    try {
      const r = await fetch(
        "api/series?device=" +
          encodeURIComponent(nodeName(node)) +
          "&port=" +
          encodeURIComponent(edge.aPort) +
          "&hours=24",
      );
      if (!r.ok) throw Error();
      const d = await r.json();
      if (selected?.id !== edge.id) return;
      $("linkHistoryMessage").textContent = d.points.length
        ? d.points.length + " 个真实采样点 · 缺测不连线"
        : "尚无历史采样";
      window.OpsCharts?.draw("linkTrafficChart", d.points);
    } catch {
      if ($("linkHistoryMessage"))
        $("linkHistoryMessage").textContent = "历史暂未取得";
    }
  }
  function nodeEditor(n) {
    return `<div class="topology-editor"><h3>编辑现场信息</h3><label>显示名称<input id="nodeName" value="${e(n.name)}"></label><label>所在区域<input id="nodeArea" value="${e(n.area)}"></label><label>角色<input id="nodeRole" value="${e(n.role)}"></label><label>备注<input id="nodeNote" value="${e(n.note)}"></label><button id="applyNode">应用修改</button><h3>补充现场连线</h3><label>对端<select id="newPeer">${model.nodes
      .filter((x) => x.id !== n.id)
      .map((x) => `<option value="${e(x.id)}">${e(x.name)}</option>`)
      .join(
        "",
      )}</select></label><label>本端端口<input id="newPortA"></label><label>对端端口<input id="newPortB"></label><button id="addEdge">加入草案</button></div>`;
  }
  function bindDetail() {
    for (const b of $("graphDetail").querySelectorAll("[data-edge]"))
      b.onclick = () => {
        selected = { kind: "edge", id: b.dataset.edge };
        showEdge(b.dataset.edge);
      };
    if (!editing) return;
    const n = model.nodes.find((n) => n.id === selected?.id);
    if (!$("applyNode") || !n) return;
    $("applyNode").onclick = () => {
      n.name = $("nodeName").value.trim() || n.name;
      n.area = $("nodeArea").value.trim();
      n.role = $("nodeRole").value.trim();
      n.note = $("nodeNote").value.trim();
      dirty = true;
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
          Math.random().toString(36).slice(2, 9),
        a: n.id,
        b,
        aPort: $("newPortA").value.trim(),
        bPort: $("newPortB").value.trim(),
        confidence: "现场维护",
      });
      dirty = true;
      draw(false);
    };
  }
  function renderLinks() {
    $("graphLinks").innerHTML =
      visibleEdges
        .map((x) => {
          const p = port(x),
            ev = evidence(x);
          return `<tr><td><button class="link-button" data-graph-node="${e(x.a)}">${e(model.nodes.find((n) => n.id === x.a)?.name)}</button><small>${e(x.aPort)}</small></td><td>${e(model.nodes.find((n) => n.id === x.b)?.name)}<small>${e(x.bPort)}</small></td><td>${rate(p.rxBps)} / ${rate(p.txBps)}<small>${date(p.at)}</small></td><td>${e(ev.label)}</td></tr>`;
        })
        .join("") || '<tr><td colspan="4">此范围内暂无已保存的连线。</td></tr>';
    for (const b of $("graphLinks").querySelectorAll("button"))
      b.onclick = () => {
        selected = { kind: "node", id: b.dataset.graphNode };
        showNode(selected.id);
      };
  }
  function message(text) {
    $("topologyMessage").textContent = text;
  }
  function update(next) {
    data = next;
    if (
      !model ||
      (!editing && next.saved?.version && next.saved.version !== model.version)
    )
      model = clone(next.saved?.nodes?.length ? next.saved : draft());
    if (!model.nodes.length) {
      $("graphStatus").textContent =
        "尚无可用的邻居关系；已有固定拓扑会在取得后单独载入。";
      return;
    }
    const old = $("graphScope").value;
    $("graphScope").innerHTML =
      '<option value="backbone">核心与汇聚</option><option value="all">全部结构节点</option>' +
      [...new Set(model.nodes.map((n) => n.area).filter(Boolean))]
        .sort()
        .map((a) => `<option value="area:${e(a)}">${e(a)}</option>`)
        .join("");
    $("graphScope").value = [...$("graphScope").options].some(
      (o) => o.value === old,
    )
      ? old
      : "backbone";
    $("graphDevices").innerHTML = model.nodes
      .map((n) => `<option value="${e(n.name)}">${e(n.area)}</option>`)
      .join("");
    const extra = (data.relations?.nodes || []).filter(
      (n) =>
        n.category === "基础设备" && !model.nodes.some((x) => x.id === n.id),
    );
    $("topologyMode").textContent =
      (model.confirmed ? "现场固定拓扑" : "发现草案 · 待现场确认") +
      " · 版本 " +
      (model.version || 0) +
      (extra.length ? " · " + extra.length + " 个新发现待核对" : "");
    if (!editing) draw(!cy);
  }
  $("graphScope").onchange = () => {
    detailVisible(false);
    focus = null;
    selected = null;
    $("graphQuery").value = "";
    draw();
  };
  $("graphFind").onclick = () => {
    const q = M.norm($("graphQuery").value),
      n =
        model?.nodes.find((n) =>
          [n.name, n.sourceName, n.address].some((x) => M.norm(x) === q),
        ) || model?.nodes.find((n) => M.norm(n.name).includes(q));
    if (!q) {
      focus = null;
      draw();
      return;
    }
    if (!n) {
      message("固定结构中没有该设备，可通过顶部“终端定位”查询新发现。");
      return;
    }
    focus = n.id;
    selected = { kind: "node", id: n.id };
    draw();
  };
  $("graphQuery").onkeydown = (evt) => {
    if (evt.key === "Enter") $("graphFind").click();
  };
  $("graphFit").onclick = () => {
    cy?.fit(undefined, 35);
  };
  $("graphZoomIn").onclick = () =>
    cy && cy.zoom(Math.min(2.4, cy.zoom() * 1.25));
  $("graphZoomOut").onclick = () =>
    cy && cy.zoom(Math.max(0.2, cy.zoom() / 1.25));
  $("addTopologyNode").onclick = () => {
    detailVisible(true);
    const candidates = (data.relations?.nodes || []).filter(
      (n) => !model.nodes.some((x) => x.id === n.id),
    );
    $("graphDetail").innerHTML =
      `<h3>添加到现场草案</h3><label>从发现结果选择<select id="newDiscovered"><option value="">手工登记</option>${candidates.map((n) => `<option value="${e(n.id)}">${e(n.name)} · ${e(n.role)}</option>`).join("")}</select></label><label>显示名称<input id="newNodeName" maxlength="180"></label><label>管理地址（选填）<input id="newNodeAddress" maxlength="180"></label><label>区域（选填）<input id="newNodeArea" maxlength="180"></label><button id="applyNewNode">加入草案</button><p class="small">发现对象会带入已有的邻居连线。手工登记不会触发网络扫描；设备尚无观测时显示状态待核。</p>`;
    $("newDiscovered").onchange = () => {
      const n = candidates.find((n) => n.id === $("newDiscovered").value);
      if (n) {
        $("newNodeName").value = n.name;
        $("newNodeAddress").value = n.address || "";
      }
    };
    $("applyNewNode").onclick = () => {
      const source = candidates.find((n) => n.id === $("newDiscovered").value),
        name = $("newNodeName").value.trim();
      if (!name) {
        $("newNodeName").focus();
        return;
      }
      const id =
        source?.id ||
        "manual-" +
          Date.now().toString(36) +
          "-" +
          Math.random().toString(36).slice(2, 9);
      model.nodes.push({
        id,
        name,
        sourceName: source?.name || name,
        address: $("newNodeAddress").value.trim(),
        area: $("newNodeArea").value.trim(),
        role: source?.role || "现场登记",
        tier: source?.tier ?? null,
        note: "",
      });
      const ids = new Set(model.nodes.map((n) => n.id));
      for (const edge of data.relations?.edges || []) {
        if (
          edge.kind !== "lldp" ||
          (edge.a !== id && edge.b !== id) ||
          !ids.has(edge.a) ||
          !ids.has(edge.b)
        )
          continue;
        model.edges.push({
          id: "added-" + Date.now().toString(36) + "-" + model.edges.length,
          a: edge.a,
          b: edge.b,
          aPort: edge.aPort,
          bPort: edge.bPort,
          confidence: edge.confidence,
        });
      }
      dirty = true;
      focus = id;
      selected = { kind: "node", id };
      message("已加入草案，保存后生效。");
      draw();
    };
  };
  $("editTopology").onclick = () => {
    if (!model) return;
    editing = true;
    dirty = false;
    $("editTopology").hidden = true;
    $("saveTopology").hidden = false;
    $("cancelTopology").hidden = false;
    $("addTopologyNode").hidden = false;
    message("拖动节点固定位置；点节点或连线编辑现场信息。采集不会改动此草案。");
    if (selected?.kind === "node") showNode(selected.id);
  };
  $("cancelTopology").onclick = () => {
    editing = false;
    dirty = false;
    model = clone(data.saved?.nodes?.length ? data.saved : draft());
    $("editTopology").hidden = false;
    $("saveTopology").hidden = true;
    $("cancelTopology").hidden = true;
    $("addTopologyNode").hidden = true;
    message("已取消未保存修改。");
    draw();
  };
  $("saveTopology").onclick = () => {
    $("topologyConfirmed").checked = !!model.confirmed;
    $("topologySaveError").textContent = "";
    dialog.showModal();
  };
  $("confirmTopologySave").onclick = async () => {
    key = $("topologyKey").value;
    if (!key) {
      $("topologySaveError").textContent = "请输入维护密钥。";
      return;
    }
    $("confirmTopologySave").disabled = true;
    try {
      model.confirmed = $("topologyConfirmed").checked;
      const r = await fetch("api/topology", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            "X-Topology-Key": key,
          },
          body: JSON.stringify(model),
        }),
        v = await r.json();
      if (!r.ok) throw Error(v.error || "保存失败");
      model = v;
      data.saved = v;
      data.onSaved?.(v);
      editing = false;
      dirty = false;
      $("editTopology").hidden = false;
      $("saveTopology").hidden = true;
      $("cancelTopology").hidden = true;
      $("addTopologyNode").hidden = true;
      dialog.close();
      message("已保存版本 " + v.version + "；设备离线不会删除结构。");
      update(data);
    } catch (err) {
      $("topologySaveError").textContent = err.message;
    } finally {
      key = "";
      $("topologyKey").value = "";
      $("confirmTopologySave").disabled = false;
    }
  };
  dialog.addEventListener("close", () => {
    $("topologyKey").value = "";
    key = "";
  });
  window.addEventListener("beforeunload", (evt) => {
    if (editing && dirty) {
      evt.preventDefault();
      evt.returnValue = "";
    }
  });
  window.addEventListener("ops-theme", () => {
    if (cy) cy.style(style());
  });
  window.OpsTopology = {
    update,
    resize: () => {
      if (cy) {
        cy.resize();
        cy.fit(undefined, 35);
      }
    },
  };
})();
