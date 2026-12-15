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
test("fresh transit must not renew an old access-port hint on the same MAC", () => {
  const now = Date.parse("2026-12-12T10:00:00+08:00");
  const ts = (minutes) => new Date(now - minutes * 60000).toISOString();
  function seen(minutes, hint) {
    const source = {
      apiAt: ts(minutes),
      observedAt: ts(minutes),
      pollStatus: "ok",
    };
    return M.locationState(
      {
        reports: { netdisco: ts(minutes), librenms: ts(minutes + 2) },
        accessHint: hint,
        near: true,
      },
      { sources: { netdisco: source, librenms: source } },
      ts(0),
      now,
    );
  }
  const old = seen(360, true),
    transit = seen(1, false);
  assert.ok([old, transit].some((l) => l.current));
  assert.ok(!old.current && !old.accessHint);
  assert.ok(old.wasHint);
  assert.equal(seen(2, true).accessHint, true);
});
test("derive H3C radio counts only for a complete controller association snapshot", () => {
  const partial = {
    kind: "h3c-ac",
    stations: [{ id: "s1", apId: "12.33", radio: 1, associated: true }],
    radios: [{ id: "12.33.1" }, { id: "12.33.2" }],
  };
  assert.equal(M.radioLoads(partial).size, 0);
  const complete = {
    ...partial,
    coverage: [
      "hh3cDot11StationAssociateEntry",
      "hh3cDot11StationAPRelationEntry",
      "hh3cDot11APRadioEntry",
    ].map((table) => ({ table, status: "complete" })),
  };
  assert.deepEqual([...M.radioLoads(complete).values()], [1, 0]);
  assert.equal(M.radioLoads({ ...complete, retained: true }).size, 0);
  assert.equal(
    M.radioLoads({
      ...complete,
      stations: [{ ...partial.stations[0], radio: null }],
    }).size,
    0,
  );
});
test("skipped snapshots, a changed set of interfaces and a counter reset cannot create a persistent event", () => {
  const current = { ...b, portSet: "two", ports: 12 },
    a = { ...current, err_in: 90 },
    old = { ...current, err_in: 80 };
  const delayed = M.state(
    current,
    a,
    old,
    frame(at),
    frame("2026-12-11T12:10:00+08:00"),
    frame("2026-12-11T12:00:00+08:00"),
    now,
  );
  assert.equal(delayed.key, "online");
  assert.equal(M.delta({ ...a, portSet: "one" }, current, "err_in"), null);
  assert.deepEqual(M.changes(a, { ...current, err_out: 0 }), ["reset"]);
});
test("a visibility refresh reuses immutable feed versions but a failed refresh is never accepted", async () => {
  const original = global.fetch;
  let round = 0,
    requests = 0;
  global.fetch = async (path) => {
    if (path === "api/versions")
      return {
        ok: true,
        json: async () => ({ fixture: round < 3 ? "a" : "b" }),
      };
    requests++;
    if (round === 3) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ round }) };
  };
  try {
    for (round = 0; round < 5; round++) {
      const read = await M.feeds();
      if (round === 3) await assert.rejects(() => read("fixture"));
      else assert.equal((await read("fixture")).round, round < 3 ? 0 : 4);
    }
    assert.equal(requests, 3);
  } finally {
    global.fetch = original;
  }
});
