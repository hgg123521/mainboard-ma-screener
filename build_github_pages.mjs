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

import { compactSnapshot } from "./snapshot_format.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_DIR = path.join(ROOT, "web-public");
const OUTPUT_DIR = path.join(ROOT, "pages-public");
const LOCAL_DATA_FILE = path.join(ROOT, "web-data", "latest.json");
const LIVE_API =
  "https://mainboard-ma-screener.netlify.app/.netlify/functions/live-snapshot";
const FALLBACK_API =
  "https://mainboard-ma-screener.netlify.app/.netlify/functions/snapshot";
const API_BASE = "https://mainboard-ma-screener.netlify.app";
const STATIC_FILES = [
  "index.html",
  "app.css",
  "api-config.js",
  "app.js",
  "kline.js",
  "intraday.js",
];

if (path.dirname(OUTPUT_DIR) !== ROOT) {
  throw new Error("拒绝清理项目目录之外的路径");
}

function validSnapshot(dataset) {
  return dataset && Array.isArray(dataset.rows) && dataset.rows.length > 0;
}

async function fetchSnapshot(url, timeoutMs) {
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
    if (!validSnapshot(payload)) {
      throw new Error("行情数据为空");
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
      return await fetchSnapshot(source, 25_000);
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

const dataset =
  (await loadRemoteSnapshot()) ?? (await loadLocalSnapshot());
if (!dataset) {
  throw new Error("无法取得 GitHub Pages 所需的行情快照");
}
const compactDataset = compactSnapshot(dataset);

await rm(OUTPUT_DIR, { recursive: true, force: true });
await mkdir(OUTPUT_DIR, { recursive: true });
for (const fileName of STATIC_FILES) {
  await copyFile(
    path.join(SOURCE_DIR, fileName),
    path.join(OUTPUT_DIR, fileName),
  );
}

await writeFile(
  path.join(OUTPUT_DIR, "snapshot-data.js"),
  [
    "window.__SCREENER_STATIC_DEPLOYMENT__ = true;",
    `window.__SCREENER_API_BASE__ = ${JSON.stringify(API_BASE)};`,
    `window.__SCREENER_SNAPSHOT__ = ${JSON.stringify(compactDataset)};`,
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
