import {
  closeIntraday,
  openIntraday,
} from "./intraday.js?v=7";
import { apiUrl } from "./api-config.js?v=1";
import { fetchDirectKline } from "./direct-market.js?v=1";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const RANGE_OPTIONS = new Set([60, 120, 250]);
const CHART_CACHE_MS = 45_000;

const elements = {
  dialog: document.querySelector("#klineDialog"),
  title: document.querySelector("#klineTitle"),
  subtitle: document.querySelector("#klineSubtitle"),
  summary: document.querySelector("#klineSummary"),
  closeButton: document.querySelector("#klineClose"),
  refreshButton: document.querySelector("#klineRefresh"),
  state: document.querySelector("#klineState"),
  chart: document.querySelector("#klineChart"),
  readout: document.querySelector("#klineReadout"),
  earlierButton: document.querySelector("#klineEarlier"),
  laterButton: document.querySelector("#klineLater"),
  latestButton: document.querySelector("#klineLatest"),
  windowLabel: document.querySelector("#klineWindow"),
  rangeButtons: [...document.querySelectorAll("[data-kline-range]")],
  maButtons: [...document.querySelectorAll("[data-kline-ma]")],
};

const state = {
  code: "",
  name: "",
  row: null,
  payload: null,
  range: 120,
  visibleMa: new Map([
    ["ma30", true],
    ["ma60", true],
    ["ma250", true],
  ]),
  requestId: 0,
  controller: null,
  cache: new Map(),
  renderFrame: 0,
  geometry: null,
  resizeObserver: null,
  viewEndIndex: null,
  drag: null,
  lastClick: null,
};

function formatPrice(value, digits = 2) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(digits) : "--";
}

function formatSigned(value, digits = 3) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return "--";
  }
  return `${number >= 0 ? "+" : ""}${number.toFixed(digits)}%`;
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

function clientToChartPoint(chart, clientX, clientY) {
  const matrix = chart.getScreenCTM?.();
  if (!matrix) {
    return null;
  }
  const point = chart.createSVGPoint();
  point.x = clientX;
  point.y = clientY;
  return point.matrixTransform(matrix.inverse());
}

function apiPath(code) {
  const isStaticDeployment =
    window.__SCREENER_STATIC_DEPLOYMENT__ === true;
  const path = isStaticDeployment
    ? "/.netlify/functions/kline"
    : "/api/kline";
  const query = new URLSearchParams({
    code,
    limit: "520",
  });
  return apiUrl(`${path}?${query}`);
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
  const row = state.row ?? {};
  const gapRatio = Number(row.gapToPrice);
  elements.summary.replaceChildren(
    createSummaryItem("当前价 x", formatPrice(row.close)),
    createSummaryItem("MA30", formatPrice(row.ma30, 3)),
    createSummaryItem("MA60", formatPrice(row.ma60, 3)),
    createSummaryItem("MA250", formatPrice(row.ma250, 3)),
    createSummaryItem(
      "(MA30−MA60)/x",
      Number.isFinite(gapRatio) ? `${gapRatio.toFixed(3)}x` : "--",
      "is-accent",
    ),
  );
}

