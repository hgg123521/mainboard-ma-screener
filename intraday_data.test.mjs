import assert from "node:assert/strict";
import test from "node:test";

import {
  listIntradayDates,
  normalizeIntradayBars,
  selectIntradayDate,
  selectPreviousIntradayClose,
} from "./intraday_data.mjs";

const rows = [
  ["202612251500", "6.61", "6.60", "6.61", "6.60", "832.00", {}, "0.29"],
  ["202612250930", "6.57", "6.58", "6.59", "6.56", "294.00", {}, "0.10"],
  ["bad", "6.50", "6.50", "6.50", "6.50", "10"],
  ["202612241500", "6.61", "6.57", "6.62", "6.56", "1083.00", {}, "0.38"],
];

test("normalizeIntradayBars 解析腾讯分钟 K 并按时间排序", () => {
  const bars = normalizeIntradayBars(rows);
  assert.equal(bars.length, 3);
  assert.deepEqual(
    bars.filter((bar) => bar.date === "2026-12-25").map((bar) => bar.time),
    ["09:30", "15:00"],
  );
  assert.deepEqual(bars[1], {
    date: "2026-12-25",
    time: "09:30",
    open: 6.57,
    close: 6.58,
    high: 6.59,
    low: 6.56,
    volume: 294,
  });
});

test("selectIntradayDate 只返回指定交易日的分钟 K", () => {
  const bars = selectIntradayDate(rows, "2026-12-24");
  assert.equal(bars.length, 1);
  assert.equal(bars[0].open, 6.61);
  assert.equal(bars[0].volume, 1083);
});

test("selectIntradayDate 和 listIntradayDates 拒绝异常日期", () => {
  assert.deepEqual(selectIntradayDate(rows, "20261225"), []);
  assert.deepEqual(listIntradayDates(rows), [
    "2026-12-24",
    "2026-12-25",
  ]);
});

test("selectPreviousIntradayClose 返回指定日期之前的最后收盘价", () => {
  assert.equal(selectPreviousIntradayClose(rows, "2026-12-25"), 6.57);
  assert.equal(selectPreviousIntradayClose(rows, "2026-12-24"), null);
  assert.equal(selectPreviousIntradayClose(rows, "20261225"), null);
});
