#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  fetchDailyBars,
  fetchMainBoardUniverse,
  mapWithConcurrency,
  resolveMarketDate,
} from "./stock_screener.mjs";
import { buildLiveBaselineMetrics } from "./intraday_snapshot.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUTPUT = path.join(
  SCRIPT_DIR,
  "shenzhen_gas_profile_results.csv",
);

// 深圳燃气在 2026-12-25 的技术轮廓：
// 温和上行、短中期多头排列、低波动、量能平稳、处于 250 日区间中部。
const PROFILE_RULES = Object.freeze({
  maxTwentyDayReturnPct: 12,
  maxMa30To60PriceGapPct: 3,
  minRangePosition250Pct: 30,
  maxRangePosition250Pct: 75,
  maxVolume5To20: 1.5,
  highSimilarityMinVolume5To20: 0.5,
  highSimilarityMaxVolume5To20: 1.3,
  ma30AngleWeight: 0.6,
  ma60AngleWeight: 0.4,
});
const DEFAULT_MA30_TO60_LIMIT_X =
  PROFILE_RULES.maxMa30To60PriceGapPct / 100;

const FETCH_OPTIONS = Object.freeze({
  concurrency: 8,
  retries: 3,
  timeoutMs: 15000,
});

function parseOptions(argv) {
  const options = {
    ...FETCH_OPTIONS,
    output: DEFAULT_OUTPUT,
    diagnosticsOutput: path.join(
      SCRIPT_DIR,
      "shenzhen_gas_profile_diagnostics.csv",
    ),
    jsonOutput: null,
    mode: "profile",
    ma30To60LimitX: DEFAULT_MA30_TO60_LIMIT_X,
    universeLimit: null,
    help: false,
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
    } else if (argument === "--json-output") {
      options.jsonOutput = path.resolve(nextValue());
    } else if (argument === "--mode") {
      options.mode = nextValue();
      if (!["profile", "core"].includes(options.mode)) {
        throw new Error(`${argument} 仅支持 profile 或 core`);
      }
    } else if (
      argument === "--ma30-ma60-limit-x" ||
      argument === "--y"
    ) {
      options.ma30To60LimitX = parseYValue(
        nextValue(),
        argument,
      );
    } else if (argument === "--concurrency" || argument === "-c") {
      options.concurrency = parsePositiveInteger(nextValue(), argument);
    } else if (argument === "--universe-limit") {
      options.universeLimit = parsePositiveInteger(nextValue(), argument);
    } else {
      throw new Error(`未知参数：${argument}`);
    }
  }
  return options;
}

function parseYValue(value, optionName) {
  const parsed = parsePositiveNumber(value, optionName);
  const rounded = Number(parsed.toFixed(3));
  if (Math.abs(parsed - rounded) > 1e-12) {
    throw new Error(`${optionName} 最多保留三位小数`);
  }
  return rounded;
}

function parsePositiveNumber(value, optionName) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${optionName} 必须是大于 0 的有限数`);
  }
  return parsed;
}

function parsePositiveInteger(value, optionName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${optionName} 必须是正整数`);
  }
  return parsed;
}

function printHelp() {
  console.log(`
主板均线筛选

基础条件：
  1. MA30 > MA60，且收盘价 x 高于 MA30、MA60、MA250。
     距离规则：MA30 - MA60 小于 yx，y 默认 0.030。
     可用 --y 调整，y 最多保留三位小数。

core 模式只执行以上 5 项价格/均线条件。

profile 模式另外要求：
  2. 均线向上角度：MA30、MA60 的 20 日斜率均 > 0。
     当前方向：MA30、MA60 的 5 日斜率也必须全部 > 0。
  3. 20 日涨幅 0% 到 12%。
  4. 250 日区间位置 30% 到 75%。
  5. 5 日/20 日均量比不高于 1.5。

RSI14、MACD 和 20 日年化波动率仅作为参考指标写入结果，不参与筛选。

均线角度评分：
  0.6 × MA30 斜率 + 0.4 × MA60 斜率，
  并按评分从高到低排序。

高相似标记：
  MA5 > MA10、收盘价 > MA5，且 5 日/20 日均量比在 0.5 到 1.3。

用法：
  node screen_shenzhen_gas_profile.mjs [选项]

选项：
  -o, --output <文件>             结果 CSV 路径
      --diagnostics-output <文件> 未命中原因 CSV 路径
      --json-output <文件>        完整精确指标 JSON 路径
      --mode <模式>               core（仅价格/均线条件）或 profile
      --y <数值>                  设置 MA30 - MA60 < yx，默认 0.030
                                  例：--y 0.020；最多三位小数
  -c, --concurrency <数量>        并发请求数，默认 8
      --universe-limit <数量>     仅扫描前 N 只，用于测试
  -h, --help                      显示帮助
`);
}

