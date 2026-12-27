#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STRATEGY = Object.freeze({
  shortMa: 30,
  middleMa: 60,
  longMa: 250,
  minListedCalendarDays: 180,
});

const DEFAULT_OPTIONS = Object.freeze({
  concurrency: 8,
  retries: 3,
  timeoutMs: 15000,
  output: path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "stock_screen_results.csv",
  ),
  diagnosticsOutput: null,
});

const MAIN_BOARD_PATTERN = /^(?:600|601|603|605|000|001|002|003)\d{3}$/;
const REQUEST_HEADERS = Object.freeze({
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36",
  Referer: "https://gu.qq.com/",
});
const SINA_REQUEST_HEADERS = Object.freeze({
  "User-Agent": REQUEST_HEADERS["User-Agent"],
  Referer: "https://finance.sina.com.cn/",
});
const KLINE_ENDPOINTS = Object.freeze([
  "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get",
  "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
]);
const SINA_KLINE_ENDPOINT =
  "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData";

function parseArguments(argv) {
  const options = {
    ...DEFAULT_OPTIONS,
    help: false,
    universeLimit: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const nextValue = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${argument} 需要一个参数值`);
      }
      index += 1;
      return value;
    };

    if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--output" || argument === "-o") {
      options.output = path.resolve(nextValue());
    } else if (argument === "--diagnostics-output") {
      options.diagnosticsOutput = path.resolve(nextValue());
    } else if (argument === "--concurrency" || argument === "-c") {
      options.concurrency = parsePositiveInteger(nextValue(), argument);
    } else if (argument === "--retries") {
      options.retries = parseNonNegativeInteger(nextValue(), argument);
    } else if (argument === "--timeout-ms") {
      options.timeoutMs = parsePositiveInteger(nextValue(), argument);
    } else if (argument === "--universe-limit") {
      options.universeLimit = parsePositiveInteger(nextValue(), argument);
    } else {
      throw new Error(`未知参数：${argument}`);
    }
  }

  return options;
}

function parsePositiveInteger(value, optionName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${optionName} 必须是正整数`);
  }
  return parsed;
}

