import { getStore } from "@netlify/blobs";

import {
  buildIntradaySnapshot,
  fetchPreviousTradingDate,
  fetchTencentBulkQuotes,
  latestUsableQuoteDate,
} from "../../intraday_snapshot.mjs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store, max-age=0",
  "Netlify-CDN-Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
};

function ageInMilliseconds(dataset) {
  const timestamp = Date.parse(dataset?.refreshedAt ?? dataset?.generatedAt);
  return Number.isFinite(timestamp) ? Date.now() - timestamp : Infinity;
}

async function waitForConcurrentRefresh(store, fallback) {
  await new Promise((resolve) => setTimeout(resolve, 1800));
  const refreshed = await store.get("latest-live", { type: "json" });
  return refreshed ?? fallback;
}

export default async function getLiveSnapshot(request) {
  const store = getStore("stock-screener-data");
  let fallback = null;
  try {
    const force = new URL(request.url).searchParams.get("force") === "1";
    const [currentLive, latest] = await Promise.all([
      store.get("latest-live", { type: "json" }),
      store.get("latest", { type: "json" }),
    ]);
    fallback = currentLive ?? latest;
    const minimumInterval = force ? 10_000 : 55_000;
    if (fallback && ageInMilliseconds(fallback) < minimumInterval) {
      return Response.json(fallback, { status: 200, headers });
    }

    // 点击立即刷新时允许 10 秒检查一次；普通轮询每分钟最多真正取价一次。
    const lockWindow = Math.floor(Date.now() / 10_000);
    const claim = await store.setJSON(
      `live-refresh-lock-${lockWindow}`,
      { claimedAt: new Date().toISOString() },
      { onlyIfNew: true },
    );
    if (!claim.modified) {
      return Response.json(
        await waitForConcurrentRefresh(store, fallback),
        { status: 200, headers },
      );
    }

    const baseline = await store.get("live-baseline", { type: "json" });
    if (!baseline || !Array.isArray(baseline.rows)) {
      if (fallback ?? latest) {
        return Response.json(fallback ?? latest, { status: 200, headers });
      }
      return Response.json(
        { ok: false, error: "实时刷新基线尚未生成，请先完成一次收盘扫描" },
        { status: 503, headers },
      );
    }

    const codes = baseline.rows.map((row) => row.code);
    const quotes = await fetchTencentBulkQuotes(codes);
    const quoteDate = latestUsableQuoteDate(quotes, baseline.marketDate);
    const refreshedAt = new Date().toISOString();

    // 节假日、周末或尚未开盘时，接口仍返回上一交易日行情。
    if (!quoteDate || quoteDate <= baseline.marketDate) {
      const checked = {
        ...(fallback ?? latest ?? {}),
        refreshedAt,
        realtime: false,
        baseMarketDate: baseline.marketDate,
      };
      await store.setJSON("latest-live", checked);
      return Response.json(checked, { status: 200, headers });
    }

    // 只有基线恰好覆盖“实时交易日的前一交易日”时才追加实时价；
    // 若收盘扫描失败导致基线过期，继续展示上一份完整快照，避免算出错误均线。
    const previousTradingDate = await fetchPreviousTradingDate(quoteDate);
    if (previousTradingDate !== baseline.marketDate) {
      const stale = {
        ...(fallback ?? latest ?? {}),
        refreshedAt,
        realtime: false,
        baselineStale: true,
        baseMarketDate: baseline.marketDate,
        requiredMarketDate: previousTradingDate,
      };
      await store.setJSON("latest-live", stale);
      return Response.json(stale, { status: 200, headers });
    }

    const snapshot = buildIntradaySnapshot(baseline, quotes, {
      quoteDate,
      generatedAt: refreshedAt,
    });
    await store.setJSON("latest-live", snapshot);
    return Response.json(snapshot, { status: 200, headers });
  } catch (error) {
    console.error(`实时行情刷新失败：${error.message || error}`);
    if (fallback) {
      return Response.json(fallback, { status: 200, headers });
    }
    return Response.json(
      { ok: false, error: "实时行情暂时不可用，请稍后重试" },
      { status: 503, headers },
    );
  }
}
