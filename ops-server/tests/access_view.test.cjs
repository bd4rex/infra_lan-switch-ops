const test = require("node:test"),
  assert = require("node:assert/strict");
const A = require("../web/access-model.js"),
  P = require("../web/power-model.js");
const now = Date.now(),
  at = new Date(now).toISOString();
test("identity maps are snapshot-bound", () => {
  const f = { generatedAt: at, detailPath: "example" };
  assert.ok(A.identities(f, { ...f, records: [] }));
  assert.equal(
    A.identities(f, { ...f, detailPath: "mismatch", records: [] }),
    null,
  );
});
test("an old location remains historical and ambiguous locations are never unique", () => {
  const src = { apiAt: at, observedAt: at, pollStatus: "ok" };
  const feed = {
    generatedAt: at,
    devices: [{ key: "s", sources: { netdisco: src, librenms: src } }],
  };
  const r = {
    locationStatus: "唯一接入口线索",
    locations: [
      { seed: "s", accessHint: true, reports: { netdisco: at, librenms: at } },
    ],
  };
  assert.equal(A.assess([r], feed, now)[0].access, true);
  assert.equal(A.assess([r], feed, now + 7201000)[0].access, false);
  assert.equal(
    A.assess([{ ...r, locationStatus: "多处接入口线索" }], feed, now)[0].access,
    false,
  );
});
test("old IP and AC discrepancy do not become current through another observation", () => {
  const mac = "02:00:00:00:00:01",
    vlan = 5;
  const stations = A.claims(
    [
      {
        id: "c",
        seenAt: at,
        stations: [
          { mac, vlan, associated: true, seenAt: at, ip: "192.0.2.2" },
        ],
      },
    ],
    new Map([["c", { scope: "a" }]]),
    now,
  );
  const id = {
    mac,
    vlan,
    ips: ["192.0.2.1"],
    claims: [{ ip: "192.0.2.1", at, kind: "gateway", verified: true }],
  };
  assert.deepEqual(A.evidence(id, "a", stations, now).ips, []);
  assert.equal(A.evidence(id, "a", stations, now).disagree, true);
  assert.deepEqual(A.evidence(id, "b", stations, now).ips, id.ips);
  assert.deepEqual(A.evidence(id, "b", stations, now + 7201000).ips, []);
});
test("missing devices never select another port, lost budgets preserve alarms", () => {
  const groups = P.build(
    {
      devices: [
        {
          id: "d",
          name: "SW",
          power: {
            at,
            groups: [{ id: "1" }],
            ports: [
              { id: "1.1", group: "1", name: "1", index: "1", state: 3 },
              { id: "2.1", group: "2", name: "2", index: "2", state: 4 },
            ],
          },
        },
      ],
    },
    null,
    null,
    now,
  );
  assert.equal(groups.length, 2);
  assert.equal(
    groups.reduce((v, g) => v + g.alerts, 0),
    1,
  );
  assert.equal(P.target(groups, "missing", "1"), null);
  assert.equal(P.target(groups, "d", "3"), null);
  assert.equal(P.target(groups, "d", "2").group.id, "2");
  assert.equal(P.status({ hpState: 3, state: null }, true).issues.length, 0);
});