function setChartState({ title, detail = "", loading = false, error = false }) {
  elements.state.className = "kline-state";
  elements.state.classList.toggle("is-loading", loading);
  elements.state.classList.toggle("is-error", error);
  elements.state.replaceChildren();
  const mark = document.createElement("span");
  mark.className = "kline-state-mark";
  mark.setAttribute("aria-hidden", "true");
  mark.textContent = error ? "!" : loading ? "" : "K";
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

function showChart() {
  elements.state.setAttribute("hidden", "");
  elements.chart.removeAttribute("hidden");
}

function showChartMessage(options) {
  elements.chart.setAttribute("hidden", "");
  elements.state.removeAttribute("hidden");
  setChartState(options);
}

function setLoadingState() {
  elements.refreshButton.disabled = true;
  elements.refreshButton.textContent = "正在获取…";
  showChartMessage({
    title: "正在获取日 K 线",
    detail: "使用前复权日线计算 MA30、MA60 和 MA250…",
    loading: true,
  });
}

function setReadyControls() {
  elements.refreshButton.disabled = false;
  elements.refreshButton.textContent = "刷新 K 线";
}

function clampViewEnd(value, total, range) {
  return Math.max(range - 1, Math.min(total - 1, value));
}

function currentWindow() {
  const bars = state.payload?.bars ?? [];
  if (!bars.length) {
    return { bars: [], start: 0, end: -1, total: 0 };
  }
  const end = clampViewEnd(
    state.viewEndIndex ?? bars.length - 1,
    bars.length,
    Math.min(state.range, bars.length),
  );
  state.viewEndIndex = end;
  const start = Math.max(0, end - state.range + 1);
  return {
    bars: bars.slice(start, end + 1),
    start,
    end,
    total: bars.length,
  };
}

function visibleBars() {
  return currentWindow().bars;
}

function updatePanControls(barWindow) {
  const first = barWindow.bars[0];
  const last = barWindow.bars.at(-1);
  if (!first || !last) {
    elements.windowLabel.textContent = "暂无区间";
    elements.earlierButton.disabled = true;
    elements.laterButton.disabled = true;
    elements.latestButton.disabled = true;
    return;
  }
  elements.windowLabel.textContent = `${first.date} 至 ${last.date} · ${barWindow.start + 1}-${barWindow.end + 1}/${barWindow.total}`;
  elements.earlierButton.disabled = barWindow.start <= 0;
  elements.laterButton.disabled = barWindow.end >= barWindow.total - 1;
  elements.latestButton.disabled = barWindow.end >= barWindow.total - 1;
}

function panBy(bars, { absolute = false } = {}) {
  const allBars = state.payload?.bars ?? [];
  if (!allBars.length) {
    return;
  }
  const currentEnd = state.viewEndIndex ?? allBars.length - 1;
  state.viewEndIndex = clampViewEnd(
    absolute ? bars : currentEnd + bars,
    allBars.length,
    Math.min(state.range, allBars.length),
  );
  scheduleRender();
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

function updateReadout(bar) {
  if (!bar) {
    elements.readout.textContent =
      "移动查看单日数据 · 按住左右拖动 · 双击单日打开连续分时";
    return;
  }
  const change =
    bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : null;
  elements.readout.innerHTML = `
    <span class="kline-readout-date">${bar.date}</span>
    <span>开 <b>${formatPrice(bar.open)}</b></span>
    <span>高 <b>${formatPrice(bar.high)}</b></span>
    <span>低 <b>${formatPrice(bar.low)}</b></span>
    <span>收 <b>${formatPrice(bar.close)}</b></span>
    <span class="${bar.close >= bar.open ? "is-up" : "is-down"}">${formatSigned(
      change,
      2,
    )}</span>
    <span>成交量 <b>${formatVolume(bar.volume)}</b></span>
    <span class="kline-readout-action">双击打开日内分时</span>
  `;
}

function drawLine(parent, points, color, className) {
  const validPoints = points.filter(Boolean);
  if (validPoints.length < 2) {
    return;
  }
  const path = svgElement("path", {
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
    "stroke-width": "1.7",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    class: className,
  });
  parent.append(path);
}

function renderChart() {
  const barWindow = currentWindow();
  const bars = barWindow.bars;
  const chart = elements.chart;
  if (!bars.length) {
    showChartMessage({
      title: "暂无 K 线数据",
      detail: "行情源没有返回可展示的日线记录。",
      error: true,
    });
    return;
  }
  showChart();

  const chartBounds = chart.getBoundingClientRect();
  const shell = chart.parentElement;
  const width = Math.max(
    300,
    Math.round(chartBounds.width || shell?.clientWidth || 880),
  );
  const compact = width < 560;
  const measuredHeight = Math.round(chartBounds.height || shell?.clientHeight || 0);
  const height = Math.max(
    compact ? 340 : 420,
    measuredHeight || (compact ? 390 : 480),
  );
  const left = compact ? 7 : 12;
  const rightLabelWidth = compact ? 52 : 61;
  const top = 17;
  const bottom = 28;
  const volumeHeight = compact ? 55 : 72;
  const panelGap = 17;
  const plotRight = width - rightLabelWidth;
  const volumeBottom = height - bottom;
  const volumeTop = volumeBottom - volumeHeight;
  const priceBottom = volumeTop - panelGap;
  const plotWidth = Math.max(1, plotRight - left);
  const slotWidth = plotWidth / bars.length;
  const bodyWidth = Math.max(1.4, Math.min(12, slotWidth * 0.68));

  const maValues = [];
  if (state.visibleMa.get("ma30")) {
    maValues.push(...bars.map((bar) => bar.ma30));
  }
  if (state.visibleMa.get("ma60")) {
    maValues.push(...bars.map((bar) => bar.ma60));
  }
  if (state.visibleMa.get("ma250")) {
    maValues.push(...bars.map((bar) => bar.ma250));
  }
  const priceValues = [
    ...bars.map((bar) => bar.high),
    ...bars.map((bar) => bar.low),
    ...maValues,
  ].filter((value) => Number.isFinite(value));
  let priceMin = Math.min(...priceValues);
  let priceMax = Math.max(...priceValues);
  if (!Number.isFinite(priceMin) || !Number.isFinite(priceMax)) {
    priceMin = 0;
    priceMax = 1;
  }
  if (priceMax === priceMin) {
    priceMax += Math.max(0.1, priceMax * 0.02);
    priceMin -= Math.max(0.1, priceMin * 0.02);
  }
  const padding = (priceMax - priceMin) * 0.07;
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
    `${state.name} ${state.code} 最近 ${bars.length} 个交易日前复权日 K 线图`,
  );
  chart.replaceChildren();

  const defs = svgElement("defs");
  const clipPath = svgElement("clipPath", { id: "klinePlotClip" });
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
      "text-anchor": "start",
    });
    label.textContent = price.toFixed(price >= 100 ? 1 : 2);
    grid.append(label);
  }
  grid.append(
    svgElement("line", {
      x1: left,
      x2: plotRight,
      y1: priceBottom + panelGap / 2,
      y2: priceBottom + panelGap / 2,
      class: "kline-separator",
    }),
  );
  chart.append(grid);

  const volumeTitle = svgElement("text", {
    x: left + 2,
    y: volumeTop + 9,
    class: "kline-volume-title",
  });
  volumeTitle.textContent = `成交量 ${formatVolume(maxVolume)}`;
  chart.append(volumeTitle);

  const volumeGroup = svgElement("g", { class: "kline-volume" });
  const candleGroup = svgElement("g", {
    "clip-path": "url(#klinePlotClip)",
  });
  const maGroup = svgElement("g", {
    "clip-path": "url(#klinePlotClip)",
  });

  bars.forEach((bar, index) => {
    const x = xAt(index);
    const up = bar.close >= bar.open;
    const colorClass = up ? "is-up" : "is-down";
    const color = up ? "#d64a43" : "#238b68";
    const topBody = priceY(Math.max(bar.open, bar.close));
    const bottomBody = priceY(Math.min(bar.open, bar.close));

    candleGroup.append(
      svgElement("line", {
        x1: x,
        x2: x,
        y1: priceY(bar.high),
        y2: priceY(bar.low),
        stroke: color,
        "stroke-width": compact ? "0.8" : "1",
        class: `kline-wick ${colorClass}`,
      }),
      svgElement("rect", {
        x: x - bodyWidth / 2,
        y: topBody,
        width: bodyWidth,
        height: Math.max(1.1, bottomBody - topBody),
        fill: color,
        stroke: color,
        "stroke-width": "0.45",
        class: `kline-body ${colorClass}`,
      }),
    );
    volumeGroup.append(
      svgElement("rect", {
        x: x - Math.max(0.8, bodyWidth / 2),
        y: volumeY(bar.volume),
        width: Math.max(1.5, bodyWidth),
        height: Math.max(0.7, volumeBottom - volumeY(bar.volume)),
        fill: color,
        opacity: "0.3",
        class: `kline-volume-bar ${colorClass}`,
      }),
    );
  });

  const maLines = [
    ["ma30", "#d18a13"],
    ["ma60", "#3679c5"],
    ["ma250", "#8558bd"],
  ];
  for (const [key, color] of maLines) {
    if (!state.visibleMa.get(key)) {
      continue;
    }
    drawLine(
      maGroup,
      bars.map((bar, index) =>
        Number.isFinite(bar[key])
          ? { x: xAt(index), y: priceY(bar[key]) }
          : null,
      ),
      color,
      `kline-ma kline-${key}`,
    );
  }
  chart.append(volumeGroup, candleGroup, maGroup);

  const datesGroup = svgElement("g", { class: "kline-dates" });
  for (const index of rangeIndices(bars.length, compact ? 3 : 5)) {
    const label = svgElement("text", {
      x: Math.min(plotRight - 25, Math.max(left + 25, xAt(index))),
      y: height - 7,
      "text-anchor": "middle",
    });
    label.textContent = bars[index].date.slice(5).replace("-", "/");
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
    class: "kline-interaction",
  });
  chart.append(interaction);

  state.geometry = {
    bars,
    globalStartIndex: barWindow.start,
    left,
    plotWidth,
    plotRight,
    width,
    crosshair,
    crosshairLine,
  };
  updatePanControls(barWindow);

  const selectedIndex = (event) => {
    const geometry = state.geometry;
    if (!geometry) {
      return null;
    }
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0) {
      return null;
    }
    const point = clientToChartPoint(chart, event.clientX, event.clientY);
    const chartX =
      point?.x ?? ((event.clientX - bounds.left) / bounds.width) * width;
    return Math.max(
      0,
      Math.min(
        geometry.bars.length - 1,
        Math.floor((chartX - geometry.left) / slotWidth),
      ),
    );
  };

  const showCrosshair = (index) => {
    const geometry = state.geometry;
    if (!geometry || index === null) {
      return;
    }
    const x = geometry.left + (index + 0.5) * slotWidth;
    geometry.crosshairLine.setAttribute("x1", x);
    geometry.crosshairLine.setAttribute("x2", x);
    geometry.crosshair.setAttribute("visibility", "visible");
    updateReadout(geometry.bars[index]);
  };

  interaction.addEventListener("pointermove", (event) => {
    if (state.drag) {
      return;
    }
    const index = selectedIndex(event);
    if (index !== null) {
      showCrosshair(index);
      elements.chart.removeAttribute("aria-describedby");
    }
  });
  interaction.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !state.geometry) {
      return;
    }
    const index = selectedIndex(event);
    if (index !== null) {
      showCrosshair(index);
    }
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0 || index === null) {
      return;
    }
    const pixelPerBar = (bounds.width / width) * slotWidth;
    state.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startEndIndex: state.viewEndIndex,
      barIndex: index,
      pixelPerBar: Math.max(0.01, pixelPerBar),
      moved: false,
    };
    chart.classList.add("is-dragging");
    chart.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
  interaction.addEventListener("pointerleave", () => {
    if (state.geometry) {
      state.geometry.crosshair.setAttribute("visibility", "hidden");
    }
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

function handlePanMove(event) {
  const drag = state.drag;
  if (!drag || event.pointerId !== drag.pointerId) {
    return;
  }
  const deltaX = event.clientX - drag.startX;
  if (Math.abs(deltaX) >= 4) {
    drag.moved = true;
    state.lastClick = null;
  }
  if (!drag.moved) {
    return;
  }
  const allBars = state.payload?.bars ?? [];
  if (!allBars.length) {
    return;
  }
  const deltaBars = Math.round(deltaX / drag.pixelPerBar);
  const nextEnd = clampViewEnd(
    drag.startEndIndex - deltaBars,
    allBars.length,
    Math.min(state.range, allBars.length),
  );
  if (nextEnd !== state.viewEndIndex) {
    state.viewEndIndex = nextEnd;
    scheduleRender();
  }
  event.preventDefault();
}

function handlePanEnd(event, { cancelled = false } = {}) {
  const drag = state.drag;
  if (!drag || event.pointerId !== drag.pointerId) {
    return;
  }
  const geometry = state.geometry;
  const allBars = state.payload?.bars ?? [];
  state.drag = null;
  elements.chart.classList.remove("is-dragging");
  try {
    if (elements.chart.hasPointerCapture?.(event.pointerId)) {
      elements.chart.releasePointerCapture(event.pointerId);
    }
  } catch {
    // Pointer capture may already be released when the dialog closes.
  }
  if (cancelled || drag.moved || !geometry) {
    return;
  }
  const globalIndex = geometry.globalStartIndex + drag.barIndex;
  const selectedBar =
    geometry.bars[drag.barIndex] ?? allBars[globalIndex];
  if (!selectedBar) {
    return;
  }
  const clickedAt = performance.now();
  const previousClick = state.lastClick;
  if (
    previousClick &&
    previousClick.date === selectedBar.date &&
    clickedAt - previousClick.at <= 450
  ) {
    state.lastClick = null;
    openIntraday({
      code: state.code,
      name: state.name,
      date: selectedBar.date,
      bar: selectedBar,
      previousClose: allBars[globalIndex - 1]?.close ?? null,
    });
    return;
  }
  state.lastClick = {
    at: clickedAt,
    date: selectedBar.date,
  };
}

function setRange(range) {
  if (!RANGE_OPTIONS.has(range)) {
    return;
  }
  state.range = range;
  elements.rangeButtons.forEach((button) => {
    const active = Number(button.dataset.klineRange) === range;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  scheduleRender();
}

function setMaVisible(key) {
  if (!state.visibleMa.has(key)) {
    return;
  }
  state.visibleMa.set(key, !state.visibleMa.get(key));
  elements.maButtons.forEach((button) => {
    if (button.dataset.klineMa === key) {
      const active = state.visibleMa.get(key);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  });
  scheduleRender();
}

async function loadKline({ force = false } = {}) {
  const code = state.code;
  const requestId = ++state.requestId;
  const cached = state.cache.get(code);
  if (
    !force &&
    cached &&
    Date.now() - cached.savedAt < CHART_CACHE_MS
  ) {
    state.payload = cached.payload;
    setReadyControls();
    elements.subtitle.textContent = `日K · 前复权 · 数据截至 ${state.payload.marketDate}`;
    scheduleRender();
    return;
  }

  state.controller?.abort();
  const controller = new AbortController();
  state.controller = controller;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 30_000);
  setLoadingState();

  try {
    let payload;
    if (window.__SCREENER_DIRECT_MARKET__ === true) {
      payload = await fetchDirectKline(code, {
        limit: 520,
        signal: controller.signal,
      });
    } else {
      const response = await fetch(apiPath(code), {
        cache: "no-store",
        signal: controller.signal,
      });
      payload = await response.json();
      if (!response.ok || !payload.ok || !Array.isArray(payload.bars)) {
        throw new Error(payload.error || "日 K 线接口暂时不可用");
      }
    }
    if (requestId !== state.requestId || code !== state.code) {
      return;
    }
    state.payload = payload;
    state.cache.set(code, {
      savedAt: Date.now(),
      payload,
    });
    setReadyControls();
    elements.subtitle.textContent = `日K · 前复权 · 数据截至 ${payload.marketDate}`;
    scheduleRender();
  } catch (error) {
    if (requestId !== state.requestId || code !== state.code) {
      return;
    }
    if (error.name === "AbortError" && !timedOut) {
      return;
    }
    setReadyControls();
    if (timedOut) {
      showChartMessage({
        title: "日 K 线加载超时",
        detail: "行情接口响应较慢，请点击“刷新 K 线”重试。",
        error: true,
      });
      elements.readout.textContent = "日 K 线加载超时，请稍后重试";
    } else {
      showChartMessage({
        title: "K 线暂时无法加载",
        detail: `${error.message || "行情接口暂时不可用"}，可以稍后重试。`,
        error: true,
      });
      elements.readout.textContent = "未获取到可展示的日线数据";
    }
  } finally {
    clearTimeout(timeout);
  }
}

export function openKline({ code, name, row }) {
  if (!elements.dialog || !code) {
    return;
  }
  state.code = String(code);
  state.name = String(name || state.code);
  state.row = row ?? null;
  state.payload = null;
  state.geometry = null;
  state.viewEndIndex = null;
  state.drag = null;
  state.lastClick = null;
  state.requestId += 1;
  elements.title.textContent = `${state.name} ${state.code}`;
  elements.subtitle.textContent = "日K · 前复权 · 正在读取行情";
  renderSummary();
  elements.chart.replaceChildren();
  elements.readout.textContent = "正在准备图表…";
  elements.summary.hidden = false;
  elements.refreshButton.disabled = true;
  setRange(state.range);

  if (!elements.dialog.open) {
    elements.dialog.showModal();
  }
  if (state.resizeObserver && elements.chart.parentElement) {
    state.resizeObserver.disconnect();
    state.resizeObserver.observe(elements.chart.parentElement);
  }
  loadKline();
}

export function closeKline() {
  if (elements.dialog?.open) {
    elements.dialog.close();
  }
}

if (elements.dialog) {
  state.resizeObserver = new ResizeObserver(scheduleRender);
  elements.closeButton?.addEventListener("click", closeKline);
  elements.refreshButton?.addEventListener("click", () => {
    loadKline({ force: true });
  });
  elements.earlierButton?.addEventListener("click", () => {
    panBy(-Math.max(12, Math.round(state.range * 0.9)));
  });
  elements.laterButton?.addEventListener("click", () => {
    panBy(Math.max(12, Math.round(state.range * 0.9)));
  });
  elements.latestButton?.addEventListener("click", () => {
    const bars = state.payload?.bars ?? [];
    panBy(Math.max(0, bars.length - 1), { absolute: true });
  });
  elements.dialog.addEventListener("click", (event) => {
    if (event.target === elements.dialog) {
      closeKline();
    }
  });
  elements.dialog.addEventListener("close", () => {
    state.requestId += 1;
    state.drag = null;
    state.lastClick = null;
    elements.chart.classList.remove("is-dragging");
    state.controller?.abort();
    closeIntraday();
    state.resizeObserver?.disconnect();
  });
  window.addEventListener("pointermove", handlePanMove, { passive: false });
  window.addEventListener("pointerup", (event) => handlePanEnd(event));
  window.addEventListener("pointercancel", (event) => {
    handlePanEnd(event, { cancelled: true });
  });
  elements.rangeButtons.forEach((button) => {
    button.addEventListener("click", () => {
      setRange(Number(button.dataset.klineRange));
    });
  });
  elements.maButtons.forEach((button) => {
    button.addEventListener("click", () => {
      setMaVisible(button.dataset.klineMa);
    });
  });
  setRange(state.range);
}
