(function (root) {
  "use strict";
  const M =
    typeof module === "object" && module.exports
      ? require("./ops-model.js")
      : root.OpsModel;
  const validVlan = (v) => Number.isInteger(v) && v >= 1 && v <= 4094;
  function ipv4(s) {
    const parts = String(s).split(".");
    if (
      parts.length !== 4 ||
      parts.some((p) => !/^\d{1,3}$/.test(p) || +p > 255)
    )
      return null;
    return parts.reduce((total, o) => total * 256 + Number(o), 0);
  }
  function contains(cidr, address) {
    const [ip, len] = String(cidr).split("/");
    const host = ipv4(address),
      network = ipv4(ip);
    if (host === null || network === null || !/^\d+$/.test(len) || +len > 32)
      return false;
    const block = 2 ** (32 - Number(len));
    return Math.floor(host / block) === Math.floor(network / block);
  }
  function network(data, now) {
    const {
      native = {},
      wireless = {},
      graph = {},
      coverage = {},
      baseline = {},
    } = data;
    const nodes = new Map((native.nodes || []).map((n) => [n.id, n]));
    const fixed = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const meta = new Map((coverage.devices || []).map((d) => [d.id, d]));
    const devices = new Map((baseline.devices || []).map((d) => [d.id, d]));
    const live =
      !!native.attempt &&
      ["completed", "partial"].includes(native.attempt.status) &&
      M.fresh(native.finishedAt, 65, now);
    const sources = new Map((native.sources || []).map((s) => [s.id, s]));
    const name = (id) =>
      fixed.get(id)?.name ||
      nodes.get(id)?.name ||
      meta.get(id)?.name ||
      "未登记";
    const assets = [],
      vlans = new Map(),
      diagnostics = [];
    const vlan = (scope, vid) => {
      const id = scope + "|" + vid;
      if (!vlans.has(id))
        vlans.set(id, {
          id,
          scope,
          vid,
          networks: [],
          members: [],
          stations: [],
          ssids: new Set(),
          wires: [],
        });
      return vlans.get(id);
    };
    const managed = new Set([
      ...fixed.keys(),
      ...meta.keys(),
      ...[...nodes.keys()].filter((k) => nodes.get(k).category === "基础设备"),
    ]);
    for (const id of managed) {
      const n = nodes.get(id) || {},
        f = fixed.get(id) || {},
        m = meta.get(id) || {},
        b = devices.get(id) || {},
        source = sources.get(id) || {};
      const scope = n.scope || "default",
        current = !!b.id && M.fresh(baseline.ts, 25, now),
        fresh = !!m.id && !m.retained && M.fresh(m.seenAt, 20, now);
      const asset = {
        id,
        name: name(id),
        source: n.name || f.sourceName || m.name,
        address: n.address || m.address || f.address,
        scope,
        role: n.role || f.role || m.role || "未分类",
        model: m.model || b.model || f.model,
        area: f.area || b.area || n.area,
        note: f.note,
        kind: m.kind?.endsWith("-ac")
          ? "控制器"
          : m.kind === "switch"
            ? "交换机"
            : "结构节点",
        state:
          current && b.on === 1
            ? "在线"
            : current && b.on === 0
              ? "不可达"
              : "待更新",
        at: b.id ? baseline.ts : null,
        detail: m,
        fresh,
        sourceInfo: source,
        alerts: fresh ? m.alerts || [] : [],
        uptime: current ? b.up_s : null,
        ports: current ? b.port_up : null,
        vlans: [],
        native: !!n.id,
      };
      if (live && source.fdbCoverage && M.fresh(source.fdbAt, 65, now)) {
        for (const [lower, upper] of source.fdbCoverage.vlanRanges || []) {
          if (!validVlan(lower) || !validVlan(upper)) continue;
          for (let v = lower; v <= upper; v++) {
            const item = vlan(scope, v);
            item.members.push(asset);
            asset.vlans.push(v);
          }
        }
      }
      assets.push(asset);
      diagnostics.push(asset);
    }
    for (const n of nodes.values())
      if (n.category === "登记外设") {
        assets.push({
          id: n.id,
          name: n.name,
          address: n.address,
          role: n.role,
          area: n.area,
          model: n.vendor,
          scope: n.scope || "default",
          kind: "登记外设",
          state:
            live && n.status === "complete" && M.fresh(n.seenAt, 65, now)
              ? "已应答"
              : "待核实",
          at: n.seenAt,
          native: true,
          alerts: [],
        });
      }
    if (live) {
      for (const gw of native.gateways || []) {
        if (!M.fresh(gw.networks?.at, 65, now)) continue;
        for (const row of gw.networks.rows || []) {
          if (validVlan(row.vlan))
            vlan(gw.scope || "default", row.vlan).networks.push({
              ...row,
              name: gw.name,
              at: gw.networks.at,
            });
        }
      }
      for (const edge of native.edges || []) {
        if (
          edge.kind !== "fdb" ||
          !edge.current ||
          !validVlan(edge.vlan) ||
          !M.fresh(edge.seenAt, 65, now)
        )
          continue;
        const n = nodes.get(edge.a);
        if (n && n.scope === nodes.get(edge.b)?.scope)
          vlan(n.scope || "default", edge.vlan).wires.push({
            ...edge,
            device: name(edge.a),
            target: name(edge.b),
          });
      }
    }
    for (const c of wireless.controllers || []) {
      const n = nodes.get(c.id);
      const active = !c.retained && M.fresh(c.seenAt, 20, now);
      for (const a of c.aps || []) {
        const valid = active && !a.retained && M.fresh(a.seenAt, 20, now);
        const starting =
          c.kind === "h3c-ac" &&
          ["join", "joinConfirm", "download", "config"].includes(a.state);
        assets.push({
          id: c.id + "|" + a.id,
          apId: a.id,
          name: a.name,
          kind: "无线 AP",
          source: c.name,
          role: c.name,
          model: a.model,
          mac: a.mac,
          address: a.ip,
          scope: n?.scope,
          area: a.location || "",
          group: a.group,
          note: a.group,
          at: a.seenAt,
          state: !valid
            ? "待更新"
            : starting
              ? "正在加入"
              : a.online === true
                ? "在线"
                : a.online === false
                  ? "本轮未见"
                  : "待核实",
          clients: valid ? a.clients : null,
          uptime: valid ? a.uptime : null,
          alerts: [],
        });
      }
      if (!active || !n?.scope) continue;
      for (const s of c.stations || []) {
        const v = Number(s.vlan);
        if (
          !s.associated ||
          s.retained ||
          !M.fresh(s.seenAt, 20, now) ||
          !validVlan(v)
        )
          continue;
        const item = vlan(n.scope, v);
        item.stations.push({ ...s, ac: c.name });
        if (s.ssid) item.ssids.add(s.ssid);
      }
    }
    const list = [...vlans.values()];
    for (const row of list) {
      row.active = !!(
        row.stations.length ||
        row.wires.length ||
        row.networks.length
      );
      row.targets = new Set(row.wires.map((e) => e.b));
    }
    return { assets, diagnostics, vlans: list, live };
  }

  function issues(a) {
    const m = a.detail || {};
    const list = (m.unread || []).map((k) => k + " · 未执行");
    for (const [k, t] of Object.entries(m.tables || {})) {
      if (["unavailable", "partial", "limited"].includes(t.status)) {
        const cols = Object.keys(t.quality).filter((f) =>
          ["partial", "unavailable", "limited"].includes(t.quality[f]),
        );
        list.push(k + " · " + (cols.join("、") || t.status));
      }
    }
    return list;
  }
  function optics(a) {
    return (a.detail?.optics || []).map((o) => ({
      ...o,
      device: a.name,
      asset: a,
      low: o.oper === 1 && o.rx != null && o.lower != null && o.rx < o.lower,
      high: o.oper === 1 && o.rx != null && o.upper != null && o.rx > o.upper,
      invalid: o.rx == null || o.tx == null,
    }));
  }
  const api = { network, issues, optics, contains };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.OpsNetwork = api;
})(typeof window === "object" ? window : globalThis);
