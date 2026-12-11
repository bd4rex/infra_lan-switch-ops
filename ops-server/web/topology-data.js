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
  function groups(nodes, edges, telemetry, options = {}) {
    const byId = new Map(nodes.map((n) => [n.id, n])),
      byName = new Map((telemetry?.devices || []).map((d) => [d.name, d])),
      grouped = new Map();
    const order = (a, b) =>
      (Number.isInteger(a.tier) ? a.tier : 9) -
        (Number.isInteger(b.tier) ? b.tier : 9) ||
      a.name.localeCompare(b.name, "zh-CN", { numeric: true });
    function endpoint(id, label) {
      const node = byId.get(id),
        sourceName = node.sourceName || node.name,
        d = byName.get(sourceName),
        p = M.findInterface(d?.interfaces?.rows || [], label),
        fresh = !!d && !d.retained && M.fresh(d.seenAt, 20, options.now);
      return {
        node,
        sourceName,
        device: d,
        port: p,
        portName: p?.name || label,
        at: d?.seenAt,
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
      const usable = (side) =>
        g.members.every((m) => m[side].fresh && m[side].port) &&
        new Set(g.members.map((m) => m[side].port.index)).size === g.count;
      const complete = (side, field) =>
        usable(side) && g.members.every((m) => finite(m[side].port[field]));
      const score = (side) =>
        Number(complete(side, "rxBps")) + Number(complete(side, "txBps"));
      const side =
        score("A") >= score("B") && score("A") ? "A" : score("B") ? "B" : null;
      g.observers = side ? g.members.map((m) => m[side]) : [];
      g.observerSide = side;
      g.forward =
        side && complete(side, side === "A" ? "txBps" : "rxBps")
          ? g.members.reduce(
              (v, m) => v + m[side].port[side === "A" ? "txBps" : "rxBps"],
              0,
            )
          : null;
      g.reverse =
        side && complete(side, side === "A" ? "rxBps" : "txBps")
          ? g.members.reduce(
              (v, m) => v + m[side].port[side === "A" ? "rxBps" : "txBps"],
              0,
            )
          : null;
      const metadataSide = g.members.every(
        (m) => finite(m.A.port?.speedMbps) && m.A.port.speedMbps > 0,
      )
        ? "A"
        : g.members.every(
              (m) => finite(m.B.port?.speedMbps) && m.B.port.speedMbps > 0,
            )
          ? "B"
          : null;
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
      const currentStates = g.members.map((m) =>
          m.A.fresh && m.A.port
            ? m.A.port.oper
            : m.B.fresh && m.B.port
              ? m.B.port.oper
              : null,
        ),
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
      g.utilization =
        side && g.capacityMbps && (finite(g.forward) || finite(g.reverse))
          ? (Math.max(g.forward || 0, g.reverse || 0) /
              (g.capacityMbps * 1e6)) *
            100
          : null;
      g.forwardLabel = g.status === "down" ? "DOWN" : flow(g.forward);
      g.reverseLabel = g.status === "down" ? "DOWN" : flow(g.reverse);
      g.evidence = g.members.map((m) => m.raw.confidence || "现场登记");
      return g;
    });
  }
  const api = { groups, speed, flow, kind, media };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TopologyData = api;
})(typeof window === "object" ? window : globalThis);
