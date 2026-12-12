const test = require("node:test"),
  assert = require("node:assert/strict");
const P = require("../web/power-model.js"),
  T = require("../web/topology-data.js");
test("hardware limit and measured consumption are not the same as allocation", () => {
  const g = P.summary(
    { capacity: 370, allocated: 300, watts: 180, state: 1, threshold: 80 },
    true,
  );
  assert.equal(g.available, 70);
  assert.equal(g.attention, false);
  assert.equal(P.summary({ ...g, watts: 300 }, true).high, true);
  assert.equal(
    P.summary({ ...g, allocated: null, watts: null }, true).available,
    null,
  );
  assert.equal(P.summary({ ...g, watts: 370 }, false).attention, false);
});
test("idle ports, cumulative denials and low demand do not raise shortage alarms", () => {
  for (const p of [
    { state: 2, watts: 0 },
    { state: 3, watts: 3, deniedTotal: 23 },
  ])
    assert.equal(P.status(p, true).issues.length, 0);
  for (const p of [
    { state: 3, denied: 1 },
    { state: 3, overload: 1 },
    { hpState: 1 },
    { state: 4 },
  ])
    assert.equal(P.status(p, true).tone, "danger");
  assert.equal(P.status({ state: 3, link: 2 }, true).tone, "warning");
  assert.equal(P.status({ state: 3, link: 2 }, false).tone, "muted");
});
test("neighbor uniqueness and stale wireless records", () => {
  const now = Date.now(),
    at = new Date(now).toISOString(),
    edge = {
      a: "s",
      b: "ap",
      aPort: "1",
      bPort: "MAC 02:00:00:00:00:01",
      kind: "lldp",
      current: true,
      seenAt: at,
    };
  const rel = {
    attempt: { status: "completed" },
    finishedAt: at,
    nodes: [{ id: "ap", name: "A", category: "邻居发现" }],
    edges: [edge],
  };
  const wifi = {
    controllers: [
      {
        seenAt: at,
        aps: [{ mac: "02:00:00:00:00:01", name: "A", online: true }],
      },
    ],
  };
  assert.equal(P.neighbors(rel, wifi, now).get("s|1").online, true);
  assert.equal(
    P.neighbors(rel, wifi, now + 25 * 60000).get("s|1").online,
    null,
  );
  rel.edges.push(edge);
  assert.equal(P.neighbors(rel, wifi, now).get("s|1").online, undefined);
});
const nodes = [
    { id: "core", tier: 0, name: "s" },
    { id: "ac", tier: null, name: "c" },
  ],
  now = Date.now();
const h = {
  id: "e",
  a: "core",
  b: "ac",
  aPort: "ba",
  bPort: "pc",
  aSeries: "d1",
  bSeries: "d2",
  vlans: [500],
};
const telemetry = {
  devices: [
    {
      id: "core",
      seriesKey: "d1",
      seenAt: new Date(now).toISOString(),
      interfaces: {
        rows: [
          {
            index: "7",
            seriesKey: "p",
            name: "ba",
            oper: 1,
            speedMbps: 2000,
            rxBps: 200,
            txBps: 300,
          },
        ],
      },
    },
    { id: "ac", seriesKey: "d2" },
  ],
};
test("inferred link stays out of confirmed or conflicting structures", () => {
  const model = { nodes, edges: [] };
  assert.equal(T.withHints(model, telemetry, [h]).length, 1);
  assert.deepEqual(model.edges, []);
  assert.equal(
    T.withHints({ ...model, confirmed: true }, telemetry, [h]).length,
    0,
  );
  assert.equal(T.withHints({ ...model, edges: [h] }, telemetry, [h]).length, 1);
  assert.equal(
    T.withHints(model, telemetry, [{ ...h, aSeries: "old" }]).length,
    0,
  );
});
test("fast samples require port and device identity and preserve directions", () => {
  const fast = {
    devices: [
      {
        seriesKey: "d1",
        ports: [
          {
            key: "p",
            index: "7",
            at: Math.floor(now / 1000),
            oper: 1,
            rxBps: 10,
            txBps: 20,
            speedMbps: 2000,
          },
        ],
      },
    ],
  };
  const group = () => T.groups(nodes, [h], telemetry, { now, fast })[0];
  assert.equal(group().forward, 20);
  assert.equal(group().reverse, 10);
  assert.equal(group().period, 30);
  fast.devices[0].ports[0].at -= 100;
  assert.equal(group().forward, 300);
  assert.equal(group().period, 600);
});
test("branch lists distinct downlinks and excludes the parent", () => {
  const model = {
    nodes: [...nodes, { id: "x", tier: 1 }, { id: "y", tier: 2 }],
    edges: [
      { a: "core", b: "x" },
      { a: "x", b: "y" },
      { a: "y", b: "x" },
    ],
  };
  assert.deepEqual(T.below(model, "x"), ["y"]);
});
test("a daisy chain at one inventory tier remains reachable without cycling", () => {
  const model = {
    nodes: [
      { id: "core", tier: 0 },
      { id: "dist", tier: 1 },
      { id: "a", tier: 2 },
      { id: "b", tier: 2 },
      { id: "c", tier: 2 },
    ],
    edges: [
      { a: "core", b: "dist" },
      { a: "a", b: "dist" },
      { a: "a", b: "b" },
      { a: "c", b: "b" },
    ],
  };
  assert.deepEqual(T.below(model, "a"), ["b"]);
  assert.deepEqual(T.below(model, "b"), ["c"]);
  assert.equal(T.paths(model).parent.get("a"), "dist");
});
