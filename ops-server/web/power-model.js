(function (root) {
  "use strict";
  const M =
    typeof module === "object" && module.exports
      ? require("./ops-model.js")
      : root.OpsModel;
  const finite = Number.isFinite;
  function summary(g, live) {
    const used = finite(g.allocated) ? g.allocated : g.watts;
    const capacity = g.reportedCapacity ?? g.capacity;
    const zero = capacity === 0;
    const conflict = zero && (g.watts > 0 || g.allocated > 0);
    // Old feeds collapsed nominal and reported values into a single field.
    // Without explicit evidence it is only a reference for the load ratio.
    const nominalOnly = !finite(g.reportedCapacity) && capacity > 0;
    const ratio =
      finite(g.watts) && capacity > 0 ? (g.watts / capacity) * 100 : null;
    const available =
      conflict || nominalOnly
        ? null
        : zero
          ? 0
          : capacity > 0 && finite(used)
            ? capacity - used
            : null;
    const high =
      live && g.state === 1 && finite(ratio) && ratio >= (g.threshold || 80);
    const full = live && g.state === 1 && available != null && available <= 0;
    return {
      ...g,
      capacity,
      nominalOnly,
      conflict,
      zero,
      available,
      ratio,
      high,
      full,
      attention:
        live &&
        (high || full || conflict || (zero && g.state !== 2) || g.state === 3),
    };
  }
  function apStatus(peer) {
    if (!peer?.controller || typeof peer.online !== "boolean") return null;
    if (peer.online) return peer.eventType === "leftRun" ? "运行" : "在线";
    return peer.eventType === "leftRun" ||
      ["join", "joinConfirm", "download", "config"].includes(peer.state)
      ? "非运行"
      : "离线";
  }
  function status(p, live) {
    if (!live) return { label: "数据过期", tone: "muted", issues: [] };
    const issues = [];
    if (p.hpState === 1) issues.push("拒绝供电");
    if (p.denied > 0) issues.push("拒供 +" + p.denied);
    if (p.overload > 0) issues.push("过载 +" + p.overload);
    if (p.short > 0) issues.push("短路 +" + p.short);
    if ([4, 6].includes(p.state)) issues.push("供电故障");
    if (issues.length)
      return { label: issues.join(" · "), tone: "danger", issues };
    if (p.lost) issues.push("供电中断");
    if (p.state === 3 && p.link === 2)
      issues.push(p.dataAdmin === 2 ? "供电中 · 数据口已禁用" : "有电无链路");
    if (p.state === 3 && p.watts === 0) issues.push("供电中读数为零");
    if (
      p.link === 1 &&
      finite(p.speed) &&
      p.speed > 0 &&
      p.speed < 1000 &&
      p.peer?.verified
    )
      issues.push("AP 低于千兆");
    const state = apStatus(p.peer);
    if (p.state === 3 && (state === "离线" || state === "非运行"))
      issues.push("供电中 AP " + state);
    if (
      (p.state === 3 && p.hpState === 2) ||
      ([1, 2, 4, 5, 6].includes(p.state) && p.hpState === 3)
    )
      issues.push("状态矛盾");
    if (p.limit > 0 && p.watts >= p.limit * 0.9 && p.state === 3)
      issues.push("接近端口上限");
    if (issues.length)
      return { label: issues.join(" · "), tone: "warning", issues };
    return {
      label:
        { 1: "已禁用", 2: "等待接入", 3: "供电中", 5: "测试中" }[p.state] ||
        "状态未知",
      tone: p.state === 3 ? "good" : "muted",
      issues,
    };
  }
  const portKey = (device, port) => device + "|" + M.norm(port);
  const seconds = (at) => Math.floor(Date.parse(at) / 1000);
  function neighbors(rel, monitor, now = Date.now()) {
    const peers = new Map();
    const end = Math.floor(now / 1000);
    const fresh = (at, mins) =>
      finite(at) && at <= end && end - at <= mins * 60;
    if (
      !fresh(seconds(rel?.finishedAt || rel?.observedAt), 65) ||
      !["completed", "partial"].includes(rel?.attempt?.status)
    )
      return peers;
    const nodes = new Map((rel.nodes || []).map((n) => [n.id, n]));
    const addresses = new Map(),
      ports = new Map();
    const add = (map, key, item) => map.set(key, map.has(key) ? null : item);
    for (const e of rel.edges || []) {
      const seen = seconds(e.seenAt);
      if (
        e.current !== true ||
        e.kind !== "lldp" ||
        !fresh(seen, 65) ||
        !e.aPort
      )
        continue;
      const target = nodes.get(e.b);
      const address = M.mac(String(e.bPort || "").replace(/^MAC\s+/i, ""));
      const key = portKey(e.a, e.aPort);
      if (address) add(addresses, address, key);
      const valid =
        target &&
        !target.identityConflict &&
        !nodes.get(e.a)?.identityConflict &&
        !e.ambiguous &&
        target.category !== "基础设备";
      add(ports, key, valid ? { target, address, seen } : null);
    }
    // The current PoE page consumes the same server-side identity checks and
    // controller state as AP monitoring. Keep raw LLDP neighbors visible if
    // that feed is unavailable, without claiming any controller association.
    const matches = new Map();
    for (const row of monitor?.rows || []) {
      if (row.deviceId && row.port)
        add(matches, portKey(row.deviceId, row.port), row);
    }
    // Older callers may provide wireless.json. Only an unambiguous MAC can
    // match there. A name alone never transfers an AP state to a port.
    const legacy = new Map();
    if (!monitor?.rows) {
      for (const c of monitor?.controllers || []) {
        for (const ap of c.aps || []) {
          const address = M.mac(ap.mac);
          if (
            !address ||
            /^0+$/.test(address) ||
            parseInt(address.slice(0, 2), 16) & 1
          )
            continue;
          const live =
            !c.retained &&
            !ap.retained &&
            fresh(seconds(c.seenAt), 20) &&
            fresh(seconds(ap.seenAt || c.seenAt), 20);
          add(legacy, address, {
            name: ap.name,
            controller: live ? c.name : null,
            eventType: c.kind === "h3c-ac" ? "leftRun" : "offline",
            online: live ? ap.online : null,
            state: ap.state,
            clients: live ? ap.clients : null,
          });
        }
      }
    }
    for (const [key, edge] of ports) {
      if (!edge || (edge.address && addresses.get(edge.address) !== key)) {
        peers.set(key, { name: "邻居不唯一", source: "待核实" });
        continue;
      }
      const { target, address, seen } = edge;
      const plain = { name: target.name, source: "LLDP 邻居" };
      const row = matches.get(key);
      if (row && row.lldpAt === seen) {
        if (
          row.peerVerified &&
          (address
            ? address === M.mac(row.mac)
            : row.peerNodeId &&
              row.peerNodeId === target.id &&
              M.mac(row.mac)) &&
          row.apCurrent &&
          fresh(seconds(row.seenAt), 20) &&
          fresh(row.portAt, 20)
        ) {
          peers.set(key, { ...row, verified: true, source: row.basis });
        } else {
          peers.set(key, { ...plain, source: row.speedReason || row.basis });
        }
      } else {
        const ap = legacy.get(address);
        peers.set(
          key,
          ap && !/打印机|IP 电话|printer/i.test(target.role || "")
            ? { ...ap, source: "LLDP 与 AP 地址匹配" }
            : plain,
        );
      }
    }
    return peers;
  }
  function build(feed, rel, monitor, now) {
    const peers = neighbors(rel, monitor, now);
    const rows = [];
    for (const d of feed.devices || []) {
      const live = !d.retained && M.fresh(d.power.at, 20, now);
      const budgets = new Map(d.power.groups.map((g) => [g.id, g]));
      for (const p of d.power.ports)
        if (!budgets.has(p.group)) budgets.set(p.group, { id: p.group });
      for (const raw of budgets.values()) {
        const g = summary(raw, live);
        const ports = d.power.ports
          .filter((p) => !raw.id || p.group === raw.id)
          .map((p) => {
            let peer = peers.get(portKey(d.id, p.name));
            if (
              peer?.verified &&
              (!live ||
                peer.portAt !== seconds(d.seenAt) ||
                peer.index !== String(p.index) ||
                peer.deviceKey !== d.seriesKey ||
                peer.portKey !== p.key)
            )
              peer = { name: peer.name, source: "采样不一致，等待刷新" };
            const v = { ...p, peer };
            return { ...v, ...status(v, live) };
          })
          .sort((a, b) => a.id.localeCompare(b.id, "zh-CN", { numeric: true }));
        rows.push({
          ...g,
          device: d,
          ports,
          live,
          active: live ? ports.filter((p) => p.state === 3).length : 0,
          alerts: ports.filter((p) => p.issues.length).length,
        });
      }
    }
    return rows.sort(
      (a, b) =>
        Number(b.attention) - Number(a.attention) ||
        b.alerts - a.alerts ||
        (b.ratio || 0) - (a.ratio || 0) ||
        a.device.name.localeCompare(b.device.name, "zh-CN", { numeric: true }),
    );
  }
  function target(groups, id, port, group) {
    const candidates = groups.filter(
      (g) => g.device.id === id && (!group || group === g.id),
    );
    if (!candidates.length) return null;
    if (port == null) return { group: candidates[0] };
    const hits = candidates.flatMap((g) =>
      g.ports
        .filter((p) => p.index === port && port)
        .map((p) => ({ group: g, port: p })),
    );
    return hits.length === 1 ? hits[0] : null;
  }
  const api = { summary, status, apStatus, neighbors, build, target };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PowerModel = api;
})(typeof window === "object" ? window : globalThis);
