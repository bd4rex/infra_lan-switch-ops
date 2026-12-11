(function () {
  "use strict";
  const groups = [
    [
      "工作台",
      [
        ["overview", "值班概览", "dashboard.html#overview"],
        ["locate", "终端定位", "other-devices.html"],
        ["devices", "设备状态", "dashboard.html#devices"],
        ["wireless", "无线网络", "wireless.html"],
        ["events", "事件记录", "dashboard.html#events"],
      ],
    ],
    [
      "网络与证据",
      [
        ["topology", "网络拓扑", "dashboard.html#topology"],
        ["providers", "来源核对", "provider-evidence.html"],
        ["inventory", "资产台账", "inventory.html"],
      ],
    ],
    [
      "回溯",
      [
        ["compare", "快照对比", "dashboard.html#compare"],
        ["history", "历史记录", "dashboard.html#history"],
        ["about", "判读说明", "dashboard.html#about"],
      ],
    ],
  ];
  const page = document.body.dataset.page || "dashboard";
  let theme = "light";
  try {
    theme = localStorage.getItem("ops-theme") || theme;
  } catch {}
  document.documentElement.dataset.theme = theme;
  document.body.classList.add("ops-app");
  const shell = document.createElement("div");
  shell.innerHTML = `<a class="skip-link" href="#main">跳到主要内容</a>
    <aside class="app-sidebar" id="appSidebar" aria-label="主导航"><a class="app-brand" href="dashboard.html"><span class="brand-mark">N</span><span>校园网络<span class="brand-sub">运维工作台</span></span></a>
    <nav>${groups.map(([title, links]) => `<div class="nav-group"><div class="nav-label">${title}</div>${links.map(([key, label, href]) => `<a data-page="${key}" href="${href}"><span class="nav-dot" aria-hidden="true"></span>${label}</a>`).join("")}</div>`).join("")}</nav>
    <div class="sidebar-foot"><span class="live-dot"></span>只读观察 <span>内网服务</span></div></aside>
    <header class="app-header"><button class="mobile-menu" id="menuToggle" aria-controls="appSidebar" aria-expanded="false">导航</button><span id="pageContext">运维工作台</span><form class="header-search" action="other-devices.html"><label class="sr-only" for="globalSearch">搜索终端</label><input id="globalSearch" name="q" type="search" placeholder="找终端：名称 / IP / MAC" autocomplete="off"><button type="submit">定位</button></form><button id="themeToggle" class="quiet-button" aria-label="切换深浅色">深色</button></header>`;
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
  function active() {
    let key =
      page === "dashboard"
        ? location.hash.slice(1).split("?")[0] || "overview"
        : page;
    if (!groups.some(([, links]) => links.some((x) => x[0] === key)))
      key = "overview";
    for (const a of document.querySelectorAll(".app-sidebar nav a")) {
      const selected = a.dataset.page === key;
      a.classList.toggle("active", selected);
      if (selected) {
        a.setAttribute("aria-current", "page");
        document.getElementById("pageContext").textContent = a.textContent;
      } else a.removeAttribute("aria-current");
    }
    document.body.classList.remove("menu-open");
    document
      .getElementById("menuToggle")
      .setAttribute("aria-expanded", "false");
  }
  document.getElementById("menuToggle").onclick = () => {
    const open = document.body.classList.toggle("menu-open");
    document
      .getElementById("menuToggle")
      .setAttribute("aria-expanded", String(open));
  };
  const toggle = document.getElementById("themeToggle");
  function themeLabel() {
    toggle.textContent =
      document.documentElement.dataset.theme === "dark" ? "浅色" : "深色";
  }
  toggle.onclick = () => {
    const value =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = value;
    try {
      localStorage.setItem("ops-theme", value);
    } catch {}
    themeLabel();
    window.dispatchEvent(new Event("ops-theme"));
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.body.classList.remove("menu-open");
      document
        .getElementById("menuToggle")
        .setAttribute("aria-expanded", "false");
    }
  });
  window.addEventListener("hashchange", active);
  active();
  themeLabel();
})();
