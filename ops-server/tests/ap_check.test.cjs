const test = require("node:test");
const assert = require("node:assert/strict");
const { rate, worst, verdict, select, device } = require("../web/ap-check.js");

const ap = {
  name: "Hall-1",
  controller: "AC-A",
  ip: "192.0.2.1",
  mac: "02:00:00:00:00:01",
  model: "Example",
  switchName: "Lab-2",
  switchIp: "198.51.100.2",
  port: "GE1/0/12",
  verdict: "正常",
  smallMiss: 0,
  smallSent: 20,
  largeMiss: 0,
  largeSent: 20,
};
const loss = {
  ...ap,
  name: "Hall-10",
  controller: "AC-B",
  ip: "192.0.2.10",
  mac: "02:00:00:00:00:10",
  verdict: "复测仍丢包",
  largeMiss: 3,
  reSmallMiss: 1,
  reSmallSent: 30,
  reLargeMiss: 0,
  reLargeSent: 30,
  remark: "路径待核",
};
const retest = {
  ...loss,
  name: "Hall-3",
  controller: "AC-A",
  verdict: "仅首轮丢包",
  ip: "192.0.2.3",
  mac: "02:00:00:00:00:03",
  largeMiss: 5,
  reSmallMiss: 0,
  switchName: "Lab-3",
  switchIp: "198.51.100.3",
  port: "GE1/0/2",
  remark: "复测无丢包",
};
const missing = { name: "Hall-2", controller: "AC-A", verdict: "无管理地址" };
const rows = [ap, missing, retest, loss];

test("rates use recorded packet totals, distinguish 0% from untested and reject invalid pairs", () => {
  assert.equal(rate(0, 20), 0);
  assert.equal(rate(1, 20), 5);
  assert.equal(rate(30, 30), 100);
  assert.equal(rate(2, 8), 25);
  for (const args of [
    [0, 0],
    [null, 20],
    [0, null],
    [21, 20],
    [-1, 20],
    [true, 1],
    [0.5, 1],
    [1, 2.5],
    ["1", 20],
  ])
    assert.equal(rate(...args), null);
  assert.equal(worst(loss, false), 15);
  assert.equal(worst(loss, true), 100 / 30);
  assert.equal(worst(ap, true), -1);
});

test("default puts anomalies first, with all rows searchable and no mutation", () => {
  const before = structuredClone(rows);
  assert.deepEqual(select(rows), [loss, retest, missing, ap]);
  assert.deepEqual(select(rows, { order: "name" }), [
    ap,
    missing,
    retest,
    loss,
  ]);
  assert.equal(select(rows, { order: "first" })[0], retest);
  assert.deepEqual(select(rows, { order: "repeat" }).slice(0, 2), [
    loss,
    retest,
  ]);
  assert.deepEqual(rows, before);
});

test("controller, verdict, switch and multi-term search compose without guessing an IP prefix", () => {
  assert.deepEqual(select(rows, { query: "192.0.2.1" }), [ap]);
  assert.deepEqual(select(rows, { query: "192.0.2.1 AC-B" }), []);
  assert.deepEqual(select(rows, { query: "198.51.100.2 GE1/0/12" }), [
    loss,
    ap,
  ]);
  assert.deepEqual(select(rows, { query: "0200.0000.0010" }), [loss]);
  assert.deepEqual(select(rows, { query: "路径待核" }), [loss]);
  assert.deepEqual(
    select(rows, { controller: "AC-A", switchName: device(ap) }),
    [ap],
  );
  assert.deepEqual(
    select(rows, { scope: "复测仍丢包", controller: "AC-A" }),
    [],
  );
  assert.deepEqual(select(rows, { scope: "仅首轮丢包" }), [retest]);
});

test("missing or unexpected verdicts never count as normal or offline", () => {
  const list = ["身份待核", "无管理地址", "测试不完整", "离线", "正常"].map(
    (v) => ({ verdict: v }),
  );
  assert.equal(select(list, { scope: "pending" }).length, 3);
  assert.equal(verdict({}), "测试不完整");
  assert.equal(verdict({ verdict: "unknown" }), "测试不完整");
  assert.equal(select([{}, ...list], { scope: "离线" }).length, 1);
});

test("follow-up observations do not replace the fleet snapshot", () => {
  const { extraMiss } = require("../web/ap-check.js");
  const late = {
    ...ap,
    follow: [
      { smallMiss: 2, largeMiss: 0, sent: 20 },
      { smallMiss: 0, largeMiss: 1, sent: 30 },
    ],
  };
  assert.equal(extraMiss(late), 3);
  assert.equal(extraMiss(ap), 0);
  assert.equal(verdict(late), "正常");
  assert.equal(worst(late, false), 0);
});
