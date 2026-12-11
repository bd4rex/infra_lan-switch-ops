(function () {
  "use strict";
  const mainLinks = [
    ["overview", "总览", "dashboard.html#overview"],
    ["topology", "拓扑", "dashboard.html#topology"],
    ["locate", "终端定位", "other-devices.html"],
    ["devices", "设备", "dashboard.html#devices"],
    ["wireless", "无线", "wireless.html"],
    ["events", "事件", "dashboard.html#events"],
    ["providers", "来源核对", "provider-evidence.html"],
  ];
  const extraLinks = [
    ["inventory", "历史台账", "inventory.html"],
    ["compare", "快照对比", "dashboard.html#compare"],
    ["history", "历史记录", "dashboard.html#history"],
    ["about", "判读说明", "dashboard.html#about"],
  ];
  const page = document.body.dataset.page || "dashboard";
  let theme = "dark";
  try {
    theme = localStorage.getItem("ops-theme-compact") || theme;
  } catch {}
  document.documentElement.dataset.theme = theme;
  document.body.classList.add("ops-app", "compact-app");
  const shell = document.createElement("div");
  shell.className = "app-shell";
  const links = (rows) =>
    rows
      .map(
        ([key, title, href]) =>
          `<a href="${href}" data-page="${key}">${title}</a>`,
      )
      .join("");
  shell.innerHTML = `<a class="skip-link" href="#main">跳到主要内容</a><header class="app-header"><a class="app-brand" href="dashboard.html">内网运维平台 <span>校园网</span></a><span id="pageContext" class="sr-only"></span><form class="header-search" action="other-devices.html"><label class="sr-only" for="globalSearch">搜索终端</label><input id="globalSearch" name="q" type="search" placeholder="名称 / IP / MAC" autocomplete="off"><button type="submit">定位</button></form><button id="themeToggle" class="quiet-button" aria-label="切换深浅色">浅色</button></header><nav class="app-nav" aria-label="主导航">${links(mainLinks)}<button id="moreNav" aria-expanded="false" aria-controls="extraNav">更多 ▾</button></nav><div class="nav-extra" id="extraNav" hidden>${links(extraLinks)}</div>`;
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
  function closeMenu() {
    document.getElementById("extraNav").hidden = true;
    document.getElementById("moreNav").setAttribute("aria-expanded", "false");
  }
  function active() {
    let key =
      page === "dashboard" ? location.hash.slice(1) || "overview" : page;
    if (![...mainLinks, ...extraLinks].some((x) => x[0] === key))
      key = "overview";
    for (const a of shell.querySelectorAll("a[data-page]")) {
      a.classList.toggle("active", a.dataset.page === key);
      if (a.dataset.page === key) {
        a.setAttribute("aria-current", "page");
        document.getElementById("pageContext").textContent = a.textContent;
      } else a.removeAttribute("aria-current");
    }
    document.getElementById("moreNav").classList.toggle(
      "active",
      extraLinks.some((x) => x[0] === key),
    );
    closeMenu();
  }
  document.getElementById("moreNav").onclick = () => {
    const box = document.getElementById("extraNav");
    box.hidden = !box.hidden;
    document
      .getElementById("moreNav")
      .setAttribute("aria-expanded", String(!box.hidden));
  };
  document.addEventListener("click", (event) => {
    if (!event.target.closest("#moreNav,#extraNav")) closeMenu();
  });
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
      localStorage.setItem("ops-theme-compact", value);
    } catch {}
    label();
    window.dispatchEvent(new Event("ops-theme"));
  };
  window.addEventListener("hashchange", active);
  active();
  label();
})();
