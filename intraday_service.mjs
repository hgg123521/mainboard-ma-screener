import {
  listIntradayDates,
  selectIntradayDate,
  selectPreviousIntradayClose,
} from "./intraday_data.mjs";
import { isMainBoardCode } from "./stock_screener.mjs";

const MINUTE_ENDPOINTS = [
  "https://ifzq.gtimg.cn/appstock/app/kline/mkline",
  "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/kline/mkline",
];
const MINUTE_CACHE_MS = 30_000;
const minuteCache = new Map();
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
const REQUEST_HEADERS = {
  Referer: "https://gu.qq.com/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
};
const BENCHMARK_SYMBOL = "sh000001";
const BENCHMARK_META = Object.freeze({
  code: "000001",
  name: "上证指数",
});

function normalizeCode(code) {
  return String(code ?? "").trim().padStart(6, "0");
}

function toTencentSymbol(code) {
  return code.startsWith("6") ? `sh${code}` : `sz${code}`;
}

function validateDate(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const error = new Error("date 必须是 YYYY-MM-DD 格式");
    error.statusCode = 400;
    throw error;
  }
  const parsed = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    const error = new Error("date 不是有效日期");
    error.statusCode = 400;
    throw error;
  }
  return text;
}

async function fetchJsonWithTimeout(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: REQUEST_HEADERS,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`分钟行情接口返回 HTTP ${response.status}`);
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("分钟行情接口返回了无效内容");
    }
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMinuteRows(symbol, interval) {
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
      const payload = await fetchJsonWithTimeout(url);
      const rows = payload?.data?.[symbol]?.[interval];
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error(`${interval} 分钟行情为空`);
      }
      minuteCache.set(cacheKey, {
        savedAt: Date.now(),
        rows,
      });
      return rows;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function fetchBenchmark(interval, date) {
  try {
    const rows = await fetchMinuteRows(BENCHMARK_SYMBOL, interval);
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
  } catch {
    // 指数对比是附加信息，失败时不阻断个股分时行情。
    return null;
  }
}

export async function fetchIntradayChart(code, { date } = {}) {
  const normalizedCode = normalizeCode(code);
  if (!isMainBoardCode(normalizedCode)) {
    const error = new Error("仅支持沪深主板股票代码");
    error.statusCode = 400;
    throw error;
  }
  const requestedDate = validateDate(date);
  const symbol = toTencentSymbol(normalizedCode);

  for (const interval of ["m1", "m5", "m15", "m30", "m60"]) {
    const rows = await fetchMinuteRows(symbol, interval);
    const bars = selectIntradayDate(rows, requestedDate);
    if (bars.length > 0) {
      const availableDates = listIntradayDates(rows);
      const isLatestDate = availableDates.at(-1) === requestedDate;
      const looksComplete =
        bars.length >= EXPECTED_BAR_COUNTS[interval] * 0.75;
      if (!isLatestDate && !looksComplete) {
        continue;
      }
      const benchmark = await fetchBenchmark(interval, requestedDate);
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
        benchmark,
      };
    }
  }

  const error = new Error(
    `${requestedDate} 没有可用的日内分时行情，行情源只保留最近若干交易日`,
  );
  error.statusCode = 404;
  throw error;
}
