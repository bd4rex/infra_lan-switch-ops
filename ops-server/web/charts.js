(function () {
  const charts = new Map();
  const clock = (at) =>
    new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(at * 1000));
  function draw(
    id,
    points,
    kind = "traffic",
    directionLabels = {},
    period = 600,
  ) {
    charts.get(id)?.destroy();
    charts.delete(id);
    const canvas = document.getElementById(id);
    if (!canvas || !window.Chart || !points.length) return;
    const samples = [];
    for (const point of points) {
      const previous = samples.at(-1);
      const scheduled =
        previous &&
        period === 30 &&
        previous.at % 3600 >= 449 &&
        previous.at % 3600 <= 459 &&
        point.at % 3600 >= 505 &&
        point.at % 3600 <= 515 &&
        point.at - previous.at <= 65 &&
        Number.isFinite(point.seconds) &&
        Math.abs(point.at - previous.at - point.seconds) < 2;
      if (previous && !scheduled && point.at - previous.at > period * 1.6)
        samples.push({
          at: previous.at + 1,
          rx: null,
          tx: null,
          clients: null,
        });
      samples.push(point);
    }
    const colors = {
      text: getComputedStyle(document.documentElement)
        .getPropertyValue("--muted")
        .trim(),
      grid: getComputedStyle(document.documentElement)
        .getPropertyValue("--line")
        .trim(),
    };
    const traffic = [
      {
        label: directionLabels.rx || "RX 收",
        data: samples.map((p) => ({
          x: p.at * 1000,
          y: typeof p.rx === "number" ? p.rx / 1e6 : null,
        })),
        borderColor: "#087e8b",
        backgroundColor: "#087e8b18",
      },
      {
        label: directionLabels.tx || "TX 发",
        data: samples.map((p) => ({
          x: p.at * 1000,
          y: typeof p.tx === "number" ? p.tx / 1e6 : null,
        })),
        borderColor: "#6780b8",
        backgroundColor: "#6780b818",
      },
    ];
    const datasets =
      kind === "power"
        ? [
            {
              label: period === 3600 ? "小时平均功率" : "实测功率",
              data: samples.map((p) => ({
                x: p.at * 1000,
                y: p.watts ?? null,
              })),
              borderColor: "#087e8b",
              backgroundColor: "#087e8b18",
            },
            ...(period === 3600
              ? [
                  {
                    label: "小时最高",
                    data: samples.map((p) => ({
                      x: p.at * 1000,
                      y: p.wattsMax ?? null,
                    })),
                    borderColor: "#be7d27",
                  },
                ]
              : []),
          ]
        : kind === "clients"
          ? [
              {
                label: "关联终端",
                data: samples.map((p) => ({
                  x: p.at * 1000,
                  y: p.clients ?? null,
                })),
                borderColor: "#087e8b",
                backgroundColor: "#087e8b18",
              },
            ]
          : traffic;
    const chart = new Chart(canvas, {
      type: "line",
      data: {
        datasets: datasets.map((d) => ({
          ...d,
          borderWidth: 1.7,
          pointRadius: points.length < 8 ? 3 : 0,
          pointHitRadius: 7,
          tension: 0,
          spanGaps: false,
          fill: false,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { intersect: false, mode: "index" },
        plugins: {
          tooltip: {
            callbacks: {
              title: (items) =>
                items.length ? clock(items[0].parsed.x / 1000) : "",
            },
          },
          legend: {
            display: true,
            labels: { color: colors.text, boxWidth: 12, font: { size: 10 } },
          },
        },
        scales: {
          x: {
            type: "linear",
            ticks: {
              callback: (value) => clock(value / 1000),
              maxTicksLimit: 4,
              color: colors.text,
              font: { size: 9 },
            },
            grid: { display: false },
          },
          y: {
            beginAtZero: true,
            title: {
              display: true,
              text:
                kind === "power" ? "W" : kind === "clients" ? "终端数" : "Mbps",
              color: colors.text,
              font: { size: 10 },
            },
            ticks: { color: colors.text, maxTicksLimit: 4, font: { size: 9 } },
            grid: { color: colors.grid },
          },
        },
      },
    });
    charts.set(id, chart);
  }
  window.OpsCharts = { draw, clock };
})();
