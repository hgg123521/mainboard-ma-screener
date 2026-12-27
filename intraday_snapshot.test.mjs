import test from "node:test";
import assert from "node:assert/strict";

import {
  buildIntradaySnapshot,
  buildLiveBaseline,
  buildLiveBaselineMetrics,
  latestUsableQuoteDate,
  parseTencentBulkQuotes,
} from "./intraday_snapshot.mjs";

function assertClose(actual, expected, epsilon = 1e-8) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `期望 ${expected}，实际 ${actual}`,
  );
}

function makeBars(count = 260) {
  return Array.from({ length: count }, (_, index) => ({
    date: `2026-${String(Math.floor(index / 28) + 1).padStart(2, "0")}-${String(
      (index % 28) + 1,
    ).padStart(2, "0")}`,
    close: 5 + index * 0.03,
    volume: 1000,
  }));
}

test("批量行情解析价格、成交量和时间", () => {
  const fields = Array(40).fill("0");
  fields[1] = "浦发银行";
  fields[2] = "600000";
  fields[3] = "10.90";
  fields[6] = "401138";
  fields[30] = "20261225150001";
  const text = `v_sh600000="${fields.join("~")}";`;
  const quotes = parseTencentBulkQuotes(text);
  assert.deepEqual(
    {
      code: quotes.get("600000").code,
      name: quotes.get("600000").name,
      price: quotes.get("600000").price,
      volume: quotes.get("600000").volume,
      quoteDate: quotes.get("600000").quoteDate,
    },
    {
      code: "600000",
      name: "浦发银行",
      price: 10.9,
      volume: 401138,
      quoteDate: "2026-12-25",
    },
  );
});

test("滚动基线保存可精确重算下一交易日均线所需数据", () => {
  const bars = makeBars();
  const marketDate = bars.at(-1).date;
  const metrics = buildLiveBaselineMetrics(bars, marketDate);
  const closes = bars.map((bar) => bar.close);
  const average = (values) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  assertClose(
    metrics.sum29,
    closes.slice(-29).reduce((sum, value) => sum + value, 0),
  );
  assertClose(
    metrics.sum59,
    closes.slice(-59).reduce((sum, value) => sum + value, 0),
  );
  assertClose(metrics.ma250, average(closes.slice(-250)));
  assert.equal(metrics.close, closes.at(-1));
});

test("实时价按新交易日精确重算 MA30、MA60 和 MA250", () => {
  const bars = makeBars();
  const marketDate = bars.at(-1).date;
  const liveBase = buildLiveBaselineMetrics(bars, marketDate);
  const baseline = buildLiveBaseline({
    marketDate,
    generatedAt: "2026-12-25T08:00:00.000Z",
    rows: [
      {
        code: "600000",
        name: "浦发银行",
        liveBase,
        dailyChangePct: 1.25,
      },
    ],
  });
  const quote = {
    code: "600000",
    name: "浦发银行",
    price: 13,
    previousClose: 12.5,
    volume: 1234,
    quoteDate: "2026-12-28",
    quoteTime: "2026-12-28T10:00:00+08:00",
  };
  const snapshot = buildIntradaySnapshot(
    baseline,
    new Map([["600000", quote]]),
    {
      quoteDate: "2026-12-28",
      generatedAt: "2026-12-28T02:00:00.000Z",
    },
  );
  const closes = bars.map((bar) => bar.close);
  const average = (values) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  const expectedMa30 = average([...closes.slice(-29), 13]);
  const expectedMa60 = average([...closes.slice(-59), 13]);
  const expectedMa250 = average([...closes.slice(-249), 13]);
  const row = snapshot.rows[0];
  assert.equal(row[2], 13);
  assert.equal(row[3], Number(expectedMa30.toFixed(4)));
  assert.equal(row[4], Number(expectedMa60.toFixed(4)));
  assert.equal(row[5], Number(expectedMa250.toFixed(4)));
  assertClose(row[11], ((13 - 12.5) / 12.5) * 100);
  assert.equal(snapshot.realtime, true);
  assert.equal(snapshot.marketDate, "2026-12-28");
});

test("实时行情无成交或为 ST 时不得命中", () => {
  const bars = makeBars();
  const marketDate = bars.at(-1).date;
  const liveBase = buildLiveBaselineMetrics(bars, marketDate);
  const baseline = buildLiveBaseline({
    marketDate,
    rows: [
      {
        code: "600000",
        name: "浦发银行",
        liveBase,
        dailyChangePct: -1.75,
      },
    ],
  });
  for (const quote of [
    { ...liveBase, price: 13, volume: 0, quoteDate: "2026-12-28" },
    {
      ...liveBase,
      name: "*ST测试",
      price: 13,
      volume: 1000,
      quoteDate: "2026-12-28",
    },
  ]) {
    const snapshot = buildIntradaySnapshot(
      baseline,
      new Map([["600000", quote]]),
      { quoteDate: "2026-12-28" },
    );
    assert.equal(snapshot.rows[0][7], 0);
    if (quote.volume === 0) {
      assert.equal(snapshot.rows[0][11], -1.75);
    } else {
      assertClose(snapshot.rows[0][11], 1.8011);
    }
  }
});

test("取有效实时行情的最大交易日期", () => {
  const quotes = new Map([
    ["600000", { price: 10, volume: 1, quoteDate: "2026-12-26" }],
    ["000001", { price: 12, volume: 2, quoteDate: "2026-12-28" }],
    ["000002", { price: 0, volume: 2, quoteDate: "2026-12-29" }],
  ]);
  assert.equal(
    latestUsableQuoteDate(quotes, "2026-12-25"),
    "2026-12-28",
  );
});
