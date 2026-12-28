import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDirectLiveSnapshot,
  latestUsableQuoteDate,
  normalizeIntradayBars,
  parseTencentBulkQuotes,
  selectIntradayDate,
} from "./web-public/direct-market.js";

function createQuoteFields({
  code,
  name,
  price,
  previousClose,
  volume,
  timestamp,
}) {
  const fields = Array(31).fill("");
  fields[0] = "1";
  fields[1] = name;
  fields[2] = code;
  fields[3] = String(price);
  fields[4] = String(previousClose);
  fields[6] = String(volume);
  fields[30] = timestamp;
  return fields;
}

test("parseTencentBulkQuotes parses Tencent quote rows", () => {
  const fields = createQuoteFields({
    code: "600001",
    name: "示例股份",
    price: 11.25,
    previousClose: 10.8,
    volume: 12345,
    timestamp: "20261228103542",
  });
  const quotes = parseTencentBulkQuotes(
    `v_sh600001="${fields.join("~")}";`,
  );
  assert.deepEqual(quotes.get("600001"), {
    code: "600001",
    name: "示例股份",
    price: 11.25,
    previousClose: 10.8,
    volume: 12345,
    quoteDate: "2026-12-28",
    quoteTime: "2026-12-28T10:35:42+08:00",
  });
  assert.equal(latestUsableQuoteDate(quotes), "2026-12-28");
});

test("buildDirectLiveSnapshot recalculates moving averages from baseline", () => {
  const baseline = {
    marketDate: "2026-12-25",
    columns: [
      "code",
      "name",
      "close",
      "ma30",
      "ma60",
      "ma250",
      "sum29",
      "sum59",
      "sum249",
      "ma30At5Ago",
      "ma30At20Ago",
      "ma60At5Ago",
      "ma60At20Ago",
      "dailyChangePct",
    ],
    rows: [
      [
        "600001",
        "示例股份",
        10,
        9.9,
        9.8,
        9.7,
        290,
        590,
        2490,
        9.5,
        9,
        9.3,
        8.8,
        1.2,
      ],
      [
        "600002",
        "停牌样例",
        8,
        7.8,
        7.6,
        7.4,
        220,
        460,
        1900,
        7.5,
        7.2,
        7.4,
        7.1,
        -0.4,
      ],
    ],
  };
  const quotes = new Map([
    [
      "600001",
      {
        code: "600001",
        name: "示例股份",
        price: 11,
        previousClose: 10,
        volume: 5000,
        quoteDate: "2026-12-28",
        quoteTime: "2026-12-28T10:35:42+08:00",
      },
    ],
  ]);
  const snapshot = buildDirectLiveSnapshot(baseline, quotes, {
    quoteDate: "2026-12-28",
    generatedAt: "2026-12-28T02:35:45.000Z",
  });

  assert.equal(snapshot.realtime, true);
  assert.equal(snapshot.marketDate, "2026-12-28");
  assert.equal(snapshot.baseMarketDate, "2026-12-25");
  assert.equal(snapshot.errorCount, 1);
  const active = Object.fromEntries(
    snapshot.columns.map((column, index) => [
      column,
      snapshot.rows[0][index],
    ]),
  );
  assert.equal(active.close, 11);
  assert.equal(active.ma30, 10.0333);
  assert.equal(active.ma60, 10.0167);
  assert.equal(active.ma250, 10.004);
  assert.equal(active.gapToPrice, (301 / 30 - 601 / 60) / 11);
  assert.equal(active.baseOk, 1);
  assert.equal(active.angleMask, 15);
  assert.equal(active.dailyChangePct, 10);

  const suspended = Object.fromEntries(
    snapshot.columns.map((column, index) => [
      column,
      snapshot.rows[1][index],
    ]),
  );
  assert.equal(suspended.baseOk, 0);
  assert.equal(suspended.dailyChangePct, -0.4);
});

test("intraday helpers normalize rows and select one trading date", () => {
  const rows = [
    ["202612281031", "10.10", "10.20", "10.25", "10.05", "1234"],
    ["202612251500", "9.90", "10.00", "10.05", "9.85", "987"],
    ["bad", "1", "1", "1", "1", "1"],
  ];
  assert.deepEqual(selectIntradayDate(rows, "2026-12-28"), [
    {
      date: "2026-12-28",
      time: "10:31",
      open: 10.1,
      close: 10.2,
      high: 10.25,
      low: 10.05,
      volume: 1234,
    },
  ]);
  assert.equal(normalizeIntradayBars(rows).length, 2);
});
