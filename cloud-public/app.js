import { apiUrl, isCrossOriginApiDeployment } from "./api-config.js?v=1";
import { fetchDirectLiveSnapshot } from "./direct-market.js?v=1";
import { openKline } from "./kline.js?v=9";

const elements = {
  ySlider: document.querySelector("#ySlider"),
  yInput: document.querySelector("#yInput"),
  currentY: document.querySelector("#currentY"),
  statY: document.querySelector("#statY"),
  presets: [...document.querySelectorAll(".preset")],
  angleToggle: document.querySelector("#angleToggle"),
  refreshButton: document.querySelector("#refreshButton"),
  exportButton: document.querySelector("#exportButton"),
  searchInput: document.querySelector("#searchInput"),
  progressPanel: document.querySelector("#progressPanel"),
  progressTitle: document.querySelector("#progressTitle"),
  progressDetail: document.querySelector("#progressDetail"),
  progressBar: document.querySelector("#progressBar"),
  errorBanner: document.querySelector("#errorBanner"),
  statusDot: document.querySelector("#statusDot"),
  statusText: document.querySelector("#statusText"),
  marketDate: document.querySelector("#marketDate"),
  marketDateNote: document.querySelector("#marketDateNote"),
  matchedCount: document.querySelector("#matchedCount"),
  universeCount: document.querySelector("#universeCount"),
  universeNote: document.querySelector("#universeNote"),
  resultCount: document.querySelector("#resultCount"),
  resultsBody: document.querySelector("#resultsBody"),
  emptyState: document.querySelector("#emptyState"),
  emptyTitle: document.querySelector("#emptyTitle"),
  emptyText: document.querySelector("#emptyText"),
  lastUpdated: document.querySelector("#lastUpdated"),
  updateNote: document.querySelector("#updateNote"),
};
const isStaticDeployment =
  window.__SCREENER_STATIC_DEPLOYMENT__ === true;
const isStandaloneBackup = isCrossOriginApiDeployment();
const hasDirectMarket =
  window.__SCREENER_DIRECT_MARKET__ === true &&
  Boolean(window.__SCREENER_LIVE_BASELINE__);
const REFRESH_BUTTON_HTML =
  '<span class="button-icon" aria-hidden="true">↻</span>立即刷新';

const state = {
  y: 0.03,
  dataset: normalizeSnapshot(window.__SCREENER_SNAPSHOT__ ?? null),
  screen: null,
  requestSequence: 0,
  pollTimer: null,
  statusTimer: null,
  wasRunning: false,
  autoStartAttempted: false,
  refreshing: false,
  directInitialized: false,
};

function formatY(value) {
  return Number(value).toFixed(3);
}

function formatPrice(value) {
  return Number.isFinite(value) ? value.toFixed(2) : "--";
}

function formatMa(value) {
  return Number.isFinite(value) ? value.toFixed(3) : "--";
}

function formatPercent(value, digits = 2) {
  if (!Number.isFinite(value)) {
    return "--";
  }
  return `${value >= 0 ? "+" : ""}${value.toFixed(digits)}%`;
}

