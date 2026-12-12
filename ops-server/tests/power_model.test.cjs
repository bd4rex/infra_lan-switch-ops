const test = require("node:test"),
  assert = require("node:assert/strict");
const P = require("../web/power-model.js"),
  T = require("../web/topology-data.js");
test("hardware limit and measured consumption are not the same as allocation", () => {
  const g = P.summary(
    { capacity: 370, reportedCapacity: 370, allocated: 300, watts: 180, state: 1, threshold: 80 },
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
test("a zero budget or nominal rating cannot imply spare power", () => {
  const g = { capacity: 370, nominalCapacity: 370, state: 1, allocated: 10, watts: 4 };
  const conflict = P.summary({ ...g, reportedCapacity: 0 }, true);
  assert.equal(conflict.capacity, 0);
  assert.equal(conflict.available, null);
  assert.equal(conflict.attention, true);
  assert.equal(conflict.conflict, true);
  const zero = P.summary({ ...g, reportedCapacity: 0, allocated: 0, watts: 0 }, true);
  assert.equal(zero.available, 0);
  assert.equal(zero.full, true);
  assert.equal(zero.conflict, false);
  const missing = P.summary({ ...g, reportedCapacity: null }, true);
  assert.equal(missing.nominalOnly, true);
  assert.equal(missing.available, null);
  assert.equal(missing.attention, false);
  assert.equal(P.summary({capacity: 370, allocated: 10, state: 1}, true).available, null);
});
test("PoE uses AP monitor identity, sample time and H3C non-running status", () => {
  const stamp = Math.floor(Date.now() / 1000), now = stamp * 1000;
  const at = new Date(now).toISOString(), mac = "02:00:00:00:00:01";
  const edge = { a: "s", b: "peer", aPort: "1", bPort: "MAC " + mac, seenAt: at, kind: "lldp", current: true };
  const rel = { finishedAt: at, attempt: { status: "completed" },
    nodes: [{ id: "peer", name: "A", role: "无线 AP" }], edges: [edge] };
  const peer = {
    mac, deviceId: "s", index: "7", port: "1", deviceKey: "d", portKey: "p",
    name: "A", controller: "H3C", eventType: "leftRun", state: "config",
    online: false, seenAt: at, lldpAt: stamp, portAt: stamp, peerVerified: true, apCurrent: true,
  };
  const feed = { devices: [{ id: "s", seriesKey: "d", seenAt: at, name: "sw",
    power: { at, groups: [{ id: "1" }], ports: [
      { id: "1.1", key: "p", group: "1", name: "1", index: "7", link: 1, speed: 100, state: 3 },
    ] } }] };
  const port = (overrides = {}) => P.build(feed, rel, { rows: [{...peer, ...overrides}] }, now)[0].ports[0];
  assert.equal(P.apStatus(port().peer), "非运行");
  assert.match(port().label, /非运行/);
  assert.doesNotMatch(port().label, /离线/);
  assert.equal(P.apStatus(port({ eventType: "offline", state: "down" }).peer), "离线");
  for (const change of [{ peerVerified: false }, { portAt: stamp - 1 }, { apCurrent: false },
                        { portKey: "previous" }, { lldpAt: stamp - 1 }]) {
    assert.equal(port(change).peer.controller, undefined);
    assert.equal(port(change).issues.length, 0);
    assert.equal(port(change).speed, 100);
  }
  const legacy = { controllers: [{ name: "AC", seenAt: at, aps: [peer] }] };
  rel.edges.push({ ...edge, aPort: "2" });
  for (const source of [legacy, { rows: [peer] }]) {
    const peers = P.neighbors(rel, source, now);
    assert.equal(peers.get("s|1").controller, undefined);
    assert.equal(peers.get("s|2").controller, undefined);
  }
  rel.edges = [{ ...edge, bPort: "eth0" }];
  rel.nodes[0].role = "打印机";
  assert.equal(P.neighbors(rel, legacy, now).get("s|1").controller, undefined);
  assert.equal(port().peer.controller, undefined);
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
