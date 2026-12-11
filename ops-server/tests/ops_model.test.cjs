const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../web/ops-model.js");
test("exact interface identity wins over ambiguous descriptions", () => {
  const rows = [
    { name: "port-1", alias: "uplink" },
    { name: "port-2", alias: "uplink" },
    { name: "uplink", alias: "backbone" },
  ];
  assert.equal(M.findInterface(rows, "uplink"), rows[2]);
  assert.equal(M.findInterface(rows.slice(0, 2), "uplink"), null);
  assert.equal(M.findInterface(rows, "backbone"), rows[2]);
});
const at = "2026-12-11T12:30:00+08:00",
  now = Date.parse(at),
  frame = (t) => ({ ts: t }),
  b = {
    on: 1,
    up_s: 1000,
    err_in: 100,
    err_out: 5,
    port_up: 12,
    model: "sample",
  };
test("stale observations cannot report currently online", () => {
  assert.equal(
    M.state(b, b, b, frame("2026-12-11T10:30:00+08:00"), null, null, now).key,
    "unknown",
  );
  assert.equal(M.fresh("invalid", 25, now), false);
  assert.equal(M.fresh("2026-12-11T13:30:00+08:00", 25, now), false);
});
test("error growth requires consecutive valid intervals", () => {
  const a = { ...b, err_in: 99, up_s: 900 },
    old = { ...a, err_in: 98, up_s: 800 };
  assert.equal(
    M.state(
      b,
      a,
      old,
      frame(at),
      frame("2026-12-11T12:20:00+08:00"),
      frame("2026-12-11T12:10:00+08:00"),
      now,
    ).key,
    "persistent",
  );
  assert.equal(
    M.state(
      b,
      a,
      old,
      frame(at),
      frame("2026-12-11T12:20:00+08:00"),
      frame("2026-12-11T11:10:00+08:00"),
      now,
    ).key,
    "change",
  );
});
test("reboots, offline samples, rollbacks and platform counts do not create false errors", () => {
  assert.equal(M.delta(b, { ...b, up_s: 5, err_in: 10000 }, "err_in"), null);
  assert.equal(M.delta({ ...b, on: 0 }, b, "err_in"), null);
  assert.equal(M.delta(b, { ...b, err_in: 1 }, "err_in"), null);
  assert.deepEqual(
    M.changes(b, { ...b, model: "Aruba 2930F", err_in: 9999 }),
    [],
  );
  assert.deepEqual(M.changes(b, { ...b, err_in: 5 }), ["reset"]);
});
test("MAC separator formats resolve to the same exact record", () => {
  for (const q of ["AA-BB-CC-11-22-33", "aabb.cc11.2233", "aabbcc112233"])
    assert.equal(M.searchScore(q, ["aa:bb:cc:11:22:33"], []), 100);
  assert.equal(
    M.searchScore("A401 printer", ["A401"], ["A401 printer room"]),
    30,
  );
  assert.equal(M.searchScore("absent", ["A401"], ["A401"]), 0);
});
test("24-hour baseline selects the nearest timestamp, not first old row", () => {
  const rows = [
    frame("2026-12-08T12:30:00+08:00"),
    frame("2026-12-10T12:30:00+08:00"),
    frame(at),
  ];
  assert.equal(M.nearest(rows, at), rows[1]);
});
