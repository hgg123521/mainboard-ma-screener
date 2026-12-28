const MAIN_BOARD_PATTERN = /^(?:600|601|603|605|000|001|002|003)\d{3}$/;
const QUOTE_ENDPOINT = "https://qt.gtimg.cn/q=";
const KLINE_ENDPOINTS = [
  "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get",
  "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
];
const MINUTE_ENDPOINTS = [
  "https://ifzq.gtimg.cn/appstock/app/kline/mkline",
  "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/kline/mkline",
];
const INDEX_KLINE_ENDPOINT =
  "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get";
const BENCHMARK_SYMBOL = "sh000001";
const BENCHMARK_META = Object.freeze({
  code: "000001",
  name: "上证指数",
});
const PERIOD_LABELS = {
  m1: "1分钟",
  m5: "5分钟",
  m15: "15分钟",
  m30: "30分钟",
  m60: "60分钟",
};
const EXPECTED_BAR_COUNTS = {
  m1: 241,
  m5: 48,
  m15: 16,
  m30: 8,
  m60: 4,
};
const MINUTE_CACHE_MS = 15_000;
const minuteCache = new Map();
let liveSnapshotCache = null;
let klineDataModulePromise = null;

function loadKlineDataModule() {
  if (!klineDataModulePromise) {
    klineDataModulePromise = import("./kline_data.mjs");
  }
  return klineDataModulePromise;
}

function normalizeCode(code) {
  return String(code ?? "").trim().padStart(6, "0");
}

function toTencentSymbol(code) {
  const normalized = normalizeCode(code);
  return normalized.startsWith("6") ? `sh${normalized}` : `sz${normalized}`;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function rounded(value, digits = 4) {
  const number = finiteNumber(value);
  return number === null ? null : Number(number.toFixed(digits));
}

function isStStock(name) {
  return /ST/i.test(String(name ?? ""));
}

function percentageChange(current, previous) {
  if (
    !Number.isFinite(current) ||
    !Number.isFinite(previous) ||
    previous === 0
  ) {
    return null;
  }
  return ((current - previous) / previous) * 100;
}

function angleMask(slopes) {
  let mask = 0;
  if (Number(slopes.ma30Slope5Pct) > 0) mask |= 1;
  if (Number(slopes.ma60Slope5Pct) > 0) mask |= 2;
  if (Number(slopes.ma30Slope20Pct) > 0) mask |= 4;
  if (Number(slopes.ma60Slope20Pct) > 0) mask |= 8;
  return mask;
}

async function fetchResponse(url, timeoutMs = 12_000, signal = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromParent = () => controller.abort();
  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener("abort", abortFromParent, { once: true });
  }
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`行情接口返回 HTTP ${response.status}`);
    }
    return response;
  } catch (error) {
    if (signal?.aborted) {
      const abortError = new Error("行情请求已取消");
      abortError.name = "AbortError";
      throw abortError;
    }
    if (error.name === "AbortError") {
      throw new Error("行情接口请求超时");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortFromParent);
  }
}

function decodeGbk(buffer) {
  try {
    return new TextDecoder("gbk").decode(buffer);
  } catch {
    return new TextDecoder().decode(buffer);
  }
}

function parseQuoteTimestamp(value) {
  const text = String(value ?? "");
  if (!/^\d{14}$/.test(text)) {
    return { quoteDate: null, quoteTime: null };
  }
  return {
    quoteDate: `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`,
    quoteTime: `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(
      6,
      8,
    )}T${text.slice(8, 10)}:${text.slice(10, 12)}:${text.slice(
      12,
      14,
    )}+08:00`,
  };
}

