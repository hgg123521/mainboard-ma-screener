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
const OUTPUT_DIR = path.join(ROOT, "cloud-public");
const DATA_FILE = path.join(ROOT, "web-data", "latest.json");
const CLOUD_PAYLOAD_FILE = path.join(
  ROOT,
  "web-data",
  "latest.cloud.json",
);
const STATIC_FILES = [
  "index.html",
  "app.css",
  "api-config.js",
  "app.js",
  "kline.js",
  "intraday.js",
  "direct-market.js",
];

if (path.dirname(OUTPUT_DIR) !== ROOT) {
  throw new Error("拒绝清理项目目录之外的路径");
}

const dataset = JSON.parse(await readFile(DATA_FILE, "utf8"));
if (!dataset || !Array.isArray(dataset.rows) || dataset.rows.length === 0) {
  throw new Error("最新行情快照为空，请先更新 web-data/latest.json");
}
const cloudDataset = compactSnapshot(dataset);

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
    `window.__SCREENER_SNAPSHOT__ = ${JSON.stringify(cloudDataset)};`,
    "",
  ].join("\n"),
  "utf8",
);
await writeFile(
  CLOUD_PAYLOAD_FILE,
  JSON.stringify(cloudDataset),
  "utf8",
);
await writeFile(
  path.join(OUTPUT_DIR, "_headers"),
  [
    "/*",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=()",
    "  Content-Security-Policy: default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    "",
  ].join("\n"),
  "utf8",
);
await writeFile(
  path.join(OUTPUT_DIR, "robots.txt"),
  "User-agent: *\nAllow: /\n",
  "utf8",
);

console.log(`云端站点已生成：${OUTPUT_DIR}`);
console.log(
  `行情交易日：${cloudDataset.marketDate}，主板样本：${cloudDataset.rows.length} 只`,
);
