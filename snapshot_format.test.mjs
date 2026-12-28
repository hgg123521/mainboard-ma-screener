import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  COMPACT_SNAPSHOT_COLUMNS,
  compactSnapshot,
} from "./snapshot_format.mjs";

function matches(row, y) {
  const close = Number(row.close);
  const ma30 = Number(row.ma30);
  const ma60 = Number(row.ma60);
  const ma250 = Number(row.ma250);
  return (
    close > ma30 &&
    close > ma60 &&
    close > ma250 &&
    ma30 > ma60 &&
    (ma30 - ma60) / close < y
  );
}

test("紧凑快照保留严格阈值结果和均线方向", () => {
  const dataset = {
    generatedAt: "2026-12-27T00:00:00.000Z",
    marketDate: "2026-12-25",
    errorCount: 1,
    rows: [
      {
        code: "600001",
        name: "边界通过",
        close: 10,
        ma30: 9.8,
        ma60: 9.60001,
        ma250: 9,
        ma30Slope5Pct: 0.1,
        ma60Slope5Pct: 0.2,
        ma30Slope20Pct: 0.3,
        ma60Slope20Pct: 0.4,
        dailyChangePct: 2.34567,
      },
      {
        code: "600002",
        name: "边界不通过",
        close: 10,
        ma30: 9.8,
        ma60: 9.6,
        ma250: 9,
        ma30Slope5Pct: 0.1,
        ma60Slope5Pct: -0.2,
        ma30Slope20Pct: 0.3,
        ma60Slope20Pct: 0.4,
      },
      {
        code: "600003",
        name: "行情失败",
        close: null,
        ma30: null,
        ma60: null,
        ma250: null,
        status: "error",
      },
    ],
  };

  const compact = compactSnapshot(dataset);
  assert.deepEqual(compact.columns, COMPACT_SNAPSHOT_COLUMNS);
  assert.equal(compact.errorCount, 1);

  const first = Object.fromEntries(
    compact.columns.map((column, index) => [column, compact.rows[0][index]]),
  );
  assert.ok(first.gapToPrice < 0.02);
  assert.equal(first.baseOk, 1);
  assert.equal(first.angleMask, 15);
  assert.equal(first.dailyChangePct, 2.3457);

  const second = Object.fromEntries(
    compact.columns.map((column, index) => [column, compact.rows[1][index]]),
  );
  assert.ok(second.gapToPrice >= 0.02);
  assert.equal(second.baseOk, 1);
  assert.equal(second.angleMask, 13);
  assert.equal(second.dailyChangePct, null);
});

test("实际行情压缩后在各 y 值下与原始严格筛选完全一致", async () => {
  const dataset = JSON.parse(
    await readFile(
      new URL("./web-data/latest.json", import.meta.url),
      "utf8",
    ),
  );
  const compact = compactSnapshot(dataset);
  const payloadBytes = Buffer.byteLength(JSON.stringify(compact));

  assert.ok(payloadBytes < 400_000, `紧凑快照过大：${payloadBytes} 字节`);
  assert.equal(compact.rows.length, dataset.rows.length);
  assert.equal(compact.errorCount, dataset.errorCount);

  for (let thousandths = 10; thousandths <= 50; thousandths += 1) {
    const y = thousandths / 1000;
    const originalMatches = dataset.rows.filter((row) => matches(row, y));
    const compactMatches = compact.rows.filter((row) => {
      const baseOk = row[7] === 1;
      const gapToPrice = row[6];
      return baseOk && gapToPrice !== null && gapToPrice < y;
    });
    assert.equal(
      compactMatches.length,
      originalMatches.length,
      `y=${y.toFixed(3)} 时命中数量不一致`,
    );
    assert.deepEqual(
      compactMatches.map((row) => row[0]),
      originalMatches.map((row) => row.code),
      `y=${y.toFixed(3)} 时命中股票不一致`,
    );
  }
});

test("已压缩的实时快照再次压缩时保留全部行和实时元数据", () => {
  const liveDataset = {
    schemaVersion: 3,
    generatedAt: "2026-12-28T02:35:45.000Z",
    refreshedAt: "2026-12-28T02:35:45.000Z",
    marketDate: "2026-12-28",
    baseMarketDate: "2026-12-25",
    quoteDate: "2026-12-28",
    quoteTime: "2026-12-28T10:35:42+08:00",
    realtime: true,
    mode: "core",
    total: 2,
    errorCount: 1,
    columns: COMPACT_SNAPSHOT_COLUMNS,
    rows: [
      ["600001", "实时样例", 11, 10.03, 10.01, 10, 0.0018, 1, 15, 1.2, 0.8, 10],
      ["600002", "停牌样例", 8, 7.9, 7.8, 7.7, 0.0125, 0, 0, null, null, -0.4],
    ],
  };

  const compact = compactSnapshot(liveDataset);
  assert.deepEqual(compact.rows, liveDataset.rows);
  assert.equal(compact.realtime, true);
  assert.equal(compact.refreshedAt, liveDataset.refreshedAt);
  assert.equal(compact.baseMarketDate, "2026-12-25");
  assert.equal(compact.quoteDate, "2026-12-28");
  assert.equal(compact.quoteTime, "2026-12-28T10:35:42+08:00");
  assert.equal(compact.errorCount, 1);
});