function formatDateTime(value) {
  if (!value) {
    return "--";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function formatClockTime(value) {
  if (!value) {
    return "--";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function normalizeY(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return state.y;
  }
  const rounded = Number(parsed.toFixed(3));
  return Math.min(0.05, Math.max(0.01, rounded));
}

function updateSliderTrack() {
  const percentage = ((state.y - 0.01) / 0.04) * 100;
  elements.ySlider.style.setProperty("--range-progress", `${percentage}%`);
}

function setY(value, { load = true } = {}) {
  const nextY = normalizeY(value);
  state.y = nextY;
  const text = formatY(nextY);
  elements.ySlider.value = text;
  elements.yInput.value = text;
  elements.currentY.textContent = text;
  elements.statY.textContent = text;
  elements.presets.forEach((button) => {
    button.classList.toggle("is-active", Number(button.dataset.y) === nextY);
  });
  updateSliderTrack();
  if (load) {
    loadScreen();
  }
}

function showError(message) {
  elements.errorBanner.textContent = message;
  elements.errorBanner.hidden = false;
}

function clearError() {
  elements.errorBanner.hidden = true;
  elements.errorBanner.textContent = "";
}

async function fetchWithTimeout(resource, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(resource, { ...options, signal: controller.signal });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("请求超时");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeSnapshot(dataset) {
  if (
    !dataset ||
    !Array.isArray(dataset.rows) ||
    !Array.isArray(dataset.columns) ||
    !Array.isArray(dataset.rows[0])
  ) {
    return dataset;
  }

  const columns = Object.fromEntries(
    dataset.columns.map((column, index) => [column, index]),
  );
  const valueAt = (row, column) => row[columns[column]];
  const rows = dataset.rows.map((row) => ({
    code: valueAt(row, "code"),
    name: valueAt(row, "name"),
    marketDate: dataset.marketDate,
    close: valueAt(row, "close"),
    ma30: valueAt(row, "ma30"),
    ma60: valueAt(row, "ma60"),
    ma250: valueAt(row, "ma250"),
    gapToPrice: valueAt(row, "gapToPrice"),
    baseOk: Number(valueAt(row, "baseOk")) === 1,
    angleMask: Number(valueAt(row, "angleMask")),
    ma30Slope20Pct: valueAt(row, "ma30Slope20Pct"),
    ma60Slope20Pct: valueAt(row, "ma60Slope20Pct"),
    dailyChangePct: valueAt(row, "dailyChangePct"),
  }));

  return { ...dataset, rows };
}

function buildLocalScreen(dataset, y) {
  const evaluated = dataset.rows.map((row) => {
    const close = finiteNumber(row.close);
    const ma30 = finiteNumber(row.ma30);
    const ma60 = finiteNumber(row.ma60);
    const ma250 = finiteNumber(row.ma250);
    if ([close, ma30, ma60, ma250].some((value) => value === null)) {
      return { matched: false };
    }
    const gap = ma30 - ma60;
    const savedGapToPrice = finiteNumber(row.gapToPrice);
    const gapToPrice =
      savedGapToPrice === null ? gap / close : savedGapToPrice;
    const baseOk =
      typeof row.baseOk === "boolean"
        ? row.baseOk
        : close > ma30 &&
          close > ma60 &&
          close > ma250 &&
          ma30 > ma60;
    const matched = baseOk && gapToPrice < y;
    if (!matched) {
      return { matched: false };
    }
    return {
      matched: true,
      row: {
        code: row.code,
        name: String(row.name ?? "").replace(/^XD/, ""),
        marketDate: row.marketDate,
        close,
        dailyChangePct: finiteNumber(row.dailyChangePct),
        ma30,
        ma60,
        ma250,
        gap,
        gapToPrice,
        gapPercent: gapToPrice * 100,
        ma30Slope5Pct: finiteNumber(row.ma30Slope5Pct),
        ma60Slope5Pct: finiteNumber(row.ma60Slope5Pct),
        ma30Slope20Pct: finiteNumber(row.ma30Slope20Pct),
        ma60Slope20Pct: finiteNumber(row.ma60Slope20Pct),
        angleMask: Number.isInteger(row.angleMask)
          ? row.angleMask
          : null,
      },
    };
  });
  const rows = evaluated
    .filter((item) => item.matched)
    .map((item) => item.row)
    .sort(
      (left, right) =>
        left.gapToPrice - right.gapToPrice ||
        left.code.localeCompare(right.code),
    );
  return {
    y,
    yText: y.toFixed(3),
    marketDate: dataset.marketDate,
    generatedAt: dataset.generatedAt,
    refreshedAt: dataset.refreshedAt ?? dataset.generatedAt,
    quoteTime: dataset.quoteTime ?? null,
    realtime: dataset.realtime === true,
    baseMarketDate: dataset.baseMarketDate ?? dataset.marketDate,
    baselineStale: dataset.baselineStale === true,
    universeCount: dataset.rows.length,
    validMetricCount: evaluated.filter((item) => item.row).length,
    matchedCount: rows.length,
    rejectedCount: dataset.rows.length - rows.length,
    errorCount: dataset.rows.filter((row) => row.status === "error").length,
    rows,
  };
}

function encodeCsvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function filteredRows() {
  if (!state.screen) {
    return [];
  }
  const query = elements.searchInput.value.trim().toLowerCase();
  const requireAngle = elements.angleToggle.checked;
  return state.screen.rows.filter((row) => {
    const matchesSearch =
      !query ||
      row.code.toLowerCase().includes(query) ||
      row.name.toLowerCase().includes(query);
    if (!matchesSearch) {
      return false;
    }
    if (!requireAngle) {
      return true;
    }
    if (Number.isInteger(row.angleMask)) {
      return (row.angleMask & 15) === 15;
    }
    return (
      row.ma30Slope5Pct > 0 &&
      row.ma60Slope5Pct > 0 &&
      row.ma30Slope20Pct > 0 &&
      row.ma60Slope20Pct > 0
    );
  });
}

function makeCell(content, className = "") {
  const cell = document.createElement("td");
  if (className) {
    cell.className = className;
  }
  if (content instanceof Node) {
    cell.append(content);
  } else {
    cell.textContent = content;
  }
  return cell;
}

function renderTable() {
  if (!state.screen) {
    return;
  }
  const rows = filteredRows();
  elements.resultsBody.replaceChildren();

  for (const [index, row] of rows.entries()) {
    const tableRow = document.createElement("tr");
    tableRow.append(makeCell(String(index + 1).padStart(2, "0"), "rank"));

    const stockCell = document.createElement("td");
    stockCell.className = "stock-cell";
    const name = document.createElement("strong");
    name.textContent = row.name;
    const code = document.createElement("small");
    code.textContent = row.code;
    stockCell.append(name, code);
    tableRow.append(stockCell);

    tableRow.append(makeCell(formatPrice(row.close)));
    const changeCell = makeCell(formatPercent(row.dailyChangePct));
    changeCell.className =
      row.dailyChangePct > 0
        ? "change-up"
        : row.dailyChangePct < 0
          ? "change-down"
          : "change-flat";
    tableRow.append(changeCell);
    tableRow.append(makeCell(formatMa(row.ma250)));

    const gapCell = document.createElement("td");
    const gapBadge = document.createElement("span");
    gapBadge.className = "gap-badge";
    gapBadge.textContent = `${row.gapToPrice.toFixed(3)}x`;
    gapBadge.title = `差值占股价 ${row.gapPercent.toFixed(3)}%`;
    gapCell.append(gapBadge);
    tableRow.append(gapCell);

    const klineCell = document.createElement("td");
    klineCell.className = "kline-cell";
    const klineButton = document.createElement("button");
    klineButton.type = "button";
    klineButton.className = "kline-trigger";
    klineButton.dataset.code = row.code;
    klineButton.setAttribute(
      "aria-label",
      `查看 ${row.name} ${row.code} 的日 K 线`,
    );
    klineButton.innerHTML =
      '<span class="kline-trigger-icon" aria-hidden="true"><i></i><i></i><i></i></span>查看';
    klineButton.addEventListener("click", () => {
      openKline({
        code: row.code,
        name: row.name,
        row,
      });
    });
    klineCell.append(klineButton);
    tableRow.append(klineCell);
    elements.resultsBody.append(tableRow);
  }

  const hasRows = rows.length > 0;
  elements.emptyState.hidden = hasRows;
  document.querySelector(".table-wrap").hidden = !hasRows;
  elements.matchedCount.textContent = String(rows.length);
  elements.resultCount.textContent =
    rows.length === state.screen.matchedCount && !elements.searchInput.value
      ? `共 ${rows.length} 只`
      : `显示 ${rows.length} / ${state.screen.matchedCount} 只`;

  if (!hasRows && elements.searchInput.value) {
    elements.emptyTitle.textContent = "没有搜索到匹配股票";
    elements.emptyText.textContent = "请检查股票代码或名称，或清空搜索框。";
  } else if (!hasRows && elements.angleToggle.checked) {
    elements.emptyTitle.textContent = "附加方向条件下暂无股票";
    elements.emptyText.textContent = "关闭“附加均线方向”可查看仅满足五项固定条件的结果。";
  } else {
    elements.emptyTitle.textContent = "没有符合条件的股票";
    elements.emptyText.textContent = "可以尝试调大 y，或等待最新交易日行情更新。";
  }
}

function renderScreen() {
  if (!state.screen) {
    return;
  }
  elements.marketDate.textContent = state.screen.marketDate;
  if (state.screen.realtime) {
    elements.marketDateNote.textContent = `盘中实时行情 · ${formatDateTime(
      state.screen.quoteTime ?? state.screen.refreshedAt,
    )}`;
  } else if (state.screen.baselineStale) {
    elements.marketDateNote.textContent =
      "完整历史基线待收盘更新 · 显示最近可用交易日";
  } else {
    elements.marketDateNote.textContent = "显示最近完整交易日行情";
  }
  elements.universeCount.textContent = state.screen.universeCount.toLocaleString(
    "zh-CN",
  );
  elements.universeNote.textContent =
    state.screen.errorCount > 0
      ? `数据获取失败 ${state.screen.errorCount} 只`
      : "数据获取失败 0 只";
  elements.lastUpdated.textContent = `最近刷新：${formatClockTime(
    state.screen.refreshedAt,
  )}`;
  elements.updateNote.textContent = hasDirectMarket
    ? `手机直连腾讯行情 · 每 60 秒自动检查 · 最近刷新 ${formatClockTime(
        state.screen.refreshedAt,
      )}`
    : isStaticDeployment
      ? `每 60 秒自动检查 · 最近刷新 ${formatClockTime(
          state.screen.refreshedAt,
        )}`
      : `当前按 y = ${state.screen.yText} 实时判断`;
  renderTable();
}

async function loadScreen() {
  const sequence = ++state.requestSequence;
  clearError();
  try {
    if (state.dataset) {
      if (sequence !== state.requestSequence) {
        return;
      }
      state.screen = buildLocalScreen(state.dataset, state.y);
      renderScreen();
      return;
    }
    const response = await fetchWithTimeout(
      `/api/screen?y=${encodeURIComponent(formatY(state.y))}`,
      { cache: "no-store" },
    );
    const payload = await response.json();
    if (!response.ok || !payload.ok) {
      throw new Error(payload.error || "筛选请求失败");
    }
    if (sequence !== state.requestSequence) {
      return;
    }
    state.screen = payload;
    renderScreen();
  } catch (error) {
    showError(error.message || "无法加载筛选结果");
  }
}

async function fetchStatus() {
  let payload;
  try {
    const response = await fetchWithTimeout("/api/status", {
      cache: "no-store",
    });
    payload = await response.json();
    if (!response.ok || !payload.ok) {
      throw new Error(payload.error || "无法连接本地服务");
    }

    document.querySelector("#statusDot").classList.remove("is-ready", "is-busy");
    if (payload.job.running) {
      elements.statusDot.classList.add("is-busy");
      elements.statusText.textContent = payload.job.message || "正在更新行情";
    } else if (payload.dataset) {
      elements.statusDot.classList.add("is-ready");
      elements.statusText.textContent = `数据就绪 · ${payload.dataset.marketDate}`;
    }

    if (
      !payload.dataset &&
      !payload.job.running &&
      !state.autoStartAttempted
    ) {
      state.autoStartAttempted = true;
      await startRefresh({ allowAlreadyRunning: true });
      return payload;
    }
    updateProgress(payload.job);

    if (state.wasRunning && !payload.job.running) {
      state.wasRunning = false;
      if (payload.job.error) {
        showError(payload.job.error);
      } else {
        elements.progressPanel.hidden = true;
        await loadScreen();
      }
    }
    state.wasRunning = payload.job.running;
    return payload;
  } catch (error) {
    elements.statusDot.classList.remove("is-ready", "is-busy");
    if (state.screen) {
      elements.statusDot.classList.add("is-ready");
      elements.statusText.textContent = `本地行情已加载 · ${state.screen.marketDate}`;
    } else {
      elements.statusText.textContent = "本地服务连接失败";
      showError(error.message);
    }
    return null;
  }
}

function updateProgress(job) {
  if (!job.running) {
    return;
  }
  elements.progressPanel.hidden = false;
  elements.progressTitle.textContent =
    job.trigger === "auto" ? "正在自动更新最新行情" : "正在更新最新行情";
  elements.progressDetail.textContent =
    job.total > 0
      ? `${job.message} · ${job.progress.toFixed(1)}%`
      : job.message || "正在获取主板股票列表…";
  elements.progressBar.style.width = `${Math.max(3, job.progress)}%`;
  elements.refreshButton.disabled = true;
  elements.refreshButton.textContent = "正在刷新…";
}

async function startRefresh({ allowAlreadyRunning = false } = {}) {
  clearError();
  elements.refreshButton.disabled = true;
  elements.refreshButton.textContent = "正在刷新…";
  elements.progressPanel.hidden = false;
  elements.progressTitle.textContent = "正在更新最新行情";
  elements.progressDetail.textContent = "正在启动行情扫描任务…";
  elements.progressBar.style.width = "3%";

  try {
    const response = await fetchWithTimeout("/api/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ y: formatY(state.y) }),
    });
    const payload = await response.json();
    if (
      response.status === 409 &&
      allowAlreadyRunning &&
      payload.job?.running
    ) {
      state.wasRunning = true;
      updateProgress(payload.job);
      pollJob();
      return;
    }
    if (!response.ok || !payload.ok) {
      throw new Error(payload.error || "无法启动行情更新");
    }
    state.wasRunning = true;
    pollJob();
  } catch (error) {
    elements.refreshButton.disabled = false;
    elements.refreshButton.innerHTML = REFRESH_BUTTON_HTML;
    elements.progressPanel.hidden = true;
    showError(error.message);
  }
}

function pollJob() {
  clearTimeout(state.pollTimer);
  state.pollTimer = setTimeout(async () => {
    try {
      const response = await fetchWithTimeout("/api/status", {
        cache: "no-store",
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "无法获取更新进度");
      }
      updateProgress(payload.job);
      if (payload.job.running) {
        pollJob();
        return;
      }

      elements.refreshButton.disabled = false;
      elements.refreshButton.innerHTML = REFRESH_BUTTON_HTML;
      state.wasRunning = false;
      if (payload.job.error) {
        showError(payload.job.error);
        return;
      }
      elements.progressPanel.hidden = true;
      await reloadSnapshot();
      await loadScreen();
      await fetchStatus();
    } catch (error) {
      showError(`更新进度暂时中断，正在重试：${error.message}`);
      pollJob();
    }
  }, 800);
}

function reloadSnapshot() {
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = `/snapshot-data.js?t=${Date.now()}`;
    script.onload = () => {
      state.dataset = normalizeSnapshot(
        window.__SCREENER_SNAPSHOT__ ?? state.dataset,
      );
      script.remove();
      resolve();
    };
    script.onerror = () => {
      script.remove();
      resolve();
    };
    document.head.append(script);
  });
}

function setCloudRefreshBusy(busy) {
  state.refreshing = busy;
  elements.refreshButton.disabled = busy;
  elements.refreshButton.replaceChildren();
  elements.statusDot.classList.toggle("is-busy", busy);
  if (busy) {
    elements.refreshButton.textContent = "正在刷新…";
    elements.statusText.textContent = hasDirectMarket
      ? "正在读取手机直连行情"
      : "正在检查最新行情";
  } else {
    elements.statusDot.classList.remove("is-busy");
    elements.refreshButton.innerHTML = REFRESH_BUTTON_HTML;
  }
}

function applyCloudDataset(dataset) {
  state.dataset = normalizeSnapshot(dataset);
  state.screen = buildLocalScreen(state.dataset, state.y);
  renderScreen();
  elements.statusDot.classList.remove("is-busy");
  elements.statusDot.classList.add("is-ready");
  elements.statusText.textContent = dataset.realtime
    ? `盘中实时行情 · ${dataset.marketDate}`
    : `完整收盘行情 · ${dataset.marketDate}`;
}

function shouldApplyFallback(dataset) {
  if (!state.dataset) {
    return true;
  }
  if (!dataset.marketDate || !state.dataset.marketDate) {
    return true;
  }
  if (dataset.marketDate > state.dataset.marketDate) {
    return true;
  }
  const hasDailyChange = (snapshot) =>
    Array.isArray(snapshot?.columns) &&
    snapshot.columns.includes("dailyChangePct");
  if (
    dataset.marketDate === state.dataset.marketDate &&
    !dataset.realtime &&
    hasDailyChange(state.dataset) &&
    !hasDailyChange(dataset)
  ) {
    // 避免云端旧版后备快照覆盖带涨跌幅的新首屏快照。
    return false;
  }
  return (
    dataset.marketDate === state.dataset.marketDate &&
    (!state.dataset.realtime || dataset.realtime === true)
  );
}

async function fetchCloudDataset(path, timeoutMs) {
  const response = await fetchWithTimeout(
    path,
    { cache: "no-store" },
    timeoutMs,
  );
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.error || "行情接口暂时不可用");
  }
  if (!payload || !Array.isArray(payload.rows)) {
    throw new Error("行情接口返回的数据无效");
  }
  return payload;
}

