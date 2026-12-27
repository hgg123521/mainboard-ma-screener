import assert from "node:assert/strict";
import test from "node:test";

import {
  PROFILE_RULES,
  evaluateCoreMetrics as evaluateCoreProfileMetrics,
  evaluateMetrics as evaluateGasProfile,
  makeCsv,
  parseOptions as parseGasOptions,
} from "./screen_shenzhen_gas_profile.mjs";
import {
  STRATEGY,
  applyForwardAdjustment,
  isMainBoardCode,
  isStStock,
  parseSinaKline,
  parseTencentKline,
  screenStock,
} from "./stock_screener.mjs";

function makeBars(closes, marketDate) {
  return closes.map((close, index) => ({
    date:
      index === closes.length - 1
        ? marketDate
        : `2025-01-${String((index % 28) + 1).padStart(2, "0")}`,
    close,
    volume: 1000,
  }));
}

function risingCloses(length) {
  return Array.from({ length }, (_, index) => 10 + index * 0.1);
}

function fallingCloses(length) {
  return Array.from({ length }, (_, index) => 100 - index * 0.1);
}

function makeGasMetrics(overrides = {}) {
  return {
    close: 6.6,
    ma5: 6.58,
    ma10: 6.57,
    ma30: 6.404333333333332,
    ma60: 6.365833333333334,
    ma250: 6.49,
    ma30Slope5Pct: 0.4,
    ma60Slope5Pct: 0.2,
    ma30Slope20Pct: 1.1,
    ma60Slope20Pct: 0.3,
    return20Pct: 5.6,
    rsi14: 59.1,
    macdDif: 0.07,
    macdDea: 0.06,
    volatility20Pct: 20.3,
    rangePosition250Pct: 47.2,
    volume5To20: 0.73,
    ...overrides,
  };
}

test("只识别沪深主板代码", () => {
  assert.equal(isMainBoardCode("600000"), true);
  assert.equal(isMainBoardCode("000001"), true);
  assert.equal(isMainBoardCode("002001"), true);
  assert.equal(isMainBoardCode("300001"), false);
  assert.equal(isMainBoardCode("688001"), false);
  assert.equal(isMainBoardCode("920001"), false);
});

test("识别 ST、*ST 和 S*ST 股票", () => {
  assert.equal(isStStock("ST示例"), true);
  assert.equal(isStStock("*ST示例"), true);
  assert.equal(isStStock("S*ST示例"), true);
  assert.equal(isStStock("浦发银行"), false);
});

test("上涨序列满足均线和收盘价条件", () => {
  const marketDate = "2026-12-25";
  const bars = makeBars(risingCloses(STRATEGY.longMa), marketDate);
  const result = screenStock(
    { code: "600000", name: "上涨示例", symbol: "sh600000" },
    bars,
    marketDate,
  );

  assert.equal(result.status, "matched");
  assert.ok(result.ma30 > result.ma60);
  assert.ok(result.close > result.ma250);
});

test("下跌序列不满足条件", () => {
  const marketDate = "2026-12-25";
  const bars = makeBars(fallingCloses(STRATEGY.longMa), marketDate);
  const result = screenStock(
    { code: "000001", name: "下跌示例", symbol: "sz000001" },
    bars,
    marketDate,
  );

  assert.equal(result.status, "rejected");
  assert.equal(result.reason, "MA30 未高于 MA60");
});

test("最新完整交易日没有行情时按停牌排除", () => {
  const bars = makeBars(risingCloses(STRATEGY.longMa), "2026-12-24");
  const result = screenStock(
    { code: "600000", name: "停牌示例", symbol: "sh600000" },
    bars,
    "2026-12-25",
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /停牌/);
});

test("不足 250 个有效交易日时不计算 MA250", () => {
  const bars = makeBars(risingCloses(249), "2026-12-25");
  const result = screenStock(
    { code: "600000", name: "次新示例", symbol: "sh600000" },
    bars,
    "2026-12-25",
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /有效交易日不足 250 天/);
});

