(function (root) {
  "use strict";
  const M =
    typeof module === "object" && module.exports
      ? require("./ops-model.js")
      : root.OpsModel;
  const tuple = (...a) => JSON.stringify(a);
  function match(query, doc, historical) {
    const address = M.ip(query), hardware = M.mac(query);
    if (address) {
      const current = doc.address?.ips || [doc.ip];
      if (current.some((v) => M.ip(v) === address)) return { ...doc, score: 100 };
      if (historical && doc.address?.other?.some((v) => M.ip(v) === address))
        return { ...doc, score: 1, current: false, historicalIP: true,
          source: "旧 IP 或待核线索", ip: address + " · 时效待核" };
      return null;
    }
    if (hardware)
      return M.mac(doc.mac) === hardware ? { ...doc, score: 100 } : null;
    const score = M.searchScore(query, doc.exact, doc.fields);
    return score ? { ...doc, score } : null;
  }
  function selectionWarning(query, rows) {
    const q = M.norm(query);
    if (!q || !rows.length) return "";
    if (M.ip(q) || M.mac(q)) {
      if (rows.length > 1) return "同一地址有多条记录，请核对 MAC、管理域和观测时间后选择。";
      if (rows[0].historicalIP) return "只找到旧 IP 或待核地址，请手动选择记录查看原始证据。";
    } else if (/^(?:\d{1,3}\.)+\d{0,3}$|^[a-f0-9]*:[a-f0-9:.]*$|^(?:[a-f0-9]{2}-)+[a-f0-9]{0,2}$|^[a-f0-9]{4}\.[a-f0-9.]*$/.test(q)) {
      return "地址片段只用于筛选，请核对完整地址后选择记录。";
    }
    return "";
  }
  function identities(feed, index) {
    if (
      !feed?.generatedAt ||
      !feed?.detailPath ||
      feed.generatedAt !== index?.generatedAt ||
      feed.detailPath !== index?.detailPath
    )
      return null;
    return new Map(index.records.map((x) => [x.id, x]));
  }
  function assess(records, feed, now) {
    const seeds = new Map((feed?.devices || []).map((s) => [s.key, s]));
    return records.map((r) => {
      const locs = (r.locations || []).map((l) =>
        M.locationState(l, seeds.get(l.seed), feed?.generatedAt, now),
      );
      const ambiguous =
        r.locationStatus !== "唯一接入口线索" ||
        r.identityConflict ||
        locs.filter((v) => v.accessHint).length !== 1;
      const locations = locs.map((l) => ({
        ...l,
        accessHint: l.accessHint && !ambiguous,
      }));
      return {
        ...r,
        registeredId: !r.identityConflict && M.fresh(r.identityAt, 120, now)
          ? r.registeredId : null,
        locations,
        access: locations.some((l) => l.accessHint),
        current: locations.some((l) => l.current),
      };
    });
  }
  function binding(record, native, scope, now) {
    if (!record?.registeredId || record.identityConflict || !scope ||
        native?.id !== record.registeredId || native.identityConflict ||
        native.scope !== scope || native.status !== "complete" ||
        !M.fresh(record.identityAt, 120, now) || !M.fresh(native.seenAt, 65, now) ||
        Date.parse(native.seenAt) !== Date.parse(record.identityAt)) return null;
    return native;
  }
  function claims(controllers, nodes, now) {
    const result = new Map();
    for (const c of controllers || []) {
      const scope = nodes.get(c.id)?.scope;
      if (!scope || c.retained || !M.fresh(c.seenAt, 20, now)) continue;
      for (const s of c.stations || []) {
        if (
          !s.associated ||
          s.retained ||
          !M.fresh(s.seenAt, 20, now) ||
          !s.ip ||
          !s.vlan ||
          !M.mac(s.mac) ||
          s.ip === "0.0.0.0"
        )
          continue;
        const address = M.ip(s.ip);
        if (!address || address === "::") continue;
        const hardware = M.mac(s.mac);
        const key = tuple(scope, String(s.vlan), hardware);
        const reverse = tuple(scope, String(s.vlan), address);
        if (!result.has(key)) result.set(key, new Set());
        if (!result.has(reverse)) result.set(reverse, new Set());
        result.get(key).add(address);
        result.get(reverse).add(hardware);
      }
    }
    return result;
  }
  function evidence(identity, scope, stations, now) {
    const associates = stations.get(
      tuple(scope, String(identity.vlan), M.mac(identity.mac)),
    );
    const all = identity.claims || [],
      valid = [],
      other = [];
    const labels = all.map((c) => {
      const address = M.ip(c.ip);
      const owners = stations.get(tuple(scope, String(identity.vlan), address));
      const otherMac = Boolean(owners?.size &&
        (!owners.has(M.mac(identity.mac)) || owners.size > 1));
      const disagree = otherMac || Boolean(
        associates?.size && (!associates.has(address) || associates.size > 1));
      const usable =
        !!scope && !!identity.vlan && !!address && !!M.mac(identity.mac) && !disagree &&
        c.verified === true &&
        c.kind === "gateway" &&
        (c.source !== "librenms" ||
          ["updated_at", "last_seen", "last_seen_at"].includes(c.timeSource)) &&
        M.fresh(c.at, 120, now);
      if (usable) valid.push(c.ip);
      return { ...c, usable, disagree, otherMac };
    });
    const ips = [...new Set(valid)];
    for (const ip of identity.ips || []) if (!ips.includes(ip)) other.push(ip);
    return {
      ips,
      other,
      labels,
      disagree: labels.some((l) => l.disagree),
      wireless: [...(associates || [])],
    };
  }
  function quality(feed, now) {
    if (!feed || !M.fresh(feed.generatedAt, 20, now)) return "接入层采样待更新";
    return (
      "接入交换机 " +
      feed.complete +
      "/" +
      feed.expected +
      " 台完成 · " +
      feed.stable +
      " 条连续同口 · " +
      feed.single +
      " 条未确认线索 · " +
      feed.ambiguous +
      " 条待核"
    );
  }
  const api = { identities, assess, claims, evidence, quality, match, selectionWarning, binding };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AccessModel = api;
})(typeof window === "object" ? window : globalThis);
