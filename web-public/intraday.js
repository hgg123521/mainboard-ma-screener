import { apiUrl } from "./api-config.js?v=1";
import { fetchDirectIntraday } from "./direct-market.js?v=1";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const CACHE_MS = 25_000;
const AUTO_REFRESH_MS = 30_000;
const LAST_SESSION_SLOT = 240;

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
  autoRefreshTimer: null,
};

function formatPrice(value, digits = 2) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(digits) : "--";
}

function formatSigned(value, digits = 2) {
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

function formatClock(value) {
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function formatPeriod(payload) {
  const period = String(payload?.period ?? "").replace(/K$/i, "");
  return period ? `${period}连续分时` : "连续分时";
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

function apiPath(code, date) {
  const path =
    window.__SCREENER_STATIC_DEPLOYMENT__ === true
      ? "/.netlify/functions/intraday"
      : "/api/intraday";
  return apiUrl(`${path}?${new URLSearchParams({ code, date })}`);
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

function daySummary() {
  const bars = state.payload?.bars?.length
    ? state.payload.bars
    : state.bar
      ? [state.bar]
      : [];
  if (!bars.length) {
    return null;
  }
  const open = Number(bars[0].open);
  const close = Number(bars.at(-1).close);
  const high = Math.max(...bars.map((bar) => Number(bar.high)));
  const low = Math.min(...bars.map((bar) => Number(bar.low)));
  const volume = bars.reduce(
    (sum, bar) => sum + (Number(bar.volume) || 0),
    0,
  );
  const previousClose = Number(state.previousClose);
  const changePct =
    Number.isFinite(previousClose) && previousClose > 0
      ? ((close - previousClose) / previousClose) * 100
      : null;
  return { open, close, high, low, volume, changePct };
}

function renderSummary() {
  const summary = daySummary();
  const change = summary?.changePct ?? null;
  const changeClass =
    change > 0 ? "is-up" : change < 0 ? "is-down" : "is-flat";
  elements.summary.replaceChildren(
    createSummaryItem("今开", formatPrice(summary?.open)),
    createSummaryItem("最高", formatPrice(summary?.high)),
    createSummaryItem("最低", formatPrice(summary?.low)),
    createSummaryItem(
      state.payload ? "最新" : "收盘",
      formatPrice(summary?.close),
      "is-accent",
    ),
    createSummaryItem("涨跌幅", formatSigned(change), changeClass),
    createSummaryItem("成交量", formatVolume(summary?.volume)),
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

function setLoadingState({ silent = false } = {}) {
  elements.refreshButton.disabled = true;
  elements.refreshButton.textContent = silent ? "更新中…" : "正在获取…";
  if (silent) {
    return;
  }
  showChartMessage({
    title: "正在读取连续分时行情",
    detail: `获取 ${state.date} 的逐分钟价格与成交量…`,
    loading: true,
  });
}

function setReadyControls() {
  elements.refreshButton.disabled = false;
  elements.refreshButton.textContent = "刷新分时";
}

function changePercent(price) {
  const previousClose = Number(state.previousClose);
  return Number.isFinite(previousClose) && previousClose > 0
    ? ((Number(price) - previousClose) / previousClose) * 100
    : null;
}

function updateReadout(item, benchmarkItem = null) {
  if (!item) {
    elements.readout.textContent = "移动鼠标或轻触图表查看连续分时数据";
    return;
  }
  const { bar, average } = item;
  const pct = changePercent(bar.close);
  const colorClass =
    pct > 0 ? "is-up" : pct < 0 ? "is-down" : "";
  const benchmarkPreviousClose = Number(
    state.payload?.benchmark?.previousClose,
  );
  const benchmarkClose = Number(benchmarkItem?.bar?.close);
  const benchmarkPct =
    Number.isFinite(benchmarkPreviousClose) &&
    benchmarkPreviousClose > 0 &&
    Number.isFinite(benchmarkClose)
      ? ((benchmarkClose - benchmarkPreviousClose) /
          benchmarkPreviousClose) *
        100
      : null;
  const benchmarkClass =
    benchmarkPct > 0 ? "is-up" : benchmarkPct < 0 ? "is-down" : "";
  const benchmarkReadout = benchmarkItem
    ? `<span>上证 <b>${formatPrice(benchmarkClose)}</b></span>${
        benchmarkPct === null
          ? ""
          : `<span class="${benchmarkClass}">${formatSigned(
              benchmarkPct,
            )}</span>`
      }`
    : "";
  elements.readout.innerHTML = `
    <span class="kline-readout-date">${state.date} ${bar.time}</span>
    <span>价 <b>${formatPrice(bar.close)}</b></span>
    <span class="${colorClass}">${formatSigned(pct)}</span>
    <span>均价 <b>${formatPrice(average)}</b></span>
    ${benchmarkReadout}
    <span>高 <b>${formatPrice(bar.high)}</b></span>
    <span>低 <b>${formatPrice(bar.low)}</b></span>
    <span>量 <b>${formatVolume(bar.volume)}</b></span>
  `;
}

function slotIndex(time) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? ""));
  if (!match) {
    return null;
  }
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  if (minutes <= 11 * 60 + 30) {
    return Math.max(0, Math.min(120, minutes - (9 * 60 + 30)));
  }
  if (minutes < 13 * 60) {
    return 120;
  }
  return Math.min(
    LAST_SESSION_SLOT,
    120 + Math.max(0, minutes - 13 * 60),
  );
}

function drawLine(parent, points, color, width = 1.4, className = "") {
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
      "stroke-width": width,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: className,
    }),
  );
}