function parseNonNegativeInteger(value, optionName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${optionName} 必须是非负整数`);
  }
  return parsed;
}

function printHelp() {
  console.log(`
A 股主板均线筛选程序

规则：
  1. 仅保留沪深主板股票。
  2. 排除名称含 ST 的股票。
  3. 排除所选交易日停牌的股票。
  4. MA30 > MA60，且收盘价 > MA250。
  5. 使用前复权日线和简单移动平均；至少需要 250 个有效交易日的收盘价。

用法：
  node stock_screener.mjs [选项]

选项：
  -o, --output <文件>        CSV 输出路径
      --diagnostics-output <文件> 未命中及失败原因 CSV 输出路径
  -c, --concurrency <数量>   并发请求数，默认 8
      --retries <次数>       单次请求失败后的重试次数，默认 3
      --timeout-ms <毫秒>    单次请求超时，默认 15000
      --universe-limit <数量> 只扫描主板股票列表中的前 N 只，用于测试
  -h, --help                 显示帮助
`);
}

async function fetchText(
  url,
  options,
  attempt = 0,
  headers = REQUEST_HEADERS,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const text = await response.text();
    if (!text.trim()) {
      throw new Error("接口返回空内容");
    }
    return text;
  } catch (error) {
    const nonRetryableStatuses = new Set([400, 401, 403, 404, 501]);
    if (attempt >= options.retries || nonRetryableStatuses.has(error.status)) {
      throw error;
    }
    await sleep(400 * 2 ** attempt);
    return fetchText(url, options, attempt + 1, headers);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJson(url, options) {
  const text = await fetchText(url, options);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("接口返回的不是有效 JSON");
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function normalizeCode(code) {
  return String(code).trim().padStart(6, "0");
}

function isMainBoardCode(code) {
  return MAIN_BOARD_PATTERN.test(normalizeCode(code));
}

function isStStock(name) {
  return /ST/i.test(String(name));
}

function isMainBoardStock(stock) {
  return isMainBoardCode(stock.code) && !isStStock(stock.name);
}

function toTencentSymbol(code) {
  const normalized = normalizeCode(code);
  return normalized.startsWith("6") ? `sh${normalized}` : `sz${normalized}`;
}

async function fetchMainBoardUniverse(options) {
  const stocks = [];
  const pageSize = 100;
  const seenStockCodes = new Set();

  for (let page = 1; ; page += 1) {
    const url = new URL(
      "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData",
    );
    url.search = new URLSearchParams({
      page: String(page),
      num: String(pageSize),
      sort: "symbol",
      asc: "1",
      node: "hs_a",
      symbol: "",
      _s_r_a: "page",
    });

    const rows = await fetchJson(url, options);
    if (!Array.isArray(rows) || rows.length === 0) {
      break;
    }

    let newStockCount = 0;
    for (const row of rows) {
      const code = normalizeCode(row.code);
      const name = String(row.name ?? "").trim();
      if (seenStockCodes.has(code)) {
        continue;
      }
      seenStockCodes.add(code);
      newStockCount += 1;
      if (isMainBoardStock({ code, name })) {
        stocks.push({ code, name, symbol: toTencentSymbol(code) });
      }
    }

    process.stdout.write(`\r正在获取主板股票列表：第 ${page} 页，已保留 ${stocks.length} 只`);
    if (rows.length < pageSize || newStockCount === 0) {
      break;
    }
  }

  process.stdout.write("\n");
  const uniqueStocks = [...new Map(stocks.map((stock) => [stock.code, stock])).values()];
  uniqueStocks.sort((left, right) => left.code.localeCompare(right.code));
  return options.universeLimit
    ? uniqueStocks.slice(0, options.universeLimit)
    : uniqueStocks;
}

function parseTencentKline(payload, symbol) {
  const stockData = payload?.data?.[symbol];
  if (!stockData) {
    throw new Error("行情数据中没有该股票");
  }

  const rows = stockData.qfqday ?? stockData.day;
  if (!Array.isArray(rows)) {
    throw new Error("行情数据缺少日线数组");
  }

  return rows
    .map((row) => ({
      date: row[0],
      open: Number(row[1]),
      close: Number(row[2]),
      high: Number(row[3]),
      low: Number(row[4]),
      volume: Number(row[5]),
    }))
    .filter(
      (bar) =>
        /^\d{4}-\d{2}-\d{2}$/.test(bar.date) &&
        Number.isFinite(bar.close) &&
        bar.close > 0 &&
        Number.isFinite(bar.volume),
    )
    .sort((left, right) => left.date.localeCompare(right.date));
}

function parseSinaKline(rows) {
  if (!Array.isArray(rows)) {
    throw new Error("新浪行情接口没有返回日线数组");
  }

  return rows
    .map((row) => ({
      date: row?.day,
      open: Number(row?.open),
      close: Number(row?.close),
      high: Number(row?.high),
      low: Number(row?.low),
      // 新浪日线成交量单位为股；系统统一用“手”保存和展示，1 手 = 100 股。
      volume: Number(row?.volume) / 100,
    }))
    .filter(
      (bar) =>
        /^\d{4}-\d{2}-\d{2}$/.test(bar.date) &&
        Number.isFinite(bar.open) &&
        Number.isFinite(bar.close) &&
        Number.isFinite(bar.high) &&
        Number.isFinite(bar.low) &&
        bar.open > 0 &&
        bar.close > 0 &&
        bar.high > 0 &&
        bar.low > 0 &&
        Number.isFinite(bar.volume) &&
        bar.volume >= 0,
    )
    .sort((left, right) => left.date.localeCompare(right.date));
}

function applyForwardAdjustment(bars, factors) {
  if (factors.length === 0) {
    return bars;
  }

  const sortedFactors = [...factors].sort((left, right) =>
    left.date.localeCompare(right.date),
  );
  let factorIndex = 0;
  let currentFactor = sortedFactors[0].factor;

  return bars.map((bar) => {
    while (
      factorIndex + 1 < sortedFactors.length &&
      sortedFactors[factorIndex + 1].date <= bar.date
    ) {
      factorIndex += 1;
      currentFactor = sortedFactors[factorIndex].factor;
    }
    return {
      ...bar,
      open: bar.open / currentFactor,
      close: bar.close / currentFactor,
      high: bar.high / currentFactor,
      low: bar.low / currentFactor,
    };
  });
}

async function fetchSinaFactors(symbol, options) {
  const text = await fetchText(
    `https://finance.sina.com.cn/realstock/company/${symbol}/qfq.js`,
    options,
    0,
    SINA_REQUEST_HEADERS,
  );
  const start = text.indexOf("{");
  const commentStart = text.lastIndexOf("/*");
  const end = commentStart > start ? commentStart : text.length;
  if (start < 0 || end <= start) {
    throw new Error("新浪前复权因子格式异常");
  }

  let payload;
  try {
    payload = JSON.parse(text.slice(start, end).trim());
  } catch {
    throw new Error("新浪前复权因子不是有效 JSON");
  }

  return (payload.data ?? [])
    .map((row) => ({
      date: row?.d,
      factor: Number(row?.f),
    }))
    .filter(
      (row) =>
        /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
        Number.isFinite(row.factor) &&
        row.factor > 0,
    )
    .sort((left, right) => left.date.localeCompare(right.date));
}

