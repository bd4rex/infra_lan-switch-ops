/* Keep the measured port pair attached to its own link. A layout may change geometry only. */
(function (root) {
  "use strict";
  const compare = (a, b) =>
    (a.tier ?? 9) - (b.tier ?? 9) ||
    a.name.localeCompare(b.name, "zh-CN", { numeric: true });

  function plan(nodes, groups, view, width, height, showRates = true) {
    const multiplicity = new Map();
    for (const g of groups) {
      const pair = JSON.stringify([g.a, g.b]);
      multiplicity.set(pair, (multiplicity.get(pair) || 0) + 1);
    }
    const sorted = nodes.slice().sort(compare),
      byId = new Map(sorted.map((n) => [n.id, n]));
    const adj = new Map(sorted.map((n) => [n.id, new Set()]));
    for (const g of groups) {
      adj.get(g.a).add(g.b);
      adj.get(g.b).add(g.a);
    }
    const children = new Map(sorted.map((n) => [n.id, []])),
      parent = new Map(),
      roots = [];
    for (const node of sorted) {
      if (parent.has(node.id)) continue;
      roots.push(node.id);
      parent.set(node.id, null);
      const queue = [node.id];
      for (const a of queue) {
        const neighbors = [...adj.get(a)].map((k) => byId.get(k)).sort(compare);
        for (const { id } of neighbors) {
          if (parent.has(id)) continue;
          queue.push(id);
          parent.set(id, a);
          children.get(a).push(id);
        }
      }
    }
    const extraRows = (id) =>
      Math.max(
        0,
        (multiplicity.get(JSON.stringify([parent.get(id), id])) ||
          multiplicity.get(JSON.stringify([id, parent.get(id)])) ||
          1) - 1,
      );
    const points = new Map(),
      put = (id, x, y, w = 144, h = 60, depth = 0) =>
        points.set(id, { x, y, w, h, depth });
    const first = roots[0],
      arms = children.get(first) || [];

    const narrow = width < 850;
    const hub =
      (view === "all" || view === "backbone") &&
      arms.length > 1 &&
      arms.length <= 10 &&
      width >= 850;
    if (narrow) {
      let y = 44;
      for (const r of roots) {
        const stack = [[r, 0]];
        while (stack.length) {
          const [id, d] = stack.pop(),
            indent = Math.min(56, d * 17);
          y += extraRows(id) * 38;
          put(
            id,
            (width + indent) / 2,
            y,
            Math.min(520, width - indent - 28),
            48,
            d,
          );
          y += 92;
          for (const k of children.get(id).slice().reverse())
            stack.push([k, d + 1]);
        }
      }
    }
    if (hub) {
      // A shared horizontal rail above each column keeps the measurements off crossing paths.
      const lane = (width - 18) / arms.length,
        w = width;
      const tall = arms.some((id) => children.get(id).length);
      const y = tall
        ? groups.length > multiplicity.size
          ? 296
          : 250
        : Math.min(465, Math.max(240, height - 47));
      put(first, w / 2, 48, 178, 62);

      arms.forEach((id, i) => {
        const cx = 9 + lane * (i + 0.5);
        put(id, cx, y, Math.min(192, lane - 10), 60, 1);
        let yy = y + 91;
        const stack = children
          .get(id)
          .map((uid) => [uid, 2])
          .reverse();
        while (stack.length) {
          const [uid, depth] = stack.pop();
          yy += extraRows(uid) * 40;
          const indent = Math.min(28, 12 + (depth - 2) * 9);
          put(uid, cx + indent / 2, yy, lane - 10 - indent, 40, depth);
          yy += showRates ? 82 : 65;
          for (const child of children.get(uid).slice().reverse())
            stack.push([child, depth + 1]);
        }
      });
      let extra = 0;
      for (const id of roots.slice(1)) {
        if (extra === 0 && children.get(id).length === 0) {
          put(id, w - 110, 48, 180, 56);
          extra++;
        } else break;
      }
    }
    // A horizontal tree is easier to follow in a room or building. Keep one row for each leaf.
    const remaining = roots.filter((k) => !points.has(k));
    if (remaining.length) {
      const depthOf = new Map(),
        order = [];
      for (const r of remaining) {
        const stack = [[r, 0]];
        while (stack.length) {
          const [id, depth] = stack.pop();
          order.push(id);
          depthOf.set(id, depth);
          for (const child of children.get(id).slice().reverse())
            stack.push([child, depth + 1]);
        }
      }
      const deepest = Math.max(...depthOf.values()),
        rows = order.filter((id) => !children.get(id).length).length;
      const step = Math.min(
        465,
        Math.max(307, (width - 190) / Math.max(1, deepest)),
      );
      const line = Math.max(
        Math.max(...multiplicity.values(), 1) > 1 && showRates
          ? 138
          : showRates
            ? 84
            : 70,
        Math.min(145, (height - 28) / rows),
      );
      const top = hub
        ? Math.max(...[...points.values()].map((p) => p.y)) + 110
        : Math.max(20, (height - rows * line) / 2);
      let y = top + line / 2;
      const left = Math.max(92, (width - step * deepest) / 2);
      for (const id of order)
        if (!children.get(id).length) {
          put(id, left + depthOf.get(id) * step, y, 146, 54, depthOf.get(id));
          y += line;
        }
      for (const id of order.reverse()) {
        const kids = children.get(id);
        if (kids.length)
          put(
            id,
            left + depthOf.get(id) * step,
            (points.get(kids[0]).y + points.get(kids.at(-1)).y) / 2,
            146,
            54,
            depthOf.get(id),
          );
      }
    }
    return { points, parent, hub, narrow, first };
  }
  if (typeof module === "object" && module.exports) {
    module.exports = { plan };
    return;
  }

  const el = (tag, cls, text) => {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (text != null) element.textContent = String(text);
    return element;
  };
  function svg(tag, attrs) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    return s;
  }
  function create(host, actions) {
    const tray = el("div", "map-tray"),
      plane = el("div", "map-plane"),
      lines = svg("svg", { "aria-hidden": "true", class: "map-paths" }),
      cards = el("div", "map-cards"),
      tags = el("div", "map-tags");
    const T = root.TopologyData;
    plane.append(lines, tags, cards);
    tray.append(plane);
    host.replaceChildren(tray);
    let resettingWidth = false,
      last,
      layout,
      gesture,
      scale = 1,
      ox = 0,
      oy = 0,
      active = null,
      skipClick = false,
      deferred = null;
    const nodeEls = new Map(),
      members = new Map();
    const xy = (e, x, y) => {
      e.style.left = x + "px";
      e.style.top = y + "px";
    };
    const point = (id) => layout.points.get(id);
    function place(id) {
      const p = point(id),
        button = nodeEls.get(id);
      xy(button, p.x, p.y);
      button.style.width = p.w + "px";
      button.style.height = p.h + "px";
    }
    function size(reset) {
      const ps = [...layout.points.values()];
      const xmin = Math.min(0, ...ps.map((p) => p.x - p.w / 2 - 10)),
        ymin = Math.min(0, ...ps.map((p) => p.y - p.h / 2 - 10));
      ox = -xmin;
      oy = -ymin;
      const w =
          Math.max(host.clientWidth, ...ps.map((p) => p.x + p.w / 2 + 8)) -
          xmin,
        h =
          Math.max(host.clientHeight, ...ps.map((p) => p.y + p.h / 2 + 10)) -
          ymin;
      plane.style.width = w + "px";
      plane.style.height = h + "px";
      plane.style.transform = "scale(" + scale + ")";
      tray.style.margin = "0 auto";
      tray.style.width = Math.floor(w * scale) + "px";
      tray.style.height = Math.floor(h * scale) + "px";
      lines.setAttribute("viewBox", [xmin, ymin, w, h].join(" "));
      for (const layer of [cards, tags])
        layer.style.transform = "translate(" + ox + "px," + oy + "px)";
      if (reset) {
        host.scrollLeft = 0;
        host.scrollTop = 0;
      }
    }
    function makeNode(n) {
      const p = point(n.id),
        st = actions.state(n),
        main = layout.first === n.id,
        solo = !last.groups.some((g) => g.a === n.id || g.b === n.id);
      const btn = el(
        "button",
        "map-node " +
          st.code +
          (main ? " map-root" : "") +
          (p.h <= 40 ? " map-leaf" : ""),
      );
      if (p.w < 153) btn.classList.add("dense-label");
      btn.type = "button";
      btn.dataset.mapNode = n.id;
      const icon = el("img");
      icon.src = "vendor/cisco/" + T.kind(n) + ".png";
      icon.alt = "";
      icon.draggable = false;
      const caption = el("span", "map-title"),
        name = el("strong", "", n.name);
      caption.append(name);
      const meta = el("small", "");
      const dot = el("i", "map-led");
      const desc = solo
        ? "连线待确认"
        : n.subCount
          ? "下挂 " + n.subCount + " ›"
          : main
            ? n.role || n.area || ""
            : n.tier === 1
              ? "汇聚"
              : T.kind(n) === "wireless-controller"
                ? "无线控制器"
                : "";
      meta.append(
        dot,
        document.createTextNode(
          n.subCount
            ? (p.w > 151 ? st.label + " · " : "") + desc
            : st.label + (desc && (p.w >= 160 || solo) ? " · " + desc : ""),
        ),
      );
      if (p.h > 40) caption.append(meta);
      btn.append(icon, caption);
      if (p.h <= 40) btn.append(dot);
      btn.title = [
        n.name,
        n.address,
        n.role,
        st.label,
        n.subCount
          ? "展开下挂 " + n.subCount + " 台接入交换机"
          : solo
            ? "连线待确认"
            : "",
      ]
        .filter(Boolean)
        .join(" · ");
      btn.setAttribute("aria-label", btn.title);
      btn.onclick = () => {
        actions.node(n.id);
        highlight({ kind: "node", id: n.id });
      };
      cards.append(btn);
      nodeEls.set(n.id, btn);
      place(n.id);
    }

    function tag(g, mode, x, y, index, count, ew) {
      const vertical = mode === "arm",
        flat = mode === "row",
        condensed = mode === "leaf" || flat;
      const a = point(g.a),
        b = point(g.b),
        positive = vertical || condensed ? b.y >= a.y : b.x >= a.x;
      const signs = vertical || condensed ? ["↓", "↑"] : ["→", "←"];
      if (!positive) signs.reverse();
      const button = el(
        "button",
        "map-link map-" +
          mode +
          " is-" +
          g.status +
          (count > 1 ? " split" : ""),
      );
      button.dataset.mapLink = g.id;
      if (g.inferred) button.classList.add("inferred");
      button.type = "button";
      const desc = [
        g.aNode.name + " → " + g.bNode.name + "  " + g.forwardLabel,
        g.bNode.name + " → " + g.aNode.name + "  " + g.reverseLabel,
        g.spec,
        g.rapid
          ? g.period + " 秒实测" + (g.recovered ? " · 跨一次缺测" : "")
          : "10 分钟采样",
      ];
      if (count > 1)
        desc.unshift(g.members[0].edge.aPort + " ↔ " + g.members[0].edge.bPort);
      button.title = desc.join("\n");
      button.setAttribute("aria-label", desc.join("，"));
      const spec = el(
        "span",
        "map-spec",
        (count > 1 ? String(index + 1) + " · " : "") +
          g.spec +
          (g.recovered ? " · " + g.period + "秒" : ""),
      );
      if (g.status === "partial")
        spec.textContent += " · " + g.up + "/" + g.count + " 在线";
      else if (g.status === "down") spec.textContent += " · 断开";
      button.append(spec);
      if (last.rates && g.status !== "down") {
        const mini = mode === "leaf" || (flat && ew < 285);
        const rate = (value, dir, color) => {
          const v = mini
            ? value
                .replace(" Gb/s", "G")
                .replace(" Mb/s", "M")
                .replace(" kb/s", "k")
                .replace(" b/s", "b")
            : value;
          const line = el("span", "map-flow " + color);
          line.append(el("b", "", dir), document.createTextNode(v));
          return line;
        };
        button.append(
          rate(g.forwardLabel, signs[0], "map-send"),
          rate(g.reverseLabel, signs[1], "map-back"),
        );
      }
      if (
        vertical &&
        count === 1 &&
        last.rates &&
        Number.isFinite(g.utilization)
      ) {
        const peak = T.percent(g.utilization);
        const foot = el(
          "small",
          "map-load",
          "占用 " + peak + (g.errorDelta > 0 ? " · 错误 +" + g.errorDelta : ""),
        );
        if (g.errorDelta > 0 || g.utilization >= 80)
          foot.classList.add("map-warning");
        button.append(foot);
      }
      if (ew) button.style.width = ew + "px";
      xy(button, x, y);
      tags.append(button);
      button.onclick = () => {
        actions.link(g.id);
        highlight({ kind: "link", id: g.id });
      };
    }
    function drawLines() {
      lines.replaceChildren();
      tags.replaceChildren();
      for (const list of members.values()) {
        const g = list[0],
          reverse = layout.parent.get(g.a) === g.b;
        const from = reverse ? g.b : g.a,
          to = reverse ? g.a : g.b;
        const a = point(from),
          b = point(to);
        const count = list.length;
        const arm =
          layout.hub &&
          from === layout.first &&
          b.depth === 1 &&
          b.y - a.y > 138;
        const leaf = layout.hub && b.depth >= 2 && b.y - a.y > 52;
        const row = layout.narrow && b.y - a.y > 54;
        const compact = leaf || row;
        const pth = svg("path", {
          "data-pair": g.id,
          class:
            "map-route " +
            (g.inferred ? "inferred " : "") +
            (list.every((x) => x.status === "down")
              ? "route-down"
              : list.some(
                    (x) =>
                      x.status === "partial" ||
                      x.status === "unknown" ||
                      x.status === "down",
                  )
                ? "route-warn"
                : ""),
        });
        let x,
          y,
          d,
          mode = "lateral",
          ew = 0;
        if (arm) {
          const rail = a.y + 58;
          const start = a.y + a.h / 2,
            stop = b.y - b.h / 2;
          d =
            "M " +
            a.x +
            " " +
            start +
            " V " +
            rail +
            " H " +
            b.x +
            (list.every((item) => item.status === "down") ? " V " + stop : "");
          x = b.x;
          y = (rail + stop) / 2;
          mode = "arm";
          ew = Math.min(b.w - 4, 151);
        } else if (compact) {
          const rail = b.x - b.w / 2 - 9;
          const anchor = a.x - a.w / 2 + 9;
          d =
            "M " +
            anchor +
            " " +
            (a.y + a.h / 2) +
            " v 6 H " +
            rail +
            " V " +
            b.y +
            " H " +
            (b.x - b.w / 2);
          x = b.x;
          y = b.y - b.h / 2 - (row ? 22 : 21);
          mode = row ? "row" : "leaf";
          ew = b.w - 2;
        } else if (Math.abs(b.x - a.x) >= 270) {
          const dir = b.x > a.x ? 1 : -1,
            start = a.x + (dir * a.w) / 2,
            stop = b.x - (dir * b.w) / 2;
          const bend = start + dir * 20;
          d =
            "M " +
            start +
            " " +
            a.y +
            " H " +
            bend +
            " V " +
            b.y +
            " H " +
            stop;
          x = (bend + stop) / 2;
          y = b.y;
          ew = Math.min(154, Math.abs(stop - bend) - 10);
        } else {
          d = "M " + a.x + " " + a.y + " L " + b.x + " " + b.y;
          x = (a.x + b.x) / 2;
          y = (a.y + b.y) / 2;
          mode = Math.abs(a.y - b.y) > 85 ? "arm" : "lateral";
          ew = 122;
          if (Math.abs(a.y - b.y) < 125) y -= 65;
        }

        pth.setAttribute("d", d);
        lines.append(pth);
        const stride = compact ? 37 : last.rates ? 65 : 34;
        if (compact && count > 1) y -= ((count - 1) * stride) / 2;
        list.forEach((item, i) =>
          tag(item, mode, x, y + (i - (count - 1) / 2) * stride, i, count, ew),
        );
        if (arm) {
          // Paired stems stay aligned with the two values on the same column.
          const low = b.y - b.h / 2 - 1,
            high = a.y + 58;
          const dir = g.a === from ? 1 : -1;
          for (const [sign, cls] of [
            [dir, "map-send"],
            [-dir, "map-back"],
          ]) {
            const px = x - sign * 6;
            const end = sign > 0 ? low : high;
            const start = sign > 0 ? high : low;
            if (list.every((item) => item.status === "down")) continue;
            lines.append(
              svg("path", {
                class: "map-arrow " + cls,
                "data-pair": g.id,
                d:
                  "M " +
                  px +
                  " " +
                  start +
                  " V " +
                  end +
                  " m -4 " +
                  -6 * sign +
                  " l 4 " +
                  6 * sign +
                  " l 4 " +
                  -6 * sign,
              }),
            );
          }
        }
      }
      highlight(active);
    }
    function highlight(selection) {
      active = selection;
      const near = new Set(),
        linked = new Set();
      if (selection) {
        if (selection.kind === "node") near.add(selection.id);
        for (const group of members.values()) {
          if (
            !group.some((g) =>
              selection.kind === "node"
                ? g.a === selection.id || g.b === selection.id
                : g.id === selection.id,
            )
          )
            continue;
          for (const g of group) {
            near.add(g.a);
            near.add(g.b);
            linked.add(g.id);
          }
        }
      }
      for (const [id, b] of nodeEls) {
        b.classList.toggle(
          "map-selected",
          active?.kind === "node" && active.id === id,
        );
        b.classList.toggle("map-other", near.size > 0 && !near.has(id));
      }
      for (const item of plane.querySelectorAll(
        "[data-pair],[data-map-link]",
      )) {
        const id = item.dataset.mapLink || item.dataset.pair;
        item.classList.toggle("map-other", near.size > 0 && !linked.has(id));
        item.classList.toggle(
          "map-selected",
          active?.kind === "link" && active.id === id,
        );
      }
      const chosen =
        selection?.kind === "node"
          ? nodeEls.get(selection.id)
          : [...tags.children].find((e) => e.dataset.mapLink === selection?.id);
      const rect = host.getBoundingClientRect();
      host.parentElement.classList.toggle(
        "inspector-left",
        !!chosen &&
          chosen.getBoundingClientRect().left > rect.left + rect.width * 0.56,
      );
    }
    function render(input, reset) {
      if (gesture) {
        deferred = [input, reset];
        return;
      }
      if (!host.clientWidth) return;
      last = input;
      const { nodes, groups, view, saved, rates, selection } = input;
      members.clear();
      nodeEls.clear();
      cards.replaceChildren();
      for (const g of groups) {
        const key = JSON.stringify([g.a, g.b]);
        if (!members.has(key)) members.set(key, []);
        members.get(key).push(g);
      }
      const initialWidth = host.clientWidth;
      layout = plan(
        nodes,
        groups,
        view,
        host.clientWidth,
        host.clientHeight,
        rates,
      );
      for (const n of nodes) {
        const stored = saved[n.id] || (layout.narrow ? {} : n);
        if (Number.isFinite(stored.x) && Number.isFinite(stored.y)) {
          Object.assign(point(n.id), { x: stored.x, y: stored.y });
        }
        makeNode(n);
      }
      if (reset) scale = 1;
      size(reset);
      active = selection;
      drawLines();
      // A vertical scrollbar can reduce the width only after populating a long tree.
      if (host.clientWidth < initialWidth && !resettingWidth) {
        resettingWidth = true;
        try {
          render(input, reset);
        } finally {
          resettingWidth = false;
        }
      }
    }
    function zoom(factor) {
      if (!last) return;
      const midX = host.scrollLeft + host.clientWidth / 2,
        midY = host.scrollTop + host.clientHeight / 2,
        prev = scale;
      scale = Math.min(2.5, Math.max(0.55, scale * factor));
      size(false);
      host.scrollLeft = (midX * scale) / prev - host.clientWidth / 2;
      host.scrollTop = (midY * scale) / prev - host.clientHeight / 2;
    }

    const captureClick = (evt) => {
      if (skipClick && evt.detail) {
        evt.stopPropagation();
        evt.preventDefault();
        skipClick = false;
        return;
      }
      if (!evt.target.closest("button")) actions.close();
    };
    host.addEventListener("click", captureClick, true);
    host.addEventListener("pointerdown", (evt) => {
      if (!evt.isPrimary || evt.button !== 0) return;
      skipClick = false;
      const button = evt.target.closest("[data-map-node]");
      if (
        !button &&
        (evt.target.closest("button") || evt.pointerType !== "mouse")
      )
        return;
      if (
        evt.clientX >= host.getBoundingClientRect().left + host.clientWidth ||
        evt.clientY >= host.getBoundingClientRect().top + host.clientHeight
      )
        return;
      const id = button?.dataset.mapNode;
      gesture = {
        id,
        pointer: evt.pointerId,
        startX: evt.clientX,
        startY: evt.clientY,
        x: host.scrollLeft,
        y: host.scrollTop,
        origin: id ? { ...point(id) } : null,
        moved: false,
      };
      (button || host).setPointerCapture(evt.pointerId);
    });
    host.addEventListener("pointermove", (evt) => {
      const g = gesture;
      if (!g || g.pointer !== evt.pointerId) return;
      const dx = evt.clientX - g.startX,
        dy = evt.clientY - g.startY;
      if (!g.moved && Math.hypot(dx, dy) < 5) return;
      g.moved = true;
      host.classList.add("map-dragging");
      if (g.id) {
        const p = point(g.id);
        p.x = Math.max(
          p.w / 2 - ox,
          Math.min(plane.offsetWidth - ox - p.w / 2, g.origin.x + dx / scale),
        );
        p.y = Math.max(
          p.h / 2 - oy,
          Math.min(plane.offsetHeight - oy - p.h / 2, g.origin.y + dy / scale),
        );
        place(g.id);
        drawLines();
      } else {
        host.scrollLeft = g.x - dx;
        host.scrollTop = g.y - dy;
      }
    });
    function finish(evt) {
      const g = gesture;
      if (!g || g.pointer !== evt.pointerId) return;
      gesture = null;
      host.classList.remove("map-dragging");
      skipClick = g.moved;
      const next = deferred;
      deferred = null;
      if (g.id && g.moved) {
        if (evt.type === "pointerup") {
          const { x, y } = point(g.id);
          actions.move(g.id, { x, y });
          return;
        }
        layout.points.set(g.id, g.origin);
        place(g.id);
        drawLines();
      }
      if (next)
        requestAnimationFrame(() => {
          if (!gesture) actions.redraw();
        });
    }
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"])
      host.addEventListener(name, finish);
    host.addEventListener(
      "wheel",
      (evt) => {
        if (!evt.ctrlKey || !last) return;
        evt.preventDefault();
        zoom(evt.deltaY < 0 ? 1.12 : 1 / 1.12);
      },
      { passive: false },
    );
    return {
      render,
      zoom,
      highlight,
      fit() {
        if (!last) return;
        scale = Math.min(
          1,
          host.clientWidth / plane.offsetWidth,
          host.clientHeight / plane.offsetHeight,
        );
        size(true);
      },
    };
  }
  root.TopologyMap = { create, plan };
})(typeof window === "object" ? window : globalThis);