export function parseTencentBulkQuotes(text) {
  const quotes = new Map();
  const pattern = /v_(?:sh|sz)(\d{6})="([^"]*)";?/g;
  let match;
  while ((match = pattern.exec(String(text ?? ""))) !== null) {
    const fields = match[2].split("~");
    if (fields.length <= 30) {
      continue;
    }
    const timestamp = parseQuoteTimestamp(fields[30]);
    const quote = {
      code: match[1],
      name: String(fields[1] ?? "").trim(),
      price: finiteNumber(fields[3]),
      previousClose: finiteNumber(fields[4]),
      volume: finiteNumber(fields[6]),
      quoteDate: timestamp.quoteDate,
      quoteTime: timestamp.quoteTime,
    };
    if (
      quote.price !== null &&
      quote.volume !== null &&
      quote.quoteDate !== null
    ) {
      quotes.set(quote.code, quote);
    }
  }
  return quotes;
}

export function latestUsableQuoteDate(quotes, fallbackDate = null) {
  let latest = fallbackDate;
  for (const quote of quotes.values()) {
    if (
      Number(quote.price) > 0 &&
      Number(quote.volume) > 0 &&
      quote.quoteDate &&
      (!latest || quote.quoteDate > latest)
    ) {
      latest = quote.quoteDate;
    }
  }
  return latest;
}

function baselineAccessor(baseline) {
  if (!Array.isArray(baseline?.rows)) {
    throw new Error("手机实时行情基线无效");
  }
  const columns = Array.isArray(baseline.columns)
    ? baseline.columns
    : null;
  if (!columns) {
    return (row, key) => row?.[key];
  }
  const indexes = new Map(
    columns.map((column, index) => [column, index]),
  );
  return (row, key) =>
    Array.isArray(row) ? row[indexes.get(key)] : row?.[key];
}

export function buildDirectLiveSnapshot(
  baseline,
  quotes,
  { quoteDate, generatedAt = new Date().toISOString() } = {},
) {
  if (!quoteDate) {
    throw new Error("缺少实时行情日期");
  }
  const valueAt = baselineAccessor(baseline);
  const quoteMap = quotes instanceof Map ? quotes : new Map(quotes ?? []);
  let missingQuoteCount = 0;
  let latestQuoteTime = null;

  const rows = baseline.rows.map((base) => {
    const code = normalizeCode(valueAt(base, "code"));
    const quote = quoteMap.get(code);
    const quoteUsable =
      quote &&
      quote.quoteDate === quoteDate &&
      Number(quote.price) > 0 &&
      Number(quote.volume) > 0;
    if (!quote) {
      missingQuoteCount += 1;
    }
    if (
      quote?.quoteTime &&
      (!latestQuoteTime || quote.quoteTime > latestQuoteTime)
    ) {
      latestQuoteTime = quote.quoteTime;
    }

    const name = String(
      quote?.name || valueAt(base, "name") || "",
    );
    if (!quoteUsable) {
      const close = finiteNumber(valueAt(base, "close"));
      const ma30 = finiteNumber(valueAt(base, "ma30"));
      const ma60 = finiteNumber(valueAt(base, "ma60"));
      const ma250 = finiteNumber(valueAt(base, "ma250"));
      return [
        code,
        name,
        rounded(close),
        rounded(ma30),
        rounded(ma60),
        rounded(ma250),
        close > 0 && ma30 !== null && ma60 !== null
          ? (ma30 - ma60) / close
          : null,
        0,
        0,
        null,
        null,
        rounded(valueAt(base, "dailyChangePct")),
      ];
    }

    const close = Number(quote.price);
    const ma30 = (Number(valueAt(base, "sum29")) + close) / 30;
    const ma60 = (Number(valueAt(base, "sum59")) + close) / 60;
    const ma250 = (Number(valueAt(base, "sum249")) + close) / 250;
    const slopes = {
      ma30Slope5Pct: percentageChange(
        ma30,
        Number(valueAt(base, "ma30At5Ago")),
      ),
      ma30Slope20Pct: percentageChange(
        ma30,
        Number(valueAt(base, "ma30At20Ago")),
      ),
      ma60Slope5Pct: percentageChange(
        ma60,
        Number(valueAt(base, "ma60At5Ago")),
      ),
      ma60Slope20Pct: percentageChange(
        ma60,
        Number(valueAt(base, "ma60At20Ago")),
      ),
    };
    const baseOk =
      !isStStock(name) &&
      close > ma30 &&
      close > ma60 &&
      close > ma250 &&
      ma30 > ma60;
    const dailyChangePct = percentageChange(
      close,
      Number(quote.previousClose) > 0
        ? Number(quote.previousClose)
        : Number(valueAt(base, "close")),
    );

    return [
      code,
      name,
      rounded(close),
      rounded(ma30),
      rounded(ma60),
      rounded(ma250),
      (ma30 - ma60) / close,
      baseOk ? 1 : 0,
      angleMask(slopes),
      rounded(slopes.ma30Slope20Pct),
      rounded(slopes.ma60Slope20Pct),
      rounded(dailyChangePct),
    ];
  });

  return {
    schemaVersion: 3,
    generatedAt,
    refreshedAt: generatedAt,
    marketDate: quoteDate,
    baseMarketDate: baseline.marketDate,
    quoteDate,
    quoteTime: latestQuoteTime,
    realtime: true,
    mode: "core",
    total: rows.length,
    errorCount: missingQuoteCount,
    columns: [
      "code",
      "name",
      "close",
      "ma30",
      "ma60",
      "ma250",
      "gapToPrice",
      "baseOk",
      "angleMask",
      "ma30Slope20Pct",
      "ma60Slope20Pct",
      "dailyChangePct",
    ],
    rows,
  };
}