async function fetchSinaDailyBars(
  symbol,
  options,
  { adjusted = true, dataLength = 320 } = {},
) {
  const url = new URL(SINA_KLINE_ENDPOINT);
  url.search = new URLSearchParams({
    symbol,
    scale: "240",
    ma: "no",
    datalen: String(dataLength),
  });

  const text = await fetchText(url, options, 0, SINA_REQUEST_HEADERS);
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error("新浪日线接口返回的不是有效 JSON");
  }

  const bars = parseSinaKline(rows);
  if (!adjusted) {
    return bars;
  }

  const factors = await fetchSinaFactors(symbol, options);
  return applyForwardAdjustment(bars, factors);
}

async function fetchDailyBars(
  symbol,
  options,
  { dataLength = 320 } = {},
) {
  let tencentError;
  try {
    const payload = await fetchKlinePayload(
      `${symbol},day,,,${dataLength},qfq`,
      options,
    );
    const bars = parseTencentKline(payload, symbol);
    if (bars.length === 0) {
      throw new Error("腾讯接口返回的日线为空");
    }
    return bars;
  } catch (error) {
    tencentError = error;
  }

  try {
    const bars = await fetchSinaDailyBars(symbol, options, { dataLength });
    if (bars.length === 0) {
      throw new Error("新浪接口返回的日线为空");
    }
    return bars;
  } catch (sinaError) {
    throw new Error(
      `腾讯行情失败（${tencentError.message}），新浪回退也失败（${sinaError.message}）`,
    );
  }
}

