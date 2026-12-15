const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("../web/paths.js");
const now = Date.parse("2026-12-15T12:00:00+08:00");
const iso = (age = 0) => new Date(now - age * 60000).toISOString();
const port = {
  name: "GE1",
  index: "8",
  bridgePort: 2,
  pvid: 12,
  stp: "forwarding",
  stpCost: 10,
  egress: "1,10-11",
  untagged: "10",
  egressComplete: true,
  untaggedComplete: true,
};
const edge = { a: "a", b: "b", aPort: "GE1", bPort: "GE1" };
const data = () => ({
  summary: {
    devices: ["a", "b"].map((id) => ({
      id,
      seenAt: iso(3),
      seriesKey: id,
      interfaces: {
        rows: [
          { index: "8", name: "GE1", admin: 1, oper: 1 },
          { index: "100", name: "Bridge-Aggregation10", oper: 1, admin: 1 },
        ],
      },
      tables: {
        dot3adAggPortEntry: {
          rows: [{ index: "8", values: { dot3adAggPortAttachedAggID: 100 } }],
        },
      },
    })),
  },
  graph: {
    confirmed: false,
    nodes: [{ id: "a", name: "1号楼" }],
    edges: [{ ...edge, medium: "fiber" }],
  },
  native: {
    attempt: { status: "partial" },
    finishedAt: iso(2),
    edges: [
      {
        ...edge,
        kind: "lldp",
        current: true,
        seenAt: iso(4),
        alsoAt: iso(5),
        confidence: "双方端口互证",
      },
    ],
  },
  paths: {
    coverage: ["a", "b"].map((id, i) => ({
      id,
      seriesKey: id,
      name: "switch-" + id,
      status: "partial",
      scope: "main",
      address: "192.0.2." + (10 + i),
      seenAt: iso(2),
      vlans: "1,10-12",
      rootId: "8000.00:11:22:33:44:55",
      rootPort: 2,
      rootIndex: "8",
      ports: [
        i
          ? {
              ...port,
              egress: "10",
              untagged: "",
              stp: "blocking",
              egressComplete: false,
            }
          : { ...port },
      ],
    })),
    endpoints: [
      {
        name: "printer",
        source: "登记外设",
        vlan: 10,
        scope: "main",
        mac: "aa:bb:cc:11:22:33",
        ip: "192.0.2.30",
        port: "GE1",
        deviceId: "a",
      },
      {
        name: "lab",
        source: "无线关联",
        scope: "branch",
        vlan: 10,
        ip: "192.0.2.31",
      },
      { name: "未核实", scope: null, vlan: 10 },
    ],
    gateways: [
      {
        scope: "main",
        deviceId: "a",
        interface: "Vlan10",
        vlan: 10,
        network: "192.0.2.0/24",
        address: "192.0.2.1",
      },
    ],
    routes: ["0.0.0.0/0", "192.0.2.0/24", "192.0.2.0/25", "192.0.2.128/25"].map(
      (destination) => ({ scope: "main", deviceId: "a", destination }),
    ),
    optics: [{ deviceId: "b", port: "GE2", rx: -3.7, tx: 0 }],
  },
});
const build = (d = data()) => P.build(d, now);

