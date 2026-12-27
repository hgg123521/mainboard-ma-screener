export const config = {
  // 上海时间周一至周五 16:30；Netlify 的定时表达式使用 UTC。
  schedule: "30 8 * * 1-5",
};

export default async function updateStockData() {
  const secret = process.env.STOCK_SCAN_SECRET;
  if (!secret) {
    throw new Error("缺少 STOCK_SCAN_SECRET，无法触发后台行情扫描");
  }

  const siteUrl =
    process.env.URL ??
    process.env.DEPLOY_PRIME_URL ??
    "https://mainboard-ma-screener.netlify.app";
  const target = new URL(
    "/.netlify/functions/run-stock-scan-background",
    siteUrl,
  );
  const response = await fetch(target, {
    method: "POST",
    headers: {
      "x-stock-scan-secret": secret,
    },
  });
  if (!response.ok) {
    const details = await response.text();
    throw new Error(
      `后台行情扫描触发失败：HTTP ${response.status}${details ? ` ${details}` : ""}`,
    );
  }

  return Response.json({
    ok: true,
    triggered: true,
    backgroundStatus: response.status,
  });
}
