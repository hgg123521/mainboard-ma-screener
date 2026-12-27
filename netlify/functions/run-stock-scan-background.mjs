import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { getStore } from "@netlify/blobs";

import {
  parseOptions,
  run,
} from "../../screen_shenzhen_gas_profile.mjs";
import { buildLiveBaseline } from "../../intraday_snapshot.mjs";
import { compactSnapshot } from "../../snapshot_format.mjs";

export default async function runStockScan(request) {
  const expectedSecret = process.env.STOCK_SCAN_SECRET;
  const providedSecret = request.headers.get("x-stock-scan-secret");
  if (
    !expectedSecret ||
    !providedSecret ||
    providedSecret !== expectedSecret
  ) {
    return new Response("Forbidden", { status: 403 });
  }

  const store = getStore("stock-screener-data");
  // Netlify 可能在相近时间重复投递定时任务；10 分钟窗口内只允许一次扫描。
  const scanWindow = Math.floor(Date.now() / (10 * 60 * 1000));
  const claim = await store.setJSON(
    `scan-lock-${scanWindow}`,
    { claimedAt: new Date().toISOString() },
    { onlyIfNew: true },
  );
  if (!claim.modified) {
    console.log("同一时间窗口内已有行情扫描任务，忽略重复触发。");
    return new Response(null, { status: 202 });
  }

  const output = path.join(tmpdir(), "mainboard-results.csv");
  const diagnosticsOutput = path.join(
    tmpdir(),
    "mainboard-diagnostics.csv",
  );
  const jsonOutput = path.join(tmpdir(), "mainboard-latest.json");
  const options = parseOptions([
    "--mode",
    "core",
    "--y",
    "0.030",
    "--output",
    output,
    "--diagnostics-output",
    diagnosticsOutput,
    "--json-output",
    jsonOutput,
  ]);

  await run(options);
  const dataset = JSON.parse(await readFile(jsonOutput, "utf8"));
  const snapshot = compactSnapshot(dataset);
  const liveBaseline = buildLiveBaseline(dataset);
  await Promise.all([
    store.setJSON("latest", snapshot),
    store.setJSON("latest-live", {
      ...snapshot,
      refreshedAt: snapshot.generatedAt,
      realtime: false,
    }),
    store.setJSON("live-baseline", liveBaseline),
  ]);

  console.log(
    `行情更新完成：${dataset.marketDate}，${dataset.rows.length} 只，失败 ${dataset.errorCount} 只，实时基线 ${liveBaseline.total} 只`,
  );
  return new Response(null, { status: 202 });
}