test("解析腾讯前复权日线并按日期排序", () => {
  const payload = {
    data: {
      sh600000: {
        qfqday: [
          ["2026-12-25", "10.83", "10.90", "11.00", "10.81", "401138"],
          ["2026-12-24", "10.79", "10.81", "10.95", "10.78", "437424"],
        ],
      },
    },
  };
  const bars = parseTencentKline(payload, "sh600000");

  assert.equal(bars.length, 2);
  assert.equal(bars[0].date, "2026-12-24");
  assert.equal(bars[1].close, 10.9);
  assert.equal(bars[1].volume, 401138);
});

test("解析新浪日线并按日期排序", () => {
  const bars = parseSinaKline([
    {
      day: "2026-12-25",
      open: "10.83",
      high: "11.00",
      low: "10.81",
      close: "10.90",
      volume: "40113800",
    },
    {
      day: "2026-12-24",
      open: "10.79",
      high: "10.95",
      low: "10.78",
      close: "10.81",
      volume: "43742400",
    },
  ]);

  assert.equal(bars.length, 2);
  assert.equal(bars[0].date, "2026-12-24");
  assert.equal(bars[1].close, 10.9);
});

test("新浪因子可将未复权日线转换为前复权日线", () => {
  const bars = [
    {
      date: "2025-01-02",
      open: 20,
      close: 22,
      high: 24,
      low: 18,
      volume: 1000,
    },
    {
      date: "2025-07-01",
      open: 11,
      close: 11,
      high: 12,
      low: 10,
      volume: 1000,
    },
  ];
  const adjusted = applyForwardAdjustment(bars, [
    { date: "2025-01-01", factor: 2 },
    { date: "2025-06-01", factor: 1 },
  ]);

  assert.deepEqual(
    adjusted.map(({ open, close, high, low }) => ({
      open,
      close,
      high,
      low,
    })),
    [
      { open: 10, close: 11, high: 12, low: 9 },
      { open: 11, close: 11, high: 12, low: 10 },
    ],
  );
});

test("深圳燃气轮廓条件命中并标记高相似", () => {
  const result = evaluateGasProfile(makeGasMetrics());

  assert.equal(result.status, "matched");
  assert.equal(result.matchLevel, "高相似");
  assert.equal(result.reason, "满足深圳燃气技术轮廓");
});

test("量比过高时仅标记为核心相似", () => {
  const result = evaluateGasProfile(makeGasMetrics({ volume5To20: 1.4 }));

  assert.equal(result.status, "matched");
  assert.equal(result.matchLevel, "核心相似");
});

test("RSI 和 MACD 不参与筛选", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      rsi14: 99,
      macdDif: -1,
      macdDea: -2,
    }),
  );

  assert.equal(result.status, "matched");
  assert.equal(result.matchLevel, "高相似");
});

test("20 日年化波动率不参与筛选", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      volatility20Pct: 200,
    }),
  );

  assert.equal(result.status, "matched");
  assert.equal(result.matchLevel, "高相似");
});

test("主体筛选完全不使用 MA20", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma20: -100,
      ma20Slope5Pct: -100,
      ma20Slope20Pct: -100,
    }),
  );

  assert.equal(result.status, "matched");
  assert.doesNotMatch(result.reason, /MA20/);
  assert.doesNotMatch(makeCsv([{ ...result.metrics }]).split(/\r?\n/)[0], /MA20/);
});

test("重点角度要求 MA30 自身向上", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma30Slope20Pct: 0,
    }),
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /MA30 的 20 日斜率 > 0/);
});

test("MA60 近 5 日当前方向向下时不通过", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma60Slope5Pct: -0.2,
    }),
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /当前方向：MA30、MA60 的 5 日斜率均 > 0/);
});

test("MA30 近 5 日当前方向向下时不通过", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma30Slope5Pct: -0.2,
    }),
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /当前方向：MA30、MA60 的 5 日斜率均 > 0/);
});

