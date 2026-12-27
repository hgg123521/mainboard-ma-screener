export const KLINE_MIN_LIMIT = 60;
export const KLINE_MAX_LIMIT = 250;
export const KLINE_DEFAULT_LIMIT = 120;

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}
function rounded(value, digits = 4) {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(digits)) : null;
}

export function parseKlineLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return KLINE_DEFAULT_LIMIT;
  }
  return Math.min(
    KLINE_MAX_LIMIT,
    Math.max(KLINE_MIN_LIMIT, Math.round(parsed)),
  );
}

export function normalizeDailyBars(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((row) => ({
      date: String(row?.date ?? ""),
      open: finitePositive(row?.open),
      close: finitePositive(row?.close),
      high: finitePositive(row?.high),
      low: finitePositive(row?.low),
      volume: Number(row?.volume),
    }))
    .filter(
      (bar) =>
        /^\d{4}-\d{2}-\d{2}$/.test(bar.date) &&
        bar.open !== null &&
        bar.close !== null &&
        bar.high !== null &&
        bar.low !== null &&
        Number.isFinite(bar.volume) &&
        bar.volume >= 0,
    )
    .sort((left, right) => left.date.localeCompare(right.date));
}

function rollingAverage(values, period) {
  const averages = new Array(values.length).fill(null);
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) {
    sum += values[index];
    if (index >= period) {
      sum -= values[index - period];
    }
    if (index >= period - 1) {
      averages[index] = sum / period;
    }
  }
  return averages;
}

/**
 * 使用完整历史数组计算均线，再截取需要展示的区间。
 * 这样最近 250 日图的窗口起点也能显示有效的 MA250。
 */
export function buildKlineSeries(rows, limit = KLINE_DEFAULT_LIMIT) {
  const bars = normalizeDailyBars(rows);
  const closes = bars.map((bar) => bar.close);
  const ma30 = rollingAverage(closes, 30);
  const ma60 = rollingAverage(closes, 60);
  const ma250 = rollingAverage(closes, 250);
  const enriched = bars.map((bar, index) => ({
    date: bar.date,
    open: rounded(bar.open),
    close: rounded(bar.close),
    high: rounded(bar.high),
    low: rounded(bar.low),
    volume: Math.round(bar.volume),
    ma30: rounded(ma30[index]),
    ma60: rounded(ma60[index]),
    ma250: rounded(ma250[index]),
  }));
  const displayLimit = parseKlineLimit(limit);
  return {
    totalAvailable: enriched.length,
    bars: enriched.slice(-displayLimit),
  };
}