function simpleMovingAverage(values, period, endIndex = values.length - 1) {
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

function percentageChange(values, lookback) {
  return (values.at(-1) / values.at(-1 - lookback) - 1) * 100;
}

function percentageSlope(current, previous) {
  if (
    current === null ||
    previous === null ||
    current === undefined ||
    previous === undefined ||
    previous <= 0
  ) {
    return null;
  }
  return (current / previous - 1) * 100;
}

function standardDeviation(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    values.length;
  return Math.sqrt(variance);
}

function relativeStrengthIndex(values, period = 14) {
  let averageGain = 0;
  let averageLoss = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain += Math.max(change, 0);
    averageLoss += Math.max(-change, 0);
  }
  averageGain /= period;
  averageLoss /= period;
  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    averageGain =
      (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss =
      (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
  }
  return averageLoss === 0
    ? 100
    : 100 - 100 / (1 + averageGain / averageLoss);
}

function exponentialMovingAverageSeries(values, period) {
  const multiplier = 2 / (period + 1);
  const result = [values[0]];
  for (let index = 1; index < values.length; index += 1) {
    result.push(
      values[index] * multiplier + result[index - 1] * (1 - multiplier),
    );
  }
  return result;
}

function calculateMacd(closes) {
  const ema12 = exponentialMovingAverageSeries(closes, 12);
  const ema26 = exponentialMovingAverageSeries(closes, 26);
  const difSeries = closes.map(
    (_, index) => ema12[index] - ema26[index],
  );
  const deaSeries = exponentialMovingAverageSeries(difSeries, 9);
  const dif = difSeries.at(-1);
  const dea = deaSeries.at(-1);
  return { dif, dea, histogram: (dif - dea) * 2 };
}

function calculateAverageTrueRangePercent(bars, period = 14) {
  const trueRanges = [];
  for (let index = 1; index < bars.length; index += 1) {
    const previousClose = bars[index - 1].close;
    trueRanges.push(
      Math.max(
        bars[index].high - bars[index].low,
        Math.abs(bars[index].high - previousClose),
        Math.abs(bars[index].low - previousClose),
      ),
    );
  }
  const atr =
    trueRanges.slice(-period).reduce((sum, value) => sum + value, 0) / period;
  return (atr / bars.at(-1).close) * 100;
}

function calculateMetrics(bars) {
  const closes = bars.map((bar) => bar.close);
  const volumes = bars.map((bar) => bar.volume);
  const close = closes.at(-1);
  const previousClose = closes.at(-2) ?? null;
  const dailyChangePct =
    previousClose > 0
      ? ((close - previousClose) / previousClose) * 100
      : null;
  const ma = Object.fromEntries(
    [5, 10, 30, 60, 120, 250].map((period) => [
      period,
      simpleMovingAverage(closes, period),
    ]),
  );
  const maTwentyDaysAgo = Object.fromEntries(
    [30, 60, 250].map((period) => [
      period,
      simpleMovingAverage(closes, period, closes.length - 21),
    ]),
  );
  const maFiveDaysAgo = Object.fromEntries(
    [30, 60].map((period) => [
      period,
      simpleMovingAverage(closes, period, closes.length - 6),
    ]),
  );
  const dailyReturns = closes
    .slice(1)
    .map((value, index) => value / closes[index] - 1);
  const volatility20 =
    standardDeviation(dailyReturns.slice(-20)) * Math.sqrt(250) * 100;
  const last250Bars = bars.slice(-250);
  const low250 = Math.min(...last250Bars.map((bar) => bar.low));
  const high250 = Math.max(...last250Bars.map((bar) => bar.high));
  const macd = calculateMacd(closes);

  return {
    close,
    previousClose,
    dailyChangePct,
    ma5: ma[5],
    ma10: ma[10],
    ma30: ma[30],
    ma60: ma[60],
    ma120: ma[120],
    ma250: ma[250],
    ma30Slope20Pct: percentageSlope(ma[30], maTwentyDaysAgo[30]),
    ma30Slope5Pct: percentageSlope(ma[30], maFiveDaysAgo[30]),
    ma60Slope20Pct: percentageSlope(ma[60], maTwentyDaysAgo[60]),
    ma60Slope5Pct: percentageSlope(ma[60], maFiveDaysAgo[60]),
    ma250Slope20Pct: percentageSlope(ma[250], maTwentyDaysAgo[250]),
    return20Pct: percentageChange(closes, 20),
    return60Pct: percentageChange(closes, 60),
    rsi14: relativeStrengthIndex(closes),
    macdDif: macd.dif,
    macdDea: macd.dea,
    macdHistogram: macd.histogram,
    volatility20Pct: volatility20,
    atr14Pct: calculateAverageTrueRangePercent(bars),
    rangePosition250Pct:
      ((close - low250) / (high250 - low250)) * 100,
    volume5To20:
      simpleMovingAverage(volumes, 5) /
      simpleMovingAverage(volumes, 20),
    volume20To60:
      simpleMovingAverage(volumes, 20) /
      simpleMovingAverage(volumes, 60),
  };
}

function evaluateMetrics(metrics, rules = PROFILE_RULES) {
  const ma30To60DistancePct =
    ((metrics.ma30 - metrics.ma60) / metrics.close) * 100;
  const ma30To60LimitX = rules.maxMa30To60PriceGapPct / 100;
  const ma30To60LimitLabel = formatY(ma30To60LimitX);
  const maAngleScore =
    metrics.ma30Slope20Pct * rules.ma30AngleWeight +
    metrics.ma60Slope20Pct * rules.ma60AngleWeight;
  const checks = [
    ["原条件 MA30 > MA60", metrics.ma30 > metrics.ma60],
    ["收盘价 x > MA30", metrics.close > metrics.ma30],
    ["收盘价 x > MA60", metrics.close > metrics.ma60],
    ["收盘价 x > MA250", metrics.close > metrics.ma250],
    [
      `MA30 - MA60 < ${ma30To60LimitLabel}x`,
      ma30To60DistancePct < rules.maxMa30To60PriceGapPct,
    ],
    [
      "当前方向：MA30、MA60 的 5 日斜率均 > 0",
      metrics.ma30Slope5Pct > 0 &&
        metrics.ma60Slope5Pct > 0,
    ],
    [
      "重点角度：MA30 的 20 日斜率 > 0",
      metrics.ma30Slope20Pct > 0,
    ],
    [
      "重点角度：MA60 的 20 日斜率 > 0",
      metrics.ma60Slope20Pct > 0,
    ],
    [
      "20 日涨幅处于 0% 到 12%",
      metrics.return20Pct >= 0 &&
        metrics.return20Pct <= rules.maxTwentyDayReturnPct,
    ],
    [
      "250 日区间位置处于 30% 到 75%",
      metrics.rangePosition250Pct >= rules.minRangePosition250Pct &&
        metrics.rangePosition250Pct <= rules.maxRangePosition250Pct,
    ],
    [
      "5 日/20 日均量比不高于 1.5",
      metrics.volume5To20 <= rules.maxVolume5To20,
    ],
  ];
  const failedChecks = checks.filter(([, passed]) => !passed);
  const isHighSimilarity =
    failedChecks.length === 0 &&
    metrics.ma5 > metrics.ma10 &&
    metrics.close > metrics.ma5 &&
    metrics.volume5To20 >= rules.highSimilarityMinVolume5To20 &&
    metrics.volume5To20 <= rules.highSimilarityMaxVolume5To20;

  return {
    status: failedChecks.length === 0 ? "matched" : "rejected",
    matchLevel:
      failedChecks.length === 0
        ? isHighSimilarity
          ? "高相似"
          : "核心相似"
        : "",
    reason:
      failedChecks.length === 0
        ? "满足深圳燃气技术轮廓"
        : failedChecks.map(([label]) => label).join("；"),
    metrics: {
      ...metrics,
      ma30To60DistancePct,
      ma30To60LimitX,
      maAngleScore,
    },
  };
}

function formatY(value) {
  return value.toFixed(3);
}

function evaluateProfile(bars, marketDate, rules = PROFILE_RULES) {
  const barsThroughMarketDate = bars.filter(
    (bar) => bar.date <= marketDate && bar.volume > 0,
  );
  const latestBar = barsThroughMarketDate.at(-1);
  if (!latestBar || latestBar.date !== marketDate || latestBar.volume <= 0) {
    return { status: "rejected", reason: "停牌或最新完整交易日无成交" };
  }

  // MA250 的 20 日斜率需要历史 MA250，因此至少需要 270 个有效交易日。
  if (barsThroughMarketDate.length < 270) {
    return {
      status: "rejected",
      reason: "有效交易日不足 270 天，无法计算完整趋势指标",
    };
  }

  const metrics = calculateMetrics(barsThroughMarketDate);
  return evaluateMetrics(metrics, rules);
}

function evaluateCoreMetrics(metrics, y) {
  const ma30To60DistancePct =
    ((metrics.ma30 - metrics.ma60) / metrics.close) * 100;
  const checks = [
    ["收盘价 x > MA30", metrics.close > metrics.ma30],
    ["收盘价 x > MA60", metrics.close > metrics.ma60],
    ["收盘价 x > MA250", metrics.close > metrics.ma250],
    ["MA30 > MA60", metrics.ma30 > metrics.ma60],
    [
      `MA30 - MA60 < ${formatY(y)}x`,
      ma30To60DistancePct < y * 100,
    ],
  ];
  const failedChecks = checks.filter(([, passed]) => !passed);

  return {
    status: failedChecks.length === 0 ? "matched" : "rejected",
    matchLevel: failedChecks.length === 0 ? "命中" : "",
    reason:
      failedChecks.length === 0
        ? "满足全部筛选条件"
        : failedChecks.map(([label]) => label).join("；"),
    metrics: {
      ...metrics,
      ma30To60DistancePct,
      ma30To60LimitX: y,
      maAngleScore: null,
    },
  };
}

function evaluateCoreProfile(bars, marketDate, y) {
  const barsThroughMarketDate = bars.filter(
    (bar) => bar.date <= marketDate && bar.volume > 0,
  );
  const latestBar = barsThroughMarketDate.at(-1);
  if (!latestBar || latestBar.date !== marketDate || latestBar.volume <= 0) {
    return { status: "rejected", reason: "停牌或最新完整交易日无成交" };
  }

  if (barsThroughMarketDate.length < 250) {
    return {
      status: "rejected",
      reason: "有效交易日不足 250 天，无法计算 MA250（同时覆盖上市不足 180 天）",
    };
  }

  return evaluateCoreMetrics(
    calculateMetrics(barsThroughMarketDate),
    y,
  );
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

function fixed(value, digits = 3) {
  return value === null || value === undefined ? "" : value.toFixed(digits);
}

function makeCsv(rows) {
  const columns = [
    ["股票代码", "code"],
    ["股票名称", "name"],
    ["匹配级别", "matchLevel"],
    ["结果排序", "maAngleRank"],
    ["均线角度评分", "maAngleScore"],
    ["交易日", "marketDate"],
    ["收盘价", "close", 2],
    ["MA5", "ma5"],
    ["MA10", "ma10"],
    ["MA30", "ma30"],
    ["MA60", "ma60"],
    ["(MA30-MA60)/股价(%)", "ma30To60DistancePct"],
    ["差值是股价的倍数上限(x)", "ma30To60LimitX"],
    ["MA250", "ma250"],
    ["MA30斜率5日(%)", "ma30Slope5Pct"],
    ["MA60斜率5日(%)", "ma60Slope5Pct"],
    ["MA30斜率20日(%)", "ma30Slope20Pct"],
    ["MA60斜率20日(%)", "ma60Slope20Pct"],
    ["MA250斜率20日(%)", "ma250Slope20Pct"],
    ["20日涨幅(%)", "return20Pct"],
    ["60日涨幅(%)", "return60Pct"],
    ["RSI14", "rsi14", 2],
    ["MACD DIF", "macdDif"],
    ["MACD DEA", "macdDea"],
    ["MACD柱", "macdHistogram"],
    ["20日年化波动率(%)", "volatility20Pct", 2],
    ["ATR14/股价(%)", "atr14Pct", 2],
    ["250日区间位置(%)", "rangePosition250Pct", 2],
    ["5日/20日均量比", "volume5To20"],
    ["20日/60日均量比", "volume20To60"],
    ["结果说明", "reason"],
  ];
  const lines = [columns.map(([title]) => csvEscape(title)).join(",")];
  for (const row of rows) {
    lines.push(
      columns
        .map(([, key, digits]) => {
          const value = row[key];
          return csvEscape(
            typeof digits === "number" ? fixed(value, digits) : value,
          );
        })
        .join(","),
    );
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

async function run(options) {
  const startedAt = Date.now();
  const rules = {
    ...PROFILE_RULES,
    maxMa30To60PriceGapPct: options.ma30To60LimitX * 100,
  };
  const marketDate = await resolveMarketDate(options);
  console.log(`最新完整交易日：${marketDate}`);
  console.log(
    `差值上限：MA30 - MA60 < ${formatY(options.ma30To60LimitX)}x`,
  );
  console.log(
    options.mode === "core"
      ? "筛选模式：core（仅价格与均线条件）"
      : "筛选模式：profile（深圳燃气增强轮廓）",
  );
  console.log("正在获取沪深主板股票列表并排除 ST...");
  const universe = await fetchMainBoardUniverse(options);
  if (options.universeLimit) {
    // universeLimit 已在公共函数中生效，这里只补充用户可读提示。
    console.log(`按测试参数仅扫描前 ${options.universeLimit} 只`);
  }

  let lastProgressAt = 0;
  const results = await mapWithConcurrency(
    universe,
    options.concurrency,
    async (stock) => {
      try {
        const bars = await fetchDailyBars(stock.symbol, options);
        const evaluation =
          options.mode === "core"
            ? evaluateCoreProfile(
                bars,
                marketDate,
                options.ma30To60LimitX,
              )
            : evaluateProfile(bars, marketDate, rules);
        return {
          ...stock,
          marketDate,
          ...(evaluation.metrics ?? {}),
          liveBase: buildLiveBaselineMetrics(bars, marketDate),
          status: evaluation.status,
          matchLevel: evaluation.matchLevel ?? "",
          reason: evaluation.reason,
        };
      } catch (error) {
        return {
          ...stock,
          marketDate,
          status: "error",
          reason: `数据获取失败：${error.message}`,
        };
      }
    },
    (completed, total) => {
      const now = Date.now();
      if (completed === total || now - lastProgressAt >= 1000) {
        lastProgressAt = now;
        process.stdout.write(
          `\r扫描进度：${completed}/${total} (${((completed / total) * 100).toFixed(1)}%)`,
        );
      }
    },
  );
  process.stdout.write("\n");

  const matched = results
    .filter((row) => row.status === "matched")
    .sort(
      (left, right) =>
        (options.mode === "core"
          ? left.ma30To60DistancePct - right.ma30To60DistancePct
          : right.maAngleScore - left.maAngleScore) ||
        left.code.localeCompare(right.code),
    );
  matched.forEach((row, index) => {
    row.maAngleRank = index + 1;
  });
  const rejected = results.filter((row) => row.status === "rejected");
  const errors = results.filter((row) => row.status === "error");
  const highSimilarityCount = matched.filter(
    (row) => row.matchLevel === "高相似",
  ).length;

  await mkdir(path.dirname(options.output), { recursive: true });
  await writeFile(options.output, makeCsv(matched), "utf8");
  await mkdir(path.dirname(options.diagnosticsOutput), { recursive: true });
  await writeFile(
    options.diagnosticsOutput,
    makeCsv([...rejected, ...errors]),
    "utf8",
  );
  if (options.jsonOutput) {
    await mkdir(path.dirname(options.jsonOutput), { recursive: true });
    await writeFile(
      options.jsonOutput,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          marketDate,
          mode: options.mode,
          y: options.ma30To60LimitX,
          total: results.length,
          matchedCount: matched.length,
          rejectedCount: rejected.length,
          errorCount: errors.length,
          rows: results,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  }

  console.log(
    options.mode === "core"
      ? `满足全部 5 项价格/均线条件：${matched.length} 只`
      : `满足深圳燃气核心轮廓：${matched.length} 只，其中高相似 ${highSimilarityCount} 只`,
  );
  console.log(`未满足：${rejected.length} 只`);
  console.log(`数据获取失败：${errors.length} 只`);
  console.log(`结果文件：${options.output}`);
  console.log(`排除原因文件：${options.diagnosticsOutput}`);
  if (options.jsonOutput) {
    console.log(`精确指标 JSON：${options.jsonOutput}`);
  }
  console.log(`运行耗时：${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`);

  if (matched.length > 0) {
    console.log("\n筛选结果：");
    for (const row of matched) {
      console.log(
        options.mode === "core"
          ? `#${row.maAngleRank} ${row.code} ${row.name}  x ${row.close.toFixed(2)}  MA30 ${row.ma30.toFixed(3)}  MA60 ${row.ma60.toFixed(3)}  差值 ${row.ma30To60DistancePct.toFixed(3)}%`
          : `#${row.maAngleRank} ${row.matchLevel}  ${row.code} ${row.name}  角度评分 ${row.maAngleScore.toFixed(2)}  MA30斜率 ${row.ma30Slope20Pct.toFixed(2)}%  MA60斜率 ${row.ma60Slope20Pct.toFixed(2)}%`,
      );
    }
  }
}

const isExecutedDirectly =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isExecutedDirectly) {
  try {
    const options = parseOptions(process.argv.slice(2));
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
  PROFILE_RULES,
  calculateMetrics,
  evaluateCoreMetrics,
  evaluateCoreProfile,
  evaluateMetrics,
  evaluateProfile,
  makeCsv,
  parseOptions,
  run,
};