function buildChartItems(bars) {
  let cumulativeAmount = 0;
  let cumulativeVolume = 0;
  return bars
    .map((bar) => {
      const slot = slotIndex(bar.time);
      if (slot === null) {
        return null;
      }
      const typicalPrice =
        (Number(bar.open) +
          Number(bar.close) +
          Number(bar.high) +
          Number(bar.low)) /
        4;
      const volume = Math.max(0, Number(bar.volume) || 0);
      cumulativeAmount += typicalPrice * volume;
      cumulativeVolume += volume;
      return {
        bar,
        slot,
        average:
          cumulativeVolume > 0
            ? cumulativeAmount / cumulativeVolume
            : Number(bar.close),
      };
    })
    .filter(Boolean);
}

function buildBenchmarkItems(bars) {
  if (!Array.isArray(bars)) {
    return [];
  }
  return bars
    .map((bar) => {
      const slot = slotIndex(bar.time);
      const close = Number(bar.close);
      if (slot === null || !Number.isFinite(close)) {
        return null;
      }
      return { bar, slot, close };
    })
    .filter(Boolean);
}

function buildValueScale(values, reference = null, fallbackRatio = 0.01) {
  const finiteValues = values
    .map(Number)
    .filter((value) => Number.isFinite(value));
  const center = Number(reference);
  if (Number.isFinite(center) && center > 0) {
    const maxDeviation = finiteValues.reduce(
      (largest, value) => Math.max(largest, Math.abs(value - center)),
      0,
    );
    const fallback = Math.max(Math.abs(center) * fallbackRatio, 0.01);
    const halfSpan = Math.max(maxDeviation, fallback) * 1.08;
    const max = center + halfSpan;
    const min = Math.max(0, center - halfSpan);
    return { min, max, span: max - min || 1 };
  }
  if (!finiteValues.length) {
    return { min: 0, max: 1, span: 1 };
  }
  let min = Math.min(...finiteValues);
  let max = Math.max(...finiteValues);
  if (max === min) {
    const padding = Math.max(0.02, Math.abs(max) * 0.01);
    max += padding;
    min = Math.max(0, min - padding);
  }
  const padding = (max - min) * 0.08;
  max += padding;
  min = Math.max(0, min - padding);
  return { min, max, span: max - min || 1 };
}

