(function (root) {
  "use strict";
  const M =
    typeof module === "object" && module.exports
      ? require("./ops-model.js")
      : root.OpsModel;
  const tuple = (...a) => JSON.stringify(a);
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
        locations,
        access: locations.some((l) => l.accessHint),
        current: locations.some((l) => l.current),
      };
    });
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
        const key = tuple(scope, String(s.vlan), M.mac(s.mac));
        if (!result.has(key)) result.set(key, new Set());
        result.get(key).add(s.ip);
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
      const disagree = Boolean(
        associates?.size && (!associates.has(c.ip) || associates.size > 1),
      );
      const usable =
        !disagree &&
        c.verified === true &&
        c.kind === "gateway" &&
        M.fresh(c.at, 120, now);
      if (usable) valid.push(c.ip);
      return { ...c, usable, disagree };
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
  const api = { identities, assess, claims, evidence, quality };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AccessModel = api;
})(typeof window === "object" ? window : globalThis);
