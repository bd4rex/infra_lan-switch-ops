const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../web/ops-model.js");
const A = require("../web/access-model.js");

const ip = "192.0.2.1", longer = "192.0.2.10";
const mac = "02:00:00:00:00:01", other = "02:00:00:00:00:02";
const now = Date.parse("2026-12-12T12:00:00+08:00");
const at = new Date(now).toISOString();
const old = new Date(now - 7201000).toISOString();
const doc = { mac, ip: longer, current: true, exact: [longer, mac], fields: [longer, mac] };

test("a complete IP cannot select an address prefix, a label, or the wrong MAC", () => {
  assert.equal(M.searchScore(ip, [longer], [longer]), 0);
  assert.equal(A.match(ip, { ...doc, exact: [ip] }, true), null);
  assert.equal(A.match(longer, doc, false).score, 100);
  assert.equal(A.match("02-00-00-00-00-01", doc, false).score, 100);
  assert.equal(A.match("0200.0000.0001", doc, false).score, 100);
  assert.equal(A.match(other, { ...doc, exact: [other] }, false), null);
  assert.equal(M.mac("192.168.100.123"), "");
});

test("IPv6 compressed and expanded forms agree without matching a longer address", () => {
  const v6 = "2001:db8::1";
  assert.equal(M.searchScore(v6, ["2001:db8::10"], []), 0);
  assert.equal(A.match(v6, { ip: "2001:0DB8:0:0:0:0:0:1" }, false).score, 100);
  assert.equal(A.match("[2001:db8::1]", { ip: "2001:db8::10" }, true), null);
});

test("historic IP search does not borrow a new assignment", () => {
  const record = { ...doc, address: { ips: [longer], other: [ip] } };
  const hit = A.match(ip, record, true);
  assert.equal(hit.historicalIP, true);
  assert.equal(hit.current, false);
  assert.equal(A.match(ip, record, false), null);
  assert.ok(A.selectionWarning(ip, [hit]));
  assert.ok(A.selectionWarning("192.0.2.", [doc]));
  assert.ok(A.selectionWarning(longer, [doc, { ...doc, mac: other }]));
  assert.equal(A.selectionWarning(longer, [doc]), "");
});

test("same IP on another wireless MAC blocks only its own scope and VLAN", () => {
  const stations = A.claims(
    [{ id: "AC", seenAt: at, stations: [{ associated: true, mac: other, ip, vlan: 5, seenAt: at }] }],
    new Map([["AC", { scope: "campus" }]]), now);
  const id = { mac, vlan: 5, ips: [ip], claims: [{ ip, kind: "gateway", at, verified: true }] };
  const result = A.evidence(id, "campus", stations, now);
  assert.deepEqual(result.ips, []);
  assert.equal(result.disagree, true);
  assert.equal(result.labels[0].otherMac, true);
  assert.deepEqual(A.evidence(id, "other", stations, now).ips, [ip]);
  assert.deepEqual(A.evidence({ ...id, vlan: 6 }, "campus", stations, now).ips, [ip]);
  assert.deepEqual(A.evidence(id, null, stations, now).ips, []);
});

test("legacy LibreNMS evidence requires a row clock and identity needs its own timestamp", () => {
  const claim = { ip, kind: "gateway", source: "librenms", at, verified: true };
  const id = { mac, vlan: 5, ips: [ip], claims: [claim] };
  assert.deepEqual(A.evidence(id, "campus", new Map(), now).ips, []);
  claim.timeSource = "updated_at";
  assert.deepEqual(A.evidence(id, "campus", new Map(), now).ips, [ip]);
  const native = { id: "N", status: "complete", scope: "campus", seenAt: at };
  const record = { registeredId: "N", identityAt: at };
  assert.equal(A.binding(record, native, "campus", now), native);
  for (const invalid of [null, old, new Date(now - 10000).toISOString()])
    assert.equal(A.binding({ ...record, identityAt: invalid }, native, "campus", now), null);
  assert.equal(A.binding(record, { ...native, identityConflict: true }, "campus", now), null);
  assert.equal(A.binding(record, native, "other", now), null);
});