function renderChart() {
  const bars = state.payload?.bars ?? [];
  const items = buildChartItems(bars);
  if (!items.length) {
    showChartMessage({
      title: "暂无日内分时数据",
      detail: "行情源没有返回该交易日的逐分钟行情。",
      error: true,
    });
    return;
  }
  showChart();

  const chart = elements.chart;
  const chartBounds = chart.getBoundingClientRect();
  const shell = chart.parentElement;
  const width = Math.max(
    320,
    Math.round(chartBounds.width || shell?.clientWidth || 900),
  );
  const compact = width < 620;
  const measuredHeight = Math.round(
    chartBounds.height || shell?.clientHeight || 0,
  );
  const height = Math.max(
    compact ? 380 : 500,
    measuredHeight || (compact ? 440 : 620),
  );
  const left = compact ? 8 : 14;
  const right = compact ? 74 : 90;
  const top = compact ? 24 : 28;
  const bottom = compact ? 24 : 26;
  const usableHeight = Math.max(240, height - top - bottom);
  const volumeHeight = Math.max(
    compact ? 68 : 88,
    Math.min(compact ? 110 : 156, usableHeight * 0.24),
  );
  const indexHeight = Math.max(
    compact ? 78 : 96,
    Math.min(compact ? 135 : 190, usableHeight * 0.27),
  );
  const gap = compact ? 8 : 10;
  const plotRight = width - right;
  const plotWidth = Math.max(1, plotRight - left);
  const volumeBottom = height - bottom;
  const volumeTop = volumeBottom - volumeHeight;
  const indexBottom = volumeTop - gap;
  const indexTop = indexBottom - indexHeight;
  const priceTop = top;
  const priceBottom = indexTop - gap;

  const previousClose = Number(state.previousClose);
  const hasPreviousClose =
    Number.isFinite(previousClose) && previousClose > 0;
  const priceValues = items
    .flatMap((item) => [
      Number(item.bar.close),
      Number(item.bar.high),
      Number(item.bar.low),
      item.average,
    ])
    .filter(Number.isFinite);
  const priceScale = buildValueScale(
    priceValues,
    hasPreviousClose ? previousClose : null,
    0.01,
  );

  const benchmark = state.payload?.benchmark ?? null;
  const benchmarkItems = buildBenchmarkItems(benchmark?.bars);
  const benchmarkByTime = new Map(
    benchmarkItems.map((item) => [item.bar.time, item]),
  );
  const benchmarkPreviousClose = Number(benchmark?.previousClose);
  const hasBenchmarkPreviousClose =
    Number.isFinite(benchmarkPreviousClose) &&
    benchmarkPreviousClose > 0;
  const benchmarkScale = buildValueScale(
    benchmarkItems.map((item) => item.close),
    hasBenchmarkPreviousClose ? benchmarkPreviousClose : null,
    0.004,
  );

  const maxVolume = Math.max(
    ...items.map((item) => Number(item.bar.volume) || 0),
    1,
  );
  const xAtSlot = (slot) =>
    left + (slot / LAST_SESSION_SLOT) * plotWidth;
  const priceY = (price) =>
    priceTop +
    ((priceScale.max - price) / priceScale.span) *
      (priceBottom - priceTop);
  const indexY = (price) =>
    indexTop +
    ((benchmarkScale.max - price) / benchmarkScale.span) *
      (indexBottom - indexTop);
  const volumeY = (volume) =>
    volumeBottom - (volume / maxVolume) * volumeHeight;
  const finalChange = hasPreviousClose
    ? changePercent(items.at(-1).bar.close)
    : 0;
  const priceColor = finalChange >= 0 ? "#d64a43" : "#238b68";

  chart.setAttribute("viewBox", `0 0 ${width} ${height}`);
  chart.setAttribute(
    "aria-label",
    `${state.name} ${state.code} ${state.date} 连续分时、上证指数对比与成交量`,
  );
  chart.replaceChildren();

  const defs = svgElement("defs");
  const priceClip = svgElement("clipPath", {
    id: "intradayPriceClip",
  });
  priceClip.append(
    svgElement("rect", {
      x: left,
      y: priceTop,
      width: plotWidth,
      height: priceBottom - priceTop,
    }),
  );
  const indexClip = svgElement("clipPath", {
    id: "intradayIndexClip",
  });
  indexClip.append(
    svgElement("rect", {
      x: left,
      y: indexTop,
      width: plotWidth,
      height: indexBottom - indexTop,
    }),
  );
  defs.append(priceClip, indexClip);
  chart.append(defs);

  chart.append(
    svgElement("rect", {
      x: left,
      y: priceTop,
      width: plotWidth,
      height: priceBottom - priceTop,
      class: "intraday-panel-bg is-price",
    }),
    svgElement("rect", {
      x: left,
      y: indexTop,
      width: plotWidth,
      height: indexBottom - indexTop,
      class: "intraday-panel-bg is-index",
    }),
    svgElement("rect", {
      x: left,
      y: volumeTop,
      width: plotWidth,
      height: volumeHeight,
      class: "intraday-panel-bg is-volume",
    }),
  );

  const grid = svgElement("g", { class: "kline-grid" });
  const tickCount = compact ? 4 : 5;
  for (let index = 0; index <= tickCount; index += 1) {
    const ratio = index / tickCount;
    const price = priceScale.max - ratio * priceScale.span;
    const y = priceTop + ratio * (priceBottom - priceTop);
    grid.append(
      svgElement("line", {
        x1: left,
        x2: plotRight,
        y1: y,
        y2: y,
      }),
    );
    const pct = hasPreviousClose
      ? ((price - previousClose) / previousClose) * 100
      : null;
    const label = svgElement("text", {
      x: plotRight + 6,
      y: y + 3.5,
      class: "intraday-price-label",
    });
    label.textContent =
      pct === null
        ? price.toFixed(2)
        : `${price.toFixed(2)} ${formatSigned(pct, 1)}`;
    if (pct !== null && pct > 0) {
      label.classList.add("is-up");
    } else if (pct !== null && pct < 0) {
      label.classList.add("is-down");
    }
    grid.append(label);
  }

  for (let index = 0; index <= 2; index += 1) {
    const ratio = index / 2;
    const value =
      benchmarkScale.max - ratio * benchmarkScale.span;
    const y = indexTop + ratio * (indexBottom - indexTop);
    grid.append(
      svgElement("line", {
        x1: left,
        x2: plotRight,
        y1: y,
        y2: y,
        class: "intraday-grid-line",
      }),
    );
    const label = svgElement("text", {
      x: plotRight + 6,
      y: y + 3.5,
      class: "intraday-index-label",
    });
    label.textContent = value.toFixed(2);
    grid.append(label);
  }

  for (let index = 0; index <= 2; index += 1) {
    const ratio = index / 2;
    const y = volumeTop + ratio * volumeHeight;
    grid.append(
      svgElement("line", {
        x1: left,
        x2: plotRight,
        y1: y,
        y2: y,
        class:
          index === 0
            ? "intraday-grid-line is-major"
            : "intraday-grid-line",
      }),
    );
  }

  for (const slot of [30, 60, 90, 120, 150, 180, 210]) {
    const x = xAtSlot(slot);
    const className = slot === 120 ? "is-major" : "";
    for (const [y1, y2] of [
      [priceTop, priceBottom],
      [indexTop, indexBottom],
      [volumeTop, volumeBottom],
    ]) {
      grid.append(
        svgElement("line", {
          x1: x,
          x2: x,
          y1,
          y2,
          class: `intraday-grid-line is-vertical ${className}`.trim(),
        }),
      );
    }
  }

  const panelTitles = [
    [priceTop + 13, "分时价格"],
    [indexTop + 13, benchmark?.name ?? "上证指数"],
    [volumeTop + 13, "成交量（手）"],
  ];
  for (const [y, text] of panelTitles) {
    const label = svgElement("text", {
      x: left + 5,
      y,
      class: "intraday-panel-title",
    });
    label.textContent = text;
    grid.append(label);
  }
  const volumeMaximum = svgElement("text", {
    x: plotRight - 4,
    y: volumeTop + 13,
    "text-anchor": "end",
    class: "intraday-volume-label",
  });
  volumeMaximum.textContent = `最大 ${formatVolume(maxVolume)}`;
  grid.append(volumeMaximum);
  chart.append(grid);

  if (hasPreviousClose) {
    const previousY = priceY(previousClose);
    chart.append(
      svgElement("line", {
        x1: left,
        x2: plotRight,
        y1: previousY,
        y2: previousY,
        class: "intraday-prev-line",
      }),
    );
  }

  const volumeGroup = svgElement("g", { class: "kline-volume" });
  const priceGroup = svgElement("g", {
    "clip-path": "url(#intradayPriceClip)",
  });
  const averageGroup = svgElement("g", {
    "clip-path": "url(#intradayPriceClip)",
  });
  const benchmarkGroup = svgElement("g", {
    "clip-path": "url(#intradayIndexClip)",
  });

  const pricePoints = items.map((item) => ({
    x: xAtSlot(item.slot),
    y: priceY(Number(item.bar.close)),
  }));
  const averagePoints = items.map((item) => ({
    x: xAtSlot(item.slot),
    y: priceY(item.average),
  }));
  const benchmarkPoints = benchmarkItems.map((item) => ({
    x: xAtSlot(item.slot),
    y: indexY(item.close),
  }));
  drawLine(priceGroup, pricePoints, priceColor, 1.8, "intraday-price-line");
  drawLine(
    averageGroup,
    averagePoints,
    "#df8b11",
    1.35,
    "intraday-average-line",
  );
  drawLine(
    benchmarkGroup,
    benchmarkPoints,
    "#2f79be",
    1.45,
    "intraday-benchmark-line",
  );

  const barWidth = Math.max(
    0.7,
    Math.min(compact ? 3.8 : 5, (plotWidth / LAST_SESSION_SLOT) * 0.7),
  );
  let previousPrice = hasPreviousClose
    ? previousClose
    : Number(items[0].bar.open);
  items.forEach((item) => {
    const close = Number(item.bar.close);
    const color = close >= previousPrice ? "#d64a43" : "#238b68";
    const x = xAtSlot(item.slot);
    const y = volumeY(Number(item.bar.volume) || 0);
    const rectX = Math.max(
      left,
      Math.min(plotRight - barWidth, x - barWidth / 2),
    );
    volumeGroup.append(
      svgElement("rect", {
        x: rectX,
        y,
        width: barWidth,
        height: Math.max(0.6, volumeBottom - y),
        fill: color,
        opacity: "0.72",
        class: "kline-volume-bar",
      }),
    );
    previousPrice = close;
  });
  chart.append(
    volumeGroup,
    benchmarkGroup,
    priceGroup,
    averageGroup,
  );

  const lastPoint = pricePoints.at(-1);
  chart.append(
    svgElement("circle", {
      cx: lastPoint.x,
      cy: lastPoint.y,
      r: compact ? 2.6 : 3.2,
      fill: priceColor,
      stroke: "#fff",
      "stroke-width": "1.2",
      class: "intraday-last-dot",
    }),
  );
  const lastPriceLabelY = Math.max(
    priceTop + 10,
    Math.min(priceBottom - 10, lastPoint.y),
  );
  const lastPriceLabelWidth = compact ? 44 : 52;
  chart.append(
    svgElement("rect", {
      x: plotRight + 3,
      y: lastPriceLabelY - 9,
      width: lastPriceLabelWidth,
      height: 18,
      rx: 4,
      fill: priceColor,
      class: "intraday-last-label-bg",
    }),
  );
  const lastPriceText = svgElement("text", {
    x: plotRight + 3 + lastPriceLabelWidth / 2,
    y: lastPriceLabelY + 3.5,
    "text-anchor": "middle",
    class: "intraday-last-label-text",
  });
  lastPriceText.textContent = formatPrice(items.at(-1).bar.close);
  chart.append(lastPriceText);

  const lastBenchmarkPoint = benchmarkPoints.at(-1);
  if (lastBenchmarkPoint && benchmarkItems.length) {
    chart.append(
      svgElement("circle", {
        cx: lastBenchmarkPoint.x,
        cy: lastBenchmarkPoint.y,
        r: compact ? 2.4 : 2.8,
        fill: "#2f79be",
        stroke: "#fff",
        "stroke-width": "1",
        class: "intraday-benchmark-dot",
      }),
    );
    const labelY = Math.max(
      indexTop + 10,
      Math.min(indexBottom - 10, lastBenchmarkPoint.y),
    );
    const labelWidth = compact ? 53 : 64;
    chart.append(
      svgElement("rect", {
        x: plotRight + 3,
        y: labelY - 9,
        width: labelWidth,
        height: 18,
        rx: 4,
        fill: "#2f79be",
        class: "intraday-last-label-bg",
      }),
    );
    const benchmarkText = svgElement("text", {
      x: plotRight + 3 + labelWidth / 2,
      y: labelY + 3.5,
      "text-anchor": "middle",
      class: "intraday-last-label-text",
    });
    benchmarkText.textContent = formatPrice(
      benchmarkItems.at(-1).close,
    );
    chart.append(benchmarkText);
  } else {
    const unavailable = svgElement("text", {
      x: left + plotWidth / 2,
      y: indexTop + (indexBottom - indexTop) / 2 + 4,
      "text-anchor": "middle",
      class: "intraday-panel-empty",
    });
    unavailable.textContent = "上证指数对比暂不可用";
    chart.append(unavailable);
  }

  const timeGroup = svgElement("g", { class: "kline-dates" });
  const timeTicks = [
    [0, "09:30", "start"],
    [60, "10:30", "middle"],
    [120, "11:30/13:00", "middle"],
    [180, "14:00", "middle"],
    [240, "15:00", "end"],
  ];
  for (const [slot, text, anchor] of timeTicks) {
    const label = svgElement("text", {
      x: xAtSlot(slot),
      y: height - 7,
      "text-anchor": anchor,
    });
    label.textContent = text;
    timeGroup.append(label);
  }
  chart.append(timeGroup);

  const crosshair = svgElement("g", {
    class: "kline-crosshair",
    visibility: "hidden",
  });
  const crosshairVertical = svgElement("line", {
    y1: priceTop,
    y2: volumeBottom,
    x1: 0,
    x2: 0,
  });
  const crosshairHorizontal = svgElement("line", {
    x1: left,
    x2: plotRight,
    y1: 0,
    y2: 0,
  });
  const crosshairDot = svgElement("circle", {
    cx: 0,
    cy: 0,
    r: 3,
    class: "kline-crosshair-dot",
  });
  crosshair.append(
    crosshairVertical,
    crosshairHorizontal,
    crosshairDot,
  );
  chart.append(crosshair);

  const interaction = svgElement("rect", {
    x: left,
    y: priceTop,
    width: plotWidth,
    height: volumeBottom - priceTop,
    fill: "transparent",
    class: "kline-interaction is-static",
  });
  chart.append(interaction);

  const positions = items.map((item, index) => ({
    index,
    x: xAtSlot(item.slot),
  }));
  state.geometry = {
    items,
    positions,
    left,
    width,
    crosshair,
    crosshairVertical,
    crosshairHorizontal,
    crosshairDot,
  };

  const selectedIndex = (event) => {
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0) {
      return null;
    }
    const point = clientToChartPoint(chart, event.clientX, event.clientY);
    const chartX =
      point?.x ?? ((event.clientX - bounds.left) / bounds.width) * width;
    let selected = null;
    let shortest = Infinity;
    for (const position of positions) {
      const distance = Math.abs(chartX - position.x);
      if (distance < shortest) {
        shortest = distance;
        selected = position.index;
      }
    }
    return selected;
  };

  const showCrosshair = (index) => {
    const point = pricePoints[index];
    const item = items[index];
    if (!point || !item) {
      return;
    }
    crosshairVertical.setAttribute("x1", point.x);
    crosshairVertical.setAttribute("x2", point.x);
    crosshairHorizontal.setAttribute("y1", point.y);
    crosshairHorizontal.setAttribute("y2", point.y);
    crosshairDot.setAttribute("cx", point.x);
    crosshairDot.setAttribute("cy", point.y);
    crosshair.setAttribute("visibility", "visible");
    updateReadout(item, benchmarkByTime.get(item.bar.time) ?? null);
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
    updateReadout(
      items.at(-1),
      benchmarkItems.at(-1) ?? null,
    );
  });
  updateReadout(items.at(-1), benchmarkItems.at(-1) ?? null);
}