async function fetchKlinePayload(param, options) {
  let lastError;
  for (const endpoint of KLINE_ENDPOINTS) {
    const url = new URL(endpoint);
    url.searchParams.set("param", param);
    try {
      return await fetchJson(url, options);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function getShanghaiClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
}

function addCalendarDays(date, numberOfDays) {
  const parsed = new Date(`${date}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + numberOfDays);
  return parsed.toISOString().slice(0, 10);
}

function listCalendarDates(startDate, endDate) {
  const dates = [];
  for (let current = startDate; current <= endDate; current = addCalendarDays(current, 1)) {
    dates.push(current);
  }
  return dates;
}

async function resolveMarketDate(options) {
  const symbol = "sh000001";
  let indexBars;
  try {
    const payload = await fetchKlinePayload(
      `${symbol},day,,,15,qfq`,
      options,
    );
    indexBars = parseTencentKline(payload, symbol);
  } catch (tencentError) {
    try {
      indexBars = await fetchSinaDailyBars(symbol, options, {
        adjusted: false,
        dataLength: 30,
      });
    } catch (sinaError) {
      throw new Error(
        `无法获取上证指数日线：腾讯失败（${tencentError.message}），新浪回退也失败（${sinaError.message}）`,
      );
    }
  }
  if (indexBars.length === 0) {
    throw new Error("无法获取上证指数日线，无法确定最新完整交易日");
  }

  const shanghai = getShanghaiClock();
  // 15:30 后再把当天视为完整收盘日；盘中运行自动退回上一个完整交易日。
  const latestAllowedDate =
    shanghai.minutes >= 15 * 60 + 30
      ? shanghai.date
      : addCalendarDays(shanghai.date, -1);

  const completedDates = indexBars
    .map((bar) => bar.date)
    .filter((date) => date <= latestAllowedDate);
  if (completedDates.length === 0) {
    throw new Error("无法确定最新完整交易日");
  }
  return completedDates.at(-1);
}

function simpleMovingAverage(values, period, endIndex) {
  const startIndex = endIndex - period + 1;
  if (startIndex < 0) {
    return null;
  }
  let sum = 0;
  for (let index = startIndex; index <= endIndex; index += 1) {
    sum += values[index];
  }
  return sum / period;
}

function countAvailableTradingDays(bars) {
  return bars.filter((bar) => bar.volume > 0).length;
}

function screenStock(stock, bars, marketDate, strategy = STRATEGY) {
  const barsThroughMarketDate = bars.filter((bar) => bar.date <= marketDate);
  const latestBar = barsThroughMarketDate.at(-1);
  const availableTradingDays = countAvailableTradingDays(barsThroughMarketDate);

  const base = {
    ...stock,
    status: "rejected",
    reason: "",
    marketDate,
    close: latestBar?.close ?? null,
    ma30: null,
    ma60: null,
    ma250: null,
    ma30MinusMa60Pct: null,
    closeVsMa250Pct: null,
    availableTradingDays,
  };

  if (!latestBar || latestBar.date !== marketDate || latestBar.volume <= 0) {
    return { ...base, reason: "停牌或最新完整交易日无成交" };
  }

  // MA250 需要至少 250 个交易日，因此会自动覆盖“上市不足 180 个自然日”。
  if (availableTradingDays < strategy.longMa) {
    return {
      ...base,
      reason: `有效交易日不足 ${strategy.longMa} 天，无法计算 MA${strategy.longMa}（或上市不足 180 天）`,
    };
  }

  const closes = barsThroughMarketDate
    .filter((bar) => bar.volume > 0)
    .map((bar) => bar.close);
  const currentIndex = closes.length - 1;
  const ma30 = simpleMovingAverage(closes, strategy.shortMa, currentIndex);
  const ma60 = simpleMovingAverage(closes, strategy.middleMa, currentIndex);
  const ma250 = simpleMovingAverage(closes, strategy.longMa, currentIndex);
  const close = closes[currentIndex];

  const metrics = {
    ...base,
    close,
    ma30,
    ma60,
    ma250,
    ma30MinusMa60Pct: ((ma30 - ma60) / ma60) * 100,
    closeVsMa250Pct: ((close - ma250) / ma250) * 100,
  };

  if (!(ma30 > ma60)) {
    return { ...metrics, reason: "MA30 未高于 MA60" };
  }
  if (!(close > ma250)) {
    return { ...metrics, reason: "收盘价未高于 MA250" };
  }
  return { ...metrics, status: "matched", reason: "满足全部条件" };
}

async function mapWithConcurrency(items, concurrency, worker, onProgress) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let completed = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
      completed += 1;
      onProgress(completed, items.length);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function csvEscape(value) {
  if (value === null || value === undefined) {
    return "";
  }
  const stringValue = String(value);
  return /[",\r\n]/.test(stringValue)
    ? `"${stringValue.replaceAll('"', '""')}"`
    : stringValue;
}

function formatNumber(value, digits = 3) {
  return value === null || value === undefined ? "" : value.toFixed(digits);
}

function makeCsv(rows) {
  const columns = [
    ["股票代码", "code"],
    ["股票名称", "name"],
    ["交易日", "marketDate"],
    ["收盘价", "close"],
    ["MA30", "ma30"],
    ["MA60", "ma60"],
    ["MA250", "ma250"],
    ["MA30较MA60(%)", "ma30MinusMa60Pct"],
    ["收盘价较MA250(%)", "closeVsMa250Pct"],
    ["有效交易日数", "availableTradingDays"],
    ["结果说明", "reason"],
  ];

  const lines = [columns.map(([title]) => csvEscape(title)).join(",")];
  for (const row of rows) {
    const line = columns.map(([, key]) => {
      if (["close", "ma30", "ma60", "ma250"].includes(key)) {
        return csvEscape(formatNumber(row[key], key === "close" ? 2 : 3));
      }
      if (["ma30MinusMa60Pct", "closeVsMa250Pct"].includes(key)) {
        return csvEscape(formatNumber(row[key], 3));
      }
      return csvEscape(row[key]);
    });
    lines.push(line.join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

async function run(options) {
  const startedAt = Date.now();
  const marketDate = await resolveMarketDate(options);
  console.log(`最新完整交易日：${marketDate}`);
  console.log("正在获取沪深主板股票列表并排除 ST...");

  const universe = await fetchMainBoardUniverse(options);
  if (universe.length === 0) {
    throw new Error("没有获取到可筛选的沪深主板股票");
  }
  console.log(
    `待扫描 ${universe.length} 只；规则：MA${STRATEGY.shortMa} > MA${STRATEGY.middleMa}，且收盘价 > MA${STRATEGY.longMa}`,
  );

  let lastProgressAt = 0;
  const results = await mapWithConcurrency(
    universe,
    options.concurrency,
    async (stock) => {
      try {
        const bars = await fetchDailyBars(stock.symbol, options);
        return screenStock(stock, bars, marketDate);
      } catch (error) {
        return {
          ...stock,
          status: "error",
          reason: `数据获取失败：${error.message}`,
          marketDate,
          close: null,
          ma30: null,
          ma60: null,
          ma250: null,
          ma30MinusMa60Pct: null,
          closeVsMa250Pct: null,
          availableTradingDays: 0,
        };
      }
    },
    (completed, total) => {
      const now = Date.now();
      if (completed === total || now - lastProgressAt >= 1000) {
        lastProgressAt = now;
        const percentage = ((completed / total) * 100).toFixed(1);
        process.stdout.write(`\r扫描进度：${completed}/${total} (${percentage}%)`);
      }
    },
  );
  process.stdout.write("\n");

  const matched = results.filter((result) => result.status === "matched");
  const errors = results.filter((result) => result.status === "error");
  const rejected = results.filter((result) => result.status === "rejected");
  const diagnosticsOutput =
    options.diagnosticsOutput ??
    path.join(
      path.dirname(options.output),
      `${path.parse(options.output).name}_diagnostics.csv`,
    );

  await mkdir(path.dirname(options.output), { recursive: true });
  await writeFile(options.output, makeCsv(matched), "utf8");
  await mkdir(path.dirname(diagnosticsOutput), { recursive: true });
  await writeFile(diagnosticsOutput, makeCsv([...rejected, ...errors]), "utf8");

  console.log(`满足条件：${matched.length} 只`);
  console.log(`未满足条件：${rejected.length} 只`);
  console.log(`数据获取失败：${errors.length} 只`);
  console.log(`结果文件：${options.output}`);
  console.log(`排除原因文件：${diagnosticsOutput}`);
  console.log(`运行耗时：${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`);

  if (matched.length > 0) {
    console.log("\n筛选结果：");
    for (const row of matched) {
      console.log(
        `${row.code} ${row.name}  收盘 ${row.close.toFixed(2)}  MA30 ${row.ma30.toFixed(3)}  MA60 ${row.ma60.toFixed(3)}  MA250 ${row.ma250.toFixed(3)}`,
      );
    }
  }

  if (errors.length > 0) {
    console.log(
      `提示：有 ${errors.length} 只股票因网络或接口问题未能完成筛选，可在网络稳定后重新运行。`,
    );
  }
}

const isExecutedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isExecutedDirectly) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      printHelp();
    } else {
      await run(options);
    }
  } catch (error) {
    console.error(`运行失败：${error.message}`);
    process.exitCode = 1;
  }
}

export {
  STRATEGY,
  isMainBoardCode,
  isMainBoardStock,
  isStStock,
  fetchDailyBars,
  fetchMainBoardUniverse,
  makeCsv,
  mapWithConcurrency,
  applyForwardAdjustment,
  parseArguments,
  parseSinaKline,
  parseTencentKline,
  resolveMarketDate,
  screenStock,
};
