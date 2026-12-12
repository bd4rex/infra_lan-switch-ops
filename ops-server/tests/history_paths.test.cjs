const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const OpsModel = require("../web/ops-model.js");
const TopologyData = require("../web/topology-data.js");
const legacy = "history/20261212/snap-20261212-110000.json";
const recent = "history/20261212/snap-111000.json";
const invalid = [
  "history/20261212/snap-2026121-110000.json",
  "history/20261212/snap-110000.json.tmp",
  "history/snap-20261212-110000.json",
];

test("nginx routes both archived filename formats and limits other history paths", () => {
  const site = fs.readFileSync(
    path.join(__dirname, "../nginx/ops-dashboard.conf"),
    "utf8",
  );
  const expression = site.match(/location ~ "(\^\/data\/[^"]+)"/)[1];
  const route = new RegExp(expression);
  for (const p of [legacy, recent]) assert.ok(route.test("/data/" + p));
  for (const p of invalid) assert.ok(!route.test("/data/" + p));
});

test("dashboard refresh and compare accept an index containing old and new snapshots", async () => {
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        value: "",
        innerHTML: "",
        addEventListener() {},
        append() {},
        get options() {
          return [...this.innerHTML.matchAll(/<option value="([^"]+)"/g)].map(
            (match) => ({ value: match[1] }),
          );
        },
      });
    }
    return elements.get(id);
  }
  const snapshots = [
    { p: legacy, ts: "2026-12-12T11:00:00+08:00" },
    { p: recent, ts: "2026-12-12T11:10:00+08:00" },
  ];
  const calls = [];
  const context = vm.createContext({
    document: { getElementById, body: { dataset: {} }, addEventListener() {} },
    window: { addEventListener() {} },
    location: { hash: "#compare" },
    requestAnimationFrame() {},
    setInterval() {},
    AbortSignal,
    TopologyData,
    OpsModel: {
      ...OpsModel,
      feeds: async () => async (url) =>
        url === "data/index.json" ? { snapshots } : {},
    },
    fetch: async (url) => {
      calls.push(url);
      const i = snapshots.findIndex((s) => url === "data/" + s.p);
      return {
        ok: i >= 0,
        json: async () => ({
          ts: snapshots[i].ts,
          devices: [
            {
              n: "test",
              on: 1,
              port_up: 7 - i,
              ports: 8,
              up_s: 1000 + i * 600,
              err_in: i,
              err_out: 0,
            },
          ],
        }),
      };
    },
  });
  vm.runInContext(
    fs.readFileSync(require.resolve("../web/dashboard.js"), "utf8"),
    context,
  );
  await new Promise(setImmediate);
  assert.equal(vm.runInContext("vm.failed", context), false);
  assert.deepEqual(calls, ["data/" + legacy, "data/" + recent]);
  assert.equal(getElementById("compareA").value, legacy);
  assert.equal(getElementById("compareB").value, recent);
  assert.match(getElementById("compareRows").innerHTML, /7 → 6/);
  assert.match(getElementById("compareInfo").textContent, /间隔 10 分钟/);
  for (const p of invalid)
    assert.throws(() => context.path({ p }), /快照路径无效/);
});
