import {
  buildKlineSeries,
  parseKlineLimit,
} from "./kline_data.mjs";
import {
  fetchDailyBars,
  isMainBoardCode,
} from "./stock_screener.mjs";

function normalizeCode(code) {
  return String(code ?? "").trim().padStart(6, "0");
}
function toTencentSymbol(code) {
  return code.startsWith("6") ? `sh${code}` : `sz${code}`;
}

/**
 * 获取单只主板股票的前复权日 K。
 * 默认保留约两年的 520 根日 K，供前端按 60/120/250 根窗口左右回看。
 * 多取 270 个交易日是为了让展示窗口第一天的 MA250 仍可计算。
 */
export async function fetchKlineChart(code, { limit } = {}) {
  const normalizedCode = normalizeCode(code);
  if (!isMainBoardCode(normalizedCode)) {
    const error = new Error("仅支持沪深主板股票代码");
    error.statusCode = 400;
    throw error;
  }

  const displayLimit = parseKlineLimit(limit);
  const sourceBars = await fetchDailyBars(
    toTencentSymbol(normalizedCode),
    {
      retries: 1,
      timeoutMs: 9000,
    },
    { dataLength: displayLimit + 270 },
  );
  const series = buildKlineSeries(sourceBars, displayLimit);
  if (series.bars.length === 0) {
    const error = new Error("行情源暂未返回该股票的日 K 数据");
    error.statusCode = 502;
    throw error;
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
}

