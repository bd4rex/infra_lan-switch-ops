/* Directional link semantics, independent of rendering. Every rate names its receiver. */
(function (root) {
  "use strict";
  const M =
    typeof module === "object" && module.exports
      ? require("./ops-model.js")
      : root.OpsModel;
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const media = {
    fiber: "光纤",
    copper: "网线",
    dac: "DAC",
    aoc: "AOC",
    wireless: "无线",
    virtual: "逻辑链路",
  };
  function speed(mbps) {
    if (!finite(mbps) || mbps <= 0) return "速率待采";
    return mbps >= 1000
      ? (mbps / 1000).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) +
          "G"
      : mbps.toLocaleString("zh-CN") + "M";
  }
  function flow(bps) {
    if (!finite(bps)) return "—";
    return bps >= 1e9
      ? (bps / 1e9).toFixed(2) + " Gb/s"
      : bps >= 1e6
        ? (bps / 1e6).toFixed(1) + " Mb/s"
        : bps >= 1e3
          ? (bps / 1e3).toFixed(1) + " kb/s"
          : Math.round(bps) + " b/s";
  }
  function kind(node) {
    if (
      [
        "router",
        "layer3-switch",
        "switch",
        "wireless-controller",
        "access-point",
      ].includes(node.icon)
    )
      return node.icon;
    const role = node.role || "";
    if (
      /控制器|controller/i.test(role) ||
      /^(Aruba7210|H3CAC)$/i.test(node.sourceName || node.name)
    )
      return "wireless-controller";
    if (/核心.*交换|三层交换/.test(role)) return "layer3-switch";
    if (/交换机|switch/i.test(role)) return "switch";
    if (/路由|router/i.test(role)) return "router";
    if (/\bAP\b|接入点/i.test(role)) return "access-point";
    return "switch";
  }
  function withHints(model, telemetry, hints = []) {
    if (model.confirmed || !Array.isArray(hints)) return model.edges;
    const byId = new Map((telemetry?.devices || []).map((d) => [d.id, d]));
    const ids = new Set(model.nodes.map((n) => n.id)),
      result = [...model.edges];
    for (const h of hints) {
      if (
        !h ||
        !ids.has(h.a) ||
        !ids.has(h.b) ||
        h.a === h.b ||
        typeof h.id !== "string" ||
        !h.id ||
        h.id.length > 180 ||
        !Array.isArray(h.vlans) ||
        !h.vlans.length
      )
        continue;
      if (
        byId.get(h.a)?.seriesKey !== h.aSeries ||
        byId.get(h.b)?.seriesKey !== h.bSeries ||
        !h.aSeries ||
        !h.bSeries
      )
        continue;
      // A site observation is a display overlay. Never modify confirmed or edited structure.
      if (
        result.some(
          (e) =>
            e.id === h.id ||
            e.a === h.b ||
            e.b === h.b ||
            (e.a === h.a && e.aPort === h.aPort) ||
            (e.b === h.a && e.bPort === h.aPort),
        )
      )
        continue;
      result.push({ ...h, inferred: true, feature: "聚合推断" });
    }
    return result;
  }
  // Hints are display-only. Only a deliberate per-link field check creates a logical edge.
  function proposal(model, confirmed, hints = [], choices = []) {
    const edges = [...model.edges];
    if (confirmed) {
      for (const [i, h] of hints.entries()) {
        if (choices[i] === "omit") continue;
        if (choices[i] !== "verified" || !h.inferred)
          throw Error("请逐条选择推断连线的处理方式。");
        if (!h.aPort || !h.bPort)
          throw Error("逻辑端口不完整，请先在维护界面核对并补充。");
        edges.push({
          id: h.id,
          a: h.a,
          b: h.b,
          aPort: h.aPort,
          bPort: h.bPort,
          confidence: "现场维护",
          feature: "现场核对的逻辑聚合",
          note: "仅核对逻辑连接，物理成员配对需另行确认。",
        });
      }
    }
    return { ...model, confirmed, edges };
  }
  function paths(model) {
    const adj = new Map(model.nodes.map((n) => [n.id, new Set()]));
    for (const e of model.edges) {
      adj.get(e.a)?.add(e.b);
      adj.get(e.b)?.add(e.a);
    }
    const distance = new Map(),
      parent = new Map();
    const queue = model.nodes.filter((n) => n.tier === 0).map((n) => n.id);
    for (const id of queue) distance.set(id, 0);
    for (const head of queue)
      for (const next of adj.get(head) || []) {
        if (distance.has(next)) continue;
        distance.set(next, distance.get(head) + 1);
        parent.set(next, head);
        queue.push(next);
      }
    return { adj, distance, parent };
  }
  function below(model, id) {
    const { adj, distance } = paths(model);
    return [...(adj.get(id) || [])].filter(
      (next) => distance.get(next) > distance.get(id),
    );
  }
  function groups(nodes, edges, telemetry, options = {}) {
    const active = new Map(
      (options.fast?.devices || []).map((d) => [
        d.seriesKey,
        new Map(d.ports.map((p) => [p.key, p])),
      ]),
    );
    const byId = new Map(nodes.map((n) => [n.id, n])),
      byIdTelemetry = new Map(
        (telemetry?.devices || []).filter((d) => d.id).map((d) => [d.id, d]),
      ),
      byName = new Map((telemetry?.devices || []).map((d) => [d.name, d])),
      grouped = new Map();
    const order = (a, b) =>
      (Number.isInteger(a.tier) ? a.tier : 9) -
        (Number.isInteger(b.tier) ? b.tier : 9) ||
      a.name.localeCompare(b.name, "zh-CN", { numeric: true });
    function endpoint(id, label) {
      const node = byId.get(id),
        sourceName = node.sourceName || node.name,
        d =
          byIdTelemetry.get(id) ||
          (!byIdTelemetry.size ? byName.get(sourceName) : null),
        slow = M.findInterface(d?.interfaces?.rows || [], label),
        recent = active.get(d?.seriesKey)?.get(slow?.seriesKey),
        timestamp = recent?.at
          ? new Date(recent.at * 1000).toISOString()
          : null,
        rapid = Boolean(
          timestamp &&
          slow &&
          recent.index === slow.index &&
          M.fresh(timestamp, 1.25, options.now),
        ),
        p = rapid
          ? {
              ...slow,
              oper: recent.oper,
              rxBps: recent.rxBps,
              txBps: recent.txBps,
              speedMbps: recent.speedMbps,
              intervalSeconds: recent.intervalSeconds,
              recovered: !!recent.recovered,
            }
          : slow,
        slowFresh = !!d && !d.retained && M.fresh(d.seenAt, 20, options.now),
        fresh = rapid || slowFresh;
      return {
        node,
        sourceName,
        device: d,
        port: p,
        portName: p?.name || label,
        rapid,
        slow,
        slowFresh,
        at: rapid ? timestamp : d?.seenAt,
        fresh,
        valid: fresh && finite(p?.rxBps) && finite(p?.txBps),
      };
    }
    for (const raw of edges) {
      if (!byId.has(raw.a) || !byId.has(raw.b)) continue;
      const reverse = order(byId.get(raw.a), byId.get(raw.b)) > 0,
        edge = reverse
          ? { ...raw, a: raw.b, b: raw.a, aPort: raw.bPort, bPort: raw.aPort }
          : raw,
        key = options.split ? raw.id : edge.a + "|" + edge.b;
      if (!grouped.has(key))
        grouped.set(key, {
          id: "link:" + key,
          a: edge.a,
          b: edge.b,
          aNode: byId.get(edge.a),
          bNode: byId.get(edge.b),
          members: [],
          duplicates: [],
          seen: new Set(),
        });
      const g = grouped.get(key),
        signature = edge.aPort + "\u0000" + edge.bPort;
      if (g.seen.has(signature) && edge.aPort && edge.bPort) {
        g.duplicates.push(raw.id);
        continue;
      }
      g.seen.add(signature);
      g.members.push({
        edge,
        raw,
        A: endpoint(edge.a, edge.aPort),
        B: endpoint(edge.b, edge.bPort),
      });
    }
    return [...grouped.values()].map((g) => {
      delete g.seen;
      g.count = g.members.length;
      const distinct = (side) =>
        g.members.every((m) => m[side].port?.index != null) &&
        new Set(g.members.map((m) => m[side].port.index)).size === g.count;
      const usable = (side) =>
        distinct(side) && g.members.every((m) => m[side].fresh);
      // Never carry a down member's last sample into the load of the surviving members.
      const states = g.members.map((m) => {
        const current = [m.A, m.B]
          .filter((ep) => ep.rapid || !(m.A.rapid || m.B.rapid))
          .filter((ep) => ep.fresh && [1, 2, 6, 7].includes(ep.port?.oper))
          .map((ep) => ep.port.oper);
        if (current.includes(1) && current.some((x) => x !== 1)) return null;
        return current[0] ?? null;
      });
      const down = (i) => [2, 6, 7].includes(states[i]);
      const active = g.members.filter((m, i) => !down(i));
      // Select one observation window and endpoint for all in-service members.
      // A fresh fast sample can still have no rates after restart or a missed poll.
      const complete = (samples, field) =>
        samples.length > 0 && samples.every((s) => finite(s.port[field]));
      let side = null,
        observers = [],
        best = 0;
      for (const rapid of [true, false]) {
        for (const key of ["A", "B"]) {
          if (!distinct(key)) continue;
          const candidates = active.map((m) => m[key]);
          if (!candidates.every((ep) => (rapid ? ep.rapid : ep.slowFresh)))
            continue;
          const samples = rapid
            ? candidates
            : candidates.map((ep) => ({
                ...ep,
                rapid: false,
                port: ep.slow,
                at: ep.device.seenAt,
              }));
          if (
            rapid &&
            new Set(samples.map((ep) => !!ep.port.recovered)).size > 1
          )
            continue;
          const score =
            (Number(complete(samples, "rxBps")) +
              Number(complete(samples, "txBps"))) *
              2 -
            (rapid && samples[0]?.port.recovered ? 1 : 0);
          if (score > best) {
            side = key;
            observers = samples;
            best = score;
          }
        }
        if (best) break;
      }
      g.observers = observers;
      g.observerSide = side;
      g.rapid = Boolean(observers[0]?.rapid);
      g.inferred = g.members.some((m) => m.raw.inferred);
      g.period = g.rapid
        ? Math.round(observers[0]?.port.intervalSeconds || 30)
        : 600;
      g.recovered = Boolean(g.rapid && observers[0]?.port.recovered);
      const total = (field) =>
        complete(observers, field)
          ? observers.reduce((sum, ep) => sum + ep.port[field], 0)
          : null;
      g.forward = total(side === "A" ? "txBps" : "rxBps");
      g.reverse = total(side === "A" ? "rxBps" : "txBps");
      const hasSpeeds = (k) =>
        distinct(k) &&
        g.members.every(
          (m) => finite(m[k].port.speedMbps) && m[k].port.speedMbps > 0,
        );
      const metadataSide =
        [side, "A", "B"].find((k) => k && usable(k) && hasSpeeds(k)) ||
        ["A", "B"].find(hasSpeeds) ||
        null;
      const speedConflict = g.members.some(
        (m) =>
          m.A.fresh &&
          m.B.fresh &&
          m.A.port?.speedMbps > 0 &&
          m.B.port?.speedMbps > 0 &&
          m.A.port.speedMbps !== m.B.port.speedMbps,
      );
      g.historicalSpeed = !!metadataSide && !usable(metadataSide);
      const speeds = metadataSide
        ? g.members.map((m) => m[metadataSide].port.speedMbps)
        : [];
      g.capacityMbps = speeds.length ? speeds.reduce((a, b) => a + b, 0) : null;
      const aggIds = metadataSide
        ? g.members.map((m) => {
            const t = m[metadataSide];
            return t.device?.tables?.dot3adAggPortEntry?.rows?.find(
              (r) => r.index === t.port?.index,
            )?.values?.dot3adAggPortAttachedAggID;
          })
        : [];
      g.aggregate =
        g.count > 1 &&
        aggIds.length === g.count &&
        aggIds.every((v) => finite(v) && v > 0 && v === aggIds[0]);
      const currentStates = states,
        known = currentStates.filter((v) => [1, 2, 6, 7].includes(v));
      g.up = known.filter((v) => v === 1).length;
      g.down = known.filter((v) => [2, 6, 7].includes(v)).length;
      g.status =
        known.length !== g.count
          ? "unknown"
          : g.down === g.count
            ? "down"
            : g.down
              ? "partial"
              : "up";
      if (g.status === "down") {
        g.forward = null;
        g.reverse = null;
      }
      const tags = [
        ...new Set(
          g.members
            .flatMap((m) => [media[m.raw.medium], m.raw.feature])
            .filter(Boolean),
        ),
      ].map((tag) => {
        const count = g.members.filter(
          (m) => media[m.raw.medium] === tag || m.raw.feature === tag,
        ).length;
        return count < g.count
          ? tag + "（" + count + "/" + g.count + "）"
          : tag;
      });
      const speedText = speeds.length
        ? g.count > 1 && speeds.every((v) => v === speeds[0])
          ? g.count + "×" + speed(speeds[0])
          : speed(g.capacityMbps)
        : g.count > 1
          ? g.count + "条链路"
          : "速率待采";
      g.spec = [
        speedText,
        g.aggregate ? "聚合" : g.count > 1 ? "并行" : "",
        ...tags,
      ]
        .filter(Boolean)
        .join(" · ");
      if (
        g.inferred &&
        g.capacityMbps === 2000 &&
        g.members[0].raw.members?.length === 2 &&
        g.status === "up"
      )
        g.spec = "2×1G · 推断";
      if (speedConflict) g.spec += " · 速率不一致";
      if (g.historicalSpeed) g.spec += " · 上次";
      // This is an estimate using operational line rates. LACP membership alone cannot prove forwarding.
      g.activeMbps =
        !speedConflict &&
        !g.historicalSpeed &&
        ["up", "partial"].includes(g.status) &&
        g.capacityMbps &&
        (g.count === 1 || g.aggregate)
          ? speeds.reduce(
              (sum, value, i) => sum + (currentStates[i] === 1 ? value : 0),
              0,
            )
          : null;
      g.utilization =
        g.activeMbps && finite(g.forward) && finite(g.reverse)
          ? (Math.max(g.forward, g.reverse) / (g.activeMbps * 1e6)) * 100
          : null;
      g.errorDelta =
        side &&
        complete(observers, "deltaInErrors") &&
        complete(observers, "deltaOutErrors") &&
        !g.observers[0].device.retained &&
        M.fresh(g.observers[0].device.seenAt, 20, options.now) &&
        !M.platform(g.observers[0].device)
          ? active.reduce(
              (sum, m) =>
                sum + m[side].port.deltaInErrors + m[side].port.deltaOutErrors,
              0,
            )
          : null;
      g.forwardLabel = g.status === "down" ? "DOWN" : flow(g.forward);
      g.reverseLabel = g.status === "down" ? "DOWN" : flow(g.reverse);
      g.evidence = g.members.map((m) => m.raw.confidence || "现场登记");
      return g;
    });
  }
  const percent = (v) =>
    !finite(v) ? "—" : v > 0 && v < 0.01 ? "<0.01%" : v.toFixed(2) + "%";
  const api = {
    withHints,
    proposal,
    paths,
    below,
    groups,
    speed,
    flow,
    kind,
    media,
    percent,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TopologyData = api;
})(typeof window === "object" ? window : globalThis);
