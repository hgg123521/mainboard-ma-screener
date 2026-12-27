#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fetchKlineChart } from "./kline_service.mjs";
import { fetchIntradayChart } from "./intraday_service.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(SCRIPT_DIR, "web-public");
const DATA_DIR = path.join(SCRIPT_DIR, "web-data");
const DATA_FILE = path.join(DATA_DIR, "latest.json");
const CORE_RESULTS_FILE = path.join(DATA_DIR, "core_results.csv");
const CORE_DIAGNOSTICS_FILE = path.join(
  DATA_DIR,
  "core_diagnostics.csv",
);
const SCREEN_SCRIPT = path.join(
  SCRIPT_DIR,
  "screen_shenzhen_gas_profile.mjs",
);
const HOST = "127.0.0.1";
const PORT = parsePort(process.env.PORT ?? "8787");
const AUTO_REFRESH_START_MINUTE = 16 * 60 + 15;
const Y_MIN = 0.01;
const Y_MAX = 0.05;

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/kline.js", ["kline.js", "text/javascript; charset=utf-8"]],
  ["/intraday.js", ["intraday.js", "text/javascript; charset=utf-8"]],
]);

let datasetCache = {
  key: "",
  value: null,
};
let activeChild = null;
let lastAutoAttemptDate = "";
let job = createIdleJob();

function createIdleJob() {
  return {
    running: false,
    trigger: "",
    startedAt: null,
    finishedAt: null,
    completed: 0,
    total: 0,
    exitCode: null,
    error: null,
    message: "等待更新",
  };
}

function parsePort(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error("PORT 必须是 1 到 65535 之间的整数");
  }
  return parsed;
}

function parseY(value) {
  const text = String(value ?? "0.030").trim();
  if (!/^\d+\.\d{3}$/.test(text)) {
    throw new Error("y 必须是保留三位小数的数字，例如 0.030");
  }
  const parsed = Number(text);
  if (!Number.isFinite(parsed) || parsed < Y_MIN || parsed > Y_MAX) {
    throw new Error(`y 必须在 ${Y_MIN.toFixed(3)} 到 ${Y_MAX.toFixed(3)} 之间`);
  }
  return parsed;
}

function publicJob() {
  return {
    ...job,
    progress:
      job.total > 0
        ? Math.min(100, (job.completed / job.total) * 100)
        : 0,
  };
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

async function readRequestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) {
      throw new Error("请求内容过大");
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("请求内容不是有效 JSON");
  }
}

async function loadDataset() {
  let fileStat;
  try {
    fileStat = await stat(DATA_FILE);
  } catch {
    return null;
  }

  const key = `${fileStat.mtimeMs}:${fileStat.size}`;
  if (datasetCache.key === key) {
    return datasetCache.value;
  }

  let payload;
  try {
    payload = JSON.parse(await readFile(DATA_FILE, "utf8"));
  } catch {
    return null;
  }
  if (!payload || !Array.isArray(payload.rows)) {
    return null;
  }
  datasetCache = { key, value: payload };
  return payload;
}

