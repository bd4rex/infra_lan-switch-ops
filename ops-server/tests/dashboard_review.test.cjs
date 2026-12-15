const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const M = require("../web/ops-model.js");
const T = require("../web/topology-data.js");
const now = Date.parse("2026-12-12T12:00:00+08:00");
const iso = (seconds = 0) => new Date(now - seconds * 1000).toISOString();
const table = (table, status = "complete") => ({ table, status, at: iso() });

test("an AC timestamp cannot turn unavailable AP and client tables into zero", () => {
  const ac = {
    kind: "h3c-ac",
    status: "partial",
    seenAt: iso(),
    aps: [],
    stations: [],
    coverage: [
      table("hh3cDot11APObjectStatusEntry", "unavailable"),
      table("hh3cDot11StationAssociateEntry", "unavailable"),
    ],
  };
  const missing = M.wirelessCounts([ac], false, now);
  for (const m of Object.values(missing)) {
    assert.equal(m.value, null);
    assert.equal(M.wirelessTotal(m), "待核");
  }
  ac.coverage[0].status = "complete";
  ac.aps = [{ online: false }, { online: false, state: "join" }];
  const partial = M.wirelessCounts([ac], false, now);
  assert.deepEqual(partial.online, { value: 0, complete: true });
  assert.equal(partial.offline.value, 1);
  assert.equal(partial.associated.value, null);
  ac.aps.push({ online: true });
  ac.coverage[0].status = "partial";
  assert.deepEqual(M.wirelessCounts([ac], false, now).online, {
    value: 1,
    complete: false,
  });
  assert.equal(M.wirelessCounts([ac], true, now).online.value, null);
});

test("AC totals track required fields, stale tables and partial multi-AC coverage separately", () => {
  const ac = {
    kind: "aruba-ac",
    seenAt: iso(),
    aps: [{ online: true }],
    stations: [{ associated: true }],
    coverage: [
      table("wlsxWlanAPEntry"),
      table("wlsxWlanStationEntry"),
      table("wlsxWlanRadioEntry"),
    ],
  };
  const combined = M.wirelessCounts(
    [ac, { ...ac, retained: true }],
    false,
    now,
  );
  assert.equal(
    M.wirelessTotal(combined.associated, " 条关联"),
    "1 条关联（部分）",
  );
  ac.coverage[1].fields = { wlanStaIsAssociated: "empty-or-unsupported" };
  ac.coverage[0].at = iso(1300);
  const result = M.wirelessCounts([ac], false, now);
  assert.equal(result.online.value, null);
  assert.equal(result.associated.value, null);
  assert.equal(result.radios.complete, true);
});

test("use the baseline platform marker and the capture time of each uptime reading", () => {
  const a = {
    id: "a",
    on: 1,
    ports: 24,
    portSet: "p",
    err_in: 1,
    err_out: 0,
    up_s: 30,
    uptimeAt: iso(600),
  };
  const b = { ...a, err_in: 15, up_s: 625, uptimeAt: iso() };
  assert.deepEqual(M.changes(a, b), ["err"]);
  for (const platform of [{ plat: 1 }, { n: "Aruba-2930F" }, { name: "2930f" }])
    assert.deepEqual(M.changes(a, { ...b, ...platform }), []);
  const reboot = { ...b, up_s: 200 };
  assert.equal(M.delta(a, reboot, "err_in"), null);
  assert.deepEqual(M.changes(a, reboot), ["restart"]);
  assert.deepEqual(M.changes(a, { ...reboot, uptimeAt: null }, 600), [
    "restart",
  ]);
  assert.deepEqual(M.changes(a, { ...reboot, id: "other" }), []);
  const state = (prev) =>
    M.state(b, prev, null, { ts: iso() }, { ts: iso(600) }, null, now);
  assert.equal(state({ ...a, uptimeAt: iso(901) }).key, "online");
  assert.equal(state({ ...a, uptimeAt: iso() }).key, "online");
  assert.equal(state({ ...a, id: "other", on: 0 }).key, "online");
});

const nodes = [
  { id: "a", name: "A", tier: 0 },
  { id: "b", name: "B", tier: 1 },
];
const edge = { id: "hint", a: "a", b: "b", aPort: "p1", bPort: "p1" };
const telemetry = {
  devices: nodes.map((n) => ({
    ...n,
    seriesKey: n.id,
    seenAt: iso(120),
    interfaces: {
      rows: [1, 2].map((index) => ({
        name: "p" + index,
        seriesKey: "p" + index,
        index: String(index),
        oper: 1,
        speedMbps: 1000,
        rxBps: 1e6,
        txBps: 2e6,
      })),
    },
  })),
};

