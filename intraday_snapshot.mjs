import { isStStock } from "./stock_screener.mjs";

const TENCENT_QUOTE_ENDPOINT = "https://qt.gtimg.cn/q=";
const TENCENT_INDEX_KLINE_ENDPOINT =
  "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get";
const REQUEST_HEADERS = Object.freeze({
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36",
  Referer: "https://gu.qq.com/",
});

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function rounded(value, digits = 4) {
  const number = finiteNumber(value);
  return number === null ? null : Number(number.toFixed(digits));
}

function averageAtEnd(closes, period, endIndex) {
  const startIndex = endIndex - period + 1;
  if (startIndex < 0 || endIndex >= closes.length) {
    return null;
  }
  let sum = 0;
  for (let index = startIndex; index <= endIndex; index += 1) {
    sum += closes[index];
  }
  return sum / period;
}

function sumLast(closes, count) {
  if (closes.length < count) {
    return null;
  }
  return closes
    .slice(-count)
    .reduce((sum, value) => sum + value, 0);
}

/**
 * 保存下一交易日用实时价重算均线所需的最小滚动数据。
 * 不需要保存完整 250 日数组，云端基线约几百 KB。
 */
export function buildLiveBaselineMetrics(bars, marketDate) {
  const validBars = bars.filter(
    (bar) => bar.date <= marketDate && bar.volume > 0,
  );
  const latestBar = validBars.at(-1);
  if (
    !latestBar ||
    latestBar.date !== marketDate ||
    validBars.length < 249
  ) {
    return null;
  }

  const closes = validBars.map((bar) => bar.close);
  const length = closes.length;
  const metrics = {
    close: closes.at(-1),
    ma30: averageAtEnd(closes, 30, length - 1),
    ma60: averageAtEnd(closes, 60, length - 1),
    ma250: averageAtEnd(closes, 250, length - 1),
    sum29: sumLast(closes, 29),
    sum59: sumLast(closes, 59),
    sum249: sumLast(closes, 249),
    ma30At5Ago: averageAtEnd(closes, 30, length - 6),
    ma30At20Ago: averageAtEnd(closes, 30, length - 21),
    ma60At5Ago: averageAtEnd(closes, 60, length - 6),
    ma60At20Ago: averageAtEnd(closes, 60, length - 21),
  };
  return Object.fromEntries(
    Object.entries(metrics).map(([key, value]) => [key, rounded(value, 8)]),
  );
}

export function buildLiveBaseline(dataset) {
  if (!dataset || !Array.isArray(dataset.rows) || !dataset.marketDate) {
    throw new Error("完整行情快照无效，无法建立实时刷新基线");
  }

  const rows = dataset.rows
    .filter(
      (row) =>
        row &&
        row.code &&
        row.liveBase &&
        row.liveBase.sum249 !== null &&
        row.liveBase.sum249 !== undefined &&
        Number.isFinite(Number(row.liveBase.sum249)),
    )
    .map((row) => ({
      code: String(row.code),
      name: String(row.name ?? ""),
      ...row.liveBase,
      dailyChangePct: finiteNumber(row.dailyChangePct),
    }));

  return {
    schemaVersion: 1,
    generatedAt: dataset.generatedAt ?? null,
    marketDate: dataset.marketDate,
    total: rows.length,
    rows,
  };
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
    const code = match[1];
    const fields = match[2].split("~");
    if (fields.length <= 30) {
      continue;
    }
    const timestamp = parseQuoteTimestamp(fields[30]);
    const quote = {
      code,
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
      quotes.set(code, quote);
    }
  }
  return quotes;
}

async function fetchText(url, { timeoutMs = 10000, retries = 1 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: REQUEST_HEADERS,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError;
}

function toTencentSymbol(code) {
  const normalized = String(code).padStart(6, "0");
  return normalized.startsWith("6")
    ? `sh${normalized}`
    : `sz${normalized}`;
}

async function fetchTencentQuoteBatch(batch) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(
        `${TENCENT_QUOTE_ENDPOINT}${batch
          .map(toTencentSymbol)
          .join(",")}`,
        {
          headers: REQUEST_HEADERS,
          signal: AbortSignal.timeout(12000),
        },
      );
      if (!response.ok) {
        throw new Error(`批量行情接口返回 HTTP ${response.status}`);
      }
      return new TextDecoder("gbk").decode(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  }
  throw lastError;
}

export async function fetchTencentBulkQuotes(
  codes,
  { batchSize = 80, concurrency = 8 } = {},
) {
  const batches = [];
  for (let index = 0; index < codes.length; index += batchSize) {
    batches.push(codes.slice(index, index + batchSize));
  }

  const combined = new Map();
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < batches.length) {
      const batch = batches[nextIndex];
      nextIndex += 1;
      try {
        const text = await fetchTencentQuoteBatch(batch);
        for (const [code, quote] of parseTencentBulkQuotes(text)) {
          combined.set(code, quote);
        }
      } catch (error) {
        // 单个批次失败时继续获取其他批次；缺失股票会沿用基线并显示为停牌。
        console.warn(
          `实时行情批次失败：${batch[0]}-${batch.at(-1)}，${error.message || error}`,
        );
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, batches.length) },
      () => worker(),
    ),
  );
  return combined;
}

export async function fetchPreviousTradingDate(quoteDate) {
  const url = new URL(TENCENT_INDEX_KLINE_ENDPOINT);
  url.searchParams.set("param", "sh000001,day,,,12,qfq");
  const text = await fetchText(url);
  const payload = JSON.parse(text);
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

export function buildIntradaySnapshot(
  baseline,
  quotes,
  { quoteDate, generatedAt = new Date().toISOString() } = {},
) {
  if (!baseline || !Array.isArray(baseline.rows)) {
    throw new Error("实时刷新基线无效");
  }
  if (!quoteDate) {
    throw new Error("缺少实时行情日期");
  }

  const quoteMap = quotes instanceof Map ? quotes : new Map(quotes ?? []);
  let missingQuoteCount = 0;
  let latestQuoteTime = null;

  const rows = baseline.rows.map((base) => {
    const quote = quoteMap.get(String(base.code));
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

    const name = String(quote?.name || base.name || "");
    if (!quoteUsable) {
      const close = finiteNumber(base.close);
      const ma30 = finiteNumber(base.ma30);
      const ma60 = finiteNumber(base.ma60);
      const ma250 = finiteNumber(base.ma250);
      return [
        String(base.code),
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
        rounded(base.dailyChangePct),
      ];
    }

    const close = Number(quote.price);
    const ma30 = (Number(base.sum29) + close) / 30;
    const ma60 = (Number(base.sum59) + close) / 60;
    const ma250 = (Number(base.sum249) + close) / 250;
    const slopes = {
      ma30Slope5Pct: percentageChange(ma30, Number(base.ma30At5Ago)),
      ma30Slope20Pct: percentageChange(
        ma30,
        Number(base.ma30At20Ago),
      ),
      ma60Slope5Pct: percentageChange(ma60, Number(base.ma60At5Ago)),
      ma60Slope20Pct: percentageChange(
        ma60,
        Number(base.ma60At20Ago),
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
        : Number(base.close),
    );

    return [
      String(base.code),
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