async function fetchQuoteBatch(batch, signal) {
  const symbols = batch.map(toTencentSymbol).join(",");
  const response = await fetchResponse(
    `${QUOTE_ENDPOINT}${symbols}&r=${Date.now()}`,
    12_000,
    signal,
  );
  return parseTencentBulkQuotes(
    decodeGbk(await response.arrayBuffer()),
  );
}

async function fetchAllDirectQuotes(
  codes,
  { batchSize = 80, concurrency = 6, onProgress, signal } = {},
) {
  const batches = [];
  for (let index = 0; index < codes.length; index += batchSize) {
    batches.push(codes.slice(index, index + batchSize));
  }
  const quotes = new Map();
  let completed = 0;
  let failed = 0;
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < batches.length) {
      const batch = batches[nextIndex];
      nextIndex += 1;
      try {
        for (const [code, quote] of await fetchQuoteBatch(batch, signal)) {
          quotes.set(code, quote);
        }
      } catch (error) {
        if (signal?.aborted || error.name === "AbortError") {
          throw error;
        }
        failed += 1;
      } finally {
        completed += 1;
        onProgress?.({ completed, total: batches.length });
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, batches.length) },
      () => worker(),
    ),
  );
  if (quotes.size === 0 && failed > 0) {
    throw new Error("手机无法连接腾讯实时行情接口");
  }
  return quotes;
}

async function fetchPreviousTradingDate(quoteDate, signal) {
  const url = new URL(INDEX_KLINE_ENDPOINT);
  url.searchParams.set("param", "sh000001,day,,,12,qfq");
  const response = await fetchResponse(url, 12_000, signal);
  const payload = await response.json();
  const rows =
    payload?.data?.sh000001?.qfqday ??
    payload?.data?.sh000001?.day ??
    [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const date = rows[index]?.[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date < quoteDate) {
      return date;
    }
  }
  return null;
}

