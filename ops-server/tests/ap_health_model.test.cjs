const test = require("node:test");
const assert = require("node:assert/strict");
const { describe, select, timeline, lineRate } = require("../web/ap-health.js");
const end = Date.parse("2026-12-12T14:00:00+08:00") / 1000;
const iso = (age) => new Date((end - age) * 1000).toISOString();
const ap = {
  id: "a.1",
  name: "AP-1",
  controller: "AC 东",
  controllerId: "east",
  eventType: "offline",
  seenAt: iso(120),
  online: true,
  mac: "aa:bb:cc:dd:ee:ff",
  device: "access-13",
  deviceId: "d&1",
  index: "9",
  port: "GE1/0/9",
  watts: 0,
  lldpAt: end - 600,
  speedAt: end - 120,
  speed: 1000,
  link: 1,
  timeline: [
    { at: end - 720, online: true },
    { at: end - 120, online: true },
  ],
  drops: 0,
  changes: 0,
  samples: 2,
  frequent: false,
};
const item = (overrides = {}) => describe({ ...ap, ...overrides }, end);
test("offline and H3C leaving the run state are distinct diagnoses", () => {
  const offline = item({ online: false });
  const config = item({ online: false, eventType: "leftRun", state: "config" });
  assert.equal(offline.health, "离线");
  assert.equal(config.health, "非运行");
  assert.deepEqual(select([offline, config], { scope: "leftRun" }), [config]);
  assert.deepEqual(select([offline, config], { scope: "offline" }), [offline]);
  assert.equal(item({ online: null }).flags.offline, false);
});
test("recovered AP with repeated drops remains visible above normal APs", () => {
  const recovered = item({
    name: "AP-2",
    frequent: true,
    drops: 2,
    samples: 5,
    timeline: [true, false, true, false, true].map((online, i) => ({
      at: end - (5 - i) * 600,
      online,
    })),
  });
  assert.equal(recovered.health, "已恢复");
  assert.equal(select([item(), recovered])[0], recovered);
  assert.deepEqual(select([item(), recovered], { scope: "issue" }), [
    recovered,
  ]);
  assert.equal(select([recovered], { scope: "offline" }).length, 0);
  assert.equal(select([recovered], { scope: "frequent" }).length, 1);
});
test("the timeline uses actual sample times and gaps are not valid adjacent readings", () => {
  const points = [
    { at: end, online: false },
    { at: end - 7200, online: true },
    { at: end - 1, online: null },
    { at: end - 7201, online: false },
    { at: end + 1, online: true },
  ];
  const view = timeline(points, end, true);
  assert.equal(view.length, 3);
  assert.deepEqual(
    view.map((x) => x.tone),
    ["up", "gap", "left"],
  );
  assert.equal(view[0].position, 0);
  assert.equal(view[2].position, 100);
  assert.equal(item({ timeline: points }).comparable, false);
  assert.equal(
    item({ timeline: [{ at: end - 901, online: true }, points[0]] }).comparable,
    false,
  );
  assert.equal(
    item({ timeline: [{ at: end - 900, online: true }, points[0]] }).comparable,
    true,
  );
});
test("slow negotiation is independent of a confirmed rate decrease", () => {
  const slow = item({ speed: 100, slow: true });
  const downgrade = item({
    previousSpeed: 2500,
    previousSpeedAt: end - 720,
    downgraded: true,
  });
  assert.equal(slow.flags.downgraded, false);
  assert.equal(downgrade.flags.slow, false);
  assert.deepEqual(select([slow, downgrade], { scope: "slow" }), [slow]);
  assert.deepEqual(select([slow, downgrade], { scope: "downgraded" }), [
    downgrade,
  ]);
  assert.equal(item({ link: 2, speed: 100 }).speed, null);
  assert.equal(item({ speed: null }).flags.slow, false);
  assert.equal(
    item({ speed: 100, previousSpeed: 1000, downgraded: false }).flags
      .downgraded,
    false,
  );
  assert.equal(lineRate(2500), "2.5 Gbps");
  assert.equal(lineRate(100), "100 Mbps");
});
test("observation freshness, retained data and unknown ports cannot claim a live link", () => {
  assert.equal(item({ seenAt: iso(1201) }).online, null);
  assert.equal(item({ speedAt: end - 1201 }).speed, null);
  assert.equal(item({ lldpAt: end - 3901 }).speed, null);
  assert.equal(item().watts, 0);
  const stale = describe(ap, end, true);
  assert.equal(stale.speed, null);
  assert.equal(stale.watts, null);
  assert.equal(stale.online, null);
  assert.equal(stale.points.length, 2);
  assert.equal(item({ index: null }).powerUrl, null);
  assert.equal(item({ deviceId: null }).powerUrl, null);
  assert.equal(item().powerUrl, "power.html?device=d%261&port=9");
  assert.equal(
    item().wirelessUrl,
    "wireless.html?controller=AC+%E4%B8%9C&ap=a.1",
  );
});
test("AP filters support normalized MAC and controller-specific port searches", () => {
  const rows = [
    item(),
    item({ controllerId: "west", name: "AP-2", mac: null, port: "GE1/0/10" }),
  ];
  assert.equal(select(rows, { query: "aabb.ccdd.eeff" }).length, 1);
  assert.equal(
    select(rows, { query: "access-13 GE1/0/9", controller: "east" }).length,
    1,
  );
  assert.equal(
    select(rows, { query: "access-13 GE1/0/9", controller: "west" }).length,
    0,
  );
});
test("a port change remains visible when LLDP cannot prove an AP change", () => {
  const raw = {
    ...ap,
    peerVerified: false,
    portAt: end - 120,
    portSpeed: 100,
    previousPortAt: end - 720,
    previousPortSpeed: 1000,
    portDowngraded: true,
  };
  const d = item(raw);
  assert.equal(d.speed, null);
  assert.equal(d.watts, null);
  assert.equal(d.portSpeed, 100);
  assert.equal(d.flags.portDrop, true);
  assert.equal(d.flags.downgraded, false);
  assert.equal(d.flags.slow, false);
  assert.deepEqual(select([d], { scope: "portDrop" }), [d]);
  assert.equal(item({ ...raw, previousPortAt: end - 1200 }).flags.portDrop, false);
  assert.equal(item({ ...raw, portAt: end - 1201 }).portSpeed, null);
});