function restoreSnapshotStatus() {
  if (!state.screen) {
    return;
  }
  elements.statusDot.classList.remove("is-busy");
  elements.statusDot.classList.add("is-ready");
  elements.statusText.textContent = state.screen.realtime
    ? `盘中实时行情 · ${state.screen.marketDate}`
    : `完整收盘行情 · ${state.screen.marketDate}`;
}

function updateDirectProgress(progress) {
  const completed = Number(progress?.completed) || 0;
  const total = Math.max(1, Number(progress?.total) || 1);
  elements.progressPanel.hidden = false;
  elements.progressTitle.textContent = "正在读取手机直连行情";
  elements.progressDetail.textContent =
    completed >= total
      ? "行情包读取完成，正在计算均线与筛选结果…"
      : `已读取 ${completed}/${total} 批实时报价`;
  elements.progressBar.style.width = `${Math.round(
    (completed / total) * 100,
  )}%`;
}

async function refreshDirectSnapshot({ force, manual }) {
  const showProgress = manual || !state.directInitialized;
  if (showProgress) {
    elements.progressPanel.hidden = false;
    elements.progressTitle.textContent = "正在读取手机直连行情";
    elements.progressDetail.textContent = "正在连接腾讯实时行情…";
    elements.progressBar.style.width = "0%";
  }
  try {
    const result = await fetchDirectLiveSnapshot(
      window.__SCREENER_LIVE_BASELINE__,
      {
        force,
        onProgress: showProgress ? updateDirectProgress : undefined,
      },
    );
    state.directInitialized = true;
    if (result.status === "updated" && result.dataset) {
      applyCloudDataset(result.dataset);
      return;
    }
    restoreSnapshotStatus();
    if (result.status === "stale") {
      elements.statusText.textContent = state.screen
        ? `行情基线待自动更新 · ${state.screen.marketDate}`
        : "行情基线待自动更新";
      if (manual) {
        showError(
          "手机实时行情已连接，但均线基线还在等待最近一次收盘扫描；当前先保留最近可用行情，稍后会自动更新。",
        );
      }
    }
  } catch (error) {
    restoreSnapshotStatus();
    if (manual) {
      showError(
        `手机直连腾讯行情失败：${
          error.message || "行情接口暂时不可用"
        }；已保留页面内嵌的最近行情快照，请检查手机网络后重试。`,
      );
    }
  } finally {
    elements.progressPanel.hidden = true;
  }
}