test("MA30-MA60 小于 0.03x 时通过", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma30: 6.5618,
    }),
  );

  assert.equal(result.status, "matched");
});

test("MA30-MA60 大于 0.03x 时不通过", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma30: 6.5678,
    }),
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /MA30 - MA60 < 0\.030x/);
});

test("MA30-MA60 等于 0.03x 时不通过", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({
      ma30: 6.563833333333334,
    }),
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /MA30 - MA60 < 0\.030x/);
});

test("可通过命令行设置 MA30-MA60 的差值上限", () => {
  const defaultOptions = parseGasOptions([]);
  const customOptions = parseGasOptions([
    "--ma30-ma60-limit-x",
    "0.02",
  ]);
  const aliasOptions = parseGasOptions(["--y", "0.025"]);

  assert.equal(defaultOptions.ma30To60LimitX, 0.03);
  assert.equal(customOptions.ma30To60LimitX, 0.02);
  assert.equal(aliasOptions.ma30To60LimitX, 0.025);
  assert.throws(
    () => parseGasOptions(["--ma30-ma60-limit-x", "0"]),
    /必须是大于 0 的有限数/,
  );
  assert.throws(
    () => parseGasOptions(["--ma30-ma60-limit-x", "not-a-number"]),
    /必须是大于 0 的有限数/,
  );
  assert.throws(
    () => parseGasOptions(["--y", "0.0255"]),
    /最多保留三位小数/,
  );
});

test("自定义差值上限会实际改变筛选结果和原因文字", () => {
  const metrics = makeGasMetrics({
    ma30: 6.51,
  });
  const defaultResult = evaluateGasProfile(metrics);
  const strictResult = evaluateGasProfile(metrics, {
    ...PROFILE_RULES,
    maxMa30To60PriceGapPct: 2,
  });

  assert.equal(defaultResult.status, "matched");
  assert.equal(strictResult.status, "rejected");
  assert.match(strictResult.reason, /MA30 - MA60 < 0\.020x/);
  assert.equal(strictResult.metrics.ma30To60LimitX, 0.02);
});

test("core 模式只执行明确的五项价格与均线条件", () => {
  const result = evaluateCoreProfileMetrics(
    makeGasMetrics({
      ma30Slope5Pct: -10,
      ma60Slope5Pct: -10,
      ma30Slope20Pct: -10,
      ma60Slope20Pct: -10,
      return20Pct: 50,
      rangePosition250Pct: 99,
      volume5To20: 10,
      rsi14: 99,
      macdDif: -99,
      volatility20Pct: 999,
    }),
    0.03,
  );

  assert.equal(result.status, "matched");
  assert.equal(result.reason, "满足全部筛选条件");
});

test("core 模式严格按 yx 判断 MA30-MA60 差值", () => {
  const metrics = makeGasMetrics({
    close: 6.6,
    ma30: 6.563833333333334,
    ma60: 6.365833333333334,
  });
  const equalResult = evaluateCoreProfileMetrics(metrics, 0.03);
  const looserResult = evaluateCoreProfileMetrics(metrics, 0.031);

  assert.equal(equalResult.status, "rejected");
  assert.match(equalResult.reason, /MA30 - MA60 < 0\.030x/);
  assert.equal(looserResult.status, "matched");
});

test("MA30 等于 MA60 时不通过", () => {
  const result = evaluateGasProfile(
    makeGasMetrics({ ma30: 6.365833333333334 }),
  );

  assert.equal(result.status, "rejected");
  assert.match(result.reason, /MA30 > MA60/);
});

test("收盘价必须同时高于 MA30、MA60 和 MA250", () => {
  for (const [key, label] of [
    ["ma30", "收盘价 x > MA30"],
    ["ma60", "收盘价 x > MA60"],
    ["ma250", "收盘价 x > MA250"],
  ]) {
    const result = evaluateGasProfile(makeGasMetrics({ [key]: 7 }));
    assert.equal(result.status, "rejected");
    assert.match(result.reason, new RegExp(label));
  }
});