export async function fetchDirectLiveSnapshot(
  baseline,
  { force = false, onProgress, signal } = {},
) {
  if (
    !force &&
    liveSnapshotCache &&
    liveSnapshotCache.baselineDate === baseline?.marketDate &&
    Date.now() - liveSnapshotCache.savedAt < 15_000
  ) {
    return liveSnapshotCache.result;
  }

  const valueAt = baselineAccessor(baseline);
  const codes = baseline.rows.map((row) =>
    normalizeCode(valueAt(row, "code")),
  );
  const quotes = await fetchAllDirectQuotes(codes, { onProgress, signal });
  const quoteDate = latestUsableQuoteDate(quotes, baseline.marketDate);
  if (!quoteDate || quoteDate <= baseline.marketDate) {
    const result = {
      status: "closed",
      quoteDate: quoteDate ?? baseline.marketDate,
      dataset: null,
    };
    liveSnapshotCache = {
      savedAt: Date.now(),
      baselineDate: baseline.marketDate,
      result,
    };
    return result;
  }

  const previousTradingDate = await fetchPreviousTradingDate(
    quoteDate,
    signal,
  );
  if (previousTradingDate !== baseline.marketDate) {
    return {
      status: "stale",
      quoteDate,
      requiredMarketDate: previousTradingDate,
      dataset: null,
    };
  }

  const result = {
    status: "updated",
    quoteDate,
    dataset: buildDirectLiveSnapshot(baseline, quotes, { quoteDate }),
  };
  liveSnapshotCache = {
    savedAt: Date.now(),
    baselineDate: baseline.marketDate,
    result,
  };
  return result;
}

function parseTencentKlineRows(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((row) => ({
      date: String(row?.[0] ?? ""),
      open: Number(row?.[1]),
      close: Number(row?.[2]),
      high: Number(row?.[3]),
      low: Number(row?.[4]),
      volume: Number(row?.[5]),
    }))
    .filter(
      (bar) =>
        /^\d{4}-\d{2}-\d{2}$/.test(bar.date) &&
        bar.open > 0 &&
        bar.close > 0 &&
        bar.high > 0 &&
        bar.low > 0 &&
        Number.isFinite(bar.volume),
    )
    .sort((left, right) => left.date.localeCompare(right.date));
}