function scheduleRender() {
  cancelAnimationFrame(state.renderFrame);
  state.renderFrame = requestAnimationFrame(() => {
    if (elements.dialog.open && state.payload) {
      renderChart();
    }
  });
}

function clearAutoRefresh() {
  clearInterval(state.autoRefreshTimer);
  state.autoRefreshTimer = null;
}

function scheduleAutoRefresh() {
  clearAutoRefresh();
  if (state.payload?.availableTo !== state.date) {
    return;
  }
  state.autoRefreshTimer = setInterval(() => {
    if (
      elements.dialog?.open &&
      state.code &&
      state.date === state.payload?.availableTo
    ) {
      loadIntraday({ force: true, silent: true });
    }
  }, AUTO_REFRESH_MS);
}

async function loadIntraday({ force = false, silent = false } = {}) {
  const { code, date } = state;
  const cacheKey = `${code}:${date}`;
  const requestId = ++state.requestId;
  const cached = state.cache.get(cacheKey);
  if (!force && cached && Date.now() - cached.savedAt < CACHE_MS) {
    state.payload = cached.payload;
    setReadyControls();
    renderSummary();
    elements.subtitle.textContent = `${formatPeriod(state.payload)} · 不复权 · ${date}`;
    elements.period.textContent = formatPeriod(state.payload);
    scheduleRender();
    scheduleAutoRefresh();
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
  setLoadingState({ silent });
  try {
    let payload;
    if (window.__SCREENER_DIRECT_MARKET__ === true) {
      payload = await fetchDirectIntraday(code, date, {
        signal: controller.signal,
      });
    } else {
      const response = await fetch(apiPath(code, date), {
        cache: "no-store",
        signal: controller.signal,
      });
      payload = await response.json();
      if (!response.ok || !payload.ok || !Array.isArray(payload.bars)) {
        throw new Error(payload.error || "日内分时接口暂时不可用");
      }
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
    renderSummary();
    const updatedAt = formatClock(payload.generatedAt);
    const refreshText = updatedAt ? ` · 更新 ${updatedAt}` : "";
    elements.subtitle.textContent = `${formatPeriod(payload)} · 不复权 · ${date}${refreshText}`;
    elements.period.textContent = formatPeriod(payload);
    scheduleRender();
    scheduleAutoRefresh();
  } catch (error) {
    if (requestId !== state.requestId || code !== state.code) {
      return;
    }
    if (error.name === "AbortError" && !timedOut) {
      return;
    }
    setReadyControls();
    if (silent && state.payload) {
      elements.subtitle.textContent = `${formatPeriod(state.payload)} · 不复权 · ${date} · 自动刷新稍后重试`;
      return;
    }
    showChartMessage({
      title: timedOut
        ? "连续分时加载超时"
        : "该日期暂时没有连续分时数据",
      detail: timedOut
        ? "行情接口响应较慢，请点击“刷新分时”重试。"
        : `${error.message || "行情源暂时不可用"}；你仍可查看日 K、成交量与均线。`,
      error: true,
    });
    elements.readout.textContent = timedOut
      ? "连续分时加载超时，请稍后重试"
      : "未获取到该交易日的日内分时行情";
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
  clearAutoRefresh();
  state.code = String(code);
  state.name = String(name || state.code);
  state.date = String(date);
  state.bar = bar;
  state.previousClose = previousClose;
  state.payload = null;
  state.geometry = null;
  state.requestId += 1;
  elements.title.textContent = `${state.name} · 日内分时`;
  elements.subtitle.textContent = `正在读取 ${state.date} 连续分时行情`;
  elements.period.textContent = "读取中";
  renderSummary();
  elements.chart.replaceChildren();
  elements.readout.textContent = "正在准备连续分时行情…";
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
    clearAutoRefresh();
    state.requestId += 1;
    state.controller?.abort();
    state.resizeObserver?.disconnect();
  });
}
