#!/usr/bin/env node

import {
  copyFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildLiveBaseline } from "./intraday_snapshot.mjs";
import { compactSnapshot } from "./snapshot_format.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_DIR = path.join(ROOT, "web-public");
const OUTPUT_DIR = path.join(ROOT, "pages-public");
const LOCAL_DATA_FILE = path.join(ROOT, "web-data", "latest.json");
const LIVE_API =
  "https://mainboard-ma-screener.netlify.app/.netlify/functions/live-snapshot";
const FALLBACK_API =
  "https://mainboard-ma-screener.netlify.app/.netlify/functions/snapshot";
const BASELINE_API =
  "https://mainboard-ma-screener.netlify.app/.netlify/functions/mobile-baseline";
const API_BASE = "https://mainboard-ma-screener.netlify.app";
const STATIC_FILES = [
  "index.html",
  "app.css",
  "api-config.js",
  "app.js",
  "kline.js",
  "intraday.js",
  "direct-market.js",
];
const LIVE_BASELINE_COLUMNS = [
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
];

if (path.dirname(OUTPUT_DIR) !== ROOT) {
  throw new Error("拒绝清理项目目录之外的路径");
}

function validSnapshot(dataset) {
  return dataset && Array.isArray(dataset.rows) && dataset.rows.length > 0;
}

function validBaseline(baseline) {
  return (
    baseline &&
    Array.isArray(baseline.rows) &&
    baseline.rows.length > 0 &&
    typeof baseline.marketDate === "string"
  );
}

function roundedNumber(value, digits) {
  const number = Number(value);
  return Number.isFinite(number)
    ? Number(number.toFixed(digits))
    : null;
}

function compactLiveBaseline(baseline) {
  const rows = baseline.rows.map((row) => [
    String(row.code ?? ""),
    String(row.name ?? ""),
    roundedNumber(row.close, 6),
    roundedNumber(row.ma30, 8),
    roundedNumber(row.ma60, 8),
    roundedNumber(row.ma250, 8),
    roundedNumber(row.sum29, 6),
    roundedNumber(row.sum59, 6),
    roundedNumber(row.sum249, 6),
    roundedNumber(row.ma30At5Ago, 8),
    roundedNumber(row.ma30At20Ago, 8),
    roundedNumber(row.ma60At5Ago, 8),
    roundedNumber(row.ma60At20Ago, 8),
    roundedNumber(row.dailyChangePct, 4),
  ]);
  return {
    schemaVersion: 2,
    generatedAt: baseline.generatedAt ?? null,
    marketDate: baseline.marketDate,
    total: rows.length,
    columns: LIVE_BASELINE_COLUMNS,
    rows,
  };
}

async function fetchJson(url, timeoutMs, validator, errorMessage) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (!validator(payload)) {
      throw new Error(errorMessage);
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

async function loadRemoteSnapshot() {
  const sources = [LIVE_API, FALLBACK_API];
  for (const source of sources) {
    try {
      return await fetchJson(
        source,
        25_000,
        validSnapshot,
        "行情数据为空",
      );
    } catch (error) {
      console.warn(`GitHub Pages 获取行情失败：${error.message}`);
    }
  }
  return null;
}

async function loadLocalSnapshot() {
  try {
    const dataset = JSON.parse(await readFile(LOCAL_DATA_FILE, "utf8"));
    return validSnapshot(dataset) ? dataset : null;
  } catch {
    return null;
  }
}

async function loadRemoteBaseline() {
  try {
    return await fetchJson(
      BASELINE_API,
      25_000,
      validBaseline,
      "实时行情基线为空",
    );
  } catch (error) {
    console.warn(`GitHub Pages 获取实时基线失败：${error.message}`);
    return null;
  }
}

function buildLocalBaseline(dataset) {
  try {
    const baseline = buildLiveBaseline(dataset);
    return validBaseline(baseline) ? baseline : null;
  } catch (error) {
    console.warn(`无法从本地快照生成实时基线：${error.message}`);
    return null;
  }
}

const localDataset = await loadLocalSnapshot();
const dataset =
  (await loadRemoteSnapshot()) ?? localDataset;
if (!dataset) {
  throw new Error("无法取得 GitHub Pages 所需的行情快照");
}
const compactDataset = compactSnapshot(dataset);
const remoteBaseline = await loadRemoteBaseline();
const localBaseline =
  buildLocalBaseline(localDataset) ?? buildLocalBaseline(dataset);
// 基线不能晚于首屏快照，否则直连行情会误判为“当日已收盘”，
// 页面将保留较旧的首屏数据而不继续更新。
const baseline =
  [remoteBaseline, localBaseline].find(
    (candidate) =>
      candidate &&
      (!dataset.marketDate ||
        candidate.marketDate <= dataset.marketDate),
  ) ?? null;
const compactBaseline = baseline ? compactLiveBaseline(baseline) : null;

await rm(OUTPUT_DIR, { recursive: true, force: true });
await mkdir(OUTPUT_DIR, { recursive: true });
for (const fileName of STATIC_FILES) {
  await copyFile(
    path.join(SOURCE_DIR, fileName),
    path.join(OUTPUT_DIR, fileName),
  );
}
await copyFile(
  path.join(ROOT, "kline_data.mjs"),
  path.join(OUTPUT_DIR, "kline_data.mjs"),
);

await writeFile(
  path.join(OUTPUT_DIR, "snapshot-data.js"),
  [
    "window.__SCREENER_STATIC_DEPLOYMENT__ = true;",
    `window.__SCREENER_API_BASE__ = ${JSON.stringify(API_BASE)};`,
    `window.__SCREENER_SNAPSHOT__ = ${JSON.stringify(compactDataset)};`,
    `window.__SCREENER_DIRECT_MARKET__ = ${compactBaseline ? "true" : "false"};`,
    compactBaseline
      ? `window.__SCREENER_LIVE_BASELINE__ = ${JSON.stringify(compactBaseline)};`
      : "",
    "",
  ].join("\n"),
  "utf8",
);
await writeFile(path.join(OUTPUT_DIR, ".nojekyll"), "", "utf8");
await writeFile(
  path.join(OUTPUT_DIR, "robots.txt"),
  "User-agent: *\nAllow: /\n",
  "utf8",
);

console.log(`GitHub Pages 备用站已生成：${OUTPUT_DIR}`);
console.log(
  `行情交易日：${compactDataset.marketDate}，主板样本：${compactDataset.rows.length} 只`,
);
if (compactBaseline) {
  console.log(
    `手机直连基线：${compactBaseline.marketDate}，${compactBaseline.rows.length} 只`,
  );
} else {
  console.warn("手机直连基线不可用，备用站仍会使用内嵌行情快照");
}