async function refreshCloudSnapshot({ force = false, manual = false } = {}) {
  if (state.refreshing) {
    return;
  }
  if (manual) {
    clearError();
  }
  setCloudRefreshBusy(true);
  if (hasDirectMarket) {
    try {
      await refreshDirectSnapshot({ force, manual });
    } finally {
      setCloudRefreshBusy(false);
    }
    return;
  }
  try {
    const dataset = await fetchCloudDataset(
      apiUrl(
        `/.netlify/functions/live-snapshot${force ? "?force=1" : ""}`,
      ),
      35000,
    );
    applyCloudDataset(dataset);
  } catch {
    try {
      const fallback = await fetchCloudDataset(
        apiUrl("/.netlify/functions/snapshot"),
        12000,
      );
      if (shouldApplyFallback(fallback)) {
        applyCloudDataset(fallback);
      }
    } catch {
      // 已有首屏快照或上一份实时快照时，不因接口临时失败清空结果。
    }
    restoreSnapshotStatus();
    if (manual) {
      showError(
        isStandaloneBackup
          ? "备用站页面正常；当前网络无法连接实时接口，已保留内嵌的最近行情快照。"
          : "实时行情暂时不可用，已保留最近可用数据，请稍后重试。",
      );
    }
  } finally {
    setCloudRefreshBusy(false);
  }
}

