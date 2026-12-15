(function (root) {
  "use strict";
  const node = typeof module === "object" && module.exports;
  const M = node ? require("./ops-model.js") : root.OpsModel;
  const text = (v) => String(v ?? "").trim();
  const key = (...v) => JSON.stringify(v);
  const valid = (n) => Number.isInteger(n) && n >= 1 && n <= 4094;
  const finite = Number.isFinite;
  const byName = new Intl.Collator("zh-CN", { numeric: true });
  const media = {
    fiber: "光纤",
    copper: "网线",
    dac: "DAC",
    aoc: "AOC",
    wireless: "无线",
    virtual: "逻辑连接",
  };
  const statuses = {
    complete: "已读取",
    partial: "部分读取",
    limited: "达到上限",
    "empty-or-unsupported": "空表或不支持",
    deferred: "已让行",
    unavailable: "未取得",
  };
  const states = {
    forwarding: "已连接 · 转发",
    blocking: "已连接 · 阻塞",
    discarding: "已连接 · 丢弃",
    disabled: "已连接 · STP 禁用",
    learning: "已连接 · 学习",
    listening: "已连接 · 监听",
    broken: "已连接 · STP 故障",
    down: "链路断开",
    adminDisabled: "管理禁用",
    noTree: "已连接 · STP 待核",
    unknown: "链路待核",
  };
  const status = (v) =>
    Object.hasOwn(statuses, v) ? statuses[v] : text(v) || "未取得";
  const iso = (v) =>
    finite(v) && v > 0 ? new Date(v * 1000).toISOString() : v;
  const fresh = (v, mins, now) => M.fresh(iso(v), mins, now);
  const timeFormat = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "Asia/Shanghai",
  });
  const when = (v) =>
    Number.isFinite(Date.parse(iso(v)))
      ? timeFormat.format(Date.parse(iso(v)))
      : "未取得";
  const number = (v) => (finite(v) ? v.toLocaleString("zh-CN") : "—");
  // Keep compressed membership sets compressed, even for a full 1–4094 trunk.
  function ranges(value) {
    if (value == null) return null;
    if (value === "") return [];
    const items = [];
    for (const part of text(value).split(",")) {
      const m = part.trim().match(/^(\d+)(?:-(\d+))?$/);
      if (!m) return null;
      const a = +m[1],
        b = +(m[2] ?? m[1]);
      if (!valid(a) || !valid(b) || a > b) return null;
      items.push([a, b]);
    }
    const out = [];
    for (const [a, b] of items.sort((x, y) => x[0] - y[0])) {
      const last = out.at(-1);
      if (last && a <= last[1] + 1) last[1] = Math.max(b, last[1]);
      else out.push([a, b]);
    }
    return out;
  }
  const has = (list, n) => !!list?.some(([a, b]) => n >= a && n <= b);
  const span = (list) =>
    list == null
      ? "待核"
      : list.map(([a, b]) => (a === b ? a : a + "–" + b)).join(", ") || "空集";
  function intersection(left, right) {
    if (!left || !right) return null;
    const out = [];
    let i = 0,
      j = 0;
    while (i < left.length && j < right.length) {
      const a = Math.max(left[i][0], right[j][0]),
        b = Math.min(left[i][1], right[j][1]);
      if (a <= b) out.push([a, b]);
      if (left[i][1] < right[j][1]) i++;
      else j++;
    }
    return out;
  }
  function tag(p, n) {
    if (!p?.live || p.members == null) return "成员待核";
    if (!has(p.members, n))
      return p.egressComplete && has(p.device.vlanSet, n)
        ? "未列为成员"
        : "成员待核";
    if (has(p.untag, n)) return "不带标签";
    return p.untaggedComplete && p.untag != null && has(p.device.vlanSet, n)
      ? "带标签"
      : "标签待核";
  }
  function addresses(cidr, ip) {
    const m = text(cidr).match(/^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/);
    const bits = +(m?.[2] ?? 32);
    if (!m || bits > 32 || !M.ip(m[1]) || !M.ip(ip)?.includes("."))
      return false;
    const net = (a) =>
      Math.floor(
        a.split(".").reduce((n, o) => n * 256 + Number(o), 0) /
          2 ** (32 - bits),
      );
    return net(m[1]) === net(M.ip(ip));
  }
  const online = (d, now) => !!d && !d.retained && fresh(d.seenAt, 20, now);
  function unique(rows, field) {
    const out = new Map();
    for (const r of rows || []) {
      const k = text(r[field]);
      if (k) out.set(k, out.has(k) ? null : r);
    }
    return out;
  }
  function interfaceView(device, coverage, now) {
    if (
      !online(device, now) ||
      (coverage?.seriesKey && coverage.seriesKey !== device.seriesKey)
    )
      return null;
    const rows = device.interfaces?.rows;
    const indexes = unique(rows, "index"),
      names = unique(rows, "name");
    const aggregateRows = unique(
      device.tables?.dot3adAggPortEntry?.rows,
      "index",
    );
    return (name, index) => {
      const sample = names.get(text(name));
      if (
        !sample ||
        indexes.get(text(sample.index)) !== sample ||
        (index != null && text(index) !== text(sample.index))
      )
        return null;
      const id = aggregateRows.get(text(sample.index))?.values
        ?.dot3adAggPortAttachedAggID;
      const aggregate =
        Number.isInteger(id) && id > 0
          ? indexes.get(String(id))?.name || "聚合 ID " + id
          : null;
      return { sample, aggregate, interfaceAt: device.seenAt };
    };
  }
  function currentState(sample, raw) {
    if (sample?.admin === 2) return "adminDisabled";
    if ([2, 6, 7].includes(sample?.oper)) return "down";
    if (sample?.oper !== 1) return "unknown";
    return [
      "forwarding",
      "blocking",
      "discarding",
      "disabled",
      "learning",
      "listening",
      "broken",
    ].includes(raw)
      ? raw
      : "noTree";
  }
  function build(input, now = Date.now()) {
    const { paths = {}, native = {}, graph = {}, summary = {} } = input;
    const devices = new Map(),
      observations = new Map(),
      ports = [],
      byPort = new Map(),
      optics = new Map();
    function add(id, fields) {
      if (!id) return;
      devices.set(id, {
        id,
        ...devices.get(id),
        ...Object.fromEntries(
          Object.entries(fields).filter(([, v]) => v != null && v !== ""),
        ),
      });
    }
    for (const n of native.nodes || []) add(n.id, n);
    for (const n of paths.routeStatus || [])
      add(n.id, { name: n.name, scope: n.scope });
    for (const d of summary.devices || []) {
      add(d.id, {
        name: d.name,
        address: d.address,
        role: d.role,
        model: d.model,
      });
      observations.set(d.id, d);
    }
    for (const c of paths.coverage || []) {
      add(c.id, {
        name: c.name,
        address: c.address,
        scope: c.scope,
        model: c.model,
        coverage: c,
      });
    }
    for (const n of graph.nodes || []) {
      const base = devices.get(n.id);
      add(n.id, {
        name: n.name,
        sourceName: n.sourceName || base?.name,
        address: base?.address || n.address,
        role: base?.role || n.role,
      });
    }
    const name = (id) => devices.get(id)?.name || "未登记";
    const terms = (id) => {
      const d = devices.get(id) || {};
      return [d.name, d.address, d.sourceName, d.model, d.role, d.mac];
    };
    const coverage = [];
    const interfaces = new Map();
    for (const [id, d] of observations)
      interfaces.set(id, interfaceView(d, devices.get(id)?.coverage, now));
    for (const c of paths.coverage || []) {
      const live =
        ["complete", "partial", "limited"].includes(c.status) &&
        fresh(c.seenAt, 65, now);
      const device = {
        ...c,
        name: name(c.id),
        live,
        scope: c.scope || "",
        ports: [],
        vlanSet: live ? ranges(c.vlans) : null,
      };
      coverage.push(device);
      for (const raw of c.ports || []) {
        const iface =
          raw.index == null
            ? null
            : interfaces.get(c.id)?.(raw.name, raw.index);
        const p = {
          ...raw,
          deviceId: c.id,
          scope: device.scope,
          device,
          live,
          at: c.seenAt,
          members: live ? ranges(raw.egress) : null,
          untag: live ? ranges(raw.untagged) : null,
          fields: [
            ...terms(c.id),
            raw.name,
            raw.index,
            iface?.aggregate,
            c.rootId,
            c.rootId?.split(".").at(-1),
          ],
          sample: iface?.sample || null,
          interfaceAt: iface?.interfaceAt || null,
          aggregate: iface?.aggregate || null,
          state: live ? currentState(iface?.sample, raw.stp) : "unknown",
          root:
            live &&
            ((c.rootIndex != null &&
              raw.index != null &&
              String(raw.index) === String(c.rootIndex)) ||
              (c.rootIndex == null &&
                c.rootPort > 0 &&
                raw.bridgePort === c.rootPort)),
        };
        ports.push(p);
        device.ports.push(p);
        if (!raw.name) continue;
        const k = key(c.id, raw.name);
        byPort.set(k, byPort.has(k) ? null : p);
      }
    }
    for (const p of ports) {
      if (!p.aggregate) continue;
      const parent = byPort.get(key(p.deviceId, p.aggregate));
      if (parent && parent !== p && parent.live && p.live) {
        p.aggregateState = parent.state;
        p.memberHeld =
          p.state === "blocking" && p.aggregateState === "forwarding";
      }
    }
    for (const o of paths.optics || []) {
      if (!o.port || !o.deviceId) continue;
      const k = key(o.deviceId, o.port);
      optics.set(k, optics.has(k) ? null : o);
    }
    const side = (id, port) => {
      const d = observations.get(id),
        k = key(id, port);
      const iface = byPort.has(k) ? byPort.get(k) : interfaces.get(id)?.(port);
      const opt = optics.get(k);
      return {
        id,
        port,
        device: devices.get(id),
        name: name(id),
        p: byPort.get(k),
        sample: iface?.sample || null,
        aggregate: iface?.aggregate || null,
        at: iface?.interfaceAt || null,
        opt,
        optAt: opt?.seenAt || d?.seenAt,
        optical: !!opt && (finite(opt.rx) || finite(opt.tx)),
      };
    };
    const seen = new Map();
    const nativeLive =
      ["completed", "partial"].includes(native.attempt?.status) &&
      fresh(native.finishedAt, 65, now);
    const pair = (e) => key(...[key(e.a, e.aPort), key(e.b, e.bPort)].sort());
    function connect(e, fixed) {
      if (!e.a || !e.b || e.a === e.b) return;
      const id = pair(e);
      if (!seen.has(id))
        seen.set(id, {
          a: side(e.a, e.aPort),
          b: side(e.b, e.bPort),
          observed: [],
        });
      const l = seen.get(id);
      if (fixed) l.fixed = e;
      else l.observed.push(e);
    }
    const overlay = node ? require("./topology-data.js") : root.TopologyData;
    const structure =
      graph.nodes && graph.edges && overlay
        ? overlay.withHints(graph, summary, input.quick?.hints)
        : graph.edges || [];
    for (const e of structure) connect(e, true);
    for (const e of native.edges || [])
      if (e.kind === "lldp") connect(e, false);
    const linked = new Set(),
      peers = new Map();
    for (const l of seen.values()) {
      l.current = l.observed.filter(
        (e) => nativeLive && e.current && fresh(e.seenAt, 65, now),
      );
      l.confirmed = !!l.fixed && graph.confirmed === true;
      l.live = l.current.length > 0 || l.confirmed;
      for (const t of [l.a, l.b]) {
        const k = key(t.id, t.port);
        linked.add(k);
        if (l.live && t.port) peers.set(k, (peers.get(k) || 0) + 1);
      }
    }
    const links = [...seen.values()];
    for (const [k, o] of optics) {
      if (!o || linked.has(k) || (!finite(o.rx) && !finite(o.tx))) continue;
      links.push({
        a: side(o.deviceId, o.port),
        b: null,
        observed: [],
        current: [],
        live: false,
        standalone: true,
      });
    }
    for (const l of links) {
      const a = l.a,
        b = l.b;
      l.ids = [a.id, b?.id].filter(Boolean);
      l.switchPair =
        !!b &&
        [a, b].every(
          (t) =>
            t.device?.coverage || /交换机|switch/i.test(t.device?.role || ""),
        );
      l.scope = a.device?.scope || "";
      l.at =
        l.current[0]?.seenAt ||
        l.observed[0]?.seenAt ||
        l.fixed?.seenAt ||
        l.fixed?.observedAt ||
        (l.fixed && graph.updatedAt) ||
        a.optAt;
      l.verified = l.current.some(
        (e) =>
          e.confidence === "双方端口互证" &&
          fresh(e.alsoAt || e.seenAt, 65, now),
      );
      l.medium = Object.hasOwn(media, l.fixed?.medium)
        ? media[l.fixed.medium]
        : "";
      l.optical =
        a.optical || !!b?.optical || ["fiber", "aoc"].includes(l.fixed?.medium);
      l.conflict =
        l.live &&
        [a, b].some(
          (t) => t.device?.identityConflict || peers.get(key(t.id, t.port)) > 1,
        );
      l.reason = l.standalone
        ? "未核实对端"
        : l.conflict
          ? "邻居或身份冲突"
          : !l.live
            ? "缺少当前邻居或现场确认"
            : !l.scope ||
                b.device?.scope !== l.scope ||
                (a.p && a.p.scope !== l.scope) ||
                (b.p && b.p.scope !== l.scope)
              ? "管理域不一致或缺失"
              : !a.p?.live || !b.p?.live
                ? "端口映射或采样待核"
                : a.p.members == null || b.p.members == null
                  ? "出口成员缺测"
                  : "";
      l.common = l.reason ? null : intersection(a.p.members, b.p.members);
      l.complete =
        l.common != null &&
        a.p.egressComplete === true &&
        b.p.egressComplete === true;
      l.evidence = l.fixed?.inferred
        ? "聚合方向推断 · 未配对"
        : l.conflict
          ? "邻居待核"
          : l.verified
            ? "双方端口互证"
            : l.current.length
              ? "单端通告"
              : l.confirmed
                ? "现场固定"
                : l.standalone
                  ? "仅光口读数"
                  : l.fixed
                    ? "发现草案"
                    : "历史邻居";
      l.fields = [
        ...terms(a.id),
        a.port,
        ...terms(b?.id),
        b?.port,
        l.medium,
        l.evidence,
        l.fixed?.feature,
      ];
    }
    links.sort(
      (a, b) =>
        Number(b.switchPair && b.live) - Number(a.switchPair && a.live) ||
        Number(!!b.verified) - Number(!!a.verified) ||
        Number(!!b.live) - Number(!!a.live) ||
        byName.compare(a.a.name, b.a.name) ||
        byName.compare(a.a.port, b.a.port),
    );
    const endpoints = (paths.endpoints || []).map((r) => ({
      ...r,
      // A controller's AP display name describes the attachment, not the station.
      name: r.name && r.name !== r.apName ? r.name : null,
      vlan: Number(r.vlan) || null,
      fields: [
        r.name,
        r.ip,
        r.mac,
        r.ssid,
        r.apName,
        r.port,
        r.source,
        ...terms(r.deviceId),
      ],
    }));
    const gateways = (paths.gateways || []).map((r) => ({
      ...r,
      vlan: Number(r.vlan) || null,
      gateway: true,
      fields: [r.address, r.interface, r.network, ...terms(r.deviceId)],
    }));
    const routes = (paths.routes || []).map((r) => ({
      ...r,
      fields: [
        r.destination,
        r.nextHop,
        r.interface,
        r.source,
        ...terms(r.deviceId),
      ],
    }));
    const domains = new Map();
    function domain(scope) {
      if (!domains.has(scope))
        domains.set(scope, {
          id: scope,
          counts: new Int32Array(4096),
          paired: new Int32Array(4096),
          items: new Map(),
        });
      return domains.get(scope);
    }
    function vlan(scope, vid) {
      if (!scope || !valid(vid)) return null;
      const d = domain(scope);
      if (!d.items.has(vid))
        d.items.set(vid, {
          scope,
          vlan: vid,
          hosts: [],
          gateways: [],
          members: 0,
          paired: 0,
        });
      return d.items.get(vid);
    }
    function mark(diff, spans) {
      for (const [a, b] of spans || []) {
        diff[a]++;
        diff[b + 1]--;
      }
    }
    for (const p of ports)
      if (p.scope && p.live) {
        mark(domain(p.scope).counts, p.members);
        vlan(p.scope, p.pvid);
      }
    for (const l of links)
      if (l.scope && l.common) mark(domain(l.scope).paired, l.common);
    for (const e of endpoints) vlan(e.scope, e.vlan)?.hosts.push(e);
    for (const g of gateways) vlan(g.scope, g.vlan)?.gateways.push(g);
    const vlans = [];
    for (const d of domains.values()) {
      let members = 0,
        paired = 0;
      for (let vid = 1; vid <= 4094; vid++) {
        members += d.counts[vid];
        paired += d.paired[vid];
        if (!members && !paired && !d.items.has(vid)) continue;
        const v = vlan(d.id, vid);
        v.members = members;
        v.paired = paired;
        vlans.push(v);
      }
    }
    vlans.sort(
      (a, b) =>
        b.hosts.length - a.hosts.length ||
        b.gateways.length - a.gateways.length ||
        a.vlan - b.vlan,
    );
    return {
      devices,
      coverage,
      ports,
      links,
      endpoints,
      gateways,
      routes,
      vlans,
      policy: paths.policy,
      paths,
      name,
      terms,
    };
  }

  const vlanNumber = (q) => {
    const found = M.norm(q).match(/^(?:vlan\s*[:#-]?\s*)?(\d{1,4})$/);
    return found && valid(+found[1]) ? +found[1] : null;
  };
  function match(row, q) {
    const fields = row.fields || [];
    const addr = M.ip(q),
      mac = M.mac(q);
    if (addr)
      return (
        fields.some((v) => M.ip(v) === addr) ||
        [row.network, row.destination].some(
          (cidr) => cidr && addresses(cidr, addr),
        )
      );
    if (mac) return fields.some((v) => M.mac(v) === mac);
    const n = vlanNumber(q);
    if (n != null) {
      if (
        row.vlan === n ||
        has(row.members, n) ||
        has(row.common, n) ||
        (row.live && row.pvid === n) ||
        (row.a && [row.a, row.b].some((t) => has(t?.p?.members, n)))
      )
        return true;
      return !q.startsWith("vlan") && fields.some((v) => M.norm(v) === q);
    }
    const hay = M.norm([...fields, row.scope].join(" "));
    return q.split(/\s+/).every((term) => hay.includes(term));
  }
  function sets(db, tab) {
    if (tab === "physical")
      return [
        ["all", "连接与光口", db.links],
        [
          "switches",
          "交换机邻居",
          db.links.filter((r) => r.switchPair && r.live && !r.conflict),
        ],
        ["both", "双端互证", db.links.filter((r) => r.verified && !r.conflict)],
        ["optic", "光口线索", db.links.filter((r) => r.optical)],
      ];
    if (tab === "vlan")
      return [
        ["domains", "管理域内 VLAN", db.vlans],
        ["hosts", "终端记录", db.endpoints],
        ["spans", "双端成员链路", db.links.filter((r) => r.common?.length)],
        [
          "ports",
          "端口记录",
          db.ports.filter(
            (p) => p.live && (p.members != null || valid(p.pvid)),
          ),
        ],
      ];
    if (tab === "stp")
      return [
        ["states", "端口状态", db.ports],
        [
          "held",
          "上报阻塞或异常",
          db.ports.filter((p) =>
            ["blocking", "discarding", "broken"].includes(p.state),
          ),
        ],
        ["roots", "根端口", db.ports.filter((p) => p.root)],
        ["trees", "设备与根桥", db.coverage],
      ];
    return [
      ["gateways", "三层接口", db.gateways],
      ["routes", "路由记录", db.routes],
      [
        "default",
        "默认路由",
        db.routes.filter((r) => r.destination === "0.0.0.0/0"),
      ],
      ["status", "路由表覆盖", db.paths.routeStatus || []],
    ];
  }
  function select(
    db,
    mode,
    rows,
    { query = "", domain = "", device = "", scope = "" } = {},
  ) {
    const q = M.norm(query);
    const n = vlanNumber(q);
    // Match ports once per query. A campus-wide trunk can span all 4094 IDs.
    const matched = new Map();
    if (mode === "domains" && (q || device) && (!n || device)) {
      for (const p of db.ports) {
        if (
          !p.live ||
          !p.scope ||
          (device && device !== p.deviceId) ||
          (domain && domain !== p.scope) ||
          (q && !n && !match(p, q))
        )
          continue;
        if (!matched.has(p.scope)) matched.set(p.scope, new Int32Array(4096));
        const marks = matched.get(p.scope);
        for (const [a, b] of p.members || []) {
          marks[a]++;
          marks[b + 1]--;
        }
        if (valid(p.pvid)) {
          marks[p.pvid]++;
          marks[p.pvid + 1]--;
        }
      }
      for (const marks of matched.values())
        for (let i = 1; i <= 4094; i++) marks[i] += marks[i - 1];
    }
    const list = rows.filter((r) => {
      const id = r.deviceId || r.id;
      if (domain && domain !== (r.scope || db.devices.get(id)?.scope))
        return false;
      if (mode === "domains") {
        const inGroup = (v) => !device || device === v.deviceId;
        const hosts = [...r.hosts, ...r.gateways].filter(inGroup);
        if ((!q || n === r.vlan) && (!device || hosts.length)) return true;
        if (n && n !== r.vlan) return false;
        if (!n && hosts.some((h) => match(h, q))) return true;
        return matched.get(r.scope)?.[r.vlan] > 0;
      }
      if (device && !(r.ids ? r.ids.includes(device) : id === device))
        return false;
      if (scope && facet(mode, r) !== scope) return false;
      if (!q) return true;
      if (mode === "spans" && n) return has(r.common, n);
      if (r.fields) return match(r, q);
      return match(
        {
          fields: [
            r.name,
            r.address,
            r.rootId,
            r.rootId?.split(".").at(-1),
            ...db.terms(id),
          ],
        },
        q,
      );
    });
    if (["routes", "default", "gateways"].includes(mode) && M.ip(q)) {
      const prefix = (r) =>
        Number((r.destination || r.network || "").split("/")[1] ?? -1);
      list.sort((a, b) => prefix(b) - prefix(a));
    }
    return list;
  }
  function facet(mode, r) {
    if (r.a) return r.evidence;
    if (mode === "ports") return r.egressComplete ? "出口表完整" : "出口表待核";
    if (["states", "held", "roots"].includes(mode))
      return r.memberHeld ? "成员阻塞 · 聚合转发" : states[r.state];
    if (mode === "trees") return r.live ? status(r.status) : "待更新";
    if (mode === "status") return status(r.status);
    return r.source || "";
  }
  function policyQuery(raw) {
    const source = M.ip(raw.source),
      destination = M.ip(raw.destination),
      protocol = M.norm(raw.protocol);
    if (
      [raw.source, raw.destination].some(
        (v) => /(?:^|\.)0\d/.test(text(v)) && !text(v).includes(":"),
      )
    )
      throw Error("IPv4 地址的每段请去掉多余的前导零。");
    if (
      !source ||
      !destination ||
      source.includes(":") !== destination.includes(":")
    )
      throw Error("请填写同一 IP 版本的完整源地址和目标地址。");
    if (!["tcp", "udp", "icmp"].includes(protocol))
      throw Error("请选择 TCP、UDP 或 ICMP。");
    const q = { source, destination, protocol };
    if (protocol !== "icmp") {
      const port = text(raw.port);
      if (!/^[1-9]\d{0,4}$/.test(port) || +port > 65535)
        throw Error("请输入 1 至 65535 的目标端口。");
      q.port = Number(port);
    }
    if (text(raw.service).includes("*"))
      throw Error("请填写具体业务名，或留空。");
    if (text(raw.service)) q.service = text(raw.service);
    return q;
  }
  function policyStatus(r, now = Date.now()) {
    const current = (v) =>
      v?.evidence &&
      Date.parse(v.observedAt) <= now &&
      now < Date.parse(v.expiresAt);
    const rule =
      current(r) && ["allow", "deny"].includes(r.policy) ? r.policy : "unknown";
    const confirmed =
      current(r.confirmation) &&
      ["reachable", "unreachable"].includes(r.confirmed)
        ? r.confirmed
        : "unknown";
    return { rule, confirmed, conflict: !!r.conflict };
  }
  function echoSummary(sent, miss) {
    if (
      !Number.isInteger(sent) ||
      !Number.isInteger(miss) ||
      sent <= 0 ||
      miss < 0 ||
      miss > sent
    )
      return "未取得";
    return "应答 " + (sent - miss) + " / " + sent + " · 未应答 " + miss;
  }
  function example(icmp) {
    if (
      !icmp ||
      !(icmp.replies > 0) ||
      !M.ip(icmp.source) ||
      !M.ip(icmp.example)
    )
      return null;
    return { source: icmp.source, destination: icmp.example, protocol: "icmp" };
  }
  if (node) {
    module.exports = {
      ranges,
      has,
      span,
      intersection,
      tag,
      addresses,
      build,
      match,
      select,
      sets,
      policyQuery,
      policyStatus,
      example,
      echoSummary,
    };
    return;
  }
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    text(s).replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const label = (s) => esc(s) || "—";
  const cell = (a, b) => a + (b ? "<small>" + esc(b) + "</small>" : "");
  const badge = (s, t = "") =>
    '<span class="badge ' + t + '">' + esc(s) + "</span>";
  const options = (values) =>
    values
      .map(([k, v]) => '<option value="' + esc(k) + '">' + esc(v) + "</option>")
      .join("");
  const facts = (pairs) =>
    "<dl>" +
    pairs
      .map(([k, v]) => "<div><dt>" + k + "</dt><dd>" + label(v) + "</dd></div>")
      .join("") +
    "</dl>";
  const count = (r) => number(r.length);
  function portState(t) {
    const s = t?.sample;
    if (s?.admin === 2) return "管理禁用";
    if ([2, 6, 7].includes(s?.oper)) return "链路断开";
    if (s?.oper !== 1) return "链路待核";
    return (
      "已连接" + (s.speedMbps > 0 ? " · " + number(s.speedMbps) + " Mbps" : "")
    );
  }
  const stpBadge = (p) =>
    badge(
      p.memberHeld ? "成员阻塞 · 聚合转发" : states[p.state],
      p.memberHeld
        ? "info"
        : p.state === "forwarding"
          ? "good"
          : ["disabled", "unknown", "down", "adminDisabled", "noTree"].includes(
                p.state,
              )
            ? ""
            : "warning",
    );
  const mapped = (v) => (v == null ? "待核" : v === 0 ? "桥端口 0" : String(v));
  const rootPort = (d) =>
    d.ports.find((p) => p.root)?.name ||
    (d.rootPort > 0 ? "桥端口 " + d.rootPort : mapped(d.rootPort));
  const mediaText = (l) =>
    l.medium
      ? (l.confirmed ? "登记" : "草案") + " · " + l.medium
      : l.optical
        ? "光功率读数"
        : "介质待核";
  const priority = (l) =>
    badge(
      l.evidence,
      l.conflict ? "warning" : l.verified ? "good" : l.live ? "info" : "",
    );
  const tabs = {
    physical: [
      "物理连接",
      "LLDP 记录表明设备报告了邻居。光功率读数是光口线索，线路介质以现场登记为准。",
    ],
    vlan: [
      "VLAN 与终端",
      "终端按管理域和 VLAN 归组。双端成员仅指两侧出口表均有该 VLAN。PVID 和成员记录都不能单独证明已转发或终端互通。",
    ],
    stp: [
      "生成树 STP",
      "转发和阻塞只统计近期采样中已连接的端口。聚合成员的阻塞状态需结合逻辑聚合口核对。基础生成树仅反映基础实例，具体 VLAN 路径待核。",
    ],
    l3: [
      "三层接口与路由",
      "三层接口地址是候选网关。输入目标 IPv4 查看包含该地址的前缀，长前缀优先。默认网关仍需终端或 DHCP 配置确认。",
    ],
    policy: ["访问控制", ""],
  };
  const columns = {
    physical: [
      "本端设备 / 端口",
      "对端设备 / 端口",
      "连接依据",
      "端口状态与速率",
      "介质线索",
      "观测时间",
    ],
    domains: [
      "VLAN / 管理域",
      "终端观测",
      "出口成员端口",
      "双端成员链路",
      "三层接口 / 网段",
    ],
    hosts: [
      "终端 / MAC",
      "IP 地址",
      "VLAN / 管理域",
      "接入位置",
      "来源",
      "观测时间",
    ],
    spans: [
      "设备 A / 端口",
      "设备 B / 端口",
      "双端出口 VLAN",
      "标签情况",
      "基础 STP · A / B",
      "连接依据",
    ],
    ports: [
      "端口 / 设备",
      "PVID",
      "出口 VLAN",
      "不带标签的 VLAN",
      "成员表",
      "观测时间",
    ],
    stp: [
      "端口 / 设备",
      "当前判读 / 所属聚合",
      "根端口",
      "端口开销",
      "根桥标识",
      "接口 / STP 时间",
    ],
    trees: [
      "设备 / 管理域",
      "根桥标识",
      "根端口",
      "根路径开销",
      "已读 STP / 端口",
      "观测时间",
    ],
    gateways: ["接口地址", "网段", "VLAN / 管理域", "接口", "设备", "观测时间"],
    routes: [
      "目标前缀",
      "下一跳",
      "出口接口",
      "协议 / 度量",
      "设备 / 管理域",
      "观测时间",
    ],
    status: ["设备", "路由表状态", "条目", "观测时间"],
  };
  const initial = {
    physical: "all",
    vlan: "domains",
    stp: "states",
    l3: "gateways",
  };
  let tab = "physical",
    mode = "all",
    db = null,
    page = 0,
    visible = [],
    busy = false,
    failed = [],
    active = null,
    policyToken = 0,
    checked = null;
  const limit = 24;
  const currentQuery = () => ({
    query: $("query").value,
    domain: $("domain").value,
    device: $("device").value,
    scope: $("scope").value,
  });

  const open = (value, i) =>
    `<button class="link-button" data-row="${i}">${label(value)}</button>`;
  const compact = (s) =>
    `<span class="clip" title="${esc(s)}">${label(s)}</span>`;
  const dname = (id) => db.name(id);
  const vlanCell = (r) =>
    cell(r.vlan ? String(r.vlan) : "待核", r.scope || "管理域待核");
  function cells(r, i, kind) {
    if (kind === "physical" || kind === "spans") {
      const a = r.a,
        b = r.b,
        ends = [
          cell(open(a.name, i), a.port || "端口待核"),
          b ? cell(label(b.name), b.port || "端口待核") : "未配对",
        ];
      const optical = [a, b]
        .filter((t) => t?.optical)
        .map((t) => (t === a ? "本端" : "对端") + " RX " + dbm(t.opt.rx))
        .join(" · ");
      if (kind === "physical")
        return [
          ...ends,
          priority(r),
          cell(label(portState(a)), b ? portState(b) : ""),
          cell(label(mediaText(r)), optical),
          when(r.at),
        ];
      const vid = vlanNumber($("query").value);
      return [
        ...ends,
        cell(compact(span(r.common)), r.complete ? "" : "部分读取"),
        vid ? cell(label(tag(a.p, vid)), tag(b.p, vid)) : "选择链路核对",
        states[a.p.state] + " / " + states[b.p.state],
        priority(r),
      ];
    }
    if (kind === "domains") {
      const g = r.gateways[0];
      return [
        cell(open("VLAN " + r.vlan, i), r.scope),
        count(r.hosts),
        number(r.members),
        number(r.paired),
        g
          ? cell(
              label(g.address),
              [
                g.network,
                r.gateways.length > 1 ? "共 " + r.gateways.length + " 条" : "",
              ]
                .filter(Boolean)
                .join(" · "),
            )
          : "未取得",
      ];
    }
    if (kind === "hosts")
      return [
        cell(open(r.name || r.mac || r.ip || "终端", i), r.name ? r.mac : ""),
        label(r.ip),
        vlanCell(r),
        cell(label(r.apName || dname(r.deviceId)), r.ssid || r.port),
        label(r.source),
        when(r.seenAt),
      ];
    if (kind === "ports")
      return [
        cell(open(r.name, i), dname(r.deviceId)),
        label(r.pvid),
        compact(span(r.members)),
        compact(span(r.untag)),
        badge(
          r.egressComplete ? "完整" : "待核",
          r.egressComplete ? "good" : "warning",
        ),
        when(r.at),
      ];
    if (kind === "stp")
      return [
        cell(open(r.name || "桥端口 " + r.bridgePort, i), dname(r.deviceId)),
        cell(stpBadge(r), r.aggregate),
        r.root ? "是" : r.device.rootPort == null ? "待核" : "—",
        number(r.stpCost),
        label(r.device.rootId),
        cell(when(r.interfaceAt), when(r.at)),
      ];
    if (kind === "trees")
      return [
        cell(open(r.name, i), r.scope),
        r.live ? label(r.rootId) : "待更新",
        r.live ? label(rootPort(r)) : "—",
        r.live ? number(r.rootCost) : "—",
        r.live
          ? count(r.ports.filter((p) => p.stp != null)) + " / " + count(r.ports)
          : status(r.status),
        when(r.seenAt),
      ];
    if (kind === "gateways")
      return [
        open(r.address, i),
        label(r.network),
        vlanCell(r),
        label(r.interface),
        label(dname(r.deviceId)),
        when(r.seenAt),
      ];
    if (kind === "routes")
      return [
        open(r.destination, i),
        label(r.nextHop),
        label(r.interface),
        cell(label(r.source), "度量 " + number(r.metric)),
        cell(label(dname(r.deviceId)), r.scope),
        when(r.seenAt),
      ];
    return [
      open(r.name, i),
      label(status(r.status)),
      number(r.count),
      when(r.seenAt),
    ];
  }
  const kindFor = () =>
    tab === "physical"
      ? "physical"
      : tab === "stp" && mode !== "trees"
        ? "stp"
        : mode === "default"
          ? "routes"
          : mode;
  function choices(id, pairs, fallback) {
    const control = $(id),
      old = control.value;
    if (old && !pairs.some(([k]) => String(k) === old))
      pairs.push([old, fallback]);
    const html = options(pairs);
    if (control.innerHTML !== html) control.innerHTML = html;
    control.value = old;
  }
  function filters(group, rows) {
    const ids = new Set(),
      domains = new Set();
    for (const list of group)
      for (const r of list[2]) {
        if (r.scope) domains.add(r.scope);
        for (const id of r.ids || [r.deviceId || r.id])
          if (id && db.devices.has(id)) ids.add(id);
      }
    for (const id of ids)
      if (db.devices.get(id).scope) domains.add(db.devices.get(id).scope);
    choices(
      "domain",
      [["", "全部管理域"], ...[...domains].sort().map((d) => [d, d])],
      "原管理域缺测",
    );
    const domain = $("domain").value;
    const devices = [...ids]
      .filter((id) => !domain || db.devices.get(id).scope === domain)
      .sort((a, b) => byName.compare(dname(a), dname(b)));
    choices(
      "device",
      [["", "全部设备"], ...devices.map((id) => [id, dname(id)])],
      "原设备缺测",
    );
    const facets = [
      ...new Set(rows.map((r) => facet(mode, r)).filter(Boolean)),
    ].sort();
    choices(
      "scope",
      [["", "全部类别"], ...facets.map((x) => [x, x])],
      "原类别缺测",
    );
    $("scope").hidden = !facets.length && !$("scope").value;
  }
  const kpi = (key, name, value) =>
    `<button data-mode="${esc(key)}" aria-pressed="${key === mode}"><span>${esc(name)}</span><b>${number(value)}</b></button>`;
  let dataWarnings = [];
  function coverageText() {
    const total = db.coverage.length;
    const lines = [...dataWarnings];
    if (tab === "vlan" || tab === "stp") {
      if (tab === "stp") {
        const n = db.ports.filter((p) => p.memberHeld).length;
        if (n)
          lines.push(
            n + " 个成员口上报阻塞，但所属聚合口转发，不能据此判为备用线路",
          );
      }
      const withData = db.coverage.filter(
        (c) =>
          c.live &&
          c.ports.some((p) =>
            tab === "vlan" ? p.egress != null : p.stp != null,
          ),
      ).length;
      if (total && withData < total)
        lines.push(
          (tab === "stp" ? "基础 STP" : "VLAN 出口表") +
            "有可用记录 " +
            withData +
            " / " +
            total +
            " 台，其余 " +
            (total - withData) +
            " 台待核",
        );
      if (tab === "vlan" && db.ports.some((p) => p.live && !p.egressComplete))
        lines.push("成员表部分缺测，未列出的 VLAN 仍须核对");
    }
    if (tab === "l3") {
      const reports = db.paths.routeStatus || [],
        have = reports.filter((r) => r.count > 0).length;
      if (reports.length && have < reports.length)
        lines.push(
          "IPv4 路由表有记录 " +
            have +
            " / " +
            reports.length +
            " 台，其余设备未提供可用路由",
        );
    }
    $("notice").hidden = !lines.length;
    $("notice").textContent = lines.join(" · ");
  }
  function render(reset = false) {
    if (!db) return;
    coverageText();
    if (reset) {
      page = 0;
      $("list").scrollTop = 0;
    }
    if (tab === "policy") return policyPanel();
    const group = sets(db, tab);
    const selected = group.find(([id]) => id === mode) || group[0];
    mode = selected[0];
    const raw = selected[2],
      kind = kindFor();
    filters(group, raw);
    const query = currentQuery();
    const items = select(db, mode, raw, query);
    const missing =
      failed.includes("paths") ||
      (tab === "physical" && failed.includes("native")) ||
      (["vlan", "stp"].includes(tab) && !db.coverage.some((c) => c.live));
    $("totals").innerHTML = group
      .map(([k, v, rows]) =>
        kpi(k, v, missing && !rows.length ? null : rows.length),
      )
      .join("");
    $("heading").textContent = selected[1];
    $("count").textContent = count(items) + " / " + count(raw) + " 条";
    $("method").textContent =
      mode === "hosts"
        ? "每条记录保留来源与观测时间。同一终端可能出现多次，单轮学习和登记外设仅提供接入方向线索。"
        : tabs[tab][1];
    const labels = columns[kind];
    $("columns").innerHTML =
      `<tr>${labels.map((t) => "<th>" + t + "</th>").join("")}</tr>`;
    const pages = Math.max(1, Math.ceil(items.length / limit));
    page = Math.min(pages - 1, Math.max(0, page));
    visible = items.slice(page * limit, (page + 1) * limit);
    const empty = raw.length
      ? "没有符合条件的记录。请核对筛选条件。"
      : "本轮没有可展示的记录，请查看采集覆盖。";
    $("rows").innerHTML =
      visible
        .map(
          (r, i) =>
            `<tr>${cells(r, i, kind)
              .map((v, j) => `<td data-label="${labels[j]}">${v}</td>`)
              .join("")}</tr>`,
        )
        .join("") ||
      `<tr><td colspan="${labels.length}" class="empty">${empty}</td></tr>`;
    $("pages").textContent = page + 1 + " / " + pages;
    $("prev").disabled = page === 0;
    $("next").disabled = page >= pages - 1;
  }
  function modal(title, body) {
    $("detailTitle").textContent = title;
    $("detailBody").innerHTML = body;
    if (!$("detail").open) $("detail").showModal();
    $("detail").scrollTop = 0;
  }
  function jump(name, to, selection, q = "", domain = "", device = "") {
    return `<button data-jump="${to}" data-selection="${selection}" data-query="${esc(q)}" data-domain="${esc(domain)}" data-device="${esc(device)}">${esc(name)} →</button>`;
  }
  const useAddress = (ip) =>
    M.ip(ip) ? `<button data-use="${esc(ip)}">用作策略源地址 →</button>` : "";
  const actions = (content) => `<div class="path-actions">${content}</div>`;
  const evidenceList = (title, rows, fn) =>
    `<h3>${title} · ${count(rows)}</h3>` +
    (rows.length
      ? `<ul>${rows
          .slice(0, 10)
          .map((r) => "<li>" + fn(r) + "</li>")
          .join("")}</ul>` +
        (rows.length > 10
          ? '<p class="note">仅列前 10 条，可进入对应清单查看全部记录。</p>'
          : "")
      : '<p class="note">没有可核实的记录。</p>');
  const dbm = (v) => (finite(v) ? v + " dBm" : "待核");
  function sideDetail(t, vid) {
    const p = t.p;
    return (
      `<h3>${label(t.name)} · ${label(t.port)}</h3>` +
      facts([
        ["管理地址", t.device?.address],
        ["端口观测", when(t.at)],
        ["状态与速率", portState(t)],
        ["所属聚合", t.aggregate || "待核"],
        ["光功率 RX / TX", dbm(t.opt?.rx) + " / " + dbm(t.opt?.tx)],
        ["光功率观测", t.opt ? when(t.optAt) : "待核"],
        ["出口 VLAN", span(p?.members)],
        ["不带标签", span(p?.untag)],
        ["PVID", p?.live ? p.pvid : null],
        ["当前判读", states[p?.state] || states[currentState(t.sample, null)]],
        ["基础 STP 原值", p?.stp || "待核"],
        ["STP 与成员表时间", when(p?.at)],
        ...(vid ? [["VLAN " + vid, tag(p, vid)]] : []),
      ])
    );
  }
  function portDetail(p) {
    const id = p.deviceId;
    modal(
      dname(id) + " · " + (p.name || "桥端口 " + p.bridgePort),
      stpBadge(p) +
        facts([
          ["桥端口 / ifIndex", p.bridgePort + " / " + p.index],
          ["端口开销", p.stpCost],
          ["所属管理域", p.scope],
          ["接口观测时间", when(p.interfaceAt)],
          ["所属聚合", p.aggregate || "待核"],
          ["聚合口状态", states[p.aggregateState] || "待核"],
          [
            "接口管理 / 运行原值",
            (p.sample?.admin ?? "—") + " / " + (p.sample?.oper ?? "—"),
          ],
          ["基础 STP 原值", p.stp || "待核"],
          ["STP 与成员表时间", when(p.at)],
          ["根桥标识", p.device.rootId],
          ["根端口", rootPort(p.device)],
          ["根路径开销", p.device.rootCost],
          ["PVID", p.pvid],
          ["出口 VLAN", span(p.members)],
          ["不带标签", span(p.untag)],
          ["出口表", p.egressComplete ? "完整" : "部分读取或缺测"],
          ["标签表", p.untaggedComplete ? "完整" : "部分读取或缺测"],
        ]) +
        actions(
          jump("核对邻居", "physical", "all", p.name, p.scope, id) +
            jump("查看设备根桥", "stp", "trees", "", p.scope, id),
        ),
    );
  }
  function inspect(r) {
    const kind = kindFor();
    const vid = vlanNumber($("query").value);
    if (kind === "physical" || kind === "spans") {
      const a = r.a,
        b = r.b;
      modal(
        a.name + (b ? " ↔ " + b.name : " · 光口"),
        priority(r) +
          " " +
          label(mediaText(r)) +
          facts([
            ["连接记录", when(r.at)],
            ["管理域", r.scope],
            ["双端出口成员", span(r.common)],
            [
              "证据范围",
              r.reason ||
                (r.complete
                  ? "两端均有完整出口表"
                  : "部分读取，未出现的 VLAN 待核"),
            ],
            ["线路说明", r.fixed?.feature || r.fixed?.note],
            [
              "来源",
              r.confirmed
                ? "已现场核对"
                : r.current.length
                  ? "LLDP"
                  : r.standalone
                    ? "光模块表"
                    : "历史或草案",
            ],
          ]) +
          sideDetail(a, vid) +
          (b ? sideDetail(b, vid) : "") +
          actions(
            jump("本端 STP", "stp", "states", a.port, r.scope, a.id) +
              jump("本端 VLAN", "vlan", "ports", a.port, r.scope, a.id) +
              '<a href="dashboard.html#topology">打开拓扑 →</a>',
          ),
      );
      return;
    }
    if (kind === "ports" || kind === "stp") return portDetail(r);
    if (kind === "domains") {
      const q = "VLAN " + r.vlan;
      const links = db.links.filter(
        (l) => l.scope === r.scope && has(l.common, r.vlan),
      );
      modal(
        q + " · " + r.scope,
        '<p class="note">以下覆盖本管理域的全部观测。同一 MAC 可有多条记录，互通性和物理接入口需另行核实。</p>' +
          actions(
            jump("终端记录", "vlan", "hosts", q, r.scope) +
              jump("双端成员", "vlan", "spans", q, r.scope) +
              jump("端口成员", "vlan", "ports", q, r.scope) +
              jump("三层接口", "l3", "gateways", q, r.scope),
          ) +
          evidenceList("终端记录", r.hosts, (h) =>
            cell(
              label(h.name || h.mac || h.ip),
              [h.ip, h.source, h.apName || h.port, when(h.seenAt)]
                .filter(Boolean)
                .join(" · "),
            ),
          ) +
          evidenceList(
            "双端成员链路",
            links,
            (l) =>
              label(
                l.a.name + " " + l.a.port + " ↔ " + l.b.name + " " + l.b.port,
              ) + cell("", tag(l.a.p, r.vlan) + " / " + tag(l.b.p, r.vlan)),
          ) +
          evidenceList("三层接口", r.gateways, (g) =>
            cell(
              label(g.address),
              [dname(g.deviceId), g.interface, g.network].join(" · "),
            ),
          ),
      );
      return;
    }
    if (kind === "hosts") {
      const exact = r.mac || r.ip || r.name;
      modal(
        r.name || r.mac || r.ip || "终端记录",
        facts([
          ["MAC", r.mac],
          ["IP", r.ip],
          ["VLAN", r.vlan],
          ["管理域", r.scope],
          ["设备", dname(r.deviceId)],
          ["端口", r.port],
          ["接入点", r.apName],
          ["SSID", r.ssid],
          ["证据", r.source],
          ["观测时间", when(r.seenAt)],
        ]) +
          actions(
            (valid(r.vlan) && r.scope
              ? jump(
                  "同域 VLAN 记录",
                  "vlan",
                  "hosts",
                  "VLAN " + r.vlan,
                  r.scope,
                )
              : "") +
              (exact
                ? `<a href="other-devices.html?q=${encodeURIComponent(exact)}">终端定位 →</a>`
                : "") +
              useAddress(r.ip),
          ),
      );
      return;
    }
    if (kind === "trees") return showCoverage(r);
    if (kind === "status")
      return modal(
        r.name + " · 路由表",
        facts([
          ["状态", status(r.status)],
          ["记录数", r.count],
          ["观测时间", when(r.seenAt)],
        ]) + actions(jump("路由记录", "l3", "routes", "", "", r.id)),
      );
    const gateway = kind === "gateways";
    modal(
      (r.address || r.destination) + " · " + dname(r.deviceId),
      facts([
        ["管理域", r.scope],
        ["观测时间", when(r.seenAt)],
        ["接口", r.interface],
        ...(gateway
          ? [
              ["VLAN", r.vlan],
              ["地址", r.address],
              ["网段", r.network],
            ]
          : [
              ["目标前缀", r.destination],
              ["下一跳", r.nextHop],
              ["来源", r.source],
              ["度量", r.metric],
            ]),
      ]) +
        '<p class="note">' +
        tabs.l3[1] +
        "</p>" +
        actions(
          (gateway && r.scope && r.vlan
            ? jump("核对 VLAN", "vlan", "domains", "VLAN " + r.vlan, r.scope)
            : "") +
            jump("设备路由", "l3", "routes", "", "", r.deviceId) +
            jump("设备物理连接", "physical", "all", "", "", r.deviceId),
        ),
    );
  }

  const parts = {
    bridge: "桥端口映射",
    pvid: "PVID",
    egress: "出口成员",
    untagged: "不带标签",
    stp: "STP 状态",
    stpCost: "端口开销",
    rootId: "根桥标识",
    rootPort: "根端口",
    rootCost: "根路径开销",
  };
  function showCoverage(r) {
    if (r) {
      const q = r.quality || {};
      modal(
        r.name + " · 采集覆盖",
        badge(
          r.live ? status(r.status) : "待更新",
          r.live && r.status === "complete" ? "good" : "warning",
        ) +
          facts([
            ["管理域", r.scope],
            ["管理地址", r.address],
            ["设备型号", r.model],
            ["观测时间", when(r.seenAt)],
            ["根桥标识", r.live ? r.rootId : null],
            ["根端口", r.live ? rootPort(r) : null],
            ["根路径开销", r.live ? r.rootCost : null],
            ["已映射端口", r.ports.length],
            ["VLAN 范围", span(r.vlanSet)],
            ...Object.entries(parts).map(([k, title]) => [title, status(q[k])]),
          ]) +
          actions(
            jump("物理连接", "physical", "all", "", r.scope, r.id) +
              jump("端口成员", "vlan", "ports", "", r.scope, r.id) +
              jump("端口状态", "stp", "states", "", r.scope, r.id),
          ),
      );
      return;
    }
    const list = db.coverage;
    modal(
      "采集覆盖 · " + count(list) + " 台",
      '<p class="note">逐台核对端口、VLAN 和基础生成树。65 分钟前的采样仅保留原时间。部分读取仍可提供已观测到的成员记录。</p>' +
        (list
          .map(
            (
              c,
            ) => `<button data-cover="${esc(c.id)}" class="coverage-row"><span>${label(c.name)}${cell("", c.scope)}</span>
        <span>${badge(status(c.status), c.live && c.status === "complete" ? "good" : "warning")}${cell("", when(c.seenAt))}</span></button>`,
          )
          .join("") || "尚无设备回执。"),
    );
  }
  function clearResult() {
    policyToken++;
    checked = null;
    $("check").disabled = false;
    $("service").disabled = $("protocol").value === "icmp";
    if ($("service").disabled) $("service").value = "";
    $("verdict").innerHTML = "";
    if (db && tab === "policy") policyPanel();
  }
  function policyPanel() {
    const p = db.policy;
    const icmp = db.paths.icmp;
    $("icmp").innerHTML = `<div><b>服务器 → AP · 已保存的 ICMP 观测</b>
      ${icmp ? `<span>${label(icmp.source)} 发起 · ${number(icmp.replies)} / ${number(icmp.targets)} 台首轮收到回应 · 复测仍丢包 ${number(icmp.repeated)} 台 · ${when(icmp.endedAt)}</span>` : "<span>暂无实测回执</span>"}
      <small>仅反映当时的 ICMP 应答，无法据此判断业务端口或策略。</small></div>
      <div>${example(icmp) ? `<button id="useExample" type="button">填入 ${label(icmp.exampleName || icmp.example)} 的条件</button>` : ""}<a href="ap-check.html">查看 AP 实测 →</a></div>`;
    const receipts = db.paths.management || [];
    if (receipts.length) {
      const options = receipts
        .map(
          (v, i) =>
            '<option value="' +
            i +
            '">' +
            label(v.name) +
            " · " +
            label(v.destination) +
            "</option>",
        )
        .join("");
      $("icmp").insertAdjacentHTML(
        "beforeend",
        '<div class="path-management"><b>管理服务 · SNMP</b> <span>' +
          receipts.length +
          ' 台近期返回有效应答</span><select id="snmpDevice" aria-label="有应答的管理设备">' +
          options +
          '</select><button type="button" id="useManagement">填入 UDP 161 条件</button></div>',
      );
    }
    const info = [
      ["已登记规则", p?.rules],
      ["有效规则", p?.activeRules],
      ["人工记录", p?.confirmations],
      ["有效人工记录", p?.activeConfirmations],
    ];
    $("totals").innerHTML = info
      .map(
        ([title, value]) =>
          `<div><span>${title}</span><b>${p?.valid ? number(value) : "—"}</b></div>`,
      )
      .join("");
    $("services").innerHTML = options((p?.services || []).map((s) => [s, s]));
    if (!checked) {
      $("verdict").innerHTML =
        `<p>${badge("策略待核", "warning")} ${esc(p?.reason || "尚未取得策略清单摘要")}。请填写源地址、目标地址和业务条件核对。</p>`;
      return;
    }
    const { result: r, query: q, at } = checked;
    const ping = q.protocol === "icmp" ? r.ping : null;
    const { rule, confirmed, conflict } = policyStatus(r);
    const ruleLabel = {
      allow: "规则允许",
      deny: "规则拒绝",
      unknown: "规则待核",
    };
    const testLabel = {
      reachable: "曾确认可达",
      unreachable: "曾确认不可达",
      unknown: "可达性待核",
    };
    const verdict = (value, labels, why, e, id) => {
      const expired =
        value === "unknown" &&
        e?.expiresAt &&
        Date.parse(e.expiresAt) <= Date.now();
      return `<article>${badge(labels[value], value === "unknown" ? "warning" : value === "deny" || value === "unreachable" ? "danger" : "good")}
        <p>${esc(expired ? "依据已到期，请重新核对。" : why)}</p>${
          e?.evidence
            ? facts([
                ["编号", id],
                ["依据", e.evidence],
                ["观测", when(e.observedAt)],
                ["有效至", when(e.expiresAt)],
              ])
            : ""
        }</article>`;
    };
    $("verdict").innerHTML =
      `<h3>${esc(q.source)} → ${esc(q.destination)} · ${esc(q.protocol.toUpperCase())} ${q.port || ""} ${esc(q.service)} </h3>
      <p class="note">判读时间 ${when(at)}，策略与人工记录分别显示。</p>
      ${conflict ? '<p class="status warn">策略与人工确认的结论不一致，请核对适用范围、顺序和观测时间。</p>' : ""}
      <div class="verdict-grid">${verdict(rule, ruleLabel, r.reason, r, r.ruleId)}
      ${verdict(confirmed, testLabel, r.confirmationReason, r.confirmation, r.confirmation?.id)}</div>
      ${r.management ? "<h3>已记录 SNMP 管理应答 · " + label(r.management.name) + '</h3><p class="note">' + when(r.management.at) + " · UDP 161，仅说明服务器在该时刻收到此设备相应服务的有效应答。</p>" : ""}
      ${
        ping
          ? `<h3>已保存的 ICMP 观测 · ${label(ping.name)}</h3><p class="note">${when(ping.at)} · 仅对应以上源地址和目标地址。</p>
        ${facts([
          ["小包", echoSummary(ping.smallSent, ping.smallMiss)],
          ["大包", echoSummary(ping.largeSent, ping.largeMiss)],
          ...(ping.reAt
            ? [
                ["复测时间", when(ping.reAt)],
                ["复测小包", echoSummary(ping.reSmallSent, ping.reSmallMiss)],
                ["复测大包", echoSummary(ping.reLargeSent, ping.reLargeMiss)],
              ]
            : []),
        ])}`
          : ""
      }`;
  }
  $("icmp").onclick = (e) => {
    if (e.target.closest("#useManagement")) {
      const v = db.paths.management[Number($("snmpDevice").value)];
      if (!v) return;
      $("policyForm").reset();
      for (const k of ["source", "destination"]) $(k).value = v[k];
      $("protocol").value = "udp";
      $("service").value = "161";
      $("business").value = "SNMP";
      clearResult();
      $("check").focus();
      return;
    }
    if (!e.target.closest("#useExample")) return;
    const q = example(db?.paths.icmp);
    if (!q) return;
    $("policyForm").reset();
    for (const k of ["source", "destination", "protocol"]) $(k).value = q[k];
    clearResult();
    $("check").focus();
  };
  $("policyForm").onsubmit = async (e) => {
    e.preventDefault();
    const token = ++policyToken;
    checked = null;
    let query;
    try {
      query = policyQuery({
        source: $("source").value,
        destination: $("destination").value,
        protocol: $("protocol").value,
        port: $("service").value,
        service: $("business").value,
      });
    } catch (err) {
      $("verdict").textContent = err.message;
      return;
    }
    $("check").disabled = true;
    $("verdict").textContent = "正在核对登记记录…";
    try {
      const res = await fetch("api/path-policy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(query),
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) throw Error();
      const result = await res.json();
      if (token !== policyToken) return;
      checked = { query, result, at: new Date().toISOString() };
      policyPanel();
    } catch {
      if (token === policyToken)
        $("verdict").textContent = "策略回执未取得，规则与业务可达性均待核。";
    } finally {
      if (token === policyToken) $("check").disabled = false;
    }
  };
  $("policyForm").oninput = clearResult;
  $("clearPolicy").onclick = () => {
    $("policyForm").reset();
    clearResult();
  };
  function route() {
    const next = location.hash.slice(1);
    tab = Object.hasOwn(tabs, next) ? next : "physical";
    const pending = active?.tab === tab ? active : null;
    active = null;
    mode = pending?.mode || initial[tab] || "policy";
    if ($("detail").open) $("detail").close();
    for (const a of document.querySelectorAll(".path-tabs a")) {
      if (a.hash === "#" + tab) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    }
    $("catalog").hidden = document.querySelector(".path-filters").hidden =
      tab === "policy";
    $("icmp").hidden = $("policyForm").hidden = tab !== "policy";
    $("scope").value = "";
    document.title = tabs[tab][0] + " · 网络路径";
    if (pending) {
      $("query").value = pending.q;
      for (const id of ["domain", "device"]) {
        const v = pending[id] || "";
        $(id).innerHTML = options([
          ["", "全部"],
          [v, v],
        ]);
        $(id).value = v;
      }
      if (tab === "policy") {
        $("source").value = pending.ip;
        clearResult();
      }
    } else {
      $("device").value = "";
      $("domain").value = "";
    }
    render(true);
  }
  $("detailBody").onclick = (e) => {
    const button = e.target.closest("button");
    if (!button || !db) return;
    const d = button.dataset;
    if (d.cover != null)
      return showCoverage(db.coverage.find((c) => c.id === d.cover));
    if (!d.jump && !d.use) return;
    active = {
      tab: d.jump || "policy",
      mode: d.selection,
      q: d.query || "",
      domain: d.domain,
      device: d.device,
      ip: d.use,
    };
    if (tab === active.tab) route();
    else location.hash = active.tab;
  };
  $("rows").onclick = (e) => {
    const i = e.target.closest("[data-row]")?.dataset.row;
    if (i != null && visible[i]) inspect(visible[i]);
  };
  $("totals").onclick = (e) => {
    const k = e.target.closest("[data-mode]")?.dataset.mode;
    if (!k) return;
    mode = k;
    $("scope").value = "";
    render(true);
  };
  $("close").onclick = () => $("detail").close();
  $("coverage").onclick = () => showCoverage();
  $("query").oninput = () => render(true);
  for (const id of ["domain", "device", "scope"])
    $(id).onchange = () => {
      if (id === "domain") $("device").value = "";
      render(true);
    };
  $("reset").onclick = () => {
    for (const id of ["domain", "device", "query", "scope"]) $(id).value = "";
    render(true);
  };
  function turn(n) {
    page += n;
    render();
    $("list").scrollTop = 0;
    if ($("list").getBoundingClientRect().top < 0)
      $("list").scrollIntoView({ block: "start" });
  }
  $("prev").onclick = () => turn(-1);
  $("next").onclick = () => turn(1);
  const feeds = [
    ["paths", "api/paths", "路径证据"],
    ["native", "data/relations/other-devices.json", "邻居发现"],
    ["graph", "api/topology", "固定拓扑"],
    ["summary", "api/summary", "接口指标"],
    ["quick", "api/fast", "聚合方向证据"],
  ];
  async function refresh() {
    if (busy) return;
    busy = true;
    $("refresh").disabled = true;
    try {
      const read = await M.feeds();
      const results = await Promise.allSettled(
        feeds.map(([, path]) => read(path)),
      );
      const data = {};
      failed = [];
      feeds.forEach(([id], i) => {
        if (results[i].status === "fulfilled" && results[i].value)
          data[id] = results[i].value;
        else failed.push(id);
      });
      db = build(data);
      dataWarnings = [
        failed.length
          ? "未取得" +
            feeds
              .filter(([id]) => failed.includes(id))
              .map((x) => x[2])
              .join("、")
          : "",
        data.native && !fresh(data.native.finishedAt, 65)
          ? "邻居记录待更新"
          : "",
      ].filter(Boolean);
      $("updated").textContent = "汇总 " + when(data.paths?.generatedAt);
      render();
    } catch {
      $("notice").hidden = false;
      dataWarnings = ["读取或解析失败，当前状态待核。"];
      $("updated").textContent = "刷新失败";
      db = build({});
      render();
    } finally {
      busy = false;
      $("refresh").disabled = false;
    }
  }
  $("refresh").onclick = refresh;
  window.addEventListener("hashchange", route);
  const poll = () => {
    if (!document.hidden) void refresh();
  };
  document.addEventListener("visibilitychange", poll);
  setInterval(poll, 60000);
  route();
  void refresh();
})(typeof window === "object" ? window : globalThis);