async function serveSnapshotData(response) {
  const dataset = await loadDataset();
  const body = `window.__SCREENER_SNAPSHOT__ = ${
    dataset ? JSON.stringify(dataset) : "null"
  };`;
  response.writeHead(200, {
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function evaluateCoreRow(row, y) {
  const close = finiteNumber(row.close);
  const ma30 = finiteNumber(row.ma30);
  const ma60 = finiteNumber(row.ma60);
  const ma250 = finiteNumber(row.ma250);

  if ([close, ma30, ma60, ma250].some((value) => value === null)) {
    return {
      matched: false,
      reason: row.reason || "缺少完整 MA30、MA60 或 MA250 数据",
    };
  }

  const gap = ma30 - ma60;
  const gapToPrice = gap / close;
  const failed = [];
  if (!(close > ma30)) failed.push("x 未高于 MA30");
  if (!(close > ma60)) failed.push("x 未高于 MA60");
  if (!(close > ma250)) failed.push("x 未高于 MA250");
  if (!(ma30 > ma60)) failed.push("MA30 未高于 MA60");
  if (!(gapToPrice < y)) {
    failed.push(`(MA30-MA60)/x 未小于 ${y.toFixed(3)}`);
  }

  return {
    matched: failed.length === 0,
    reason:
      failed.length === 0 ? "满足全部筛选条件" : failed.join("；"),
    row: {
      code: row.code,
      name: String(row.name ?? "").replace(/^XD/, ""),
      marketDate: row.marketDate,
      close,
      dailyChangePct: finiteNumber(row.dailyChangePct),
      ma30,
      ma60,
      ma250,
      gap,
      gapToPrice,
      gapPercent: gapToPrice * 100,
      ma30Slope5Pct: finiteNumber(row.ma30Slope5Pct),
      ma60Slope5Pct: finiteNumber(row.ma60Slope5Pct),
      ma30Slope20Pct: finiteNumber(row.ma30Slope20Pct),
      ma60Slope20Pct: finiteNumber(row.ma60Slope20Pct),
      ma250Slope20Pct: finiteNumber(row.ma250Slope20Pct),
      return20Pct: finiteNumber(row.return20Pct),
      rangePosition250Pct: finiteNumber(row.rangePosition250Pct),
      volume5To20: finiteNumber(row.volume5To20),
    },
  };
}

function buildScreenResponse(dataset, y) {
  const evaluated = dataset.rows.map((row) => evaluateCoreRow(row, y));
  const rows = evaluated
    .filter((item) => item.matched)
    .map((item) => item.row)
    .sort(
      (left, right) =>
        left.gapToPrice - right.gapToPrice ||
        left.code.localeCompare(right.code),
    );
  const validMetricCount = evaluated.filter((item) => item.row).length;
  const errorCount = dataset.rows.filter(
    (row) => row.status === "error",
  ).length;

  return {
    y,
    yText: y.toFixed(3),
    marketDate: dataset.marketDate,
    generatedAt: dataset.generatedAt,
    universeCount: dataset.rows.length,
    validMetricCount,
    matchedCount: rows.length,
    rejectedCount: dataset.rows.length - rows.length,
    errorCount,
    rows,
  };
}

async function handleScreen(requestUrl, response) {
  const y = parseY(requestUrl.searchParams.get("y") ?? "0.030");
  const dataset = await loadDataset();
  if (!dataset) {
    sendJson(response, 503, {
      ok: false,
      error: "尚未生成最新行情数据，请点击“更新最新行情”或稍后重试。",
    });
    return;
  }
  sendJson(response, 200, {
    ok: true,
    ...buildScreenResponse(dataset, y),
  });
}

async function handleStatus(response) {
  const dataset = await loadDataset();
  sendJson(response, 200, {
    ok: true,
    job: publicJob(),
    dataset: dataset
      ? {
          marketDate: dataset.marketDate,
          generatedAt: dataset.generatedAt,
          total: dataset.rows.length,
          errorCount: dataset.rows.filter(
            (row) => row.status === "error",
          ).length,
        }
      : null,
    autoRefresh: {
      enabled: true,
      time: "16:15",
      timezone: "Asia/Shanghai",
      condition: "周一至周五，且 Web 服务正在运行",
    },
    serverTime: new Date().toISOString(),
  });
}

async function handleKline(requestUrl, response) {
  try {
    const payload = await fetchKlineChart(
      requestUrl.searchParams.get("code"),
      {
        limit: requestUrl.searchParams.get("limit"),
      },
    );
    sendJson(response, 200, payload);
  } catch (error) {
    sendJson(response, error.statusCode || 502, {
      ok: false,
      error: error.message || "日 K 线暂时无法获取",
    });
  }
}

async function handleIntraday(requestUrl, response) {
  try {
    const payload = await fetchIntradayChart(
      requestUrl.searchParams.get("code"),
      {
        date: requestUrl.searchParams.get("date"),
      },
    );
    sendJson(response, 200, payload);
  } catch (error) {
    sendJson(response, error.statusCode || 502, {
      ok: false,
      error: error.message || "日内分时暂时无法获取",
    });
  }
}

async function handleRefresh(request, response) {
  if (job.running) {
    sendJson(response, 409, {
      ok: false,
      error: "行情更新正在进行，请等待当前任务完成。",
      job: publicJob(),
    });
    return;
  }

  const body = await readRequestBody(request);
  const y = parseY(body.y ?? "0.030");
  startRefresh(y, "manual");
  sendJson(response, 202, {
    ok: true,
    job: publicJob(),
  });
}

function startRefresh(y, trigger) {
  if (job.running) {
    return;
  }

  job = {
    running: true,
    trigger,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    completed: 0,
    total: 0,
    exitCode: null,
    error: null,
    message: "正在获取沪深主板最新行情",
  };

  const args = [
    SCREEN_SCRIPT,
    "--mode",
    "core",
    "--y",
    y.toFixed(3),
    "--output",
    CORE_RESULTS_FILE,
    "--diagnostics-output",
    CORE_DIAGNOSTICS_FILE,
    "--json-output",
    DATA_FILE,
    "--concurrency",
    "8",
  ];
  const child = spawn(process.execPath, args, {
    cwd: SCRIPT_DIR,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  activeChild = child;

  let outputBuffer = "";
  let lastErrorLine = "";
  const consume = (chunk) => {
    const text = chunk.toString("utf8");
    if (text.trim()) {
      lastErrorLine = text
        .split(/[\r\n]+/)
        .map((line) => line.trim())
        .filter(Boolean)
        .at(-1);
    }
    outputBuffer += text;
    const matches = [...outputBuffer.matchAll(/扫描进度：(\d+)\/(\d+)/g)];
    if (matches.length > 0) {
      const latest = matches.at(-1);
      job.completed = Number(latest[1]);
      job.total = Number(latest[2]);
      job.message = `正在扫描：${job.completed}/${job.total}`;
    }
    if (outputBuffer.length > 8192) {
      outputBuffer = outputBuffer.slice(-4096);
    }
  };
  child.stdout.on("data", consume);
  child.stderr.on("data", consume);

  child.on("error", (error) => {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    job.error = `无法启动行情程序：${error.message}`;
    job.message = "更新失败";
    activeChild = null;
  });

  child.on("close", (exitCode) => {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    job.exitCode = exitCode;
    activeChild = null;
    if (exitCode === 0) {
      job.completed = job.total;
      job.error = null;
      job.message =
        trigger === "auto" ? "自动更新完成" : "行情更新完成";
      datasetCache = { key: "", value: null };
    } else {
      job.error =
        lastErrorLine ||
        `行情程序异常退出，退出码 ${exitCode ?? "未知"}`;
      job.message = "更新失败";
    }
  });
}

function getShanghaiDateParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
    weekday: values.weekday,
  };
}

async function maybeAutoRefresh() {
  if (job.running) {
    return;
  }
  const clock = getShanghaiDateParts();
  const isWeekday = !["Sat", "Sun"].includes(clock.weekday);
  if (!isWeekday || clock.minutes < AUTO_REFRESH_START_MINUTE) {
    return;
  }
  if (lastAutoAttemptDate === clock.date) {
    return;
  }

  const dataset = await loadDataset();
  if (dataset?.marketDate === clock.date) {
    lastAutoAttemptDate = clock.date;
    return;
  }
  lastAutoAttemptDate = clock.date;
  startRefresh(0.03, "auto");
}

async function serveStatic(requestUrl, response) {
  const staticFile = STATIC_FILES.get(requestUrl.pathname);
  if (!staticFile) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not Found");
    return;
  }

  try {
    const [fileName, contentType] = staticFile;
    const body = await readFile(path.join(PUBLIC_DIR, fileName));
    response.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:",
    });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not Found");
  }
}