test("select the valid fast endpoint and never mix intervals or endpoints", () => {
  const fast = {
    devices: nodes.map((n, i) => ({
      seriesKey: n.id,
      ports: [1, 2].map((index) => ({
        key: "p" + index,
        index: String(index),
        oper: 1,
        at: now / 1000,
        speedMbps: 1000,
        rxBps: i ? 100e6 : null,
        txBps: i ? 5e6 : null,
      })),
    })),
  };
  const edges = [edge, { ...edge, id: "second", aPort: "p2", bPort: "p2" }];
  const read = () => T.groups(nodes, edges, telemetry, { fast, now })[0];
  assert.equal(read().observerSide, "B");
  assert.equal(read().forward, 200e6);
  assert.equal(read().reverse, 10e6);
  fast.devices[0].ports[0].txBps = 300e6;
  fast.devices[1].ports.pop();
  assert.equal(read().period, 600);
  assert.equal(read().forward, 4e6);
  assert.equal(read().observers[0].at, iso(120));
  fast.devices[0].ports[1].txBps = 0;
  assert.equal(read().period, 30);
  assert.equal(read().forward, 300e6);
  assert.equal(read().reverse, null);
});

test("saving a draft never promotes hints, confirmation needs an explicit decision per link", () => {
  const model = { nodes, edges: [], version: 3, confirmed: false };
  const hint = {
    ...edge,
    aSeries: "a",
    bSeries: "b",
    vlans: [1],
    members: ["physical"],
    observedAt: iso(600),
  };
  const hints = T.withHints(model, telemetry, [hint]);
  assert.equal(hints.length, 1);
  assert.deepEqual(T.proposal(model, false, hints, ["verified"]), model);
  assert.throws(() => T.proposal(model, true, hints), /逐条/);
  assert.deepEqual(T.proposal(model, true, hints, ["omit"]).edges, []);
  const next = T.proposal(model, true, hints, ["verified"]);
  assert.equal(next.edges[0].aPort, edge.aPort);
  for (const key of [
    "members",
    "vlans",
    "observedAt",
    "inferred",
    "aSeries",
    "bSeries",
  ])
    assert.equal(key in next.edges[0], false);
  assert.equal(next.version, model.version);
  assert.equal(next.confirmed, true);
  assert.deepEqual(model.edges, []);
  assert.equal(T.withHints(next, telemetry, [hint]).length, 1);
});

test("an empty initial draft recovers and the map follows device ID across a rename", () => {
  // Load the real view in a minimal, offline DOM. No poll or PUT can leave the test.
  const element = () => ({
    value: "",
    options: [],
    style: {},
    dataset: {},
    offsetHeight: 10,
    offsetWidth: 1100,
    clientWidth: 1100,
    querySelector: element,
    closest: element,
    append() {},
    after() {},
    addEventListener() {},
    setAttribute() {},
    getBoundingClientRect: () => ({ top: 0 }),
    classList: { toggle() {} },
  });
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const document = {
    body: element(),
    hidden: true,
    getElementById,
    createElement: element,
    addEventListener() {},
  };
  const window = {
    innerWidth: 1100,
    innerHeight: 700,
    scrollY: 0,
    setInterval() {},
    addEventListener() {},
  };
  let actions, rendered;
  const TopologyMap = {
    create(host, callbacks) {
      actions = callbacks;
      return {
        render(data) {
          rendered = data.nodes;
        },
        highlight() {},
      };
    },
  };
  vm.runInNewContext(
    fs.readFileSync(require.resolve("../web/topology-view.js"), "utf8"),
    { document, window, OpsModel: M, TopologyData: T, TopologyMap },
  );
  const input = {
    saved: { nodes: [], edges: [], version: 0 },
    current: {
      ts: new Date().toISOString(),
      devices: [{ id: "b", n: "A", on: 1 }],
    },
  };
  window.OpsTopology.update(input);
  assert.equal(rendered, undefined);
  input.relations = {
    nodes: [{ ...nodes[0], category: "基础设备" }],
    edges: [],
  };
  window.OpsTopology.update(input);
  assert.equal(rendered[0].id, "a");
  assert.equal(actions.state(rendered[0]).code, "unknown");
  input.current.devices = [{ id: "a", n: "renamed", on: 0 }];
  window.OpsTopology.update(input);
  assert.equal(actions.state(rendered[0]).code, "down");
  assert.equal(M.deviceLookup([{ n: "A", on: 1 }])("a", "A").on, 1);
  assert.equal(M.deviceLookup([{ n: "A" }, { n: "A" }])("a", "A"), null);
});

test("prefer a normal observation over a recovery average without mixing members", () => {
  const fast = {
    devices: nodes.map((n, i) => ({
      seriesKey: n.id,
      ports: [1, 2].map((j) => ({
        key: "p" + j,
        index: String(j),
        oper: 1,
        speedMbps: 1000,
        at: now / 1000,
        recovered: i === 0,
        intervalSeconds: i === 0 ? 60 : 30,
        rxBps: 100,
        txBps: 200,
      })),
    })),
  };
  const es = [edge, { ...edge, id: "two", aPort: "p2", bPort: "p2" }];
  const run = () => T.groups(nodes, es, telemetry, { now, fast })[0];
  assert.equal(run().observerSide, "B");
  fast.devices.pop();
  assert.equal(run().period, 60);
  assert.equal(run().recovered, true);
  fast.devices[0].ports[0].recovered = false;
  assert.equal(run().rapid, false);
});
