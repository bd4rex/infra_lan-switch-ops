const test = require("node:test");
const assert = require("node:assert/strict");
const N = require("../web/network-model.js");
const ts = "2026-12-12T14:00:00+08:00",
  now = Date.parse(ts);
const fixture = () => ({
  native: {
    attempt: { status: "completed" },
    finishedAt: ts,
    nodes: [
      { id: "g", category: "基础设备", scope: "red", name: "L3" },
      { id: "w", category: "基础设备", scope: "blue", name: "AC" },
      { id: "p", category: "登记外设", scope: "red", name: "Printer" },
    ],
    sources: [{ id: "g", fdbAt: ts, fdbCoverage: { vlanRanges: [[10, 12]] } }],
    gateways: [
      {
        scope: "red",
        name: "L3",
        networks: {
          at: ts,
          rows: [{ vlan: 11, address: "192.0.2.1", network: "192.0.2.0/27" }],
        },
      },
    ],
    edges: [1, 2].map((i) => ({
      a: "g",
      b: "p",
      vlan: 11,
      current: true,
      seenAt: ts,
      kind: "fdb",
      aPort: String(i),
    })),
  },
  wireless: {
    controllers: [
      {
        id: "w",
        name: "AC",
        seenAt: ts,
        stations: [{ vlan: 11, associated: true, ssid: "demo", seenAt: ts }],
      },
    ],
  },
});
test("same VLAN in two scopes never joins wireless to the wrong gateway", () => {
  const db = N.network(fixture(), now);
  assert.equal(db.vlans.length, 4);
  const red = db.vlans.find((x) => x.scope === "red" && x.vid === 11),
    blue = db.vlans.find((x) => x.scope === "blue");
  assert.equal(red.targets.size, 1);
  assert.equal(red.wires.length, 2);
  assert.equal(red.stations.length, 0);
  assert.equal(blue.networks.length, 0);
  assert.equal(blue.stations.length, 1);
  assert.ok(N.contains(red.networks[0].network, "192.0.2.29"));
  assert.ok(!N.contains(red.networks[0].network, "192.0.2.32"));
});
test("outdated observations are not reported as active associations or gateway assignments", () => {
  const d = fixture();
  d.wireless.controllers[0].retained = true;
  d.native.attempt.status = "deferred";
  const db = N.network(d, now);
  assert.equal(db.vlans.length, 0);
  assert.equal(db.assets.length, 3);
});
test("unavailable DOM and disconnected ports cannot trigger optical thresholds", () => {
  const rows = N.optics({
    name: "Switch",
    detail: {
      optics: [
        { oper: 1, lower: -15, rx: null },
        { oper: 2, lower: -15, rx: -30 },
        { oper: 1, lower: -15, rx: -20 },
      ],
    },
  });
  assert.deepEqual(
    rows.map((r) => r.low),
    [false, false, true],
  );
});