export async function fetchDirectKline(code, { limit, signal } = {}) {
  const { buildKlineSeries, parseKlineLimit } =
    await loadKlineDataModule();
  const normalizedCode = normalizeCode(code);
  if (!MAIN_BOARD_PATTERN.test(normalizedCode)) {
    throw new Error("仅支持沪深主板股票代码");
  }
  const displayLimit = parseKlineLimit(limit);
  const sourceLength = displayLimit + 270;
  const symbol = toTencentSymbol(normalizedCode);
  let lastError;

  for (const endpoint of KLINE_ENDPOINTS) {
    const url = new URL(endpoint);
    url.searchParams.set(
      "param",
      `${symbol},day,,,${sourceLength},qfq`,
    );
    try {
      const response = await fetchResponse(url, 12_000, signal);
      const payload = await response.json();
      const stockData = payload?.data?.[symbol];
      const rows = stockData?.qfqday ?? stockData?.day;
      const series = buildKlineSeries(
        parseTencentKlineRows(rows),
        displayLimit,
      );
      if (series.bars.length === 0) {
        throw new Error("行情源暂未返回该股票的日 K 数据");
      }
      return {
        ok: true,
        code: normalizedCode,
        priceBasis: "前复权",
        period: "日K",
        marketDate: series.bars.at(-1).date,
        generatedAt: new Date().toISOString(),
        totalAvailable: series.totalAvailable,
        bars: series.bars,
      };
    } catch (error) {
      if (signal?.aborted || error.name === "AbortError") {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError || new Error("日 K 线暂时无法获取");
}

export function normalizeIntradayBars(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((row) => {
      const timestamp = String(row?.[0] ?? "");
      const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(
        timestamp,
      );
      if (!match) {
        return null;
      }
      const [, year, month, day, hour, minute] = match;
      const open = finitePositive(row?.[1]);
      const close = finitePositive(row?.[2]);
      const high = finitePositive(row?.[3]);
      const low = finitePositive(row?.[4]);
      const volume = finiteNonNegative(row?.[5]);
      if (
        open === null ||
        close === null ||
        high === null ||
        low === null ||
        volume === null
      ) {
        return null;
      }
      return {
        date: `${year}-${month}-${day}`,
        time: `${hour}:${minute}`,
        open: rounded(open),
        close: rounded(close),
        high: rounded(high),
        low: rounded(low),
        volume: rounded(volume, 2),
      };
    })
    .filter(Boolean)
    .sort((left, right) =>
      `${left.date} ${left.time}`.localeCompare(
        `${right.date} ${right.time}`,
      ),
    );
}

export function selectIntradayDate(rows, date) {
  const normalizedDate = String(date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    return [];
  }
  return normalizeIntradayBars(rows).filter(
    (bar) => bar.date === normalizedDate,
  );
}

function listIntradayDates(rows) {
  return [
    ...new Set(normalizeIntradayBars(rows).map((bar) => bar.date)),
  ].sort();
}

function selectPreviousIntradayClose(rows, date) {
  const bars = normalizeIntradayBars(rows);
  for (let index = bars.length - 1; index >= 0; index -= 1) {
    if (bars[index].date < date) {
      return bars[index].close;
    }
  }
  return null;
}

async function fetchMinuteRows(symbol, interval, signal) {
  const cacheKey = `${symbol}:${interval}`;
  const cached = minuteCache.get(cacheKey);
  if (cached && Date.now() - cached.savedAt < MINUTE_CACHE_MS) {
    return cached.rows;
  }
  let lastError;
  for (const endpoint of MINUTE_ENDPOINTS) {
    const url = new URL(endpoint);
    url.searchParams.set("param", `${symbol},${interval},,640`);
    try {
      const response = await fetchResponse(url, 12_000, signal);
      const payload = await response.json();
      const rows = payload?.data?.[symbol]?.[interval];
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error(`${interval} 分钟行情为空`);
      }
      minuteCache.set(cacheKey, { savedAt: Date.now(), rows });
      return rows;
    } catch (error) {
      if (signal?.aborted || error.name === "AbortError") {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError || new Error("分钟行情暂时无法获取");
}

async function fetchBenchmark(interval, date, signal) {
  try {
    const rows = await fetchMinuteRows(
      BENCHMARK_SYMBOL,
      interval,
      signal,
    );
    const bars = selectIntradayDate(rows, date);
    if (!bars.length) {
      return null;
    }
    return {
      ...BENCHMARK_META,
      period: PERIOD_LABELS[interval],
      interval,
      previousClose: selectPreviousIntradayClose(rows, date),
      bars,
    };
  } catch (error) {
    if (signal?.aborted || error.name === "AbortError") {
      throw error;
    }
    return null;
  }
}

export async function fetchDirectIntraday(code, date, { signal } = {}) {
  const normalizedCode = normalizeCode(code);
  const requestedDate = String(date ?? "").trim();
  if (!MAIN_BOARD_PATTERN.test(normalizedCode)) {
    throw new Error("仅支持沪深主板股票代码");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
    throw new Error("日期格式无效");
  }
  const symbol = toTencentSymbol(normalizedCode);

  for (const interval of ["m1", "m5", "m15", "m30", "m60"]) {
    const rows = await fetchMinuteRows(symbol, interval, signal);
    const bars = selectIntradayDate(rows, requestedDate);
    if (bars.length === 0) {
      continue;
    }
    const availableDates = listIntradayDates(rows);
    const isLatestDate = availableDates.at(-1) === requestedDate;
    const looksComplete =
      bars.length >= EXPECTED_BAR_COUNTS[interval] * 0.75;
    if (!isLatestDate && !looksComplete) {
      continue;
    }
    return {
      ok: true,
      code: normalizedCode,
      priceBasis: "不复权",
      period: PERIOD_LABELS[interval],
      interval,
      date: requestedDate,
      availableFrom: availableDates[0],
      availableTo: availableDates.at(-1),
      generatedAt: new Date().toISOString(),
      bars,
      benchmark: await fetchBenchmark(interval, requestedDate, signal),
    };
  }
  throw new Error(
    `${requestedDate} 没有可用的日内分时行情，行情源只保留最近若干交易日`,
  );
}