const server = createServer(async (request, response) => {
  try {
    const requestUrl = new URL(
      request.url ?? "/",
      `http://${HOST}:${PORT}`,
    );
    if (request.method === "GET" && requestUrl.pathname === "/api/status") {
      await handleStatus(response);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/screen") {
      await handleScreen(requestUrl, response);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/kline") {
      await handleKline(requestUrl, response);
      return;
    }
    if (request.method === "GET" && requestUrl.pathname === "/api/intraday") {
      await handleIntraday(requestUrl, response);
      return;
    }
    if (
      request.method === "GET" &&
      requestUrl.pathname === "/snapshot-data.js"
    ) {
      await serveSnapshotData(response);
      return;
    }
    if (
      request.method === "POST" &&
      requestUrl.pathname === "/api/refresh"
    ) {
      await handleRefresh(request, response);
      return;
    }
    if (request.method === "GET") {
      await serveStatic(requestUrl, response);
      return;
    }
    sendJson(response, 405, { ok: false, error: "不支持的请求方法" });
  } catch (error) {
    sendJson(response, 400, {
      ok: false,
      error: error.message || "请求处理失败",
    });
  }
});

const autoRefreshTimer = setInterval(() => {
  maybeAutoRefresh().catch((error) => {
    console.error(`自动更新检查失败：${error.message}`);
  });
}, 60_000);
autoRefreshTimer.unref();

function shutdown() {
  if (activeChild && !activeChild.killed) {
    activeChild.kill();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(PORT, HOST, () => {
  console.log(`股票筛选网页已启动：http://${HOST}:${PORT}`);
  console.log("按 Ctrl+C 可停止服务。");
});
