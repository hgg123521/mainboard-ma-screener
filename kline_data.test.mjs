import assert from "node:assert/strict";
import test from "node:test";

import {
  KLINE_MAX_LIMIT,
  KLINE_MIN_LIMIT,
  buildKlineSeries,
  normalizeDailyBars,
  parseKlineLimit,
} from "./kline_data.mjs";

function makeBars(count) {
  return Array.from({ length: count }, (_, index) => {
    const close = 10 + index * 0.1;
    return {
      date: new Date(Date.UTC(2025, 0, index + 1))
        .toISOString()
        .slice(0, 10),
      open: close - 0.05,
      close,
      high: close + 0.1,
      low: close - 0.1,
      volume: 1000 + index,
    };
  });
}

test("parseKlineLimit 限制查询范围并取整", () => {
  assert.equal(parseKlineLimit(undefined), 120);
  assert.equal(parseKlineLimit("59"), KLINE_MIN_LIMIT);
  assert.equal(parseKlineLimit("999"), KLINE_MAX_LIMIT);
  assert.equal(parseKlineLimit("120.6"), 121);
});

test("normalizeDailyBars 排除异常行情并按日期排序", () => {
  const bars = normalizeDailyBars([
    {
      date: "2026-01-03",
      open: 10,
      close: 11,
      high: 12,
      low: 9,
      volume: 100,
    },
    {
      date: "2026-01-02",
      open: 9,
      close: 10,
      high: 11,
      low: 8,
      volume: 90,
    },
    {
      date: "bad",
      open: 1,
      close: 1,
      high: 1,
      low: 1,
      volume: 1,
    },
  ]);

  assert.deepEqual(
    bars.map((bar) => bar.date),
    ["2026-01-02", "2026-01-03"],
  );
});

test("buildKlineSeries 在截取窗口前计算完整均线", () => {
  const source = makeBars(520);
  const result = buildKlineSeries(source, 250);

  assert.equal(result.totalAvailable, 520);
  assert.equal(result.bars.length, 250);
  assert.equal(result.bars[0].date, source[270].date);
  assert.ok(result.bars[0].ma30 > 0);
  assert.ok(result.bars[0].ma60 > 0);
  assert.ok(result.bars[0].ma250 > 0);
  assert.notEqual(result.bars[0].ma250, null);
});

test("buildKlineSeries 输出的 OHLCV 和均线均为数值", () => {
  const result = buildKlineSeries(makeBars(300), 60);
  const latest = result.bars.at(-1);

  for (const key of [
    "open",
    "close",
    "high",
    "low",
    "volume",
    "ma30",
    "ma60",
    "ma250",
  ]) {
    assert.equal(typeof latest[key], "number");
  }
});