test("VLAN range normalization, intersection and unknown sets", () => {
  assert.deepEqual(P.ranges("2,4-6,3,9"), [
    [2, 6],
    [9, 9],
  ]);
  assert.deepEqual(P.ranges(""), []);
  for (const bad of [undefined, null, "4095", "0", "4-1", "5-", "8,bad"])
    assert.equal(P.ranges(bad), null);
  assert.deepEqual(P.intersection(P.ranges("1-10,12-18"), P.ranges("5-14")), [
    [5, 10],
    [12, 14],
  ]);
  assert.equal(P.intersection(null, []), null);
  assert.equal(P.span(P.ranges("1-4094")), "1–4094");
});
test("LLDP and fixed reversed edges merge, unpaired optical readings stay unpaired", () => {
  const d = data();
  d.graph.edges[0] = { ...edge, a: "b", b: "a", medium: "fiber" };
  const b = build(d);
  assert.equal(b.links.length, 2);
  const [l, solo] = b.links;
  assert.equal(l.b.name, "1号楼");
  assert.equal(l.verified, true);
  assert.equal(solo.b, null);
  assert.equal(solo.common, null);
  assert.equal(solo.optical, true);
  assert.equal(solo.a.opt.tx, 0);
});
test("egress is independent from PVID and base STP; exclusions require table completeness and observed VLAN", () => {
  const b = build(),
    [a, p] = b.ports;
  assert.equal(P.tag(a, 10), "不带标签");
  assert.equal(P.tag(p, 10), "带标签");
  assert.equal(P.tag(a, 12), "未列为成员");
  assert.equal(P.tag(p, 12), "成员待核");
  assert.equal(P.tag(a, 15), "成员待核");
  assert.deepEqual(b.links[0].common, [[10, 10]]);
  assert.equal(b.links[0].complete, false);
  assert.equal(p.state, "blocking");
  assert.equal(p.root, true);
  assert.equal(b.vlans.find((v) => v.vlan === 12).members, 0);
  assert.equal(P.select(b, "spans", b.links, { query: "VLAN 11" }).length, 0);
});
test("admin domains, stale data and ambiguous identities never establish a shared path", () => {
  for (const change of [
    (d) => (d.paths.coverage[1].scope = "branch"),
    (d) => (d.paths.coverage[1].scope = null),
    (d) => {
      d.paths.coverage[1].scope = null;
      d.native.nodes = [{ id: "b", scope: "main" }];
    },
    (d) => (d.paths.coverage[1].status = "deferred"),
    (d) => (d.paths.coverage[1].seenAt = iso(66)),
    (d) => d.paths.coverage[1].ports.push({ ...port, index: "9" }),
    (d) => (d.native.finishedAt = iso(66)),
    (d) => (d.native.edges[0].current = false),
    (d) => d.native.edges.push({ ...d.native.edges[0], b: "different" }),
  ]) {
    const d = data();
    change(d);
    assert.equal(
      build(d).links.some((l) => l.common != null),
      false,
    );
  }
  const d = data();
  d.paths.coverage[0].seenAt = iso(66);
  assert.equal(build(d).ports[0].state, "unknown");
});
test("same VLAN stays separated by scope and exact IP/MAC matches do not admit prefixes", () => {
  const b = build();
  const same = P.select(b, "domains", b.vlans, { query: "VLAN 10" });
  assert.equal(same.length, 2);
  assert.deepEqual(
    same.map((v) => v.hosts.length),
    [1, 1],
  );
  assert.equal(same.find((v) => v.scope === "main").paired, 1);
  assert.equal(
    P.select(b, "hosts", b.endpoints, { query: "192.0.2.3" }).length,
    0,
  );
  assert.equal(
    P.select(b, "hosts", b.endpoints, { query: "aabb.cc11.2233" })[0].name,
    "printer",
  );
  assert.equal(
    P.select(b, "domains", b.vlans, { query: "GE1", domain: "branch" }).length,
    0,
  );
  assert.equal(
    P.select(b, "domains", b.vlans, { query: "GE1", device: "a" }).length,
    4,
  );
});
test("IPv4 prefixes are shown most-specific first without assuming a selected gateway", () => {
  const b = build();
  assert.deepEqual(
    P.select(b, "routes", b.routes, { query: "192.0.2.5" }).map(
      (v) => v.destination,
    ),
    ["192.0.2.0/25", "192.0.2.0/24", "0.0.0.0/0"],
  );
  assert.equal(P.addresses("192.0.2.0/33", "192.0.2.1"), false);
  assert.equal(P.addresses("192.0.2.0/24", "192.0.3.1"), false);
  assert.equal(P.addresses("0.0.0.0/0", "not an address"), false);
});
test("policy conditions validate host addresses and omit transport ports for ICMP", () => {
  const raw = {
    source: "192.0.2.1",
    destination: "192.0.2.2",
    port: "443",
    service: "Web",
    protocol: "TCP",
  };
  assert.deepEqual(P.policyQuery(raw), { ...raw, port: 443, protocol: "tcp" });
  assert.ok(!("port" in P.policyQuery({ ...raw, protocol: "icmp" })));
  for (const patch of [
    { source: "192.0.2" },
    { destination: "192.0.2.2/24" },
    { source: "2001:db8::1" },
    { port: "65536" },
    { port: "0" },
    { service: "*" },
  ])
    assert.throws(() => P.policyQuery({ ...raw, ...patch }));
});
test("a policy match does not prove reachability and recorded ICMP observations cannot override it", () => {
  const fact = { evidence: "manual", observedAt: iso(10), expiresAt: iso(-10) };
  const r = {
    ...fact,
    policy: "allow",
    confirmed: "unreachable",
    confirmation: fact,
    conflict: true,
  };
  assert.deepEqual(P.policyStatus(r, now), {
    rule: "allow",
    confirmed: "unreachable",
    conflict: true,
  });
  assert.equal(
    P.policyStatus({ ...r, confirmation: null }, now).confirmed,
    "unknown",
  );
  assert.equal(
    P.policyStatus({ ...r, expiresAt: iso(1) }, now).rule,
    "unknown",
  );
  assert.deepEqual(
    P.policyStatus({ ping: { smallSent: 5, smallMiss: 0 } }, now),
    { rule: "unknown", confirmed: "unknown", conflict: false },
  );
  assert.equal(P.echoSummary(5, 0), "应答 5 / 5 · 未应答 0");
  assert.equal(P.echoSummary(0, 0), "未取得");
  assert.equal(P.example(null), null);
  assert.equal(
    P.example({ replies: 0, source: "192.0.2.1", example: "192.0.2.2" }),
    null,
  );
  assert.equal(
    P.example({ replies: 1, source: "192.0.2.1", example: "192.0.2.2" })
      .protocol,
    "icmp",
  );
});
test("AP names remain attachment evidence and do not rename stations", () => {
  const d = data();
  d.paths.endpoints[1] = {
    ...d.paths.endpoints[1],
    name: "AP-03",
    apName: "AP-03",
    mac: "02:00:00:00:00:03",
  };
  const b = build(d);
  const [station] = P.select(b, "hosts", b.endpoints, { query: "AP-03" });
  assert.equal(station.name, null);
  assert.equal(station.apName, "AP-03");
  assert.equal(station.mac, "02:00:00:00:00:03");
});
test("large trunk ranges preserve every VLAN without mixing endpoints or disabled samples", () => {
  const d = data();
  for (const c of d.paths.coverage) {
    c.ports[0].egress = "1-4094";
    c.vlans = "1-4094";
  }
  const b = build(d);
  assert.equal(
    P.select(b, "domains", b.vlans, { domain: "main", query: "GE1" }).length,
    4094,
  );
  assert.equal(
    P.select(b, "domains", b.vlans, { domain: "main", query: "VLAN 4094" })[0]
      .paired,
    1,
  );
  assert.equal(
    P.select(b, "domains", b.vlans, { domain: "branch", query: "VLAN 4094" })
      .length,
    0,
  );
  assert.equal(
    P.sets(b, "physical").find(([mode]) => mode === "switches")[2].length,
    1,
  );
});