function exportCsv() {
  const rows = filteredRows();
  const headers = [
    "股票代码",
    "股票名称",
    "交易日",
    "当前价x",
    "今日涨跌幅(%)",
    "MA250",
    "MA30-MA60",
    "(MA30-MA60)/x",
    "差值占股价(%)",
    "y",
  ];
  const lines = [
    headers.map(encodeCsvCell).join(","),
    ...rows.map((row) =>
      [
        row.code,
        row.name,
        row.marketDate,
        row.close,
        row.dailyChangePct,
        row.ma250,
        row.gap,
        row.gapToPrice,
        row.gapPercent,
        state.y,
      ]
        .map(encodeCsvCell)
        .join(","),
    ),
  ];
  const blob = new Blob([`\uFEFF${lines.join("\r\n")}\r\n`], {
    type: "text/csv;charset=utf-8",
  });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `mainboard_ma_screen_y-${formatY(
    state.y,
  )}_${state.screen?.marketDate ?? "latest"}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

elements.ySlider.addEventListener("input", (event) => {
  setY(event.target.value);
});

elements.yInput.addEventListener("change", (event) => {
  setY(event.target.value);
});

elements.yInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.currentTarget.blur();
  }
});

elements.presets.forEach((button) => {
  button.addEventListener("click", () => setY(button.dataset.y));
});

elements.angleToggle.addEventListener("change", renderTable);
elements.searchInput.addEventListener("input", renderTable);
elements.refreshButton.addEventListener("click", () => {
  if (isStaticDeployment) {
    refreshCloudSnapshot({ force: true, manual: true });
  } else {
    startRefresh();
  }
});
elements.exportButton.addEventListener("click", exportCsv);

setY(0.03, { load: false });
if (state.dataset) {
  state.screen = buildLocalScreen(state.dataset, state.y);
  renderScreen();
  elements.statusDot.classList.add("is-ready");
  elements.statusText.textContent = isStaticDeployment
    ? `${isStandaloneBackup ? "备用站快照" : "行情快照"}已加载 · ${state.screen.marketDate}`
    : `本地行情已加载 · ${state.screen.marketDate}`;
}

const linkedKlineCode = new URLSearchParams(window.location.search).get(
  "kline",
);
if (linkedKlineCode && state.screen) {
  const linkedRow = state.screen.rows.find(
    (row) => row.code === linkedKlineCode,
  );
  if (linkedRow) {
    openKline({
      code: linkedRow.code,
      name: linkedRow.name,
      row: linkedRow,
    });
  }
}

if (isStaticDeployment) {
  elements.refreshButton.hidden = false;
  elements.updateNote.textContent = hasDirectMarket
    ? "手机直连腾讯行情 · 每 60 秒自动检查 · 可随时立即刷新"
    : "每 60 秒自动检查 · 可随时立即刷新";
  refreshCloudSnapshot();
  state.statusTimer = setInterval(refreshCloudSnapshot, 60_000);
} else {
  fetchStatus().then((status) => {
    if (status?.dataset && !state.screen) {
      loadScreen();
    }
  });
  state.statusTimer = setInterval(fetchStatus, 20_000);
}
