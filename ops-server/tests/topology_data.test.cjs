const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../web/topology-data.js");
const now = Date.parse("2026-12-12T02:00:00+08:00"),
  at = "2026-12-12T02:00:00+08:00";
const nodes = [
  { id: "core", name: "核心", sourceName: "CORE", tier: 0, role: "核心交换机" },
  {
    id: "building",
    name: "1号楼",
    sourceName: "SW1",
    tier: 1,
    role: "汇聚交换机",
  },
];
const port = (name, index, rxBps, txBps) => ({
  name,
  index,
  oper: 1,
  speedMbps: 25000,
  rxBps,
  txBps,
});
const device = (name, rows, seenAt = at) => ({
  name,
  seenAt,
  interfaces: { rows },
  tables: {
    dot3adAggPortEntry: {
      rows: rows.map((p) => ({
        index: p.index,
        values: { dot3adAggPortAttachedAggID: 42 },
      })),
    },
  },
});
const edge = { id: "one", a: "core", b: "building", aPort: "p1", bPort: "q1" };
test("direction is named by sender and receiver even when stored edge is reversed", () => {
  const telemetry = {
    devices: [
      device("CORE", [port("p1", "1", 8e6, 120e6)]),
      device("SW1", [port("q1", "2", 120e6, 8e6)]),
    ],
  };
  for (const e of [
    edge,
    { ...edge, a: "building", b: "core", aPort: "q1", bPort: "p1" },
  ]) {
    const [g] = T.groups(nodes, [e], telemetry, { now });
    assert.equal(g.a, "core");
    assert.equal(g.forward, 120e6);
    assert.equal(g.reverse, 8e6);
    assert.equal(g.observers[0].sourceName, "CORE");
  }
});
test("fallback to the other endpoint swaps RX and TX correctly", () => {
  const [g] = T.groups(
    nodes,
    [edge],
    {
      devices: [
        device(
          "CORE",
          [port("p1", "1", 8e6, 120e6)],
          "2026-12-11T21:00:00+08:00",
        ),
        device("SW1", [port("q1", "2", 120e6, 8e6)]),
      ],
    },
    { now },
  );
  assert.equal(g.observerSide, "B");
  assert.equal(g.forward, 120e6);
  assert.equal(g.reverse, 8e6);
});
test("parallel totals use unique ports at one endpoint, preserving capacity and confirmed medium", () => {
  const [g] = T.groups(
    nodes,
    [
      { ...edge, medium: "fiber" },
      { ...edge, id: "two", aPort: "p2", bPort: "q2", medium: "fiber" },
      { ...edge, id: "duplicate" },
    ],
    {
      devices: [
        device("CORE", [
          port("p1", "1", 5e6, 50e6),
          port("p2", "3", 10e6, 60e6),
        ]),
      ],
    },
    { now },
  );
  assert.equal(g.count, 2);
  assert.equal(g.duplicates.length, 1);
  assert.equal(g.forward, 110e6);
  assert.equal(g.reverse, 15e6);
  assert.equal(g.capacityMbps, 50000);
  assert.equal(g.aggregate, true);
  assert.match(g.spec, /2×25G/);
  assert.match(g.spec, /光纤/);
});
test("missing one direction does not invent zero or discard the known direction", () => {
  const [g] = T.groups(
    nodes,
    [edge],
    { devices: [device("CORE", [port("p1", "1", 8e6, null)])] },
    { now },
  );
  assert.equal(g.forward, null);
  assert.equal(g.reverse, 8e6);
  assert.equal(T.flow(null), "—");
  assert.equal(T.flow(0), "0 b/s");
});
test("an old sample keeps interface capacity but does not animate or label live traffic", () => {
  const [g] = T.groups(
    nodes,
    [edge],
    {
      devices: [
        device(
          "CORE",
          [port("p1", "1", 8e6, 120e6)],
          "2026-12-11T21:00:00+08:00",
        ),
      ],
    },
    { now },
  );
  assert.equal(g.forward, null);
  assert.equal(g.reverse, null);
  assert.equal(g.capacityMbps, 25000);
  assert.equal(g.status, "unknown");
});
test("down interfaces remain in the structure with an explicit down state", () => {
  const [g] = T.groups(
    nodes,
    [edge],
    { devices: [device("CORE", [{ ...port("p1", "1", 0, 0), oper: 2 }])] },
    { now },
  );
  assert.equal(g.status, "down");
  assert.equal(g.forwardLabel, "DOWN");
  assert.equal(g.count, 1);
  assert.equal(g.utilization, null);
});
test("a characteristic confirmed on one member is not applied to every parallel link", () => {
  const [g] = T.groups(
    nodes,
    [
      { ...edge, medium: "fiber" },
      { ...edge, id: "two", aPort: "p2", bPort: "q2" },
    ],
    null,
    { now },
  );
  assert.match(g.spec, /光纤（1\/2）/);
});
test("a degraded aggregate must use operational capacity and exclude the down member", () => {
  const [g] = T.groups(
    nodes,
    [edge, { ...edge, id: "two", aPort: "p2", bPort: "q2" }],
    {
      devices: [
        device("CORE", [
          { ...port("p1", "1", 1e5, 9e9), speedMbps: 10000 },
          { ...port("p2", "2", 0, 200), speedMbps: 10000, oper: 2 },
        ]),
      ],
    },
    { now },
  );
  assert.equal(g.status, "partial");
  assert.equal(g.capacityMbps, 20000);
  assert.equal(g.activeMbps, 10000);
  assert.equal(g.utilization, 90);
});
test("stale speed cannot override the live end and a missing direction cannot report zero utilization", () => {
  const [g] = T.groups(
    nodes,
    [edge],
    {
      devices: [
        { ...device("CORE", [port("p1", "1", 0, 1)]), retained: true },
        device("SW1", [{ ...port("q1", "2", 8e8, 1e8), speedMbps: 1000 }]),
      ],
    },
    { now },
  );
  assert.equal(g.utilization, 80);
  const [partial] = T.groups(
    nodes,
    [edge],
    { devices: [device("CORE", [port("p1", "1", 0, null)])] },
    { now },
  );
  assert.equal(partial.utilization, null);
});
test("site tree preserves every device once across responsive layouts and secondary links", () => {
  const { plan } = require("../web/topology-map.js");
  const ns = Array.from({ length: 90 }, (_, i) => ({
    id: String(i),
    name: "switch-" + i,
    tier: i === 0 ? 0 : i <= 7 ? 1 : 2,
  }));
  const links = ns
    .slice(1, 89)
    .map((n, i) => ({ a: String(i < 7 ? 0 : (i % 7) + 1), b: n.id }));
  links.push({ a: "8", b: "11" });
  for (const width of [360, 946, 1240]) {
    const { points } = plan(ns, links, "all", width, 465);
    assert.equal(points.size, 90);
    for (const p of points.values()) {
      assert.ok(p.x - p.w / 2 >= 0 && p.x + p.w / 2 <= width);
      assert.ok(Number.isFinite(p.y));
    }
    const list = Array.from(points.values());
    for (const [i, a] of list.entries())
      for (const b of list.slice(i + 1))
        assert.ok(
          Math.abs(a.x - b.x) >= (a.w + b.w) / 2 ||
            Math.abs(a.y - b.y) >= (a.h + b.h) / 2,
        );
  }
});
