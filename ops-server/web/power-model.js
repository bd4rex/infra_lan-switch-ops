(function (root) {
  "use strict";
  const M =
    typeof module === "object" && module.exports
      ? require("./ops-model.js")
      : root.OpsModel;
  const finite = Number.isFinite;
  function summary(g, live) {
    const used = finite(g.allocated) ? g.allocated : g.watts;
    const ratio =
      finite(g.watts) && g.capacity > 0 ? (g.watts / g.capacity) * 100 : null;
    const available = g.capacity > 0 && finite(used) ? g.capacity - used : null;
    const high =
      live && g.state === 1 && finite(ratio) && ratio >= (g.threshold || 80);
    const full = live && g.state === 1 && available != null && available <= 0;
    return {
      ...g,
      available,
      ratio,
      high,
      full,
      attention: live && (high || full || g.state === 3),
    };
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
    if (p.link === 1 && p.speed > 0 && p.speed < 1000 && p.peer?.controller)
      issues.push("AP 低于千兆");
    if (p.state === 3 && p.peer?.online === false)
      issues.push("供电中 AP 离线");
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
  function neighbors(rel, wifi, now) {
    const peers = new Map();
    if (
      !M.fresh(rel?.finishedAt, 65, now) ||
      !["completed", "partial"].includes(rel?.attempt?.status)
    )
      return peers;
    const nodes = new Map((rel.nodes || []).map((n) => [n.id, n]));
    const byMac = new Map(),
      byName = new Map();
    function index(map, key, ap) {
      if (key) map.set(key, map.has(key) ? null : ap);
    }
    for (const c of wifi?.controllers || [])
      for (const ap of c.aps || []) {
        const current =
          !c.retained && !ap.retained && M.fresh(c.seenAt, 20, now);
        const v = {
          name: ap.name,
          controller: c.name,
          online: current ? ap.online : null,
          clients: current ? ap.clients : null,
          mac: M.mac(ap.mac),
          model: ap.model,
        };
        index(byName, M.norm(ap.name), v);
        index(byMac, v.mac, v);
      }
    for (const e of rel.edges || []) {
      if (!e.current || e.kind !== "lldp" || !M.fresh(e.seenAt, 65, now))
        continue;
      for (const side of ["a", "b"]) {
        const remote = side === "a" ? "b" : "a",
          target = nodes.get(e[remote]),
          port = e[side + "Port"];
        if (
          !port ||
          !target ||
          target.identityConflict ||
          target.category === "基础设备"
        )
          continue;
        const key = e[side] + "|" + port;
        const label = String(e[remote + "Port"] || "").replace(/^MAC\s*/i, "");
        const mac = /^([a-f0-9]{2}[:-]){5}[a-f0-9]{2}$/i.test(label)
          ? M.mac(label)
          : "";
        const name = byName.get(M.norm(target.name)),
          match = byMac.get(mac);
        const ap =
          match && name && name !== match
            ? null
            : match || (!mac || !name?.mac || name.mac === mac ? name : null);
        const item = ap
          ? {
              ...ap,
              source: match ? "LLDP 与 AP 地址匹配" : "LLDP 唯一同名线索",
            }
          : { name: target.name, source: "LLDP 邻居" };
        peers.set(
          key,
          peers.has(key) ? { name: "多个邻居", source: "待核实" } : item,
        );
      }
    }
    return peers;
  }
  function build(feed, rel, wifi, now) {
    const peers = neighbors(rel, wifi, now);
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
            const v = { ...p, peer: peers.get(d.id + "|" + p.name) };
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
  const api = { summary, status, neighbors, build, target };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PowerModel = api;
})(typeof window === "object" ? window : globalThis);
