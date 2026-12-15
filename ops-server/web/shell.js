(function () {
  "use strict";
  const mainLinks = [
    ["overview", "值班概览", "dashboard.html#overview"],
    ["topology", "网络拓扑", "dashboard.html#topology"],
    ["locate", "终端定位", "other-devices.html"],
    ["devices", "设备状态", "dashboard.html#devices"],
    ["wireless", "无线网络", "wireless.html"],
    ["events", "事件记录", "dashboard.html#events"],
    ["providers", "来源核对", "provider-evidence.html"],
  ];
  const networkLinks = [
    ["paths", "网络路径", "paths.html#physical"],
    ["ap-health", "AP 接入监测", "ap-health.html"],
    ["power", "PoE 供电", "power.html"],
    ["logical", "逻辑网络", "network.html#logical"],
    ["assets", "资产视图", "network.html#assets"],
    ["quality", "采集质量", "quality.html#collection"],
    ["links", "链路中断", "quality.html#links"],
    ["coverage", "采集覆盖", "network.html#coverage"],
  ];
  const extraLinks = [
    ["inventory", "历史台账", "inventory.html"],
    ["compare", "快照对比", "dashboard.html#compare"],
    ["history", "历史记录", "dashboard.html#history"],
    ["about", "判读说明", "dashboard.html#about"],
  ];
  const page = document.body.dataset.page || "dashboard";
  let theme = "light";
  try {
    theme = localStorage.getItem("ops-workbench-theme") || theme;
  } catch {}
  document.documentElement.dataset.theme = theme;
  document.body.classList.add("ops-app", "compact-app");
  const shell = document.createElement("div");
  shell.className = "app-shell";
  const icons = {
    overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
    topology: "M9 3h6v5H9z M2 16h6v5H2z M16 16h6v5h-6z M12 8v4M5 16v-4h14v4",
    locate: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0zM15 15l6 6M7 10h6M10 7v6",
    devices: "M3 4h18v6H3z M3 14h18v6H3z M6 7h1M6 17h1M11 7h6M11 17h6",
    paths: "M2 2h7v6H2z M15 16h7v6h-7z M5 8v5h14v3 M15 4h7v5h-7z M12 13V6h3",
    "ap-health": "M2 9q10-10 20 0M5 12q7-7 14 0M12 15v5M8 20h8",
    power: "M14 2 4 14h7l-1 8 10-13h-7z",
    logical: "M12 3 2 8l10 5 10-5z M2 12l10 5 10-5M2 16l10 5 10-5",
    assets: "M3 5h18v14H3zM3 10h18M9 10v9M15 10v9",
    quality: "M2 4h20v14H2z M5 12h3l2-5 4 8 2-4h3 M9 21h6",
    links: "M8 4H4v5h4z M20 15h-4v5h4z M6 9v6h4 M18 15V9h-4 M9 16l6-8",
    coverage: "M3 21h18M5 17v-6h3v6zM11 17V4h3v13zM17 17V8h3v9z",
    wireless: "M2 8q10-9 20 0 M5 12q7-6 14 0 M8.5 16q3.5-3 7 0M12 20h.01",
    events: "M2 12h5l3-8 4 16 3-8h5",
    providers:
      "M9 15l6-6 M10 6l1.7-1.7a5 5 0 0 1 7.1 7.1L17 13 M14 18l-1.7 1.7a5 5 0 0 1-7.1-7.1L7 11",
    inventory: "M3 4h18v5H3zM5 9v11h14V9M10 13h4",
    compare: "M4 8h16l-4-4M20 16H4l4 4",
    history: "M3 11a9 9 0 1 1 2 7M3 5v6h6 M12 7v6l3 2",
    about: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0z M12 11v5 M12 8h.01",
    menu: "M3 4h18v16H3zM9 4v16",
    close: "M6 6l12 12M18 6 6 18",
  };
  const icon = (key) =>
    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
    icons[key] +
    '"/></svg>';
  const groups = [
    ["工作台", mainLinks.slice(0, 6)],
    ["网络与证据", [...networkLinks, mainLinks[6], extraLinks[0]]],
    ["回溯", extraLinks.slice(1)],
  ];
  const links = (rows) =>
    rows
      .map(
        ([key, title, href]) =>
          '<a href="' +
          href +
          '" data-page="' +
          key +
          '" title="' +
          title +
          '" aria-label="' +
          title +
          '">' +
          icon(key) +
          "<span>" +
          title +
          "</span></a>",
      )
      .join("");
  shell.innerHTML =
    '<a class="skip-link" href="#main">跳到主要内容</a><aside class="app-sidebar" id="appSidebar"><a class="app-brand" href="dashboard.html" aria-label="校园网络首页"><span class="brand-mark">N</span><span class="brand-name">校园网络<span class="brand-sub">运维工作台</span></span></a><nav aria-label="主导航">' +
    groups
      .map(
        ([title, rows]) =>
          '<div class="nav-group"><div class="nav-label">' +
          title +
          "</div>" +
          links(rows) +
          "</div>",
      )
      .join("") +
    '</nav><div class="sidebar-foot"><span class="live-dot"></span><span>内网运维</span></div></aside><button hidden id="navMask" aria-label="关闭导航" tabindex="-1"></button><header class="app-header"><button id="navToggle" aria-controls="appSidebar">' +
    icon("menu") +
    '</button><span id="pageContext"></span><form class="header-search" action="other-devices.html"><label class="sr-only" for="globalSearch">搜索终端</label><input id="globalSearch" name="q" type="search" placeholder="查找终端名称、IP 或 MAC" autocomplete="off"><button type="submit">定位</button></form><button id="themeToggle" class="quiet-button" aria-label="切换深浅色">深色</button></header>';
  document.body.prepend(shell);
  const main = document.querySelector("main");
  if (main) main.id = "main";
  document.querySelector(".skip-link").onclick = (event) => {
    event.preventDefault();
    if (main) {
      main.tabIndex = -1;
      main.focus();
      main.scrollIntoView({ block: "start" });
    }
  };
  const small = matchMedia("(max-width: 760px)"),
    compact = matchMedia("(max-width: 1179px)");
  const side = document.getElementById("appSidebar"),
    nav = document.getElementById("navToggle"),
    mask = document.getElementById("navMask");
  let mobileOpen = false,
    choice = null;
  function readChoice() {
    choice = null;
    try {
      choice = localStorage.getItem(
        compact.matches ? "ops-nav-small" : "ops-nav-wide",
      );
    } catch {}
    mobileOpen = false;
    syncNav();
  }
  function syncNav() {
    const mini =
      !small.matches && (choice === null ? compact.matches : choice === "mini");
    const open = small.matches ? mobileOpen : !mini;
    document.body.classList.toggle("nav-mini", mini);
    document.body.classList.toggle("menu-open", small.matches && mobileOpen);
    mask.hidden = !small.matches || !mobileOpen;
    side.inert = small.matches && !mobileOpen;
    nav.setAttribute("aria-expanded", String(open));
    nav.title = open ? "收起导航" : "展开导航";
    nav.setAttribute("aria-label", nav.title);
    nav.innerHTML = icon(small.matches && mobileOpen ? "close" : "menu");
    window.OpsTopology?.resize();
  }
  function closeMenu() {
    if (mobileOpen) {
      mobileOpen = false;
      syncNav();
      nav.focus();
    }
  }
  nav.onclick = () => {
    if (small.matches) mobileOpen = !mobileOpen;
    else {
      choice = document.body.classList.contains("nav-mini") ? "full" : "mini";
      try {
        localStorage.setItem(
          compact.matches ? "ops-nav-small" : "ops-nav-wide",
          choice,
        );
      } catch {}
    }
    syncNav();
    if (mobileOpen) side.querySelector("a.active")?.focus();
  };
  mask.onclick = closeMenu;
  side.addEventListener("click", (evt) => {
    if (evt.target.closest("a")) closeMenu();
  });
  small.addEventListener("change", readChoice);
  compact.addEventListener("change", readChoice);
  readChoice();
  function active() {
    let key =
      page === "dashboard"
        ? location.hash.slice(1) || "overview"
        : page === "quality"
          ? location.hash === "#links"
            ? "links"
            : "quality"
          : page === "network"
            ? location.hash.slice(1) || "logical"
            : page;
    if (
      ![...mainLinks, ...networkLinks, ...extraLinks].some((x) => x[0] === key)
    )
      key = "overview";
    for (const a of shell.querySelectorAll("a[data-page]")) {
      a.classList.toggle("active", a.dataset.page === key);
      if (a.dataset.page === key) {
        a.setAttribute("aria-current", "page");
        document.getElementById("pageContext").textContent = a.textContent;
      } else a.removeAttribute("aria-current");
    }
    closeMenu();
  }
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeMenu();
  });
  const toggle = document.getElementById("themeToggle");
  function label() {
    toggle.textContent =
      document.documentElement.dataset.theme === "dark" ? "浅色" : "深色";
  }
  toggle.onclick = () => {
    const value =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = value;
    try {
      localStorage.setItem("ops-workbench-theme", value);
    } catch {}
    label();
    window.dispatchEvent(new Event("ops-theme"));
  };
  window.addEventListener("hashchange", active);
  active();
  label();
})();
