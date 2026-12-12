const test = require("node:test");
const assert = require("node:assert/strict");
const Q = require("../web/quality.js");
const device = {
  source: "fast",
  name: "东楼汇聚",
  id: "sw1",
  runs: 20,
  bad: 1,
  skipped: 0,
  lastBad: 100,
  maxMs: 750,
  reason: "读取超时",
};
const link = {
  source: "fast",
  name: "汇聚 1",
  id: "sw1",
  port: "GE1/0/2",
  peer: "东楼",
  state: "up",
  down: 2,
  up: 2,
  lastDown: 200,
};

test("source rates include missing rounds, and never substitute a count of valid rates", () => {
  const s = { runs: 9, missing: 1, good: 8, valid: 180, skipped: 1 };
  assert.equal(Q.total(s), 10);
  assert.equal(Q.rate((s.good * 100) / Q.total(s)), "80.00%");
  assert.equal(Q.rate(0), "0%");
  assert.equal(Q.rate(null), "—");
  assert.equal(Q.bucket({ good: 2, bad: 1, skipped: 1 }), "bad");
  assert.equal(Q.bucket({ good: 2, skipped: 1 }), "skip");
  assert.equal(Q.bucket({ good: 1 }), "good");
  assert.equal(Q.bucket({ good: 0, bad: 0, skipped: 0 }), "blank");
});

test("device filters distinguish failed and skipped reads, preserve source and match multiple terms", () => {
  const deferred = {
    ...device,
    id: "sw2",
    source: "access",
    bad: 0,
    skipped: 2,
    maxMs: null,
  };
  const normal = {
    ...device,
    id: "sw3",
    source: "metrics",
    bad: 0,
    reason: "",
    maxMs: 1500,
  };
  const rows = [normal, device, deferred];
  assert.deepEqual(Q.filter(rows, false, { scope: "issue" }), [
    deferred,
    device,
  ]);
  assert.deepEqual(
    Q.filter(rows, false, { scope: "bad", query: "东楼 超时" }),
    [device],
  );
  assert.deepEqual(
    Q.filter(rows, false, { scope: "skipped", source: "fast" }),
    [],
  );
  assert.equal(Q.filter(rows, false, { order: "duration" })[0], normal);
  assert.deepEqual(rows, [normal, device, deferred]);
});

test("device issues are scoped to the stable device and source, most recent first", () => {
  const issues = [
    { ...device, at: 5 },
    { ...device, at: 4, source: "metrics" },
    { ...device, at: 8, id: "other" },
    { ...device, at: 7, name: "renamed" },
  ];
  assert.deepEqual(
    Q.deviceIssues(issues, device).map((x) => x.at),
    [7, 5],
  );
  assert.deepEqual(Q.deviceIssues(issues, { id: null }), []);
});

test("a recovered port stays in the frequent set, disabled and unknown ports do not count as down", () => {
  const down = {
    ...link,
    state: "down",
    down: 1,
    peer: "西楼",
    port: "GE1/0/3",
  };
  const disabled = { ...link, state: "disabled", port: "GE1/0/4" };
  const rows = [down, link, disabled];
  assert.deepEqual(Q.filter(rows, true, { scope: "frequent" }), [
    link,
    disabled,
  ]);
  assert.deepEqual(Q.filter(rows, true, { scope: "down" }), [down]);
  assert.deepEqual(Q.filter(rows, true, { scope: "recovered" }), [link]);
  assert.equal(Q.filter(rows, true, { order: "down" })[0], down);
  assert.deepEqual(Q.filter(rows, true, { query: "东楼 0/2" }), [link]);
  assert.equal(Q.state({ state: "other" }), "unknown");
});

test("stale data preserves historical transitions but does not report current state", () => {
  assert.equal(Q.flags(link, true, true).frequent, true);
  assert.equal(Q.flags(link, true, true).recovered, false);
  assert.equal(Q.flags({ ...link, state: "down" }, true, true).down, false);
  assert.equal(Q.filter([link], true, { scope: "unknown" }, true).length, 1);
});

test("issue display is limited to operational labels", () => {
  for (const s of [
    "community=fixture",
    "password:fixture",
    "密钥 fixture",
    "token=fixture",
    "https://test.invalid/fixture",
    "traceback fixture",
  ])
    assert.equal(Q.reason(s), "请核对采集日志");
  assert.equal(Q.reason("scope_missing"), "缺少管理域");
  assert.equal(Q.reason("第 2 批读取超时"), "第 2 批读取超时");
  assert.equal(Q.reason(null), "—");
});