test("current STP requires a fresh matching, enabled and connected interface on every view", () => {
  for (const [change, expected] of [
    [(d) => (d.summary.devices[0].interfaces.rows[0].oper = 2), "down"],
    [(d) => (d.summary.devices[0].interfaces.rows[0].oper = 7), "down"],
    [
      (d) => (d.summary.devices[0].interfaces.rows[0].admin = 2),
      "adminDisabled",
    ],
    [(d) => (d.summary.devices[0].interfaces.rows[0].oper = null), "unknown"],
    [
      (d) => (d.summary.devices[0].interfaces.rows[0].name = "replaced"),
      "unknown",
    ],
    [(d) => (d.summary.devices[0].interfaces.rows[0].index = "7"), "unknown"],
    [
      (d) =>
        d.summary.devices[0].interfaces.rows.push({
          ...d.summary.devices[0].interfaces.rows[0],
        }),
      "unknown",
    ],
    [(d) => (d.summary.devices[0].seriesKey = "other"), "unknown"],
    [(d) => (d.summary.devices[0].retained = true), "unknown"],
    [(d) => (d.summary.devices[0].seenAt = iso(21)), "unknown"],
    [(d) => delete d.summary, "unknown"],
  ]) {
    for (const raw of ["forwarding", "blocking"]) {
      const d = data();
      d.paths.coverage[0].ports[0].stp = raw;
      change(d);
      const b = build(d);
      assert.equal(b.ports[0].stp, raw);
      assert.equal(b.ports[0].state, expected);
      assert.equal(b.links[0].a.p.state, expected);
      assert.equal(
        P.sets(b, "stp")
          .find(([k]) => k === "held")[2]
          .some((p) => p.deviceId === "a"),
        false,
      );
    }
  }
});
test("aggregation membership is recorded independently of a reported blocking state", () => {
  const d = data();
  let p = build(d).ports[1];
  assert.equal(p.aggregate, "Bridge-Aggregation10");
  assert.equal(p.state, "blocking");
  assert.equal(p.interfaceAt, iso(3));
  d.summary.devices[1].interfaces.rows[0].oper = 2;
  p = build(d).ports[1];
  assert.equal(p.aggregate, "Bridge-Aggregation10");
  assert.equal(p.state, "down");
  delete d.summary.devices[1].tables;
  assert.equal(build(d).ports[1].aggregate, null);
  d.summary.devices[1].interfaces.rows[0] = {
    index: "8",
    name: "GE1",
    oper: 1,
  };
  assert.equal(build(d).ports[1].state, "blocking");
});

test("show logical hints without treating them as proven VLAN or LLDP links", () => {
  const d = data();
  d.graph.nodes.push({ id: "b", name: "AC" });
  d.graph.edges = [];
  d.native.edges = [];
  d.quick = {
    hints: [
      {
        ...edge,
        id: "h1",
        aSeries: "a",
        bSeries: "b",
        vlans: [500],
        observedAt: iso(40),
      },
    ],
  };
  const result = P.build(d, now).links.find((l) => l.fixed?.inferred);
  assert.equal(result.live, false);
  assert.equal(result.common, null);
  assert.equal(result.verified, false);
  assert.match(result.evidence, /推断/);
});

test("a blocked member is distinct from a forwarding aggregate and stale parent", () => {
  const d = data();
  d.paths.coverage[1].ports.push({
    ...port,
    name: "Bridge-Aggregation10",
    index: "100",
    bridgePort: 100,
    stp: "forwarding",
  });
  let x = build(d).ports.find((p) => p.deviceId === "b" && p.name === "GE1");
  assert.equal(x.state, "blocking");
  assert.equal(x.aggregateState, "forwarding");
  assert.equal(x.memberHeld, true);
  d.summary.devices[1].interfaces.rows[1].oper = 2;
  x = build(d).ports.find((p) => p.deviceId === "b" && p.name === "GE1");
  assert.equal(x.aggregateState, "down");
  assert.equal(x.memberHeld, false);
});
