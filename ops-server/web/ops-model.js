/* Shared interpretation rules. No DOM or network access. */
(function (root) {
  "use strict";
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const age = (at, now = Date.now()) => {
    const value = Date.parse(at);
    return Number.isFinite(value) ? (now - value) / 60000 : Infinity;
  };
  const fresh = (at, minutes = 25, now) =>
    age(at, now) >= -1 && age(at, now) <= minutes;
  const platform = (d) =>
    !!d && (d.is_platform === true || /2930f/i.test(d.model || ""));
  function comparable(a, b) {
    return (
      a &&
      b &&
      a.id === b.id &&
      a.portSet === b.portSet &&
      a.ports === b.ports &&
      a.ports !== null &&
      finite(a.up_s) &&
      finite(b.up_s)
    );
  }
  function delta(a, b, key) {
    if (
      !a ||
      !b ||
      a.on !== 1 ||
      b.on !== 1 ||
      !finite(a[key]) ||
      !finite(b[key])
    )
      return null;
    if (!comparable(a, b) || b.up_s < a.up_s) return null;
    if (
      ["err_in", "err_out"].includes(key) &&
      ["err_in", "err_out"].some(
        (k) => !finite(a[k]) || !finite(b[k]) || b[k] < a[k],
      )
    )
      return null;
    const n = b[key] - a[key];
    return n < 0 ? null : n;
  }
  function changes(a, b) {
    if (!a || !b || a.on !== 1 || b.on !== 1) return [];
    if (finite(a.up_s) && finite(b.up_s) && b.up_s < a.up_s) return ["restart"];
    if (!comparable(a, b)) return [];
    const list = [];
    if (
      !platform(b) &&
      (delta(a, b, "err_in") || 0) + (delta(a, b, "err_out") || 0) > 0
    )
      list.push("err");
    if (finite(a.port_up) && finite(b.port_up) && b.port_up < a.port_up)
      list.push("portdown");
    if (
      !platform(b) &&
      ((finite(a.err_in) && finite(b.err_in) && b.err_in < a.err_in) ||
        (finite(a.err_out) && finite(b.err_out) && b.err_out < a.err_out))
    )
      list.push("reset");
    return list;
  }
  function contiguous(a, b) {
    const minutes = (Date.parse(b?.ts) - Date.parse(a?.ts)) / 60000;
    return Number.isFinite(minutes) && minutes > 0 && minutes <= 15;
  }
  function state(b, a, old, snapshot, previous, earlier, now) {
    const make = (key, label, rank, tone, reasons = []) => ({
      key,
      label,
      rank,
      tone,
      reasons,
    });
    if (!b || !fresh(snapshot?.ts, 25, now) || (b.on !== 0 && b.on !== 1))
      return make("unknown", "状态待更新", 1, "muted");
    if (b.on === 0) return make("offline", "不可达", 5, "danger");
    if (!a || !contiguous(previous, snapshot))
      return make("online", "在线 · 待比较", 0, "good");
    if (a.on === 0) return make("recovered", "恢复应答", 2, "info");
    if (!comparable(a, b) || b.quality === "partial" || a.quality === "partial")
      return make("online", "在线 · 待比较", 0, "info");
    const list = changes(a, b);
    const before = contiguous(earlier, previous) ? changes(old, a) : [];
    const persistent = list.some(
      (k) => ["err", "portdown"].includes(k) && before.includes(k),
    );
    if (persistent) return make("persistent", "持续变化", 4, "danger", list);
    if (list.length)
      return make(
        "change",
        list.every((k) => k === "reset") ? "计数回落" : "本轮变化",
        3,
        "warning",
        list,
      );
    return make("normal", "在线", 0, "good");
  }
  function nearest(rows, at, hours = 24) {
    const target = Date.parse(at) - hours * 3600000;
    return rows.reduce(
      (best, row) =>
        !best ||
        Math.abs(Date.parse(row.ts) - target) <
          Math.abs(Date.parse(best.ts) - target)
          ? row
          : best,
      null,
    );
  }
  const norm = (v) =>
    String(v ?? "")
      .normalize("NFKC")
      .toLocaleLowerCase()
      .trim();
  const mac = (v) => {
    const s = norm(v).replace(/[:.\-\s]/g, "");
    return /^[0-9a-f]{12}$/.test(s) ? s : "";
  };
  function searchScore(query, exact, fields) {
    const q = norm(query);
    if (!q) return 1;
    const terms = q.split(/\s+/),
      values = exact.map(norm),
      hay = fields.map(norm).join(" ");
    const hardware = mac(q);
    if (
      values.includes(q) ||
      (hardware && values.some((v) => mac(v) === hardware))
    )
      return 100;
    if (values.some((v) => v.startsWith(q))) return 70;
    return terms.every((t) => hay.includes(t)) ? 30 : 0;
  }
  function findInterface(rows, label) {
    const exact = rows.filter((row) => row.name === label);
    if (exact.length) return exact.length === 1 ? exact[0] : null;
    const aliases = rows.filter((row) => row.alias && row.alias === label);
    return aliases.length === 1 ? aliases[0] : null;
  }
  function locationState(location, seed, summaryAt, now) {
    const reports = Object.entries(location.reports || {});
    const valid = reports.filter(([k, at]) => {
      const src = seed?.sources?.[k];
      return (
        src?.pollStatus === "ok" &&
        !src.apiIssue &&
        fresh(summaryAt, 120, now) &&
        fresh(at, 120, now) &&
        fresh(src.observedAt, 120, now) &&
        fresh(src.apiAt, 120, now)
      );
    });
    const current = valid.length > 0;
    const pair =
      valid.length === 2 &&
      Math.abs(Date.parse(valid[0][1]) - Date.parse(valid[1][1])) <= 600000;
    return {
      ...location,
      current,
      wasHint: !!location.accessHint,
      accessHint: !!location.accessHint && pair,
      near: !!location.near && pair,
    };
  }
  function duration(seconds) {
    if (!finite(seconds) || seconds < 0) return "未取得";
    if (seconds < 60) return "不足 1 分钟";
    const mins = Math.floor(seconds / 60),
      hours = Math.floor(mins / 60),
      days = Math.floor(hours / 24);
    return days
      ? days + " 天 " + (hours % 24) + " 小时"
      : hours
        ? hours + " 小时 " + (mins % 60) + " 分钟"
        : mins + " 分钟";
  }
  // Only use an association count for a complete, unambiguous radio mapping.
  function radioLoads(c) {
    const out = new Map();
    if (c.kind !== "h3c-ac" || c.retained) return out;
    const required = [
      "hh3cDot11StationAssociateEntry",
      "hh3cDot11StationAPRelationEntry",
      "hh3cDot11APRadioEntry",
    ];
    if (
      !required.every((k) =>
        c.coverage?.some((t) => t.table === k && t.status === "complete"),
      )
    )
      return out;
    const keys = new Set((c.radios || []).map((r) => r.id));
    const devices = new Map();
    for (const s of c.stations || []) {
      if (s.retained || !s.associated || !s.apId || s.radio == null || !s.id)
        return new Map();
      const key = s.apId + "." + s.radio;
      if (!keys.has(key) || (devices.has(s.id) && devices.get(s.id) !== key))
        return new Map();
      devices.set(s.id, key);
    }
    if (!devices.size) return out;
    for (const id of keys) out.set(id, 0);
    for (const k of devices.values()) out.set(k, out.get(k) + 1);
    return out;
  }
  // Live status is re-evaluated every minute, even when the feed version did not change.
  const feedCache = new Map();
  async function request(path) {
    const r = await fetch(path, {
      cache: "no-store",
      signal: AbortSignal.timeout(18000),
    });
    if (!r.ok) throw Error("HTTP " + r.status);
    return r.json();
  }
  async function feeds() {
    let versions = {};
    try {
      versions = await request("api/versions");
    } catch {}
    return async (path) => {
      const key = versions[path],
        cached = feedCache.get(path);
      if (key && cached?.key === key) return cached.value;
      const value = await request(path);
      if (key) feedCache.set(path, { key, value });
      return value;
    };
  }
  const api = {
    feeds,
    radioLoads,
    duration,
    locationState,
    finite,
    age,
    fresh,
    platform,
    delta,
    changes,
    contiguous,
    state,
    nearest,
    norm,
    mac,
    searchScore,
    findInterface,
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.OpsModel = api;
})(typeof window === "object" ? window : globalThis);
