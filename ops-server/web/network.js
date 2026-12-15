(function () {
  "use strict";
  const $ = (id) => document.getElementById(id),
    M = OpsModel,
    N = OpsNetwork;
  const esc = (x) =>
    String(x ?? "—").replace(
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
  const date = (v) => (v ? String(v).replace("T", " ").slice(0, 19) : "未取得");
  const hh = (v) => (v ? date(v).slice(11) : "—");
  const dec = (v) => (v != null ? Number(v).toFixed(2) : "—");
  const badge = (t, c = "") =>
    '<span class="badge ' + c + '">' + esc(t) + "</span>";
  const small = (v) => (v ? "<small>" + esc(v) + "</small>" : "");
  const lead = (title, sub = "") =>
    "<strong>" + esc(title) + "</strong>" + small(sub);
  const list = (arr, max = 3) =>
    arr.length
      ? arr.slice(0, max).map(esc).join("、") +
        (arr.length > max ? " 等 " + arr.length + " 项" : "")
      : "—";
  const cell = (content) => "<td>" + content + "</td>";
  const numeric = (a, b) =>
    String(a || "").localeCompare(String(b || ""), "zh-CN", { numeric: true });
  const quality = {
    complete: "读取完成",
    partial: "部分取得",
    unavailable: "未取得",
    deferred: "已让行",
    limited: "达到上限",
    "empty-or-unsupported": "空表或不支持",
    "no-keys": "缺少目标身份",
  };
  const tips = {
    sfpRecvError: "光模块接收异常",
    sfpBothError: "光模块收发异常",
    sfpSendError: "光模块发送异常",
    sensorError: "传感器异常",
    fanError: "风扇异常",
    psuError: "电源异常",
  };
  const titles = {
    logical: [
      "逻辑网络",
      "核对 VLAN、网段和终端所处的网络",
      "查 VLAN、IP、网段、SSID、AP 或设备名",
    ],
    assets: [
      "资产视图",
      "按位置与用途查看登记和在用设备",
      "查名称、地址、角色、型号、位置或备注",
    ],
    coverage: [
      "采集覆盖",
      "区分读取进度、目标范围和有效字段",
      "查设备、型号、缺失字段或接口",
    ],
  };
  let source = {},
    db = null,
    view = "logical",
    busy = false,
    page = 0,
    current = [],
    failures = [];
  const limit = 18;
  function options(id, all, values, keep) {
    const previous = keep ? $(id).value : null;
    const choices = [...new Set(values.filter(Boolean))].sort(numeric);
    $(id).innerHTML =
      '<option value="">' +
      all +
      "</option>" +
      choices.map((x) => "<option>" + esc(x) + "</option>").join("");
    if (choices.includes(previous)) $(id).value = previous;
  }
  function filters(keep = false) {
    const prior = keep ? $("mode").value : "";
    const [title, subtitle, placeholder] = titles[view];
    $("title").textContent = title;
    document.title = title + " · 校园网络";
    $("subtitle").textContent = subtitle;
    $("query").placeholder = placeholder;
    const modes = {
      logical: [
        "重点 VLAN",
        "三层接口",
        "无线关联",
        "登记外设学习",
        "全部 VLAN",
      ],
      assets: [
        "基础设备",
        "交换机",
        "控制器",
        "无线 AP",
        "登记外设",
        "全部对象",
      ],
      coverage: [
        "全部来源",
        "读取不全",
        "需核实光功率",
        "光模块无有效读数",
        "范围外",
        "默认桥接表",
      ],
    };
    $("mode").innerHTML = modes[view]
      .map((x) => "<option>" + x + "</option>")
      .join("");
    if (modes[view].includes(prior)) $("mode").value = prior;
    $("regionBox").hidden = view === "logical";
    $("facetName").textContent = view === "logical" ? "SSID" : "型号";
    const items = view === "assets" ? db.assets : db.diagnostics;
    options(
      "facet",
      view === "logical" ? "全部 SSID" : "全部型号",
      view === "logical"
        ? db.vlans.flatMap((v) => [...v.ssids])
        : items.map((d) => d.model),
      keep,
    );
    options(
      "region",
      "全部区域",
      items.map((d) => d.area),
      keep,
    );
  }
  function tile(title, value, hint) {
    return (
      '<div class="metric"><span class="metric-label">' +
      esc(title) +
      '</span><b class="metric-value">' +
      esc(value) +
      "</b>" +
      small(hint) +
      "</div>"
    );
  }
  const flags = (a) => [
    ...new Set(a.alerts.map((x) => tips[x.value] || x.value)),
  ];
  function state(a) {
    return badge(
      a.state,
      a.state === "在线" || a.state === "已应答"
        ? "good"
        : a.state === "不可达"
          ? "danger"
          : "warning",
    );
  }
  const fInfo = (a) => a.sourceInfo?.fdbCoverage || {};
  const fCurrent = (a) => db.live && M.fresh(a.sourceInfo?.fdbAt, 65);
  function fLabel(a) {
    const x = fInfo(a);
    if (!fCurrent(a)) return "待更新";
    if (a.sourceInfo.fdb !== "complete")
      return quality[a.sourceInfo.fdb] || "待核实";
    if (!x.targets) return "未记录范围";
    if (x.outsideVlan === x.targets) return "目标 VLAN 不在本机";
    if (x.vlanStatus === "empty-or-unsupported")
      return a.detail.kind === "aruba-ac" && !x.hits
        ? "未见桥接证据"
        : "仅默认桥接表";
    return x.hits ? "命中 " + x.hits + " 个目标" : "已查未命中";
  }

  function matrix() {
    $("matrix").hidden = view !== "coverage";
    if (view !== "coverage") return;
    const groups = new Map();
    for (const a of db.diagnostics) {
      const key = a.detail.kind === "aruba-ac" ? a.source : a.model || "未登记";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(a);
    }
    const has = (a, names) =>
      Object.values(a.detail.tables || {}).some((t) =>
        names.some((k) => t.fields?.[k] > 0),
      );
    const fields = [
      (a) =>
        has(a, [
          "hpSwitchCpuStat",
          "hh3cEntityExtCpuUsage",
          "wlsxSysExtCpuUsedPercent",
          "sysExtProcessorLoad",
        ]),
      (a) => a.detail.memoryCount > 0,
      (a) => a.detail.temperatureCount > 0,
      (a) =>
        has(a, [
          "pethMainPseConsumptionPower",
          "hpicfPoePethPsePortActualPower",
          "pethPsePortDetectionStatus",
        ]),
      (a) => N.optics(a).some((o) => !o.invalid),
      (a) => has(a, ["dot3adAggPortAttachedAggID"]),
      (a) => has(a, ["dot3StatsFCSErrors"]),
      (a) => has(a, ["hh3cStackMemberID"]),
    ];
    $("matrixBody").innerHTML = [...groups.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(
        ([k, ds]) =>
          "<tr>" +
          cell(esc(k)) +
          cell(ds.length) +
          fields
            .map((check) => cell(ds.filter((a) => a.fresh && check(a)).length))
            .join("") +
          "</tr>",
      )
      .join("");
  }
  function render() {
    if (!db) return;
    matrix();
    const q = M.norm($("query").value),
      mode = $("mode").value,
      facet = $("facet").value,
      area = $("region").value;
    const search = (arr) => !q || arr.some((v) => M.norm(v).includes(q));
    const match = (a) =>
      (!facet || a.model === facet) && (!area || a.area === area);
    let heads, items, content, stats, note;
    if (view === "logical") {
      const accepts = {
        "重点 VLAN": (r) => q || facet || r.active,
        三层接口: (r) => r.networks.length,
        无线关联: (r) => r.stations.length,
        登记外设学习: (r) => r.wires.length,
        "全部 VLAN": () => true,
      };
      items = db.vlans.filter(
        (r) =>
          accepts[mode](r) &&
          (!facet || r.ssids.has(facet)) &&
          (q && /^\d{1,4}$/.test(q)
            ? r.vid === Number(q)
            : search([
                r.vid,
                r.scope,
                ...r.ssids,
                ...r.members.map((a) => a.name),
                ...r.stations.flatMap((s) => [s.apName, s.ip, s.mac]),
                ...r.networks.flatMap((n) => [n.address, n.network, n.name]),
              ]) || r.networks.some((n) => N.contains(n.network, q))),
      );
      items.sort(
        (a, b) =>
          b.stations.length - a.stations.length ||
          b.networks.length - a.networks.length ||
          b.wires.length - a.wires.length ||
          a.vid - b.vid,
      );
      heads = [
        "VLAN",
        "三层网段",
        "网关候选 · 接口地址",
        "映射设备",
        "SSID",
        "无线关联",
        "登记外设可见",
      ];
      content = (r) => [
        lead("VLAN " + r.vid, r.scope === "default" ? "" : r.scope),
        list(r.networks.map((n) => n.network).filter(Boolean), 2),
        r.networks.length
          ? list(
              r.networks.map((n) =>
                n.address?.startsWith("169.254.")
                  ? "链路本地，网关未核实"
                  : n.address,
              ),
              2,
            ) + small(r.networks[0].name + " · " + r.networks[0].interface)
          : "未核实",
        r.members.length || "—",
        list([...r.ssids], 2),
        r.stations.length || "—",
        r.targets.size || "—",
      ];
      stats = [
        [
          "三层 VLAN",
          db.live ? db.vlans.filter((v) => v.networks.length).length : "—",
          "有接口证据",
        ],
        [
          "无线 VLAN",
          db.vlans.filter((v) => v.stations.length).length,
          "关联表",
        ],
        [
          "当前关联",
          db.vlans.reduce((s, v) => s + v.stations.length, 0),
          "含 VLAN 的记录",
        ],
        ["全部编号", db.vlans.length, "含批量映射"],
      ];
      note =
        "默认只列有三层接口、无线关联或登记外设学习证据的 VLAN。搜索会包含仅有映射的编号。三层接口地址是候选网关，不能证明终端配置。映射设备数不代表端口放行范围。";
    } else if (view === "assets") {
      items = db.assets.filter(
        (a) =>
          match(a) &&
          (mode === "全部对象" ||
            (mode === "基础设备" && a.detail) ||
            mode === a.kind) &&
          search([
            a.name,
            a.source,
            a.address,
            a.mac,
            a.kind,
            a.role,
            a.model,
            a.area,
            a.note,
            ...flags(a),
          ]),
      );
      items.sort(
        (a, b) =>
          Number(b.state === "不可达") - Number(a.state === "不可达") ||
          b.alerts.length - a.alerts.length ||
          numeric(a.area, b.area) ||
          numeric(a.name, b.name),
      );
      heads = [
        "资产 / 地址",
        "位置 / 分组",
        "类型 / 用途",
        "型号",
        "观察状态",
        "端口或关联",
        "健康提示",
        "观测时间",
      ];
      content = (a) => [
        lead(a.name, a.address || a.mac),
        esc(a.area || a.group || "未登记"),
        lead(a.kind, a.role === a.kind ? "" : a.role),
        esc(a.model || "—"),
        state(a),
        a.kind === "无线 AP"
          ? esc(a.clients != null ? a.clients + " 条关联" : "—")
          : esc(a.ports != null ? a.ports + " 口活跃" : "—"),
        a.alerts.length ? badge(flags(a).join("、"), "warning") : "—",
        esc(hh(a.at)),
      ];
      stats = ["交换机", "控制器", "登记外设", "无线 AP"].map((k) => [
        k,
        db.assets.filter((a) => a.kind === k).length,
        k === "无线 AP" ? "含留存记录" : "登记数",
      ]);
      note =
        "位置取自已保存的拓扑、台账或 AP 位置字段，AP 分组另列。在线表示管理应答或控制器报告在线。发现的未登记邻居不并入登记资产。";
    } else {
      const incomplete = (a) =>
        !a.fresh ||
        a.detail.status !== "complete" ||
        !fCurrent(a) ||
        a.sourceInfo.fdb !== "complete";
      const check = (a) => a.fresh && N.optics(a).some((o) => o.low || o.high);
      const modeMatch = {
        全部来源: () => true,
        读取不全: incomplete,
        需核实光功率: check,
        光模块无有效读数: (a) => a.fresh && N.optics(a).some((o) => o.invalid),
        范围外: (a) => fCurrent(a) && fInfo(a).outsideVlan > 0,
        默认桥接表: (a) =>
          fCurrent(a) && fInfo(a).vlanStatus === "empty-or-unsupported",
      };
      items = db.diagnostics.filter(
        (a) =>
          match(a) &&
          modeMatch[mode](a) &&
          search([
            a.name,
            a.source,
            a.model,
            a.address,
            a.role,
            ...N.issues(a),
            ...N.optics(a).map((o) => o.port),
          ]),
      );
      items.sort(
        (a, b) =>
          Number(incomplete(b)) - Number(incomplete(a)) ||
          Number(check(b)) - Number(check(a)) ||
          numeric(a.name, b.name),
      );
      heads = [
        "观察设备 / 型号",
        "详细读取",
        "光功率有效 / 表行",
        "LLDP",
        "VLAN 映射",
        "登记目标核对",
        "证据时间",
      ];
      const fields = (a) => {
        const f = fInfo(a),
          os = N.optics(a),
          s = a.sourceInfo;
        return [
          lead(a.name, a.model),
          badge(
            a.fresh ? quality[a.detail.status] : "待更新",
            a.fresh && a.detail.status === "complete" ? "good" : "warning",
          ) +
            small(
              a.detail.coverage
                ? a.detail.coverage.readTables +
                    "/" +
                    a.detail.coverage.expectedTables +
                    " 张表"
                : "",
            ),
          os.length && a.fresh
            ? os.filter((o) => !o.invalid).length +
              " / " +
              os.length +
              (check(a) ? small("运行口超出参考范围") : "")
            : "—",
          esc(db.live ? quality[s.lldp] : "待更新"),
          fCurrent(a) ? esc(f.vlanRows || "—") : "—",
          badge(
            fLabel(a),
            fCurrent(a) && s.fdb === "complete" ? "info" : "warning",
          ),
          esc(hh(a.detail.seenAt)) + small("关系 " + hh(s.fdbAt)),
        ];
      };
      content = fields;
      const ds = db.diagnostics;
      stats = [
        [
          "详细读取",
          source.coverage
            ? ds.filter((d) => d.fresh && d.detail.status === "complete")
                .length +
              "/" +
              ds.length
            : "—",
          "台",
        ],
        [
          "来源未完成",
          db.live ? (source.native?.coverage?.sourcesIncomplete ?? "—") : "—",
          "台",
        ],
        [
          "目标范围外",
          db.live
            ? ds.filter(
                (a) =>
                  fCurrent(a) &&
                  fInfo(a).outsideVlan === fInfo(a).targets &&
                  fInfo(a).targets,
              ).length
            : "—",
          "台",
        ],
        [
          "光功率待核",
          source.coverage
            ? ds
                .filter((a) => a.fresh)
                .flatMap(N.optics)
                .filter((o) => o.low || o.high).length
            : "—",
          "运行口",
        ],
      ];
      note =
        (db.live
          ? "另有 " +
            (source.native?.coverage?.endpointNoReply ?? "—") +
            " 台登记外设未应答。"
          : "") +
        "读取完成表示计划已执行，空表、未支持和无效值分开看。登记目标核对仅覆盖本轮可对齐的 MAC，并非整台交换机的全表导出。光功率待核按已连接接口和模块自报参考范围统计。";
    }
    $("stats").innerHTML = stats.map((x) => tile(...x)).join("");
    $("scope").textContent = note;
    const pages = Math.max(1, Math.ceil(items.length / limit));
    page = Math.min(Math.max(page, 0), pages - 1);
    current = items.slice(page * limit, (page + 1) * limit);
    $("head").innerHTML =
      "<tr>" +
      heads.map((x) => '<th scope="col">' + x + "</th>").join("") +
      "</tr>";
    $("rows").innerHTML =
      current
        .map((row, i) => {
          const values = content(row);
          values[0] =
            '<button class="link-button item" data-i="' +
            i +
            '">' +
            values[0] +
            "</button>";
          return (
            '<tr data-i="' + i + '">' + values.map(cell).join("") + "</tr>"
          );
        })
        .join("") ||
      '<tr><td colspan="' +
        heads.length +
        '" class="empty">没有匹配的记录，试试重置筛选。</td></tr>';
    $("count").textContent = items.length + " 条记录";
    $("page").textContent = page + 1 + " / " + pages;
    $("previous").disabled = page === 0;
    $("next").disabled = page >= pages - 1;
  }

  const facts = (pairs) =>
    '<dl class="meta-grid">' +
    pairs
      .map(
        ([a, b]) =>
          "<div><dt>" +
          esc(a) +
          "</dt><dd>" +
          esc(b || b === 0 ? b : "未核实") +
          "</dd></div>",
      )
      .join("") +
    "</dl>";
  const section = (title, items, empty = "本轮没有可核实的记录") =>
    "<h3>" +
    esc(title) +
    "</h3>" +
    (items.length
      ? "<ul>" + items.map((x) => "<li>" + x + "</li>").join("") + "</ul>"
      : small(empty));
  const locate = (text, q) =>
    '<a href="other-devices.html?q=' +
    encodeURIComponent(q || text) +
    '">' +
    esc(text) +
    "</a>";
  function inspect(row) {
    if (!row) return;
    let title, tag, body;
    if (view === "logical") {
      title = "VLAN " + row.vid;
      tag =
        "管理域 " +
        row.scope +
        " · " +
        row.members.length +
        " 台设备存在 VLAN 映射";
      body = section(
        "三层接口和网段",
        row.networks.map((n) =>
          lead(
            n.network || "掩码未取得",
            n.name +
              " · " +
              n.interface +
              " · 接口地址 " +
              n.address +
              " · " +
              date(n.at),
          ),
        ),
        "没有可核实的三层接口地址，网关待核实。",
      );
      const perSsid = new Map();
      for (const s of row.stations) {
        const k = [s.ac, s.ssid || "未提供 SSID"].join(" · ");
        perSsid.set(k, (perSsid.get(k) || 0) + 1);
      }
      body += section(
        "控制器与 SSID",
        [...perSsid].map(([k, count]) => lead(k) + "　" + count + " 条关联"),
      );
      body += section(
        "交换机学习到的登记外设",
        [...row.targets].map((id) => {
          const links = row.wires.filter((x) => x.b === id);
          return (
            '<a href="other-devices.html?device=' +
            encodeURIComponent(id) +
            '">' +
            esc(links[0].target) +
            "</a>" +
            small(
              links.length +
                " 处可见 · " +
                (links.some((x) => x.candidate)
                  ? "有候选端口，待核实"
                  : "仅有转发方向"),
            )
          );
        }),
      );
      body +=
        "<details><summary>查看映射设备 · " +
        row.members.length +
        "</summary>" +
        section(
          "来源与时间",
          row.members.map(
            (d) =>
              locate(d.name, d.source || d.name) +
              small(
                [d.area, d.role, date(d.sourceInfo.fdbAt)]
                  .filter(Boolean)
                  .join(" · "),
              ),
          ),
        ) +
        "</details>";
      body += section(
        "关联终端 · " + row.stations.length,
        row.stations.map(
          (s) =>
            locate(s.ip || s.mac, s.mac || s.ip) +
            small(
              [s.apName, s.ssid, s.ac, date(s.seenAt)]
                .filter(Boolean)
                .join(" · "),
            ),
        ),
      );
    } else {
      title = row.name;
      tag = [row.model, row.role, row.area, row.state]
        .filter(Boolean)
        .join(" · ");
      const d = row.detail,
        x = fInfo(row);
      body = facts([
        ["登记名 / 来源", row.source],
        ["地址", row.address],
        ["区域", row.area],
        ["备注 / 分组", row.note],
        ["运行时长", M.duration(row.uptime)],
        ["观测时间", date(row.at)],
      ]);
      if (row.apId)
        body +=
          '<a href="wireless.html?controller=' +
          encodeURIComponent(row.source) +
          "&ap=" +
          encodeURIComponent(row.apId) +
          '">查看 AP、射频与关联终端 →</a>';
      else if (row.native)
        body +=
          '<a href="other-devices.html?device=' +
          encodeURIComponent(row.id) +
          '">查看设备与接入位置 →</a>';

      if (d) {
        body += section(
          "健康提示",
          [
            ...row.alerts.map(
              (a) => esc(tips[a.value] || a.value) + " · 实体 " + esc(a.index),
            ),
            ...N.optics(row)
              .filter((o) => row.fresh && (o.low || o.high))
              .map(
                (o) =>
                  esc(o.port || o.index) +
                  " 接收光功率 " +
                  dec(o.rx) +
                  " dBm，" +
                  (o.low ? "低于" : "高于") +
                  "模块参考范围",
              ),
          ],
          row.fresh ? "本轮无已解析的提示" : "采样待更新",
        );
        body += facts([
          ["详细采集", quality[d.status]],
          ["采样时间", date(d.seenAt)],
          ["登记目标核对", fLabel(row)],
          ["核对时间", date(row.sourceInfo.fdbAt)],
          [
            "目标数 / 本机范围外",
            x.targets != null ? x.targets + " / " + x.outsideVlan : "未取得",
          ],
          [
            "VLAN 表行 / 桥接表查询",
            x.targets != null ? x.vlanRows + " / " + x.bridgeLookups : "未取得",
          ],
        ]);
        if (row.sourceInfo.fdbReason)
          body +=
            "<p>" +
            esc(
              row.sourceInfo.fdbReason
                .replace("empty-or-unsupported", "空表或不支持")
                .replace("limited", "达到读取上限"),
            ) +
            "</p>";
        if (x.vlanRanges?.length)
          body += section("设备 VLAN 映射", [
            esc(
              x.vlanRanges
                .map(([a, b]) => (a === b ? a : a + "–" + b))
                .join("、"),
            ),
          ]);
        if (N.issues(row).length)
          body += section("未完成的字段", N.issues(row).map(esc));
        body += section(
          "光模块 · dBm",
          N.optics(row).map((o) => {
            const label = o.low
              ? "低于参考范围"
              : o.high
                ? "高于参考范围"
                : o.invalid
                  ? "读数未取得"
                  : o.oper === 1
                    ? "已连接"
                    : "连接状态待核";
            return (
              lead(o.port || "索引 " + o.index) +
              "　" +
              badge(label, o.low || o.high ? "warning" : "") +
              small(
                "收 " +
                  dec(o.rx) +
                  "　发 " +
                  dec(o.tx) +
                  "　参考范围 " +
                  (o.lower == null
                    ? "未取得"
                    : dec(o.lower) + " 至 " + dec(o.upper)),
              )
            );
          }),
          "此设备没有返回光模块表行。",
        );
        body +=
          "<details><summary>采集表与字段回执</summary>" +
          Object.entries(d.tables || {})
            .map(([key, t]) =>
              section(
                key +
                  " · " +
                  (quality[t.status] || "未知") +
                  " · " +
                  t.rows +
                  " 行",
                Object.entries(t.quality).map(
                  ([k, v]) =>
                    esc(k) +
                    small(
                      (quality[v] || v) +
                        "　有效非空 " +
                        (t.fields[k] || 0) +
                        " 行",
                    ),
                ),
              ),
            )
            .join("") +
          "</details>";
      }
    }
    $("itemTitle").textContent = title;
    $("itemTag").textContent = tag;
    $("info").innerHTML = body;
    $("inspector").showModal();
    $("inspector").scrollTop = 0;
  }
  function change() {
    if ($("inspector").open) $("inspector").close();
    const requested = location.hash.slice(1);
    view = Object.hasOwn(titles, requested) ? requested : "logical";
    page = 0;
    $("query").value = "";
    filters(false);
    render();
  }
  async function refresh() {
    if (busy) return;
    busy = true;
    $("refresh").disabled = true;
    try {
      const feeds = await M.feeds();
      const paths = {
        native: "data/relations/other-devices.json",
        coverage: "api/coverage",
        graph: "api/topology",
        wireless: "data/wireless.json",
        baseline: "data/latest.json",
      };
      const labels = {
        native: "连接关系",
        coverage: "详细指标",
        graph: "拓扑",
        wireless: "无线关联",
        baseline: "基础巡检",
      };
      const res = await Promise.allSettled(
        Object.values(paths).map((p) => feeds(p)),
      );
      source = {};
      failures = [];
      Object.keys(paths).forEach((k, i) => {
        if (res[i].status === "fulfilled") source[k] = res[i].value;
        else failures.push(labels[k]);
      });
      db = N.network(source);
      if (!db.live && !failures.includes(labels.native))
        failures.push("关系已过期");
      if (!M.fresh(source.wireless?.generatedAt, 20) && source.wireless)
        failures.push("无线已过期");
      $("notice").hidden = !failures.length;
      $("notice").textContent =
        "缺少有效观测 · " +
        failures.join("、") +
        "。当前数字仅覆盖可核实的来源。";
      $("time").textContent =
        "关系 " +
        hh(source.native?.finishedAt) +
        "　无线 " +
        hh(source.wireless?.generatedAt) +
        "　指标 " +
        hh(source.coverage?.generatedAt);
      filters(true);
      render();
    } catch {
      $("notice").hidden = false;
      $("notice").textContent = "读取失败，请刷新。";
      $("rows").replaceChildren();
      $("stats").replaceChildren();
    } finally {
      busy = false;
      $("refresh").disabled = false;
    }
  }

  $("rows").onclick = (ev) => {
    const target = ev.target.closest("[data-i]");
    if (target) inspect(current[Number(target.dataset.i)]);
  };
  $("close").onclick = () => $("inspector").close();
  $("refresh").onclick = refresh;
  $("reset").onclick = change;
  for (const id of ["mode", "facet", "region", "query"])
    $(id).addEventListener(id === "query" ? "input" : "change", () => {
      page = 0;
      render();
    });
  $("previous").onclick = () => {
    page--;
    render();
  };
  $("next").onclick = () => {
    page++;
    render();
  };
  window.addEventListener("hashchange", change);
  db = N.network({});
  change();
  refresh();
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 60000);
})();
