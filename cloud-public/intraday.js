const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const CACHE_MS = 45_000;

const elements = {
  dialog: document.querySelector("#intradayDialog"),
  title: document.querySelector("#intradayTitle"),
  subtitle: document.querySelector("#intradaySubtitle"),
  summary: document.querySelector("#intradaySummary"),
  closeButton: document.querySelector("#intradayClose"),
  refreshButton: document.querySelector("#intradayRefresh"),
  state: document.querySelector("#intradayState"),
  chart: document.querySelector("#intradayChart"),
  readout: document.querySelector("#intradayReadout"),
  period: document.querySelector("#intradayPeriod"),
};

const state = {
  code: "",
  name: "",
  date: "",
  bar: null,
  previousClose: null,
  payload: null,
  requestId: 0,
  controller: null,
  cache: new Map(),
  renderFrame: 0,
  geometry: null,
  resizeObserver: null,
};

function formatPrice(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(2) : "--";
}

function formatSigned(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return "--";
  }
  return `${number >= 0 ? "+" : ""}${number.toFixed(2)}%`;
}

function formatVolume(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return "--";
  }
  if (number >= 100_000_000) {
    return `${(number / 100_000_000).toFixed(2)}亿手`;
  }
  if (number >= 10_000) {
    return `${(number / 10_000).toFixed(2)}万手`;
  }
  return `${Math.round(number)}手`;
}

function svgElement(tag, attributes = {}) {
  const element = document.createElementNS(SVG_NAMESPACE, tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== null && value !== undefined) {
      element.setAttribute(name, String(value));
    }
  }
  return element;
}

function apiPath(code, date) {
  const path =
    window.__SCREENER_STATIC_DEPLOYMENT__ === true
      ? "/.netlify/functions/intraday"
      : "/api/intraday";
  return `${path}?${new URLSearchParams({ code, date })}`;
}

function createSummaryItem(label, value, className = "") {
  const item = document.createElement("div");
  item.className = `kline-summary-item ${className}`.trim();
  const caption = document.createElement("span");
  caption.textContent = label;
  const strong = document.createElement("strong");
  strong.textContent = value;
  item.append(caption, strong);
  return item;
}

function renderSummary() {
  const bar = state.bar ?? {};
  const previousClose = Number(state.previousClose);
  const change =
    Number.isFinite(previousClose) && previousClose > 0
      ? ((bar.close - previousClose) / previousClose) * 100
      : null;
  elements.summary.replaceChildren(
    createSummaryItem("开盘", formatPrice(bar.open)),
    createSummaryItem("最高", formatPrice(bar.high)),
    createSummaryItem("最低", formatPrice(bar.low)),
    createSummaryItem("收盘", formatPrice(bar.close), "is-accent"),
    createSummaryItem("涨跌幅", formatSigned(change)),
    createSummaryItem("成交量", formatVolume(bar.volume)),
  );
}

function setChartMessage({
  title,
  detail = "",
  loading = false,
  error = false,
}) {
  elements.state.className = "kline-state";
  elements.state.classList.toggle("is-loading", loading);
  elements.state.classList.toggle("is-error", error);
  elements.state.replaceChildren();
  const mark = document.createElement("span");
  mark.className = "kline-state-mark";
  mark.setAttribute("aria-hidden", "true");
  mark.textContent = error ? "!" : loading ? "" : "分";
  const copy = document.createElement("div");
  const strong = document.createElement("strong");
  strong.textContent = title;
  copy.append(strong);
  if (detail) {
    const small = document.createElement("span");
    small.textContent = detail;
    copy.append(small);
  }
  elements.state.append(mark, copy);
}

function showChartMessage(options) {
  elements.chart.setAttribute("hidden", "");
  elements.state.removeAttribute("hidden");
  setChartMessage(options);
}

function showChart() {
  elements.state.setAttribute("hidden", "");
  elements.chart.removeAttribute("hidden");
}

function setLoadingState() {
  elements.refreshButton.disabled = true;
  elements.refreshButton.textContent = "正在获取…";
  showChartMessage({
    title: "正在读取日内 K 线",
    detail: `获取 ${state.date} 的逐分钟行情…`,
    loading: true,
  });
}

function setReadyControls() {
  elements.refreshButton.disabled = false;
  elements.refreshButton.textContent = "刷新明细";
}

function updateReadout(bar) {
  if (!bar) {
    elements.readout.textContent = "移动鼠标或轻触图表查看该分钟的行情";
    return;
  }
  const previousClose = Number(state.previousClose);
  const change =
    Number.isFinite(previousClose) && previousClose > 0
      ? ((bar.close - previousClose) / previousClose) * 100
      : null;
  elements.readout.innerHTML = `
    <span class="kline-readout-date">${state.date} ${bar.time}</span>
    <span>开 <b>${formatPrice(bar.open)}</b></span>
    <span>高 <b>${formatPrice(bar.high)}</b></span>
    <span>低 <b>${formatPrice(bar.low)}</b></span>
    <span>收 <b>${formatPrice(bar.close)}</b></span>
    <span class="${bar.close >= bar.open ? "is-up" : "is-down"}">${formatSigned(
      change,
    )}</span>
    <span>量 <b>${formatVolume(bar.volume)}</b></span>
  `;
}

function drawLine(parent, points, color) {
  const validPoints = points.filter(Boolean);
  if (validPoints.length < 2) {
    return;
  }
  parent.append(
    svgElement("path", {
      d: validPoints
        .map(
          (point, index) =>
            `${index === 0 ? "M" : "L"}${point.x.toFixed(2)},${point.y.toFixed(
              2,
            )}`,
        )
        .join(" "),
      fill: "none",
      stroke: color,
      "stroke-width": "1.3",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
  );
}

function rangeIndices(count, wantedCount) {
  if (count <= 1) {
    return [0];
  }
  const indexes = new Set([0, count - 1]);
  const interior = Math.max(0, wantedCount - 2);
  for (let index = 1; index <= interior; index += 1) {
    indexes.add(Math.round((index * (count - 1)) / (interior + 1)));
  }
  return [...indexes].sort((left, right) => left - right);
}

function renderChart() {
  const bars = state.payload?.bars ?? [];
  if (!bars.length) {
    showChartMessage({
      title: "暂无日内数据",
      detail: "行情源没有返回该交易日的分钟 K。",
      error: true,
    });
    return;
  }
  showChart();

  const chart = elements.chart;
  const width = Math.max(
    300,
    Math.round(elements.chart.parentElement?.clientWidth || 880),
  );
  const compact = width < 560;
  const height = compact ? 360 : 420;
  const left = compact ? 7 : 12;
  const right = compact ? 54 : 62;
  const top = 16;
  const bottom = 27;
  const volumeHeight = compact ? 55 : 70;
  const gap = 16;
  const plotRight = width - right;
  const volumeBottom = height - bottom;
  const volumeTop = volumeBottom - volumeHeight;
  const priceBottom = volumeTop - gap;
  const plotWidth = Math.max(1, plotRight - left);
  const slotWidth = plotWidth / bars.length;
  const bodyWidth = Math.max(1, Math.min(8, slotWidth * 0.64));

  const previousClose = Number(state.previousClose);
  const priceValues = bars
    .flatMap((bar) => [bar.high, bar.low])
    .concat(Number.isFinite(previousClose) ? [previousClose] : [])
    .filter(Number.isFinite);
  let priceMin = Math.min(...priceValues);
  let priceMax = Math.max(...priceValues);
  if (priceMax === priceMin) {
    priceMax += Math.max(0.02, priceMax * 0.01);
    priceMin -= Math.max(0.02, priceMin * 0.01);
  }
  const padding = (priceMax - priceMin) * 0.08;
  priceMax += padding;
  priceMin = Math.max(0, priceMin - padding);
  const priceSpan = priceMax - priceMin || 1;
  const maxVolume = Math.max(...bars.map((bar) => bar.volume), 1);
  const xAt = (index) => left + (index + 0.5) * slotWidth;
  const priceY = (price) =>
    top + ((priceMax - price) / priceSpan) * (priceBottom - top);
  const volumeY = (volume) =>
    volumeBottom - (volume / maxVolume) * volumeHeight;

  chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
  chart.setAttribute(
    "aria-label",
    `${state.name} ${state.code} ${state.date} ${state.payload.period}图`,
  );
  chart.replaceChildren();

  const defs = svgElement("defs");
  const clipPath = svgElement("clipPath", { id: "intradayPlotClip" });
  clipPath.append(
    svgElement("rect", {
      x: left,
      y: top,
      width: plotWidth,
      height: priceBottom - top,
    }),
  );
  defs.append(clipPath);
  chart.append(defs);

  const grid = svgElement("g", { class: "kline-grid" });
  const tickCount = compact ? 4 : 5;
  for (let index = 0; index <= tickCount; index += 1) {
    const ratio = index / tickCount;
    const price = priceMax - ratio * priceSpan;
    const y = top + ratio * (priceBottom - top);
    grid.append(
      svgElement("line", {
        x1: left,
        x2: plotRight,
        y1: y,
        y2: y,
      }),
    );
    const label = svgElement("text", {
      x: plotRight + (compact ? 6 : 8),
      y: y + 3.5,
    });
    label.textContent = price.toFixed(price >= 100 ? 1 : 2);
    grid.append(label);
  }
  grid.append(
    svgElement("line", {
      x1: left,
      x2: plotRight,
      y1: priceBottom + gap / 2,
      y2: priceBottom + gap / 2,
      class: "kline-separator",
    }),
  );
  chart.append(grid);

  if (Number.isFinite(previousClose)) {
    const previousY = priceY(previousClose);
    const previousLine = svgElement("line", {
      x1: left,
      x2: plotRight,
      y1: previousY,
      y2: previousY,
      class: "intraday-prev-line",
    });
    chart.append(previousLine);
  }

  const volumeLabel = svgElement("text", {
    x: left + 2,
    y: volumeTop + 9,
    class: "intraday-volume-label",
  });
  volumeLabel.textContent = `成交量 ${formatVolume(maxVolume)}`;
  chart.append(volumeLabel);

  const volumeGroup = svgElement("g", { class: "kline-volume" });
  const candleGroup = svgElement("g", {
    "clip-path": "url(#intradayPlotClip)",
  });
  const averageGroup = svgElement("g", {
    "clip-path": "url(#intradayPlotClip)",
  });

  let cumulativeAmount = 0;
  let cumulativeVolume = 0;
  const averagePoints = [];
  bars.forEach((bar, index) => {
    const x = xAt(index);
    const up = bar.close >= bar.open;
    const down = bar.close < bar.open;
    const color = up ? "#d64a43" : "#238b68";
    const colorClass = down ? "is-down" : "is-up";
    const topBody = priceY(Math.max(bar.open, bar.close));
    const bottomBody = priceY(Math.min(bar.open, bar.close));
    candleGroup.append(
      svgElement("line", {
        x1: x,
        x2: x,
        y1: priceY(bar.high),
        y2: priceY(bar.low),
        stroke: color,
        "stroke-width": compact ? "0.75" : "0.9",
        class: `kline-wick ${colorClass}`,
      }),
      svgElement("rect", {
        x: x - bodyWidth / 2,
        y: topBody,
        width: bodyWidth,
        height: Math.max(1, bottomBody - topBody),
        fill: color,
        stroke: color,
        "stroke-width": "0.35",
        class: `kline-body ${colorClass}`,
      }),
    );
    volumeGroup.append(
      svgElement("rect", {
        x: x - Math.max(0.7, bodyWidth / 2),
        y: volumeY(bar.volume),
        width: Math.max(1.2, bodyWidth),
        height: Math.max(0.6, volumeBottom - volumeY(bar.volume)),
        fill: color,
        opacity: "0.34",
        class: `kline-volume-bar ${colorClass}`,
      }),
    );
    cumulativeAmount +=
      ((bar.open + bar.close + bar.high + bar.low) / 4) * bar.volume * 100;
    cumulativeVolume += bar.volume * 100;
    if (cumulativeVolume > 0) {
      averagePoints.push({
        x,
        y: priceY(cumulativeAmount / cumulativeVolume),
      });
    }
  });

  drawLine(averageGroup, averagePoints, "#df8b11");
  chart.append(volumeGroup, candleGroup, averageGroup);

  const datesGroup = svgElement("g", { class: "kline-dates" });
  for (const index of rangeIndices(bars.length, compact ? 4 : 6)) {
    const label = svgElement("text", {
      x: Math.min(plotRight - 17, Math.max(left + 17, xAt(index))),
      y: height - 7,
      "text-anchor": "middle",
    });
    label.textContent = bars[index].time;
    datesGroup.append(label);
  }
  chart.append(datesGroup);

  const crosshair = svgElement("g", {
    class: "kline-crosshair",
    visibility: "hidden",
  });
  const crosshairLine = svgElement("line", {
    y1: top,
    y2: volumeBottom,
    x1: 0,
    x2: 0,
  });
  crosshair.append(crosshairLine);
  chart.append(crosshair);

  const interaction = svgElement("rect", {
    x: left,
    y: top,
    width: plotWidth,
    height: volumeBottom - top,
    fill: "transparent",
    class: "kline-interaction is-static",
  });
  chart.append(interaction);

  state.geometry = {
    bars,
    left,
    width,
    slotWidth,
    crosshair,
    crosshairLine,
  };

  const selectedIndex = (event) => {
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0) {
      return null;
    }
    const chartX = ((event.clientX - bounds.left) / bounds.width) * width;
    return Math.max(
      0,
      Math.min(
        bars.length - 1,
        Math.floor((chartX - left) / slotWidth),
      ),
    );
  };

  const showCrosshair = (index) => {
    const x = left + (index + 0.5) * slotWidth;
    crosshairLine.setAttribute("x1", x);
    crosshairLine.setAttribute("x2", x);
    crosshair.setAttribute("visibility", "visible");
    updateReadout(bars[index]);
  };

  interaction.addEventListener("pointermove", (event) => {
    const index = selectedIndex(event);
    if (index !== null) {
      showCrosshair(index);
    }
  });
  interaction.addEventListener("pointerdown", (event) => {
    const index = selectedIndex(event);
    if (index !== null) {
      showCrosshair(index);
    }
  });
  interaction.addEventListener("pointerleave", () => {
    crosshair.setAttribute("visibility", "hidden");
    updateReadout(bars.at(-1));
  });
  updateReadout(bars.at(-1));
}

function scheduleRender() {
  cancelAnimationFrame(state.renderFrame);
  state.renderFrame = requestAnimationFrame(() => {
    if (elements.dialog.open && state.payload) {
      renderChart();
    }
  });
}

async function loadIntraday({ force = false } = {}) {
  const { code, date } = state;
  const cacheKey = `${code}:${date}`;
  const requestId = ++state.requestId;
  const cached = state.cache.get(cacheKey);
  if (!force && cached && Date.now() - cached.savedAt < CACHE_MS) {
    state.payload = cached.payload;
    setReadyControls();
    elements.subtitle.textContent = `${state.payload.period} · 不复权 · ${date}`;
    elements.period.textContent = state.payload.period;
    scheduleRender();
    return;
  }

  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  const timeout = setTimeout(() => controller.abort(), 18_000);
  setLoadingState();
  try {
    const response = await fetch(apiPath(code, date), {
      cache: "no-store",
      signal: controller.signal,
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok || !Array.isArray(payload.bars)) {
      throw new Error(payload.error || "日内明细接口暂时不可用");
    }
    if (requestId !== state.requestId || code !== state.code) {
      return;
    }
    state.payload = payload;
    state.cache.set(cacheKey, {
      savedAt: Date.now(),
      payload,
    });
    setReadyControls();
    elements.subtitle.textContent = `${payload.period} · 不复权 · ${date}`;
    elements.period.textContent = payload.period;
    scheduleRender();
  } catch (error) {
    if (error.name === "AbortError" || requestId !== state.requestId) {
      return;
    }
    setReadyControls();
    showChartMessage({
      title: "该日期暂时没有分钟明细",
      detail: `${error.message || "行情源暂时不可用"}；你仍可查看日 K、成交量与均线。`,
      error: true,
    });
    elements.readout.textContent = "未获取到该交易日的日内 K 线";
  } finally {
    clearTimeout(timeout);
  }
}

export function openIntraday({
  code,
  name,
  date,
  bar,
  previousClose,
}) {
  if (!elements.dialog || !code || !date) {
    return;
  }
  state.code = String(code);
  state.name = String(name || state.code);
  state.date = String(date);
  state.bar = bar;
  state.previousClose = previousClose;
  state.payload = null;
  state.geometry = null;
  state.requestId += 1;
  elements.title.textContent = `${state.name} · ${state.date}`;
  elements.subtitle.textContent = `正在读取 ${state.date} 的日内 K 线`;
  elements.period.textContent = "读取中";
  renderSummary();
  elements.chart.replaceChildren();
  elements.readout.textContent = "正在准备分钟行情…";
  elements.refreshButton.disabled = true;
  if (!elements.dialog.open) {
    elements.dialog.showModal();
  }
  if (state.resizeObserver && elements.chart.parentElement) {
    state.resizeObserver.disconnect();
    state.resizeObserver.observe(elements.chart.parentElement);
  }
  loadIntraday();
}

export function closeIntraday() {
  if (elements.dialog?.open) {
    elements.dialog.close();
  }
}

if (elements.dialog) {
  state.resizeObserver = new ResizeObserver(scheduleRender);
  elements.closeButton?.addEventListener("click", closeIntraday);
  elements.refreshButton?.addEventListener("click", () => {
    loadIntraday({ force: true });
  });
  elements.dialog.addEventListener("click", (event) => {
    if (event.target === elements.dialog) {
      closeIntraday();
    }
  });
  elements.dialog.addEventListener("close", () => {
    state.requestId += 1;
    state.controller?.abort();
    state.resizeObserver?.disconnect();
  });
}
